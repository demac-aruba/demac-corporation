import { UNKNOWN, extractEntries, type Entry, type SourceDocument } from './addon-performance-model';

export type HistoryPage = {
  asOf: string;
  nextCursor: string | null;
  scanned: number;
  documents: (SourceDocument & { operatorName?: string | null })[];
};
export type History = { entries: Entry[]; operators: Map<string, string>; scanned: number; asOf: string };

// Keep different accounts separate, even when a name is missing or shared.
// Neither account IDs nor email addresses are presented as staff names.
function operatorLabels(names: Map<string, string>) {
  const labels = new Map<string, string>();
  const used = new Set<string>();
  for (const [id, name] of [...names].sort(([a], [b]) => a.localeCompare(b))) {
    const label = id === UNKNOWN ? 'Unassigned' : name || 'Former or unnamed operator';
    let unique = label;
    let n = 1;
    while (used.has(unique)) unique = label + ' (' + ++n + ')';
    used.add(unique);
    labels.set(id, unique);
  }
  return new Map([...labels].sort(([, a], [, b]) => a.localeCompare(b)));
}

// The server fixes a read time on the first page. Only a complete snapshot
// may populate the report. Filtering later does not reread the database.
export async function readHistory(
  readPage: (request: { cursor?: string }) => Promise<HistoryPage>,
  active: () => boolean,
  progress: (scanned: number) => void,
): Promise<History | null> {
  let cursor: string | null = null;
  let scanned = 0;
  let asOf = '';
  const seen = new Set<string>();
  const documents = new Set<string>();
  const names = new Map<string, string>();
  const entries: Entry[] = [];
  do {
    if (!active()) return null;
    const page = await readPage(cursor ? { cursor } : {});
    if (!active()) return null;
    if (!Array.isArray(page.documents) || typeof page.asOf !== 'string' || !Number.isFinite(Date.parse(page.asOf)) ||
        (asOf && page.asOf !== asOf) || !Number.isSafeInteger(page.scanned) || page.scanned < page.documents.length ||
        (page.nextCursor !== null && (typeof page.nextCursor !== 'string' || !page.nextCursor || !page.scanned || seen.has(page.nextCursor)))) {
      throw new Error('Incomplete add-on history');
    }
    asOf = page.asOf;
    for (const doc of page.documents) {
      if (!doc.id || !doc.number || !['estimate', 'invoice'].includes(doc.type) || documents.has(doc.id)) {
        throw new Error('Inconsistent document in add-on history');
      }
      documents.add(doc.id);
      const rows = extractEntries(doc);
      if (!rows.length) continue;
      entries.push(...rows);
      const id = rows[0].operator;
      const name = doc.operatorName?.trim();
      if (!names.get(id)) names.set(id, name && name !== id && !name.includes('@') ? name : '');
    }
    scanned += page.scanned;
    progress(scanned);
    cursor = page.nextCursor;
    if (cursor) seen.add(cursor);
  } while (cursor);
  entries.sort((a, b) => b.date.localeCompare(a.date) || b.number.localeCompare(a.number, 'en', { numeric: true }));
  return { asOf, scanned, entries, operators: operatorLabels(names) };
}
