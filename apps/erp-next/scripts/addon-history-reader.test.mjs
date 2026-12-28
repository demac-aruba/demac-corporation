import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSync } from 'esbuild';

const built = buildSync({
  absWorkingDir: import.meta.dirname, entryPoints: ['../components/commercial/addon-history-reader.ts'],
  bundle: true, write: false, format: 'esm', platform: 'browser',
});
const { readHistory } = await import(
  'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].contents).toString('base64'));

const asOf = '2026-12-29T02:13:07.531Z';
const active = () => true;
const ignore = () => {};
const doc = (n, fields = {}) => ({
  id: 'EST-' + n, number: 'EST-' + n, type: 'estimate', date: '2026-12-28',
  createdBy: 'staff', operatorName: 'Alex',
  lines: [{ quantity: 2, guided: { role: 'main', coating: 'accepted' } }],
  ...fields,
});
const page = (documents, nextCursor = null, scanned = documents.length) =>
  ({ documents, asOf, nextCursor, scanned });

test('reads every cursor past 40 documents, including sparse and empty pages, at one read time', async () => {
  const requests = [], progress = [];
  const pages = [
    page([], 'a', 50),
    page(Array.from({ length: 50 }, (_, i) => doc(i + 1)), 'b'),
    page([], 'c', 50),
    page([doc(52, { date: '2026-01-03' }), doc(51, { date: '2026-12-29' })], 'd', 50),
    page([], null, 7),
  ];
  const result = await readHistory(async request => {
    requests.push(request);
    return pages.shift();
  }, active, count => progress.push(count));
  assert.deepEqual(requests, [{}, { cursor: 'a' }, { cursor: 'b' }, { cursor: 'c' }, { cursor: 'd' }]);
  assert.deepEqual(progress, [50, 100, 150, 200, 207]);
  assert.equal(result.asOf, asOf);
  assert.equal(result.scanned, 207);
  assert.equal(result.entries.length, 52);
  assert.equal(result.entries.reduce((sum, entry) => sum + entry.quantity, 0), 104);
  assert.deepEqual(result.entries.map(entry => entry.number),
    ['EST-51', ...Array.from({ length: 50 }, (_, i) => 'EST-' + (50 - i)), 'EST-52']);
});

test('an empty final snapshot is a valid result, distinct from cancellation or a failed read', async () => {
  const result = await readHistory(async () => page([]), active, ignore);
  assert.deepEqual(result, { entries: [], operators: new Map(), scanned: 0, asOf });
});

test('rejects repeated documents and cursor loops instead of inflating results', async () => {
  for (const pages of [
    [page([doc(1), doc(1)])],
    [page([doc(1)], 'a'), page([doc(1)])],
    [page([doc(1)], 'a'), page([], 'b', 1), page([doc(3)], 'a')],
  ]) {
    await assert.rejects(readHistory(async () => pages.shift(), active, ignore), /add-on history/);
    assert.equal(pages.length, 0);
  }
});

test('a bad page or a changed snapshot cannot commit results from prior pages', async () => {
  await assert.rejects(readHistory(async () => ({ ...page([]), asOf: 'invalid' }), active, ignore), /add-on history/);
  for (const patch of [
    { asOf: '2026-12-29T02:13:07.532Z' }, { asOf: 'invalid' }, { asOf: null },
    { documents: null }, { scanned: 0 }, { scanned: 1.5 }, { nextCursor: '' }, { nextCursor: undefined },
    { documents: [], scanned: 0, nextCursor: 'b' }, { documents: [doc(2, { id: '' })] },
    { documents: [doc(2, { type: 'expense' })] }, { documents: [doc(2, { date: '2026-02-30' })] },
  ]) {
    const progress = [];
    const pages = [page([doc(1)], 'a'), { ...page([doc(2)]), ...patch }];
    await assert.rejects(readHistory(async () => pages.shift(), active, count => progress.push(count)),
      /add-on history|Invalid saved add-on/);
    assert.deepEqual(progress, [1]);
  }
});

test('a failed continuation propagates the error and a retry starts from page one', async () => {
  const progress = [];
  await assert.rejects(readHistory(async ({ cursor }) => {
    if (cursor) throw new Error('Session expired');
    return page([doc(1)], 'a');
  }, active, count => progress.push(count)), /Session expired/);
  assert.deepEqual(progress, [1]);
  const retry = await readHistory(async request => {
    assert.deepEqual(request, {});
    return page([doc(2)]);
  }, active, ignore);
  assert.deepEqual(retry.entries.map(row => row.id), ['EST-2']);
});

test('checks session ownership before each request and after each response, including the final one', async () => {
  const unexpected = () => assert.fail('Stale session must not read or report progress');
  assert.equal(await readHistory(unexpected, () => false, unexpected), null);

  let current = true;
  const result = await readHistory(async request => {
    assert.deepEqual(request, {});
    return page([doc(1)], 'a');
  }, () => current, () => { current = false; });
  assert.equal(result, null);

  current = true;
  const progress = [];
  const stale = await readHistory(async ({ cursor }) => {
    if (!cursor) return page([doc(1)], 'a');
    current = false;
    return page([doc(2)]);
  }, () => current, count => progress.push(count));
  assert.equal(stale, null);
  assert.deepEqual(progress, [1]);
});

test('preserves distinct account filters for matching names, former staff and absent authors without exposing UIDs or emails', async () => {
  const pages = [
    page([
      doc(1, { createdBy: 'operator-b', operatorName: ' Alex ' }),
      doc(2, { createdBy: 'operator-c', operatorName: 'operator-c' }),
      doc(3, { createdBy: 'operator-d', operatorName: 'user@example.invalid' }),
      doc(4, { createdBy: 'operator-e', operatorName: null }),
      doc(5, { createdBy: undefined, operatorName: null }),
    ], 'next'),
    page([
      doc(6, { createdBy: 'operator-a', operatorName: 'Alex' }),
      doc(7, { createdBy: 'operator-e', operatorName: ' Sam ' }),
      doc(8, { createdBy: 'operator-f', operatorName: '  ' }),
      doc(9, { createdBy: 'cashier', sourceEstimateId: 'EST-1', type: 'invoice' }),
      doc(10, { createdBy: 'operator-g', operatorName: 'Alex (2)' }),
    ]),
  ];
  const { operators, entries } = await readHistory(async () => pages.shift(), active, ignore);
  assert.equal(entries.length, 9);
  assert.equal(operators.size, 8);
  assert.equal(operators.has('cashier'), false);
  assert.equal(operators.get('operator-a'), 'Alex');
  assert.equal(operators.get('operator-b'), 'Alex (2)');
  assert.equal(operators.get('operator-e'), 'Sam');
  assert.equal(operators.get(entries.find(row => row.id === 'EST-5').operator), 'Unassigned');
  assert.equal(new Set(operators.values()).size, operators.size);
  for (const label of operators.values()) assert.doesNotMatch(label, /operator-|@/);
});
