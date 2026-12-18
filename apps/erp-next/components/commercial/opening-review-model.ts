export type Scope = 'invoices' | 'stock';
export type Position = {
  kind: 'factura' | 'producto' | 'insumo';
  id: string;
  owner: string;
  unit: string;
  amount: number;
};
export type OpeningPage = {
  rows: Position[];
  warnings: string[];
  asOf: string;
  scope: Scope;
  nextCursor: string | null;
};

export const header = 'tipo,id,cliente_ubicacion,unidad,saldo';
const validKey = (value: string) => typeof value === 'string' && !!value && value.length <= 180 &&
  value !== '.' && value !== '..' && !/[\/\\\u0000-\u001f\u007f]/.test(value);
const identity = (r: Position) => JSON.stringify(r.kind === 'factura' ? [r.kind, r.id] : [r.kind, r.id, r.owner]);
function verify(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error(reason);
}

function index(scope: Scope, rows: Position[], origin: string) {
  const records = new Map<string, Position>();
  for (const [i, row] of rows.entries()) {
    const point = origin + ' · row ' + (i + 2);
    verify(row && validKey(row.id) && validKey(row.owner) && typeof row.unit === 'string' && row.unit.trim() &&
      row.unit.length <= 80 && !/[\u0000-\u001f\u007f]/.test(row.unit) && Number.isSafeInteger(row.amount) &&
      (scope === 'invoices' ? row.kind === 'factura' && row.unit === 'AWG' && row.amount !== 0 :
        ['producto', 'insumo'].includes(row.kind) && row.amount > 0), point + '. Check the type, ID, unit and balance.');
    const key = identity(row);
    verify(!records.has(key), point + '. Duplicate invoice or duplicate item at this location.');
    records.set(key, row);
  }
  return records;
}

// The CSV is local. Decode decimal text directly to cents or thousandths.
export function parseOpening(text: string, scope: Scope, fields: (line: string, sep: string) => string[]) {
  verify(text.length <= 4_000_000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/.test(text),
    'Choose a UTF-8 CSV file up to 4 MB.');
  const lines = text.replace(/^\ufeff/, '').trimEnd().split(/\r\n?|\n/);
  const sep = lines[0].includes(';') ? ';' : ',';
  verify(lines.length <= 25001, 'Each file can contain up to 25,000 rows.');
  const headings = fields(lines[0], sep);
  verify(headings.length === 5 && headings.map(v => v.toLowerCase()).join(',') === header,
    'Download the template to check the columns and their order.');
  const precision = scope === 'invoices' ? 2 : 3;
  const rows = lines.slice(1).map((line, i): Position => {
    const values = fields(line, sep);
    const [kind, id, owner, unit, value] = values;
    const parsed = /^(-?)(\d{1,14})(?:[.,](\d{1,3}))?$/.exec(value || '');
    verify(values.length === 5 && parsed && (parsed[3] || '').length <= precision,
      'Row ' + (i + 2) + '. Check the columns and decimal values. Omit thousands separators.');
    const amount = Number(BigInt(parsed[1] + parsed[2] + (parsed[3] || '').padEnd(precision, '0')));
    return { kind:kind.toLowerCase() as Position['kind'], id, owner, unit, amount };
  });
  index(scope, rows, 'File');
  return rows;
}

export function compareOpening(scope: Scope, erp: Position[], file: Position[]) {
  const actual = index(scope, erp, 'ERP'), expected = index(scope, file, 'File');
  const keys = new Set([...actual.keys(), ...expected.keys()]);
  const rows = Array.from(keys, key => {
    const a = actual.get(key), b = expected.get(key);
    const status = !a ? 'Solo en archivo' : !b ? 'Solo en ERP' :
      a.owner !== b.owner ? 'Cliente distinto' : a.unit !== b.unit ? 'Unidad distinta' :
      a.amount !== b.amount ? 'Saldo distinto' : 'Coincide';
    const diff = a && b && a.unit === b.unit && a.owner === b.owner ? a.amount - b.amount : null;
    verify(diff === null || Number.isSafeInteger(diff), 'A difference exceeds the precision limit.');
    return { key, erp:a, file:b, ref:a || b!, status, diff };
  });
  rows.sort((a,b) => Number(a.status === 'Coincide') - Number(b.status === 'Coincide'));
  const totals = (positions: Position[]) => {
    let due = 0, credit = 0;
    for (const row of positions) if (row.kind === 'factura') {
      if (row.amount > 0) due += row.amount;
      else credit -= row.amount;
    }
    verify(Number.isSafeInteger(due) && Number.isSafeInteger(credit), 'A total exceeds the precision limit.');
    return { due, credit };
  };
  return { rows, differences:rows.filter(row => row.status !== 'Coincide').length,
    actual:totals(erp), expected:totals(file) };
}

export function openingValue(kind: Position['kind'], amount: number | null | undefined) {
  if (amount == null) return '';
  const precision = kind === 'factura' ? 2 : 3;
  const digits = String(Math.abs(amount)).padStart(precision + 1, '0');
  return (amount < 0 ? '-' : '') + digits.slice(0, -precision) + '.' + digits.slice(-precision);
}

function safe(value = '') {
  const text = /^[\s\uFEFF]*[=+@-]/.test(value) ? "'" + value : value;
  return '"' + text.replace(/"/g, '""') + '"';
}
export function openingCsv(report: ReturnType<typeof compareOpening>, asOf: string, warnings: string[]) {
  const rows = report.rows.map(({ref, erp, file, diff, status}) => [
    safe(asOf), safe(ref.kind), safe(ref.id), safe(erp?.owner), safe(file?.owner), safe(erp?.unit), safe(file?.unit),
    openingValue(ref.kind, erp?.amount), openingValue(ref.kind, file?.amount), openingValue(ref.kind, diff), safe(status),
  ].join(','));
  for (const warning of warnings) rows.push([safe(asOf), safe('Aviso'), ...Array(8).fill(''), safe(warning)].join(','));
  return '\ufeffCorte UTC,Tipo,ID,Cliente o lugar ERP,Cliente o lugar archivo,Unidad ERP,Unidad archivo,ERP,Archivo,ERP menos archivo,Estado\r\n' + rows.join('\r\n');
}
