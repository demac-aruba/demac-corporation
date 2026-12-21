import { commercialRequest } from '@/lib/commercial-workspace';
import { reportGroups, type ReportRow } from './accounting-model';

type ReportPage = { schemaVersion: number; rows: ReportRow[]; nextCursor: string | null; asOf: string };

// All surfaces must use a single complete snapshot before showing amounts.
export async function loadAccountingReport(from: string, to: string, uid: string, current: () => boolean) {
  let cursor: string | null = null;
  let asOf = '';
  const rows: ReportRow[] = [];
  const cursors = new Set<string>();
  do {
    const page: ReportPage = await commercialRequest<ReportPage>('get_report', {
      from,
      to,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    }, undefined, uid);
    if (!current()) return null;
    if (page.schemaVersion !== 2)
      throw new Error('This report version does not include all inventory movements.');
    if (!Array.isArray(page.rows) || !page.asOf || !Number.isFinite(Date.parse(page.asOf)) || (asOf && asOf !== page.asOf))
      throw new Error('The cutoff changed. Generate the report again.');
    asOf = page.asOf;
    rows.push(...page.rows);
    cursor = page.nextCursor;
    if (cursor !== null && (typeof cursor !== 'string' || !cursor || cursors.has(cursor)))
      throw new Error('Could not load the entire reporting period.');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return { from, to, asOf, rows, summary: reportGroups(rows) };
}
