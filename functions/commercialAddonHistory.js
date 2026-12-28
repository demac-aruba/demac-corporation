'use strict';

const { FieldPath, Timestamp } = require('firebase-admin/firestore');

const PAGE_SIZE = 50;
const ANSWERS = new Set(['accepted', 'budget', 'unwanted', 'already_covered', 'pending', 'not_applicable']);

function fail(code, message, status = 400) {
  throw Object.assign(new Error(message), { code, status });
}

function expired() {
  fail('report_expired', 'The add-on history snapshot expired. Refresh the report.', 409);
}

function validKey(key) {
  return typeof key === 'string' && key.length > 0 && key.length <= 180 && key === key.trim() &&
    !/[/\\@\x00-\x1f\x7f]/.test(key) && !/^\.{1,2}$|^__.*__$/.test(key);
}

// The only continuation is the last scanned document ID and the Firestore cut.
// Unlike the accountant report there is no business-date window or year limit.
function resume(data) {
  if (Object.keys(data).some(k => k !== 'cursor')) fail('invalid-argument', 'Expected a history cursor only.');
  const { cursor } = data;
  if (cursor == null) return {};
  let page;
  try {
    if (typeof cursor !== 'string' || cursor.length > 2000) throw Error();
    const bytes = Buffer.from(cursor, 'base64url');
    if (bytes.toString('base64url') !== cursor) throw Error();
    page = JSON.parse(bytes.toString());
    if (page?.report !== 'addons' || !validKey(page.after) ||
        !Number.isSafeInteger(page.seconds) || page.seconds < 0 || page.seconds > 253402300799 ||
        !Number.isInteger(page.nanos) || page.nanos < 0 || page.nanos >= 1e9 || page.nanos % 1000) throw Error();
  } catch {
    fail('report_cursor', 'Invalid add-on history cursor.');
  }
  const readTime = new Timestamp(page.seconds, page.nanos);
  const age = Date.now() - readTime.toMillis();
  if (age < -5000 || age > 3600000) expired();
  return { readTime, after: page.after };
}

function check(valid) {
  if (!valid) fail('report_reconciliation', 'A saved add-on record needs review. No partial totals are available.', 409);
}

function project(doc) {
  const row = doc.data();
  // Conversion copies the same answers. The original estimate owns the date and operator.
  if (row.type === 'invoice' && row.sourceEstimateId) return [];
  const lines = [];
  for (const line of row.lines ?? []) {
    const answer = line?.guided;
    if (answer?.role !== 'main') continue;
    const guided = { role: 'main' };
    if (answer.coating === undefined && answer.upgrade === undefined) continue;
    for (const key of ['coating', 'upgrade']) {
      if (answer[key] === undefined) continue;
      check(ANSWERS.has(answer[key]));
      guided[key] = answer[key];
    }
    check(Number.isSafeInteger(line.quantity) && line.quantity > 0);
    lines.push({ quantity: line.quantity, guided });
  }
  if (!lines.length) return [];
  check(['invoice', 'estimate'].includes(row.type) && validKey(doc.id) && row.number === doc.id &&
    typeof row.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date) && Number.isFinite(Date.parse(row.date)) &&
    new Date(row.date).toISOString().slice(0, 10) === row.date);
  return [{ id: doc.id, number: row.number, type: row.type, date: row.date,
    ...(validKey(row.createdBy) ? { createdBy: row.createdBy } : {}), lines }];
}

function label(id, value) {
  const name = typeof value === 'string' && value.trim().replace(/\s+/g, ' ');
  return name && name !== id && !name.includes('@') && name !== '[object Object]' ? name.slice(0, 160) : null;
}

async function readAddonHistory({ db, root, data }) {
  const { readTime, after } = resume(data);
  let query = root.collection('documents').orderBy(FieldPath.documentId()).limit(PAGE_SIZE + 1);
  if (after) query = query.startAfter(after);
  // The synthetic practice store does not support query projections.
  if (typeof query.select === 'function') {
    query = query.select('type', 'sourceEstimateId', 'number', 'date', 'createdBy', 'lines');
  }
  try {
    return await db.runTransaction(async tx => {
      const snapshot = await tx.get(query);
      const cut = readTime || snapshot.readTime;
      const page = snapshot.docs.slice(0, PAGE_SIZE);
      const documents = page.flatMap(project);
      // Only the authors of matching records can be looked up. Former staff still count.
      const ids = new Set(documents.map(doc => doc.createdBy).filter(Boolean));
      const names = new Map();
      if (ids.size) {
        const users = await tx.getAll(...Array.from(ids, uid => db.collection('users').doc(uid)),
          { fieldMask: ['name', 'displayName'] });
        for (const user of users) {
          const profile = user.data();
          names.set(user.id, label(user.id, profile?.name) || label(user.id, profile?.displayName));
        }
      }
      for (const doc of documents) doc.operatorName = names.get(doc.createdBy) || null;
      const nextCursor = snapshot.size > PAGE_SIZE ? Buffer.from(JSON.stringify({
        report: 'addons', after: page.at(-1).id, seconds: cut.seconds, nanos: cut.nanoseconds,
      })).toString('base64url') : null;
      return { asOf: cut.toDate().toISOString(), nextCursor, scanned: page.length, documents };
    }, readTime ? { readOnly: true, readTime } : { readOnly: true });
  } catch (error) {
    if (readTime && (error.code === 9 || error.code === 11)) expired();
    throw error;
  }
}

module.exports = { readAddonHistory };
