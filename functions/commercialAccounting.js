'use strict';

const { createHash } = require('node:crypto');

// The accountant's export uses these operational classifications, independently of any provider.
const ACCOUNT_TYPES = new Set(['income', 'expense', 'inventory_asset']);
const MAX_ACCOUNTS = 600;
const MAX_DEPTH = 8;
const MAX_LINES = 100;

const startingChart = [
  ['income', '4000', 'Ingresos'],
  ['labor', '4100', 'Servicios y mano de obra', 'income'],
  ['labor-split', '4110', 'Servicio de split units', 'labor'],
  ['labor-commercial', '4120', 'Servicio light commercial', 'labor'],
  ['labor-repair', '4130', 'Reparaciones', 'labor'],
  ['labor-checkup', '4140', 'Diagnósticos y check-ups', 'labor'],
  ['labor-coating', '4150', 'Tratamientos anticorrosivos', 'labor'],
  ['labor-installation', '4160', 'Instalaciones', 'labor'],
  ['equipment-sales', '4200', 'Venta de equipos', 'income'],
  ['residential', '4210', 'Unidades residenciales', 'equipment-sales'],
  ['residential-split', '4211', 'Split units', 'residential'],
  ['residential-other', '4219', 'Otras unidades residenciales', 'residential'],
  ['commercial', '4220', 'Unidades comerciales', 'equipment-sales'],
  ['commercial-cassette', '4221', 'Cassettes', 'commercial'],
  ['commercial-floor-ceiling', '4222', 'Floor ceilings', 'commercial'],
  ['commercial-air-handler', '4223', 'Air handlers', 'commercial'],
  ['commercial-package', '4224', 'Package units', 'commercial'],
  ['commercial-vrf', '4225', 'Sistemas VRF', 'commercial'],
  ['parts-sales', '4300', 'Venta de materiales y repuestos', 'income'],
  ['expenses', '5000', 'Gastos', null, 'expense'],
  ['materials-used', '5100', 'Insumos y materiales consumidos', 'expenses', 'expense'],
  ['job-materials', '5110', 'Materiales consumidos en trabajos', 'materials-used', 'expense'],
  ['internal-supplies', '5120', 'Insumos de uso interno', 'materials-used', 'expense'],
  ['operations', '5200', 'Gastos de operación', 'expenses', 'expense'],
  ['fuel', '5210', 'Gasolina', 'operations', 'expense'],
  ['vehicle-maintenance', '5220', 'Mantenimiento de vehículos', 'operations', 'expense'],
  ['office', '5230', 'Gastos de oficina', 'operations', 'expense'],
  ['other-operations', '5290', 'Otros gastos de operación', 'operations', 'expense'],
  ['inventory', '1300', 'Compras para inventario', null, 'inventory_asset'],
  ['inventory-equipment', '1310', 'Equipos para venta', 'inventory', 'inventory_asset'],
  ['inventory-materials', '1320', 'Materiales para inventario', 'inventory', 'inventory_asset'],
  ['inventory-parts', '1330', 'Repuestos para inventario', 'inventory', 'inventory_asset'],
];

function defaultAccounts() {
  return startingChart.map(([id, code, name, parentId = null, type = 'income']) => ({
    id, code, name, parentId, type, active: true, version: 1,
  }));
}

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function validText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    fail('invalid-argument', label + ' debe tener entre 1 y ' + max + ' caracteres válidos.');
  }
  return value.trim();
}

function identifier(value, label) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/u.test(value)) {
    fail('invalid-argument', label + ' no es válido.');
  }
  return value;
}

function validateVersion(expected, current) {
  if (!Number.isSafeInteger(expected) || expected < 0) {
    fail('invalid-argument', 'Indica la versión que se está modificando.');
  }
  if (expected !== current) fail('aborted', 'El registro cambió. Actualiza la vista antes de continuar.');
}

function normalizeAccount(values, version) {
  const id = identifier(values.id, 'El identificador de la cuenta');
  const code = validText(values.code, 'El código de la cuenta', 32).toUpperCase();
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._/-]*$/u.test(code)) fail('invalid-argument', 'El código de la cuenta no es válido.');
  const name = validText(values.name, 'El nombre de la cuenta', 100);
  if (!ACCOUNT_TYPES.has(values.type)) fail('invalid-argument', 'El tipo de cuenta no es válido.');
  if (typeof values.active !== 'boolean') fail('invalid-argument', 'La cuenta debe indicar si está activa.');
  const parentId = values.parentId == null ? null : identifier(values.parentId, 'La cuenta superior');
  return { id, code, name, type: values.type, parentId, active: values.active, version };
}

function indexChart(accounts) {
  if (!Array.isArray(accounts) || accounts.length > MAX_ACCOUNTS) {
    fail('failed-precondition', 'El plan de cuentas no es válido o supera su capacidad.');
  }
  const byId = new Map();
  const codes = new Set();
  const names = new Set();
  const activeParents = new Set();
  for (const row of accounts) {
    if (!row || !Number.isSafeInteger(row.version) || row.version < 1) {
      fail('failed-precondition', 'Hay una cuenta sin versión válida.');
    }
    const account = normalizeAccount(row, row.version);
    const scopeName = JSON.stringify([account.type, account.parentId, account.name.normalize('NFKC').toLowerCase()]);
    if (byId.has(account.id) || codes.has(account.code) || names.has(scopeName)) {
      fail('already-exists', 'Ya existe el identificador, el código o el nombre bajo esa cuenta superior.');
    }
    byId.set(account.id, account);
    codes.add(account.code);
    names.add(scopeName);
    if (account.active && account.parentId) activeParents.add(account.parentId);
  }
  for (const account of byId.values()) {
    let ancestor = account;
    const seen = new Set([account.id]);
    while (ancestor.parentId) {
      const parent = byId.get(ancestor.parentId);
      if (!parent || parent.type !== account.type || (ancestor.active && !parent.active)) {
        fail('failed-precondition', 'La cuenta superior debe existir, ser del mismo tipo y estar activa si tiene hijos activos.');
      }
      if (seen.has(parent.id) || seen.size >= MAX_DEPTH) {
        fail('failed-precondition', 'La jerarquía contiene un ciclo o supera los ocho niveles.');
      }
      seen.add(parent.id);
      ancestor = parent;
    }
  }
  return { byId, activeParents };
}

function updateAccounts(accounts, input) {
  if (!input || typeof input !== 'object') fail('invalid-argument', 'Indica los datos de la cuenta.');
  const { byId } = indexChart(accounts);
  const id = identifier(input.id, 'El identificador de la cuenta');
  const current = byId.get(id);
  const currentVersion = current?.version || 0;
  validateVersion(input.expectedVersion, currentVersion);
  if (!current && accounts.length === MAX_ACCOUNTS) fail('resource-exhausted', 'Se alcanzó el máximo de cuentas.');
  const values = { active: true, parentId: null, ...current, ...input };
  const account = normalizeAccount(values, currentVersion + 1);
  if (current && current.type !== account.type) {
    fail('failed-precondition', 'Para otra clase de movimiento, crea una cuenta del tipo correspondiente.');
  }
  const next = current ? accounts.map(row => row.id === id ? account : row) : [...accounts, account];
  indexChart(next);
  return next;
}

function accountSnapshot({ byId, activeParents }, accountId, expectedType) {
  const account = byId.get(identifier(accountId, 'La cuenta de la línea'));
  if (!account || !account.active || activeParents.has(account.id)) {
    fail('failed-precondition', 'Selecciona una cuenta de último nivel activa.');
  }
  if (expectedType && account.type !== expectedType) fail('failed-precondition', 'El tipo de cuenta no corresponde a esta línea.');
  const path = [];
  for (let node = account; node; node = byId.get(node.parentId)) {
    path.unshift({ id: node.id, code: node.code, name: node.name });
  }
  const { id, code, name, type, parentId, version } = account;
  return { id, code, name, type, parentId, version, path };
}

function snapshotAccount(accounts, accountId, expectedType) {
  return accountSnapshot(indexChart(accounts), accountId, expectedType);
}

function localDate(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/u.test(value)) {
    fail('invalid-argument', 'Selecciona una fecha local válida.');
  }
  const date = new Date(value + 'T00:00:00.000Z');
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== value) {
    fail('invalid-argument', 'Selecciona una fecha local válida.');
  }
  return value;
}

function auditMetadata(context) {
  const actorId = validText(context.actorId, 'El identificador del operador', 128);
  const time = context.at instanceof Date ? context.at : new Date(context.at);
  if ((typeof context.at !== 'string' && !(context.at instanceof Date)) || !Number.isFinite(time.valueOf())) {
    fail('failed-precondition', 'Falta la fecha de registro del servidor.');
  }
  return { actorId, at: time.toISOString() };
}

function expenseReferenceKey(supplier, reference) {
  const folded = [validText(supplier, 'El proveedor', 160), validText(reference, 'La referencia', 160)]
    .map(part => part.normalize('NFKC').replace(/\s+/gu, ' ').toLowerCase());
  return createHash('sha256').update(JSON.stringify(folded)).digest('hex');
}

function requireUnreceivedExpense(previous) {
  if (previous?.stockReceipts != null && (!Array.isArray(previous.stockReceipts) || previous.stockReceipts.length)) {
    fail('failed-precondition', 'Esta compra tiene una recepción de inventario. Concilia o revierte el movimiento físico antes de corregir o anular el comprobante.');
  }
}

function buildExpense(accounts, input, context) {
  const { previous = null } = context;
  const id = identifier(context.id, 'El identificador del gasto');
  if (previous && previous.id !== id) fail('failed-precondition', 'El gasto que se intenta modificar no coincide.');
  validateVersion(input.expectedVersion, previous?.version || 0);
  if (previous && previous.status !== 'active') fail('failed-precondition', 'El gasto anulado ya está cerrado.');
  requireUnreceivedExpense(previous);
  const reason = previous ? validText(input.reason, 'El motivo de corrección', 500) : '';
  const { actorId, at } = auditMetadata(context);
  if (input.currency !== 'AWG') fail('invalid-argument', 'Registra el importe en florines de Aruba (AWG).');
  const date = localDate(input.date);
  const supplier = validText(input.supplier, 'El proveedor', 160);
  const reference = validText(input.reference, 'La referencia del comprobante', 160);
  if (!Array.isArray(input.lines) || !input.lines.length || input.lines.length > MAX_LINES) {
    fail('invalid-argument', 'El gasto debe contener de 1 a 100 líneas.');
  }
  const chart = indexChart(accounts);
  const version = (previous?.version || 0) + 1;
  const priorLines = new Map((previous?.lines || []).map(line => [line.lineId, line]));
  const retainedIds = new Set();
  let expenseCents = 0;
  let inventoryCents = 0;
  const lines = input.lines.map((line, index) => {
    if (!line || !Number.isSafeInteger(line.amountCents) || line.amountCents <= 0) {
      fail('invalid-argument', 'Usa un importe positivo en centavos para cada línea.');
    }
    const description = validText(line.description, 'La descripción', 300);
    let prior = null;
    if (line.lineId != null) {
      const priorId = identifier(line.lineId, 'El identificador de la línea');
      prior = priorLines.get(priorId);
      if (!prior || retainedIds.has(priorId)) fail('invalid-argument', 'La línea anterior no existe o está repetida.');
      retainedIds.add(priorId);
    }
    const lineId = prior ? prior.lineId : 'line-' + version + '-' + (index + 1);
    // A corrected historical line keeps its original classification unless the operator
    // explicitly selects a different account. Brand-new lines use today's active chart.
    const account = prior && prior.accountId === line.accountId ? prior.account : accountSnapshot(chart, line.accountId);
    if (account.type === 'expense') expenseCents += line.amountCents;
    else if (account.type === 'inventory_asset') inventoryCents += line.amountCents;
    else fail('failed-precondition', 'Elige una cuenta de gasto o de compra para inventario.');
    return { lineId, accountId: account.id, account, description, amountCents: line.amountCents };
  });
  const totalCents = expenseCents + inventoryCents;
  if (!Number.isSafeInteger(totalCents)) fail('invalid-argument', 'El importe total excede la precisión permitida.');
  return {
    id, date, supplier, reference, currency: 'AWG', lines, totalCents, expenseCents, inventoryCents,
    status: 'active', version, reason,
    createdAt: previous?.createdAt || at, createdBy: previous?.createdBy || actorId,
    updatedAt: at, updatedBy: actorId,
  };
}

function voidExpense(previous, input, context) {
  if (!previous) fail('not-found', 'El gasto no existe.');
  validateVersion(input.expectedVersion, previous.version);
  if (previous.status !== 'active') fail('failed-precondition', 'El gasto ya está anulado.');
  requireUnreceivedExpense(previous);
  const { actorId, at } = auditMetadata(context);
  const reason = validText(input.reason, 'El motivo de anulación', 500);
  return { ...previous, status: 'void', version: previous.version + 1, reason, updatedAt: at, updatedBy: actorId };
}

module.exports = { defaultAccounts, updateAccounts, snapshotAccount, buildExpense, voidExpense, expenseReferenceKey };
