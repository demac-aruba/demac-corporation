export type Period = { from: string; to: string };
export type BankLine = { id: string; date: string; amountCents: number; reference: string };
export type Candidate = BankLine & {
  kind: 'receipt' | 'refund' | 'transfer' | 'expense';
  group?: { id: string; index: number; totalCents: number; size: number };
  number: string;
  method: string;
};
export type BankPage = { entries: Candidate[]; asOf: string; nextCursor: string | null };
export function verifyBankPage(page: BankPage, asOf: string, seen: Set<string>) {
  const cursor = page.nextCursor;
  check(Array.isArray(page.entries) && typeof page.asOf === 'string' && Number.isFinite(Date.parse(page.asOf)) &&
    (!asOf || page.asOf === asOf) &&
    (cursor === null || (typeof cursor === 'string' && cursor.trim() && !seen.has(cursor))),
    'Unable to get consistent data for this period. Run the query again.');
}

// Group only linked allocations. Equal reference strings on unrelated
// deposits must never merge or make a partial payment look settled.
export function combineCustomerPayments(entries: Candidate[]) {
  const rows: Candidate[] = [], groups = new Map<string, Candidate[]>();
  for (const item of entries) {
    if (!item.group) { rows.push(item); continue; }
    const members = groups.get(item.group.id) || [];
    members.push(item);
    groups.set(item.group.id, members);
  }
  for (const [id, members] of groups) {
    members.sort((a, b) => a.group!.index - b.group!.index);
    const { group, ...first } = members[0];
    check(group && /^[a-f0-9]{64}$/.test(id) && group.size >= 2 && group.size <= 20 &&
      members.length === group.size && new Set(members.map(row => row.id)).size === group.size &&
      members.every((row, i) => row.group?.index === i && row.group.totalCents === group.totalCents &&
        row.group.size === group.size && row.date === first.date && row.kind === 'receipt' &&
        row.method === first.method && row.reference === first.reference &&
        row.amountCents > 0 && Number.isSafeInteger(row.amountCents)) &&
      exact(members.reduce((sum, row) => sum + row.amountCents, 0)) === group.totalCents,
      'The customer payment is incomplete. Review its receipts before matching this statement.');
    rows.push({ ...first, id: 'payment-group/' + id, amountCents: group.totalCents,
      number: members.map(row => row.number).join(' · ') });
  }
  return rows;
}

export type Statement = Period & {
  bank: BankLine[];
  erp: Candidate[];
  bankOpening: number;
  booksOpening: number;
  bankClosing: number;
  asOf: string;
  operator: string;
  source: string;
};
export type Pair = { ids: string[]; reason: string };
export type Decisions = { links: Map<string, Pair>; excluded: Map<string, string> };

export const label = {
  receipt: 'Cobro',
  refund: 'Reembolso',
  transfer: 'Reposición',
  expense: 'Comprobante de proveedor',
};

function check(ok: unknown, text: string): asserts ok {
  if (!ok) throw new Error(text);
}

function exact(cents: number) {
  check(Number.isSafeInteger(cents), 'Amount out of range.');
  return cents;
}

export function signedCents(value: string) {
  const match = /^([+-]?)(\d{1,14})(?:[.,](\d{1,2}))?$/.exec(value.trim());
  check(match, 'Enter amounts with up to two decimal places and no thousands separators.');
  const units = BigInt(match[2]) * 100n + BigInt((match[3] || '').padEnd(2, '0'));
  return exact(Number(match[1] === '-' ? -units : units));
}

export function csvFields(line: string, sep: string) {
  const fields: string[] = [];
  let field = '', quoted = false, closed = false;
  const invalid = 'The CSV contains invalid quotation marks.';
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quoted) {
      if (char !== '"') field += char;
      else if (line[i + 1] === '"') { field += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (char === sep) {
      fields.push(field.trim());
      field = '';
      closed = false;
    } else if (char === '"') {
      check(!field && !closed, invalid);
      quoted = true;
    } else {
      check(!closed || char === ' ', invalid);
      field += char;
    }
  }
  check(!quoted, invalid);
  fields.push(field.trim());
  return fields;
}

const headerNames = new Map([
  ['date','date'], ['fecha','date'], ['amount','amount'], ['importe','amount'], ['monto','amount'],
  ['reference','reference'], ['referencia','reference'], ['currency','currency'], ['moneda','currency'],
  ['debit','debit'], ['debito','debit'], ['credit','credit'], ['credito','credit'],
]);

export function importStatement(text: string, period: Period): BankLine[] {
  check(text.length <= 2_000_000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/.test(text),
    'Check the file size and make sure the statement uses UTF-8 encoding.');
  const lines = text.replace(/^\ufeff/, '').trimEnd().split(/\r\n?|\n/);
  check(lines.length <= 5001, 'Split the statement into periods of up to 5,000 transactions each.');
  const separator = lines[0].includes(';') ? ';' : ',';
  const columns = csvFields(lines[0], separator).map(v =>
    headerNames.get(v.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')));
  const has = (key: string) => columns.includes(key);
  const split = has('debit') && has('credit');
  check(columns.every(Boolean) && new Set(columns).size === columns.length && has('date') && has('reference') &&
    (split ? !has('amount') : has('amount') && !has('debit') && !has('credit')),
    'Use Date,Reference,Amount or Date,Reference,Debit,Credit. Currency is optional.');
  return lines.slice(1).map((line, i) => {
    const error = 'Check row ' + (i + 2) + ' of the statement.';
    const fields = csvFields(line, separator);
    check(fields.length === columns.length, error);
    const at = (key: string) => fields[columns.indexOf(key)];
    const date = at('date'), reference = at('reference');
    check(/^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) &&
      new Date(date).toISOString().slice(0,10) === date && date >= period.from && date <= period.to,
      error + ' Enter a date within the selected period in YYYY-MM-DD format.');
    check(!has('currency') || at('currency').toUpperCase() === 'AWG', error + ' Only Aruban florins (AWG) are supported.');
    check(reference.length <= 250, error + ' The reference exceeds 250 characters.');
    let amountCents: number;
    if (split) {
      const credit = signedCents(at('credit') || '0'), debit = signedCents(at('debit') || '0');
      check(credit >= 0 && debit >= 0 && (!credit || !debit), error + ' Enter a positive debit or credit.');
      amountCents = credit - debit;
    } else amountCents = signedCents(at('amount'));
    check(amountCents !== 0, error + ' Enter a nonzero amount.');
    return { id: String(i + 2), date, reference, amountCents };
  });
}

function evidence(row: BankLine) {
  return JSON.stringify([row.date, row.amountCents, row.reference.trim().replace(/\s+/g, ' ').toUpperCase()]);
}

function uniqueEvidence<T extends BankLine>(rows: T[]) {
  const index = new Map<string, T | null>();
  for (const row of rows) {
    const key = evidence(row);
    index.set(key, index.has(key) ? null : row);
  }
  return index;
}

// Nothing is paired without an operator's confirmation. Duplicate keys on
// either side, cash and unsettled expenses always need manual evidence.
export function suggestions({bank, erp}: Statement) {
  const uniqueBank = uniqueEvidence(bank), uniqueErp = uniqueEvidence(erp);
  const result = new Map<string, Candidate>();
  for (const [key, row] of uniqueBank) {
    const other = uniqueErp.get(key);
    if (row?.reference.trim() && other && other.kind !== 'expense' &&
        ['transfer', 'pos', 'suave'].includes(other.method)) result.set(row.id, other);
  }
  return result;
}

const sum = (rows: BankLine[]) => rows.reduce((total, row) => exact(total + exact(row.amountCents)), 0);

export function reconciliation(report: Statement, decisions: Decisions) {
  const {links, excluded} = decisions;
  const {bank, erp, bankOpening, booksOpening, bankClosing} = report;
  const candidates = new Map(erp.map(r => [r.id, r])), records = new Map(bank.map(r => [r.id, r]));
  check(candidates.size === erp.length && records.size === bank.length, 'The report contains a duplicate transaction.');
  const matched = new Map<string, string>();
  const proposed = suggestions(report);
  for (const [rowId, pair] of links) {
    const row = records.get(rowId);
    check(row && pair.ids.length && (pair.reason.trim() || (
      pair.ids.length === 1 && proposed.get(rowId)?.id === pair.ids[0]
    )), 'Provide supporting details for the manual match.');
    const group = pair.ids.map(id => {
      const item = candidates.get(id);
      check(item && !matched.has(id) && !excluded.has(id), 'This transaction is already in use or unavailable.');
      check(Math.sign(item.amountCents) === Math.sign(row.amountCents), 'The transaction has the wrong sign.');
      matched.set(id, row.id);
      return item;
    });
    check(sum(group) === row.amountCents, 'The selected entries must add up to the bank amount.');
  }
  for (const [id, reason] of excluded) {
    check(candidates.has(id) && reason.trim(), 'Explain why this transaction does not belong to this account.');
  }
  const pendingBank = bank.filter(row => !links.has(row.id));
  const pendingErp = erp.filter(item => !matched.has(item.id) && !excluded.has(item.id));
  const exactPairs = [...proposed].filter(([id, item]) => !links.has(id) && !matched.has(item.id) && !excluded.has(item.id));
  const bankCalculated = exact(exact(bankOpening) + sum(bank));
  const accounted = exact(exact(booksOpening) + sum(erp.filter(row => matched.has(row.id))));
  const statementGap = exact(exact(bankClosing) - bankCalculated);
  const closingGap = exact(bankClosing - accounted);
  const openingGap = exact(bankOpening - booksOpening);
  const complete = !pendingBank.length && !pendingErp.length && !statementGap && !openingGap && !closingGap;
  return { matched, pendingBank, pendingErp, exactPairs, bankCalculated, accounted, statementGap,
    closingGap, openingGap, complete, pendingBankCents: sum(pendingBank) };
}

function cell(value: string) {
  const safe = /^[\s\u0000-\u001f]*[=+@\-]/.test(value) ? "'" + value : value;
  return '"' + safe.replace(/"/g, '""') + '"';
}

function amount(cents: number) {
  const value = BigInt(Math.abs(exact(cents)));
  return (cents < 0 ? '-' : '') + String(value / 100n) + '.' + String(value % 100n).padStart(2, '0');
}

export function exportReconciliation(report: Statement, decisions: Decisions) {
  const summary = reconciliation(report, decisions);
  const {links, excluded} = decisions;
  const rows = [
    ['Conciliación de cuenta principal · AWG', summary.complete ? 'Cuadra en esta hoja' : 'Pendiente de revisión'],
    ['Desde', report.from], ['Hasta', report.to], ['Corte ERP UTC', report.asOf],
    ['Usuario', report.operator], ['Referencia de apertura', report.source],
    ['Apertura extracto', report.bankOpening], ['Apertura contable', report.booksOpening],
    ['Diferencia inicial', summary.openingGap], ['Cierre extracto', report.bankClosing],
    ['Apertura bancaria más movimientos', summary.bankCalculated], ['Descuadre del CSV', summary.statementGap],
    ['Apertura contable más cruces', summary.accounted], ['Diferencia al cierre', summary.closingGap],
    ['Banco sin cruce', summary.pendingBankCents], ['Registros ERP por revisar', String(summary.pendingErp.length)],
    [],
    ['Origen','Fila CSV','ID ERP','Documento o destino','Fecha','Método','Referencia','Importe AWG','Estado','Motivo'],
    ...report.bank.map(r => ['Banco',r.id,'','',r.date,'',r.reference,r.amountCents,links.has(r.id) ? 'Cruzado' : 'Pendiente','']),
    ...report.erp.map(r => {
      const bankId = summary.matched.get(r.id);
      const pair = bankId && links.get(bankId);
      return [label[r.kind],bankId || '',r.id,r.number,r.date,r.method,r.reference,r.amountCents,
        pair ? pair.reason ? 'Cruce manual' : 'Coincidencia confirmada' : excluded.has(r.id) ? 'Fuera de cuenta' : 'Pendiente',
        pair ? pair.reason : excluded.get(r.id) || ''];
    }),
  ];
  return '\ufeff' + rows.map(row => row.map(v => typeof v === 'number' ? amount(v) : cell(v)).join(',')).join('\r\n');
}
