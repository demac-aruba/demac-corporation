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
    const point = origin + ' · fila ' + (i + 2);
    verify(row && validKey(row.id) && validKey(row.owner) && typeof row.unit === 'string' && row.unit.trim() &&
      row.unit.length <= 80 && !/[\u0000-\u001f\u007f]/.test(row.unit) && Number.isSafeInteger(row.amount) &&
      (scope === 'invoices' ? row.kind === 'factura' && row.unit === 'AWG' && row.amount !== 0 :
        ['producto', 'insumo'].includes(row.kind) && row.amount > 0), point + '. Revisa el tipo, ID, unidad y saldo.');
    const key = identity(row);
    verify(!records.has(key), point + '. Hay una factura o un artículo por ubicación duplicado.');
    records.set(key, row);
  }
  return records;
}

// The CSV is local. Decode decimal text directly to cents or thousandths.
export function parseOpening(text: string, scope: Scope, fields: (line: string, sep: string) => string[]) {
  verify(text.length <= 4_000_000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/.test(text),
    'Selecciona un archivo CSV en UTF-8 de hasta 4 MB.');
  const lines = text.replace(/^\ufeff/, '').trimEnd().split(/\r\n?|\n/);
  const sep = lines[0].includes(';') ? ';' : ',';
  verify(lines.length <= 25001, 'Se admiten hasta 25.000 filas por archivo.');
  const headings = fields(lines[0], sep);
  verify(headings.length === 5 && headings.map(v => v.toLowerCase()).join(',') === header,
    'Descarga la plantilla para revisar las columnas y su orden.');
  const precision = scope === 'invoices' ? 2 : 3;
  const rows = lines.slice(1).map((line, i): Position => {
    const values = fields(line, sep);
    const [kind, id, owner, unit, value] = values;
    const parsed = /^(-?)(\d{1,14})(?:[.,](\d{1,3}))?$/.exec(value || '');
    verify(values.length === 5 && parsed && (parsed[3] || '').length <= precision,
      'Fila ' + (i + 2) + '. Verifica las columnas y los decimales sin separadores de miles.');
    const amount = Number(BigInt(parsed[1] + parsed[2] + (parsed[3] || '').padEnd(precision, '0')));
    return { kind:kind.toLowerCase() as Position['kind'], id, owner, unit, amount };
  });
  index(scope, rows, 'Archivo');
  return rows;
}

export function compareOpening(scope: Scope, erp: Position[], file: Position[]) {
  const actual = index(scope, erp, 'ERP'), expected = index(scope, file, 'Archivo');
  const keys = new Set([...actual.keys(), ...expected.keys()]);
  const rows = Array.from(keys, key => {
    const a = actual.get(key), b = expected.get(key);
    const status = !a ? 'Solo en archivo' : !b ? 'Solo en ERP' :
      a.owner !== b.owner ? 'Cliente distinto' : a.unit !== b.unit ? 'Unidad distinta' :
      a.amount !== b.amount ? 'Saldo distinto' : 'Coincide';
    const diff = a && b && a.unit === b.unit && a.owner === b.owner ? a.amount - b.amount : null;
    verify(diff === null || Number.isSafeInteger(diff), 'Una diferencia supera el límite de precisión.');
    return { key, erp:a, file:b, ref:a || b!, status, diff };
  });
  rows.sort((a,b) => Number(a.status === 'Coincide') - Number(b.status === 'Coincide'));
  const totals = (positions: Position[]) => {
    let due = 0, credit = 0;
    for (const row of positions) if (row.kind === 'factura') {
      if (row.amount > 0) due += row.amount;
      else credit -= row.amount;
    }
    verify(Number.isSafeInteger(due) && Number.isSafeInteger(credit), 'Un total supera el límite de precisión.');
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
