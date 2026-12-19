'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Firestore } = require('@google-cloud/firestore');
const { createCommercialWorkspace } = require('./commercialWorkspace');
const { createInventoryApi } = require('./inventoryAuthority');
const { RESERVATION_POLICY_ID } = require('./commercialSalesAuthority');
const { catalogToken } = require('./serviceCatalogEditing');
const { arubaDate } = require('./commercialSalesTax');
const { summarizeReplenishment } = require('./commercialReplenishmentSummary');

const warehouse = 'WH-MAIN';
const van = 'VAN-1';
const cable = 'signal-cable';
const bracket = 'wall-bracket';

test('commercial stock follows two rolls of one SKU to the van, then charges only the cut and the pieces used',
  { timeout: 90000 }, async t => {
    assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/, 'Local emulator required');
    const db = new Firestore({ projectId: 'demo-rolls-' + randomUUID().slice(0,8) });
    t.after(() => db.terminate());
    const day = arubaDate();
    const actor = { uid: 'demo', role: 'admin', name: 'Administrador de prueba' };
    const workspace = createCommercialWorkspace({
      db, clock: () => new Date(day + 'T15:00:00Z'), getConfig: () => ({ enabled: true, startDate: day }),
    });
    const inventory = createInventoryApi({ db, verifyIdToken: async () => ({ uid: actor.uid }) });
    const call = (action, data, requestId = randomUUID()) => workspace.execute(actor.uid, { action, data, requestId });
    const move = (action, data, requestId = randomUUID()) => inventory.execute({ action, actor, data: { ...data, requestId } });
    const read = async path => (await db.doc(path).get()).data();
    const stock = (sku = cable) => read('commercialProductStock/' + sku);
    const seed = {
      'users/demo': { active: true, role: 'admin' },
      'clients/home': { active: true, name: 'Cliente de prueba' },
      ['businessSettings/' + RESERVATION_POLICY_ID]: { active: true, mode: 'manual_release' },
      ['vans/' + van]: { active: true, name: 'Van de prueba' },
    };
    await Promise.all(Object.entries(seed).map(([path, data]) => db.doc(path).set(data)));
    const zeros = { physicalCents:0, cashCents:0, transferredCents:0 };
    await call('save_replenishment_opening', {
      date:new Date(Date.parse(day + 'T12:00:00Z') - 86400000).toISOString().slice(0,10),
      reason:'Apertura de prueba', expectedVersion:0, buckets:{ equipment:zeros, materials:zeros, consumables:zeros },
    });
    async function checkCableFunds(physicalCents, cashCents = 0) {
      const entries = [], warnings = [];
      let opening, cursor;
      do {
        const page = await call('get_stock_replenishment', { from:day, to:day, limit:20, ...(cursor ? { cursor } : {}) });
        opening = page.opening;
        entries.push(...page.entries);
        warnings.push(...page.warnings);
        cursor = page.nextCursor;
      } while (cursor);
      assert.deepEqual(warnings, []);
      const material = summarizeReplenishment(opening, entries, warnings).find(f => f.bucket === 'materials');
      // The two brackets at Afl 12.50 each were already funded on dispatch.
      assert.equal(material.periodPhysicalCents, 2500 + physicalCents);
      assert.equal(material.periodCashCents, cashCents);
      assert.equal(material.coveredByCashCents, cashCents);
      assert.equal(material.netDueCents, 2500 + physicalCents);
    }

    async function buy(id, { length, rollCents, priorVersion = 0 } = {}) {
      const byRoll = id === cable;
      const line = {
        itemId:id, sku:'TEST-' + id, name:'Material ' + id, isNew:!priorVersion, use:'material',
        unit:byRoll ? 'm' : 'unidad', quantity:byRoll ? '1' : '2',
        unitCost:byRoll ? String(rollCents / 100) : '12.50', finalPrice:byRoll ? '10' : '25',
        ...(byRoll ? { rollLength:length } : {}),
        expectedToken:priorVersion ? catalogToken(await read('services/' + id)) : null,
        expectedPolicyVersion:priorVersion, accountId:'inventory-materials', importOverride:null,
        marketing:'10', profit:'20', operations:'13',
      };
      const { expense } = await call('save_supplier_bill', {
        supplier:'Proveedor de prueba', reference:'TEST-' + id + '-' + priorVersion,
        date:day, currency:'AWG', generalImport:'0', wire:'0', lines:[line],
      });
      const { lineId, purchase } = expense.lines[0];
      assert.equal(expense.receiptStatus, 'pending');
      assert.equal(expense.totalCents, byRoll ? rollCents : 2500);
      assert.equal(purchase.quantity, byRoll ? length : 2);
      assert.equal(purchase.unitLandedCostCents, byRoll ? 500 : 1250);
      if (byRoll) {
        assert.equal(purchase.rollCount, 1);
        assert.equal(purchase.rollLength, length);
        assert.equal(purchase.rollLandedCostCents, rollCents);
      }
      const receipt = {
        expenseId:expense.id, expectedExpenseVersion:expense.version, lineId, itemId:id,
        itemKind:'product', locationId:warehouse, quantity:purchase.quantity,
      };
      const before = await stock(id);
      await assert.rejects(call('receive_expense_stock', { ...receipt, quantity:byRoll ? length - 1 : 0.5 }));
      assert.deepEqual(await stock(id), before);
      const key = randomUUID();
      const posted = await call('receive_expense_stock', receipt, key);
      assert.equal(posted.expense.receiptStatus, 'received');
      assert.equal((await call('receive_expense_stock', receipt, key)).expense.version, posted.expense.version);
    }

    await buy(cable, { length:50, rollCents:25000 });
    await buy(cable, { length:100, rollCents:49999, priorVersion:1 });
    await buy(bracket);
    assert.equal((await read('services/' + cable)).basePrice, 10);
    const incoming = await stock();
    assert.equal(incoming.balances[warehouse].onHand, 150);
    assert.equal(incoming.rolls.length, 2);
    const short = incoming.rolls.find(r => r.capacity === 50);
    const long = incoming.rolls.find(r => r.capacity === 100);
    assert.ok(short?.id && long?.id && short.id !== long.id);

    const transfer = (roll, quantity = roll.remaining) => move('create_transfer', {
      sourceLocationId:warehouse, destinationLocationId:van,
      lines:[
        { itemId:cable, itemKind:'product', quantity, rollId:roll.id },
        ...(roll.id === short.id ? [{ itemId:bracket, itemKind:'product', quantity:2 }] : []),
      ],
    });
    await assert.rejects(transfer(short, 10));
    for (const roll of [short, long]) {
      const { transfer:shipment } = await transfer(roll);
      const transferId = shipment.id;
      await assert.rejects(transfer(roll));
      await move('pickup_transfer', { transferId });
      const traveling = (await inventory.getSnapshot()).items.find(item => item.id === cable);
      assert.equal(traveling.companyOnHand,150);
      assert.equal(traveling.inTransit,roll.capacity);
      const key = randomUUID();
      await move('receive_transfer', { transferId }, key);
      await move('receive_transfer', { transferId }, key);
    }
    const available = await stock();
    assert.equal(available.balances[warehouse].onHand, 0);
    assert.equal(available.balances[van].onHand, 150);
    assert.ok(available.rolls.every(r => r.locationId === van && !r.reservationId));
    assert.equal((await stock(bracket)).balances[van].onHand, 2);
    await checkCableFunds(0);

    for (const catalogItemId of [cable, bracket]) await call('save_item_account', { catalogItemId, accountId: 'parts-sales', expectedVersion: 0 });
    function cart(id, quantity) {
      return { date:day, customerId:'home', lines:[{ catalogItemId:id, quantity }] };
    }
    async function issue(id, quantity) {
      const order = cart(id, quantity);
      const { quote } = await call('quote_document', order);
      const { document } = await call('create_invoice', { ...order, quoteToken:quote.quoteToken });
      return document;
    }
    const reserve = (doc, rollId) => call('update_invoice_stock', {
      invoiceId:doc.id, lineId:doc.lines[0].id, locationId:van, operation:'reserve',
      ...(rollId ? { rollId } : {}), expectedStockVersion:0,
    });
    async function deliver(doc) {
      const data = { invoiceId:doc.id, lineId:doc.lines[0].id, operation:'deliver',
        expectedStockVersion:1, recipient:'Cliente de prueba' };
      const key = randomUUID();
      const { stock:result } = await call('update_invoice_stock', data, key);
      assert.equal(result.status, 'delivered');
      assert.equal((await call('update_invoice_stock', data, key)).stock.movementId, result.movementId);
      await assert.rejects(call('update_invoice_stock', data));
      return result;
    }

    const invoice = await issue(cable, 10);
    assert.equal(invoice.lines[0].unitCents, 1000);
    assert.equal(invoice.lines[0].inventoryUnit,'m');
    assert.equal(invoice.totalCents, 10000);
    await assert.rejects(reserve(invoice));
    await reserve(invoice, short.id);
    assert.equal((await stock()).balances[van].reserved,10);
    await checkCableFunds(0);
    const delivered = await deliver(invoice);
    assert.equal(delivered.rollId, short.id);
    assert.equal(delivered.rollRemaining, 40);
    const result = await stock();
    assert.equal(result.balances[van].onHand,140);
    assert.equal(result.balances[van].reserved,0);
    assert.equal(result.rolls.find(r => r.id === short.id).remaining,40);
    assert.equal(result.rolls.find(r => r.id === long.id).remaining,100);
    await checkCableFunds(5000);
    const paid = await call('record_invoice_payment', {
      invoiceId:invoice.id, expectedVersion:invoice.version, receivedDate:day, method:'cash', amount:'100',
    });
    assert.equal(paid.document.balanceCents,0);
    assert.deepEqual(await stock(), result);
    await checkCableFunds(5000, 5000);
    const report = await call('get_cash_distribution', { from:day, to:day, limit:20 });
    const sale = report.rows.find(row => row.id === invoice.id);
    assert.equal(sale.cashInPeriodCents,10000);
    assert.equal(sale.accrualInPeriodCents,10000);
    assert.equal(sale.buckets.materials.periodCents,5000);
    assert.equal(sale.buckets.tax.periodCents,700);

    const more = await issue(cable,40.25);
    await assert.rejects(reserve(more, short.id));
    await reserve(more, long.id);
    assert.equal((await deliver(more)).rollRemaining,59.75);
    assert.equal((await stock()).balances[van].onHand,99.75);
    await assert.rejects(call('quote_document',cart(bracket,0.5)));
    const support = await issue(bracket,1);
    await reserve(support);
    await deliver(support);
    assert.equal((await stock(bracket)).balances[van].onHand,1);
    await checkCableFunds(25125, 5000);
    const item = (await inventory.getSnapshot()).items.find(i => i.id === cable);
    assert.equal(item.rolls.find(r => r.id === short.id).remaining,40);
    assert.equal(item.rolls.find(r => r.id === long.id).remaining,59.75);
    assert.doesNotMatch(JSON.stringify(item.rolls), /cost|landed|profit|margin/i);

    // Even though the rate rounds to Afl 5/m, the last cut must recover exactly Afl 499.99 for this lot.
    const last = await issue(cable, 59.75);
    await reserve(last, long.id);
    assert.equal((await deliver(last)).rollRemaining, 0);
    const final = await stock();
    assert.equal(final.balances[van].onHand, 40);
    assert.deepEqual(final.rolls.map(r => r.id), [short.id]);
    await checkCableFunds(5000 + 49999, 5000);
  });

test('one purchase with roll and box sizes, partial receipt, then one competing dispatch per physical roll',
  { timeout:90000 }, async t => {
    assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/, 'Local emulator required');
    const db = new Firestore({ projectId:'demo-packs-' + randomUUID().slice(0,8) });
    t.after(() => db.terminate());
    const actor = { uid:'tester', role:'admin', name:'Administrador de prueba' };
    const today = arubaDate();
    const workspace = createCommercialWorkspace({ db, getConfig:()=>({enabled:true,startDate:today}) });
    const inventory = createInventoryApi({ db,verifyIdToken:async()=>({uid:actor.uid}) });
    const call = (action,data,requestId=randomUUID()) => workspace.execute(actor.uid,{action,data,requestId});
    const move = (action,data,requestId=randomUUID()) => inventory.execute({ action,actor,data:{...data,requestId} });
    const stock = async itemId => (await db.doc('commercialProductStock/' + itemId).get()).data();
    await Promise.all([
      db.doc('users/tester').set({active:true,role:'admin'}),
      db.doc('vans/' + van).set({active:true,name:'Van demo'}),
    ]);
    const line = { itemId:cable,sku:'TEST-A',name:'Cable',isNew:true,use:'material',unit:'m',rollLength:50,
      quantity:'2',unitCost:'225',finalPrice:'12',expectedToken:null,expectedPolicyVersion:0,
      accountId:'inventory-materials',importOverride:null,marketing:'10',profit:'20',operations:'13' };
    const box = { ...line,itemId:bracket,sku:'TEST-B',name:'Soporte',unit:'unidad',packSize:6,unitCost:'18.60' };
    delete box.rollLength;
    const {expense} = await call('save_supplier_bill',{
      date:today,supplier:'Proveedor de prueba',reference:'SIZES',currency:'AWG',wire:'0',generalImport:'0',
      lines:[line,{...line,presentationOf:1,rollLength:100,unitCost:'400',quantity:'1'},box,
        {...box,presentationOf:3,packSize:10,quantity:'1',unitCost:'31'}],
    });
    assert.equal(expense.totalCents,91820);
    const receive = (index,quantity,version,key) => call('receive_expense_stock',{
      expenseId:expense.id,expectedExpenseVersion:version,lineId:expense.lines[index].lineId,
      itemId:expense.lines[index].purchase.itemId,itemKind:'product',locationId:warehouse,quantity,
    },key);
    const request = randomUUID();
    const first = await receive(0,50,1,request);
    assert.equal((await receive(0,50,1,request)).stockReceipt.movementId,first.stockReceipt.movementId);
    assert.equal((await stock(cable)).onHand,50);
    await assert.rejects(receive(2,5,2));
    await receive(2,6,2);
    await receive(1,100,3);
    await receive(3,10,4);
    await receive(2,6,5);
    assert.equal((await receive(0,50,6)).expense.receiptStatus,'received');
    const rolls = (await stock(cable)).rolls;
    assert.deepEqual(rolls.map(r=>r.capacity),[50,100,50]);
    assert.equal((await stock(bracket)).onHand,22);
    const lines = [...rolls.map(r=>({itemKind:'product',itemId:cable,rollId:r.id,quantity:r.remaining})),
      {itemKind:'product',itemId:bracket,quantity:5}];
    const dispatch = () => move('create_transfer',{sourceLocationId:warehouse,destinationLocationId:van,
      rollLineMode:'individual',lines});
    const attempts = await Promise.allSettled([dispatch(),dispatch()]);
    const winners = attempts.filter(result=>result.status==='fulfilled');
    assert.equal(winners.length,1);
    const {transfer} = winners[0].value;
    const stage = {transferId:transfer.id,lines:transfer.lines.map(l=>({lineId:l.lineId,quantity:l.requestedQuantity}))};
    assert.equal((await stock(cable)).reserved,200);
    await move('pickup_transfer',stage);
    assert.equal((await stock(cable)).inTransitRollCount,3);
    assert.equal((await stock(bracket)).onHand,17);
    await move('receive_transfer',stage);
    assert.equal((await move('receive_transfer',stage)).replayed,true);
    const result = await stock(cable);
    assert.equal(result.inTransitRollCount,0);
    assert.equal(result.balances[van].onHand,200);
    assert.equal(result.balances[warehouse].onHand,0);
    assert.deepEqual(result.rolls,rolls.map(r=>({...r,locationId:van})));
    assert.equal((await stock(bracket)).balances[van].onHand,5);
    const movements = await db.collection('inventoryMovements').where('transferId','==',transfer.id).get();
    assert.equal(movements.size,8);
    const events = await db.collection('commercialWorkspaces/DEMAC/stockReplenishmentEvents').get();
    assert.equal(events.size,1);
    assert.equal(events.docs[0].data().amountCents,1550);
  });
