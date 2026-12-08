'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  defaultAccounts, updateAccounts, snapshotAccount, buildExpense, voidExpense, expenseReferenceKey,
} = require('./commercialAccounting');

const initial = defaultAccounts();
const context = { id: 'expense-1', actorId: 'office-synthetic', at: '2026-12-07T20:00:00.000Z' };
const input = {
  expectedVersion: 0, date: '2026-12-07', supplier: 'Proveedor de prueba',
  reference: 'PRO-100', currency: 'AWG', lines: [
    { accountId: 'fuel', description: 'Gasolina van', amountCents: 4500 },
    { accountId: 'inventory-equipment', description: 'Equipo para el depósito', amountCents: 120000 },
  ],
};
const withCode = code => error => error.code === code;
const newAccount = (extra = {}) => ({
  id: 'pumps', parentId: 'operations', code: '5240', name: 'Bombas',
  type: 'expense', expectedVersion: 0, ...extra,
});

test('initial hierarchies classify the requested services, physical sales, VRF and costs separately', () => {
  assert.deepEqual(snapshotAccount(initial, 'commercial-vrf', 'income').path.map(row => row.id),
    ['income', 'equipment-sales', 'commercial', 'commercial-vrf']);
  assert.equal(initial.filter(row => row.name.includes('VRF')).length, 1);
  for (const id of ['labor-split', 'labor-commercial', 'labor-repair', 'labor-checkup', 'labor-coating']) {
    assert.equal(snapshotAccount(initial, id, 'income').parentId, 'labor');
  }
  assert.equal(snapshotAccount(initial, 'fuel', 'expense').type, 'expense');
  assert.equal(snapshotAccount(initial, 'inventory-equipment', 'inventory_asset').type, 'inventory_asset');
  assert.equal(snapshotAccount(initial, 'residential-split', 'income').type, 'income');
  assert.throws(() => snapshotAccount(initial, 'labor', 'income'), withCode('failed-precondition'));
  assert.throws(() => snapshotAccount(initial, 'fuel', 'income'), withCode('failed-precondition'));
  defaultAccounts()[0].name = 'Mutated';
  assert.equal(defaultAccounts()[0].name, 'Ingresos');
});

test('a user can add, change code, rename and move an account under the same type', () => {
  const created = updateAccounts(initial, newAccount());
  assert.equal(created.length, initial.length + 1);
  const firstUse = snapshotAccount(created, 'pumps', 'expense');
  const corrected = updateAccounts(created, { id: 'pumps', parentId: 'materials-used',
    code: '51.A', name: 'Insumo especial', expectedVersion: 1 });
  const secondUse = snapshotAccount(corrected, 'pumps', 'expense');
  assert.equal(firstUse.code, '5240');
  assert.equal(firstUse.path[1].id, 'operations');
  assert.equal(secondUse.path[1].id, 'materials-used');
  assert.equal(secondUse.version, 2);
  assert.equal(firstUse.name, 'Bombas');
});

test('reject duplicate identifiers, stale revisions, duplicate codes and sibling names', () => {
  const chart = updateAccounts(initial, newAccount());
  assert.throws(() => updateAccounts(chart, newAccount()), withCode('aborted'));
  assert.throws(() => updateAccounts(chart, { id: 'pumps', code: '5250', expectedVersion: 0 }), withCode('aborted'));
  assert.throws(() => updateAccounts(chart, newAccount({ id: 'other' })), withCode('already-exists'));
  assert.throws(() => updateAccounts(chart, newAccount({ id: 'other', code: '5298', name: 'BOMBAS' })),
    withCode('already-exists'));
  const separate = updateAccounts(chart, newAccount({ id: 'other', code: '5511', parentId: 'materials-used' }));
  assert.equal(snapshotAccount(separate, 'other').parentId, 'materials-used');
});

test('reject cycles, growing past supported depth, wrong parent type and type mutation', () => {
  assert.throws(() => updateAccounts(initial, { id: 'income', parentId: 'residential-split', expectedVersion: 1 }),
    withCode('failed-precondition'));
  assert.throws(() => updateAccounts(initial, newAccount({ parentId: 'income' })), withCode('failed-precondition'));
  assert.throws(() => updateAccounts(initial, { id: 'fuel', type: 'income', parentId: 'income', expectedVersion: 1 }),
    withCode('failed-precondition'));
  let chart = initial;
  let parentId = 'fuel';
  for (let i = 0; i < 5; i += 1) {
    const id = 'new-' + i;
    chart = updateAccounts(chart, newAccount({ id, code: 'T' + i, parentId }));
    parentId = id;
  }
  assert.throws(() => updateAccounts(chart, newAccount({ id: 'too-deep', parentId })), withCode('failed-precondition'));
});

test('archive guards children and preserves the identity and code for historical reports', () => {
  assert.throws(() => updateAccounts(initial, { id: 'operations', active: false, expectedVersion: 1 }),
    withCode('failed-precondition'));
  const archived = updateAccounts(initial, { id: 'fuel', active: false, expectedVersion: 1 });
  assert.throws(() => snapshotAccount(archived, 'fuel'), withCode('failed-precondition'));
  assert.throws(() => updateAccounts(archived, newAccount({ code: '5210' })), withCode('already-exists'));
  assert.throws(() => updateAccounts(archived, newAccount({ parentId: 'fuel' })), withCode('failed-precondition'));
  assert.equal(snapshotAccount(updateAccounts(archived, { id: 'fuel', active: true, expectedVersion: 2 }), 'fuel').version, 3);
});

test('a mixed vendor bill freezes each classification and separates supplies/assets from operation', () => {
  const expense = buildExpense(initial, input, context);
  assert.equal(expense.expenseCents, 4500);
  assert.equal(expense.inventoryCents, 120000);
  assert.equal(expense.totalCents, 124500);
  assert.equal(expense.status, 'active');
  assert.equal(expense.createdBy, context.actorId);
  assert.equal(expense.createdAt, context.at);
  assert.equal(expense.lines[0].account.path[0].name, 'Gastos');
  assert.ok(expense.lines.every(line => line.lineId));
  assert.equal(expense.currency, 'AWG');
  assert.equal(expense.version, 1);
  assert.equal(expense.date, '2026-12-07');
  assert.equal(expense.stockQuantity, undefined);
  assert.equal(expense.inventoryMovementId, undefined);
});

test('correction keeps historical snapshots after archival/reorder and the receipt creator; a new line needs an active account', () => {
  const expense = buildExpense(initial, input, context);
  const archive = updateAccounts(initial, { id: 'fuel', expectedVersion: 1, active: false });
  const actor = { ...context, previous: expense, actorId: 'supervisor', at: '2026-12-08T14:30:00Z' };
  const correction = {
    ...input, expectedVersion: 1, reason: 'Se corrigió el importe', lines: [
      { ...expense.lines[1], amountCents: 111001 },
      { ...expense.lines[0], amountCents: 4400, account: { name: 'falsa' } },
    ],
  };
  const revised = buildExpense(archive, correction, actor);
  assert.equal(revised.version, 2);
  assert.equal(revised.reason, correction.reason);
  assert.equal(revised.expenseCents, 4400);
  assert.equal(revised.inventoryCents, 111001);
  assert.deepEqual(revised.lines[1].account, expense.lines[0].account);
  assert.equal(revised.updatedBy, 'supervisor');
  assert.equal(revised.createdBy, context.actorId);
  assert.equal(expense.totalCents, 124500);
  assert.throws(() => buildExpense(archive, { ...correction, lines: [...correction.lines, input.lines[0]] }, actor),
    withCode('failed-precondition'));
  assert.throws(() => buildExpense(archive, { ...correction, lines: [expense.lines[0], expense.lines[0]] }, actor),
    withCode('invalid-argument'));
  assert.throws(() => buildExpense(archive, { ...correction, reason: '  ' }, actor), withCode('invalid-argument'));
  assert.throws(() => buildExpense(archive, correction, { ...actor, id: 'wrong' }), withCode('failed-precondition'));
});

test('reclassifying a line snapshots the new account and updates the accounting totals', () => {
  const expense = buildExpense(initial, input, context);
  const revised = buildExpense(initial, {
    ...input, expectedVersion: 1, reason: 'El repuesto ya se consumió', lines: [
      expense.lines[0], { ...expense.lines[1], accountId: 'job-materials' },
    ],
  }, { ...context, previous: expense });
  assert.equal(revised.expenseCents, 124500);
  assert.equal(revised.inventoryCents, 0);
  assert.equal(revised.lines[1].account.type, 'expense');
  assert.equal(expense.lines[1].account.type, 'inventory_asset');
});

test('void requires a reason and the current version and preserves original amounts and identifiers', () => {
  const expense = buildExpense(initial, input, context);
  const reason = 'Comprobante anulado por el proveedor';
  const correction = { ...context, actorId: 'supervisor' };
  assert.throws(() => voidExpense(expense, { reason, expectedVersion: 0 }, correction), withCode('aborted'));
  assert.throws(() => voidExpense(expense, { reason: '', expectedVersion: 1 }, correction), withCode('invalid-argument'));
  const cancelled = voidExpense(expense, { reason, expectedVersion: 1 }, correction);
  assert.equal(cancelled.status, 'void');
  assert.equal(cancelled.version, 2);
  assert.equal(cancelled.totalCents, expense.totalCents);
  assert.equal(cancelled.createdBy, context.actorId);
  assert.equal(cancelled.updatedBy, 'supervisor');
  assert.deepEqual(cancelled.lines, expense.lines);
  assert.throws(() => voidExpense(cancelled, { reason, expectedVersion: 2 }, correction), withCode('failed-precondition'));
  assert.throws(() => buildExpense(initial, { ...input, reason, expectedVersion: 2 }, { ...context, previous: cancelled }),
    withCode('failed-precondition'));
});

test('reject invalid currency, dates, money, evidence and attempts to book to Income', () => {
  const bad = [
    { currency: 'USD' }, { date: '2025-02-29' }, { date: '2026-2-28' }, { supplier: null }, { reference: '' },
    { lines: [] }, { lines: Array(101).fill(input.lines[0]) },
    ...[0, -100, 0.25, Number.MAX_SAFE_INTEGER + 1, '12500'].map(amountCents => ({
      lines: [{ ...input.lines[0], amountCents }],
    })),
    { lines: [{ ...input.lines[0], amountCents: Number.MAX_SAFE_INTEGER }, input.lines[1]] },
    { expectedVersion: '0' },
  ];
  for (const badData of bad) assert.throws(() => buildExpense(initial, { ...input, ...badData }, context), withCode('invalid-argument'));
  assert.throws(() => buildExpense(initial, { ...input, lines: [{ ...input.lines[0], accountId: 'labor-checkup' }] }, context),
    withCode('failed-precondition'));
  assert.ok(buildExpense(initial, { ...input, date: '2028-02-29' }, context));
});

test('normalized supplier and receipt identify duplicate submissions without exposing supplier names in claim IDs', () => {
  assert.equal(expenseReferenceKey('  ACME  Aruba ', 'BL-0001'), expenseReferenceKey('Acme Aruba', ' bl-0001 '));
  assert.notEqual(expenseReferenceKey('Acme', 'BC'), expenseReferenceKey('Acme B', 'C'));
});

test('an expense amendment or void cannot erase a physical purchase receipt or leave it orphaned', () => {
  const bill = buildExpense(initial, input, context);
  const received = { ...bill, version: 2, stockReceipts: [{ id: 'rec-1', lineId: bill.lines[1].lineId }] };
  const correction = { ...input, expectedVersion: 2, reason: 'Cambió la referencia' };
  assert.throws(() => buildExpense(initial, correction, { ...context, previous: received }), withCode('failed-precondition'));
  assert.throws(() => voidExpense(received, correction, context), withCode('failed-precondition'));
  assert.deepEqual(received.stockReceipts, [{ id: 'rec-1', lineId: bill.lines[1].lineId }]);
});
