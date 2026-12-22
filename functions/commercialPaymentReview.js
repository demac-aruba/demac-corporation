'use strict';

const { paymentInput } = require('./appointmentCharges');
const { arubaDate } = require('./commercialSalesTax');

function check(ok, message = 'The payment and document need reconciliation.', code = 'failed-precondition') {
  if (!ok) throw Object.assign(Error(message), { code, status:409 });
}
function identifier(id) {
  check(typeof id === 'string' && /^[a-zA-Z0-9_-]{1,180}$/.test(id) && !/^__.*__$/.test(id),
    'Choose an existing document and receipt.', 'invalid-argument');
  return id;
}
function reasonFor(data) {
  check(typeof data.reason === 'string' && data.reason.trim().length >= 4 && data.reason.length <= 500 &&
    !/[\x00-\x1f]/.test(data.reason), 'Enter the reason for this change (4–500 characters).', 'invalid-argument');
  return data.reason.trim();
}
const positive = n => Number.isSafeInteger(n) && n > 0;
const cleanRef = s => s.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
function auditSnapshot(payment) {
  return { amountCents:payment.amountCents, method:payment.method, reference:payment.reference || '',
    date:payment.receivedDate || arubaDate(new Date(payment.receivedAt)), status:payment.status };
}
function revisionCollection(root, receiptId) {
  return root.collection('paymentReviews').doc(receiptId).collection('revisions');
}

// A correction can have its own historical name. Original receipts normally
// have only an operator ID. Resolve each missing label once, inside the
// authorized history read, without accepting user IDs from the request.
function operatorId(uid) {
  return typeof uid === 'string' && uid.length > 0 && uid.length <= 180 &&
    uid === uid.trim() && !/[/\\\x00-\x1f\x7f]/.test(uid) && !/^\.{1,2}$|^__.*__$/.test(uid);
}
function operatorName(uid, value) {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g,' ') : '';
  return operatorId(uid) && name && name !== uid && !name.includes('@') && name !== '[object Object]'
    ? name.slice(0,160) : null;
}
async function historyNames(db, tx, receipt, changes, refunds) {
  const missing = new Set();
  function collect(uid, name) {
    if (operatorId(uid) && !operatorName(uid,name)) missing.add(uid);
  }
  collect(receipt.createdBy,receipt.createdByName);
  for (const c of changes) collect(c.actorId,c.actorName);
  for (const r of refunds) collect(r.createdBy,r.createdByName);
  const names = new Map();
  if (missing.size) {
    const profiles = await tx.getAll(...Array.from(missing,uid=>db.collection('users').doc(uid)),
      { fieldMask:['name','displayName'] });
    for (const profile of profiles) {
      const user = profile.data();
      names.set(profile.id, operatorName(profile.id,user?.name) || operatorName(profile.id,user?.displayName));
    }
  }
  return (uid,name) => operatorName(uid,name) || names.get(uid) || null;
}

async function paymentHistory({ db, root, tx, data }) {
  const receiptId = identifier(data.receiptId);
  const receipt = (await tx.get(db.collection('payments').doc(receiptId))).data();
  check(receipt?.source === 'demac-commercial' && receipt.id === receiptId &&
    (receipt.invoiceId || receipt.estimateId) === identifier(data.documentId));
  const rev = receipt.reviewCount ?? 0;
  check(Number.isInteger(rev) && rev >= 0 && rev <= 100);
  const snapshots = await tx.get(revisionCollection(root, receiptId).limit(101));
  const changes = snapshots.docs.map(d => d.data()).sort((a,b) => a.version-b.version);
  check(changes.length === rev && changes.every((c,i) =>
    c.version === i+1 && c.receiptId === receiptId && c.documentId === data.documentId));
  let refunds = [];
  if (receipt.estimateId) {
    const estimate = (await tx.get(root.collection('documents').doc(data.documentId))).data();
    check(estimate?.id === receipt.estimateId && estimate.type === 'estimate' &&
      estimate.customerId === receipt.customerId && (estimate.propertyId || '') === (receipt.propertyId || ''));
    const entries = estimate.depositRefunds ?? [];
    check(Array.isArray(entries) && entries.length <= 100);
    refunds = entries.filter(event => event?.originalReceiptId === receiptId);
  }
  const name = await historyNames(db,tx,receipt,changes,refunds);
  return {
    createdBy:receipt.createdBy, createdByName:name(receipt.createdBy,receipt.createdByName), createdAt:receipt.createdAt,
    changes:changes.map(c=>({...c,actorName:name(c.actorId,c.actorName)})),
    refundNames:Object.fromEntries(refunds.map(r=>[r.id,name(r.createdBy,r.createdByName)])),
  };
}

// The estimate is the internal counterpart of every numbered cash outflow.
// The receipt and the counterpart commit together and survive conversion.
function verifyDepositRefund(receipt, estimate) {
  const entries = estimate?.depositRefunds;
  check(Array.isArray(entries) && entries.length <= 100 && entries.every(e => e && e.id && positive(e.amountCents)) &&
    new Set(entries.map(e => e.id)).size === entries.length);
  const event = entries.find(e => e.id === receipt.id);
  check(event && estimate.id === receipt.estimateId && estimate.type === 'estimate' &&
    receipt.status === 'recorded' && receipt.kind === 'deposit_refund' &&
    !receipt.invoiceId && !receipt.appointmentId && !receipt.paymentGroupId &&
    receipt.customerId === estimate.customerId && (receipt.propertyId || '') === (estimate.propertyId || '') &&
    event.originalReceiptId === receipt.originalReceiptId && event.date === receipt.receivedDate &&
    event.number === receipt.number && event.amountCents === receipt.amountCents && positive(event.amountCents) &&
    event.method === receipt.method && event.reference === receipt.reference &&
    event.createdBy === receipt.createdBy && event.createdAt === receipt.createdAt &&
    event.date === arubaDate(new Date(receipt.createdAt)) && event.reason === receipt.reason,
    'Reconcile the deposit refund with the original estimate.');
}

async function verifyRefundSource(db, tx, receipt, estimate) {
  verifyDepositRefund(receipt,estimate);
  const id = identifier(receipt.originalReceiptId);
  const original = (await tx.get(db.collection('payments').doc(id))).data();
  const entries = estimate.depositRefunds.filter(e => e.originalReceiptId === id);
  const total = entries.reduce((sum,e) => sum+e.amountCents,0);
  check(original?.id === id && original.source === 'demac-commercial' && original.status === 'recorded' &&
    original.verificationStatus === 'office_recorded' && original.currency === 'AWG' && original.amount?.currency === 'AWG' &&
    Math.round(Number(original.amount.amount)*100) === original.amountCents && positive(original.amountCents) &&
    !original.kind && !original.invoiceId && !original.appointmentId && original.estimateId === estimate.id &&
    original.customerId === estimate.customerId && (original.propertyId || '') === (estimate.propertyId || '') &&
    positive(total) && total <= original.amountCents && entries.every(e =>
      Date.parse(original.receivedAt) <= Date.parse(e.createdAt) && Date.parse(original.createdAt) <= Date.parse(e.createdAt)),
    'Reconcile the original payment and its deposit refunds.');
}

async function planCorrection({db,tx,root,read,actor,data,at,reconcileReceipts,checkCutover,config,key,groupId}) {
  const operation = data.operation;
  check(['edit','void','refund'].includes(operation), 'Choose a payment action.', 'invalid-argument');
  const documentId = identifier(data.documentId), receiptId = identifier(data.receiptId);
  const reason = reasonFor(data);
  const docRef = root.collection('documents').doc(documentId);
  const paymentRef = db.collection('payments').doc(receiptId);
  const [sale, original] = await Promise.all([read(docRef.path),read(paymentRef.path)]);
  const deposit = sale?.type === 'estimate';
  check(sale && sale.id === documentId && sale.number === documentId && sale.currency === 'AWG' &&
    (deposit ? sale.status === 'approved' && !sale.invoiceId : sale.type === 'invoice' && sale.status === 'issued') &&
    !sale.sourceAppointmentId && !sale.adjustments?.length,
    'Use the original appointment, or ask Finance to reconcile a converted deposit or adjusted invoice.');
  check(positive(data.expectedVersion) && data.expectedVersion === sale.version && Number.isSafeInteger(sale.version+1),
    'Refresh the document before changing this receipt.', 'version_conflict');
  check(original?.id === receiptId && original.status === 'recorded' && original.source === 'demac-commercial' &&
    original.verificationStatus === 'office_recorded' && !original.kind && !original.appointmentId &&
    original.customerId === sale.customerId && (original.propertyId || '') === (sale.propertyId || '') &&
    (deposit ? original.estimateId === documentId && !original.invoiceId : original.invoiceId === documentId && !original.estimateId) &&
    positive(original.amountCents) && original.currency === 'AWG',
    'Only a recorded receipt on its original document can be changed.');
  check(groupId ? original.paymentGroupId === groupId && operation === 'void' : !original.paymentGroupId,
    'Review the entire grouped payment together.');
  if (original.number) {
    const claim = await read(root.path + '/paymentNumbers/' + identifier(original.number));
    check(claim?.receiptId === receiptId, 'The receipt number needs reconciliation.');
  }
  const refunds = sale.depositRefunds ?? [];
  check(Array.isArray(refunds) && refunds.length <= 100);
  const prior = refunds.filter(r => r.originalReceiptId === receiptId);
  const refunded = prior.reduce((sum,e) => sum + e.amountCents,0);
  const writes = [];
  let updated, adjustment, delta;
  if (operation === 'refund') {
    check(deposit && data.executed === true && refunds.length < 100,
      'Confirm the refund was completed for an approved, unconverted Estimate.');
    const date = arubaDate(new Date(at));
    const payment = paymentInput({amount:data.amount, method:data.method, reference:data.reference, receivedDate:date}, new Date(at));
    checkCutover(date, config.startDate);
    check(payment.reference && !refunds.some(e => cleanRef(e.reference) === cleanRef(payment.reference)),
      'Enter a unique reference for this completed refund.', 'payment_reference');
    check(original.receivedAt <= at && payment.amountCents <= original.amountCents - refunded &&
      payment.amountCents <= sale.receivedCents, 'Refund exceeds the available deposit.', 'payment_balance');
    const id = 'demac-deposit-refund-' + key;
    const ref = db.collection('payments').doc(id);
    const year = date.slice(0,4);
    const counter = root.collection('counters').doc('DR-' + year);
    const current = await read(counter.path);
    check(!current || (positive(current.last) && current.last < 999999), 'Review the deposit refund series.');
    const last = (current?.last ?? 0) + 1;
    const number = 'DEMAC-DR-' + year + '-' + String(last).padStart(6,'0');
    const claim = root.collection('paymentNumbers').doc(number);
    check(!(await read(claim.path)) && !(await read(ref.path)), 'This refund has already been recorded.');
    adjustment = {id, number, originalReceiptId:receiptId, amountCents:payment.amountCents, method:payment.method,
      reference:payment.reference, reason, date, createdAt:at, createdBy:actor.uid};
    const refund = {...payment, ...adjustment, kind:'deposit_refund', source:'demac-commercial', currency:'AWG',
      status:'recorded', estimateId:documentId, verificationStatus:'office_recorded', customerId:sale.customerId,
      customerName:sale.customerName, propertyId:sale.propertyId || '', amount:{amount:payment.amountCents/100,currency:'AWG'}};
    writes.push({ref:counter,value:{last}}, {ref:claim,value:{receiptId:id}}, {ref,value:refund});
    delta = -payment.amountCents;
  } else {
    check(prior.length === 0, 'A deposit with a recorded refund cannot be rewritten.');
    await require('./commercialPaymentReferences').assertUnreconciled(db,tx,original,deposit ? undefined : sale.id);
    const version = (original.reviewCount ?? 0) + 1;
    check(positive(version) && version <= 100);
    const revision = revisionCollection(root, receiptId).doc(String(version));
    check(!(await read(revision.path)));
    updated = {...original, reviewCount:version, updatedBy:actor.uid, updatedAt:at};
    if (operation === 'void') {
      check(data.confirmed === true || !!groupId, 'Confirm this payment was entered in error.');
      Object.assign(updated,{ status:'voided', voidedBy:actor.uid, voidedAt:at });
      delta = -original.amountCents;
    } else {
      check(typeof data.receivedDate === 'string', 'Select the date of the payment.');
      const payment = paymentInput({amount:data.amount, method:data.method, reference:data.reference,
        receivedDate:data.receivedDate, note:original.note || ''}, new Date(at));
      checkCutover(payment.receivedDate,config.startDate);
      Object.assign(updated,payment,{amount:{amount:payment.amountCents/100,currency:'AWG'}});
      check(JSON.stringify(auditSnapshot(updated)) !== JSON.stringify(auditSnapshot(original)),
        'No payment details changed.', 'invalid-argument');
      delta = payment.amountCents - original.amountCents;
    }
    writes.push({ ref:revision, value:{version, operation, receiptId, documentId, reason, actorId:actor.uid,
      actorName:actor.name || actor.uid, at, before:auditSnapshot(original), after:auditSnapshot(updated)} },
      {ref:paymentRef, value:updated});
  }
  await reconcileReceipts(db,tx,sale,operation === 'edit' ? updated : null,receiptId);
  const receivedCents = sale.receivedCents + delta;
  check(Number.isSafeInteger(receivedCents) && receivedCents >= 0 && receivedCents <= sale.totalCents,
    'The corrected payment would exceed the document balance.', 'payment_balance');
  const document = {...sale, version:sale.version+1, receivedCents, balanceCents:sale.totalCents-receivedCents,
    ...(adjustment ? {depositRefunds:[...refunds,adjustment]} : {})};
  writes.push({ref:docRef,value:document});
  return {document,writes,...(adjustment ? {adjustment} : {})};
}
module.exports = {planCorrection, paymentHistory, verifyRefundSource};
