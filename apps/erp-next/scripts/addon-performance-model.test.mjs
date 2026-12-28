import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSync } from 'esbuild';

const built = buildSync({
  absWorkingDir: import.meta.dirname, entryPoints: ['../components/commercial/addon-performance-model.ts'],
  bundle: true, write: false, format: 'esm', platform: 'browser',
});
const { extractEntries, filterEntries, previousPeriod, summarize, UNKNOWN, validRange } = await import(
  'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].contents).toString('base64'));

const all = { operator: '', from: '', to: '', offer: '' };
const main = (group, quantity, answers) => ({ quantity, guided: { group, role: 'main', ...answers } });
const estimate = {
  id: 'EST-1', number: 'EST-1', type: 'estimate', date: '2026-12-29', createdBy: 'original',
  status: 'converted', invoiceId: 'INV-2', updatedBy: 'editor', convertedBy: 'cashier',
  lines: [
    main('a', 2, { coating: 'accepted', upgrade: 'budget' }),
    { quantity: 2, guided: { group: 'a', role: 'coating' } },
    { quantity: 2, guided: { group: 'a', role: 'support' } },
    main('b', 1, { coating: 'unwanted', upgrade: 'pending' }),
    { quantity: 1 },
  ],
};
const converted = {
  ...estimate, type: 'invoice', date: '2027-01-01', id: 'INV-2', number: 'INV-2',
  createdBy: 'cashier', sourceEstimateId: estimate.id,
};
const invoice = {
  type: 'invoice', id: 'INV-3', number: 'INV-3', date: '2026-12-31', createdBy: 'direct',
  lines: [
    main('c', 3, { coating: 'already_covered', upgrade: 'not_applicable' }),
    main('d', 1, { upgrade: 'accepted' }),
  ],
};
const entries = [estimate, converted, invoice].flatMap(extractEntries);

test('full history accepts compact projections from many pages, without requiring an equipment group ID', () => {
  const history = Array.from({ length: 181 }, (_, index) => {
    const number = 'EST-' + (index + 1);
    return {
      id: number, number, type: 'estimate', date: index ? '2026-12-29' : '2025-01-01',
      createdBy: 'staff', lines: [{ quantity: 2, guided: { role: 'main', coating: index ? 'budget' : 'accepted' } }],
    };
  }).flatMap(extractEntries);
  assert.equal(summarize(history, all).total.decided, 362);
  assert.equal(summarize(history, { ...all, to: '2025-01-01' }).total.accepted, 2);
  assert.equal(summarize(history, { ...all, from: '2026-01-01' }).total.declined, 360);
});

test('reports each saved main decision by units and original author; ignores linked lines and converted copies', () => {
  assert.equal(entries.length, 7);
  assert.deepEqual(extractEntries(converted), []);
  assert.deepEqual(extractEntries({ ...invoice, lines: [{ quantity: 1 }, main('a', 1, {})] }), []);
  const { total, byOperator, byOffer } = summarize(entries, all);
  assert.deepEqual([...byOperator.keys()], ['original', 'direct']);
  assert.deepEqual(total, {
    accepted: 3, declined: 6, pending: 1, notApplicable: 3, decided: 9, conversion: 100 / 3,
    reasons: { budget: 2, unwanted: 1, already_covered: 3 },
  });
  assert.equal(byOperator.get('original').conversion, 40);
  assert.equal(byOperator.get('direct').conversion, 25);
  assert.equal(byOffer.get('coating').decided, 6);
  assert.equal(byOffer.get('upgrade').decided, 3);
  assert.equal(byOffer.get('upgrade').pending, 1);
  assert.equal(byOffer.get('upgrade').notApplicable, 3);
});

test('operator, inclusive issue dates and add-on type intersect, including open-ended and same-day ranges', () => {
  const filter = { from: '2026-12-29', to: '2026-12-31', operator: 'original', offer: 'upgrade' };
  const { total, byOffer, byOperator } = summarize(entries, filter);
  assert.equal(total.decided, 2);
  assert.equal(total.conversion, 0);
  assert.equal(total.reasons.budget, 2);
  assert.equal(total.pending, 1);
  assert.equal(byOffer.size, 1);
  assert.equal(byOperator.size, 1);
  assert.equal(filterEntries(entries, { ...all, from: filter.from, to: filter.to }).length, entries.length);
  assert.equal(filterEntries(entries, { ...all, to: '2026-12-29' }).length, 4);
  assert.equal(filterEntries(entries, { ...all, from: '2026-12-31' }).length, 3);
  assert.equal(filterEntries(entries, { ...filter, from: filter.to }).length, 0);
  assert.equal(filterEntries(entries, { ...all, from: '2027-01-01' }).length, 0);
  assert.deepEqual(filterEntries(entries, { ...all, from: filter.to, to: filter.to, offer: 'upgrade' })
    .map(row => row.id), ['INV-3', 'INV-3']);
});

test('retains missing authors and never infers rejection or a zero conversion rate from unanswered items', () => {
  const unknown = extractEntries({ ...invoice, createdBy: undefined,
    lines: [main('z', 5, { coating: 'pending', upgrade: 'not_applicable' })] });
  const { total } = summarize([...entries, ...unknown], { ...all, operator: UNKNOWN });
  assert.equal(total.pending, 5);
  assert.equal(total.notApplicable, 5);
  assert.equal(total.decided, 0);
  assert.equal(total.declined, 0);
  assert.equal(total.conversion, null);
  assert.equal(summarize([], all).total.conversion, null);
  assert.equal(extractEntries({ ...invoice, createdBy: ' ' })[0].operator, UNKNOWN);
});

test('compares the preceding inclusive period in calendar days across year, leap day and DST boundaries', () => {
  const filter = { ...all, operator: 'original', offer: 'coating' };
  for (const [from, to, prevFrom, prevTo] of [
    ['2027-01-01', '2027-01-01', '2026-12-31', '2026-12-31'],
    ['2027-01-01', '2027-01-07', '2026-12-25', '2026-12-31'],
    ['2024-03-01', '2024-03-02', '2024-02-28', '2024-02-29'],
    ['2026-03-08', '2026-03-09', '2026-03-06', '2026-03-07'],
  ]) {
    assert.deepEqual(previousPeriod({ ...filter, from, to }), { ...filter, from: prevFrom, to: prevTo });
  }
  assert.equal(previousPeriod({ ...all, from: '2026-01-01' }), null);
  assert.equal(previousPeriod(all), null);
});

test('rejects reversed or invalid calendar ranges and corrupt decisions', () => {
  for (const [from, to] of [['2026-01-02', '2026-01-01'], ['2025-02-29', ''], ['', '2025-02-30'], ['2026-1-2', '']]) {
    const bad = { ...all, from, to };
    assert.equal(validRange(bad), false);
    assert.equal(previousPeriod(bad), null);
    assert.deepEqual(filterEntries(entries, bad), []);
  }
  for (const quantity of [0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => extractEntries({ ...invoice, lines: [main('a', quantity, { coating: 'budget' })] }), /Invalid/);
  }
  assert.throws(() => extractEntries({ ...estimate, date: 'invalid' }), /Invalid/);
  assert.throws(() => extractEntries({ ...invoice, lines: [main('a', 1, { upgrade: 'constructor' })] }), /Invalid/);
});
