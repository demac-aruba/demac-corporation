import { firebaseTransportUrl } from './isolated-preview';
import { fetchFirebaseResponse, firebaseResponseError, readFirebaseJson } from './request-error';
import { firebaseClientConfig, isFirebaseClientConfigured } from './client-config';
import { requireFirebaseWebSession } from './session';

export type FirestoreValue = {
  nullValue?: 'NULL_VALUE';
  booleanValue?: boolean;
  integerValue?: string;
  doubleValue?: number;
  timestampValue?: string;
  stringValue?: string;
  arrayValue?: { values?: FirestoreValue[] };
  mapValue?: { fields?: Record<string, FirestoreValue> };
};

type FirestoreDocument = {
  name: string;
  fields?: Record<string, FirestoreValue>;
  createTime?: string;
  updateTime?: string;
};

type FirestoreListResponse = {
  documents?: FirestoreDocument[];
  nextPageToken?: string;
  error?: { message?: string };
};

type FirestoreRunQueryRow = {
  document?: FirestoreDocument;
};

function baseUrl() {
  if (!isFirebaseClientConfigured || !firebaseClientConfig.projectId) {
    throw new Error('Cloud Firestore is not configured for ERP Next in this environment.');
  }
  return `https://firestore.googleapis.com/v1/projects/${firebaseClientConfig.projectId}/databases/(default)/documents`;
}

function documentId(name: string) {
  return decodeURIComponent(name.split('/').pop() ?? '');
}

function decodeDocument<T extends { id: string }>(document: FirestoreDocument) {
  return { ...decodeFirestoreFields(document.fields ?? {}), id: documentId(document.name) } as T;
}

function isDateTimeField(key: string, value: unknown) {
  if (typeof value !== 'string') return false;
  if (!/(At|Until)$/.test(key)) return false;
  return /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value));
}

export function encodeFirestoreValue(value: unknown): FirestoreValue {
  if (value === null) return { nullValue: 'NULL_VALUE' };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  if (typeof value === 'string') return { stringValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.filter((item) => item !== undefined).map(encodeFirestoreValue) } };
  if (typeof value === 'object') return { mapValue: { fields: encodeFirestoreFields(value as Record<string, unknown>) } };
  return { stringValue: String(value) };
}

export function encodeFirestoreFields(input: Record<string, unknown>) {
  const fields: Record<string, FirestoreValue> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    fields[key] = isDateTimeField(key, value)
      ? { timestampValue: String(value) }
      : encodeFirestoreValue(value);
  }
  return fields;
}

export function decodeFirestoreValue(value: FirestoreValue): unknown {
  if ('nullValue' in value) return null;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('timestampValue' in value) return value.timestampValue;
  if ('stringValue' in value) return value.stringValue;
  if ('arrayValue' in value) return (value.arrayValue?.values ?? []).map(decodeFirestoreValue);
  if ('mapValue' in value) return decodeFirestoreFields(value.mapValue?.fields ?? {});
  return undefined;
}

export function decodeFirestoreFields(fields: Record<string, FirestoreValue>) {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) result[key] = decodeFirestoreValue(value);
  return result;
}

async function authenticatedFetch(url: string, init?: RequestInit, expectedUid?: string) {
  const session = await requireFirebaseWebSession();
  if (expectedUid && session.uid !== expectedUid) throw new Error('The sign-in session changed.');
  const response = await fetchFirebaseResponse(firebaseTransportUrl(url), {
    ...init,
    headers: {
      Authorization: `Bearer ${session.idToken}`,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  return response;
}

async function readError(response: Response, fallback: string) {
  const text = await response.text();
  if (!text) return fallback;
  try {
    return JSON.parse(text)?.error?.message ?? fallback;
  } catch {
    return text;
  }
}

export async function getFirestoreDocument<T extends { id: string }>(
  collectionPath: string, id: string, options: { expectedUid?: string; fieldPaths?: string[] } = {},
): Promise<T | null> {
  const query = new URLSearchParams();
  for (const field of options.fieldPaths ?? []) query.append('mask.fieldPaths', field);
  const url = `${baseUrl()}/${collectionPath}/${encodeURIComponent(id)}`;
  const response = await authenticatedFetch(query.size ? url + '?' + query : url, undefined, options.expectedUid);
  if (response.status === 404) return null;
  if (!response.ok) throw await firebaseResponseError(response, 'Unable to load the requested document.');
  const document = await readFirebaseJson<FirestoreDocument>(response);
  return { ...decodeFirestoreFields(document.fields ?? {}), id } as T;
}

/** Application batch bound; Firestore Rules still enforce their own access-call limits. */
export const FIRESTORE_BATCH_GET_LIMIT = 20;

type BatchReadOptions = { fieldPaths?: string[]; signal?: AbortSignal };

async function readDocumentBatch<T extends { id: string }>(
  collectionPath: string, ids: string[], options: BatchReadOptions = {},
) {
  const result: Record<string, T | null> = Object.create(null);
  const unique = [...new Set(ids)];
  if (!unique.length) return { documents: result, readTimeMs: 0 };
  const segments = collectionPath.split('/');
  if (unique.length > FIRESTORE_BATCH_GET_LIMIT || segments.length % 2 !== 1
    || [...segments, ...unique].some((part) => !part || part === '.' || part === '..' || part.includes('/'))) {
    throw new Error('Invalid bounded document read.');
  }
  options.signal?.throwIfAborted();
  const url = baseUrl();
  // Resource names in the JSON body are literal names, not URL-encoded paths.
  const prefix = `${url.slice('https://firestore.googleapis.com/v1/'.length)}/${collectionPath}/`;
  const requested = new Map(unique.map((id) => [`${prefix}${id}`, id]));
  const response = await authenticatedFetch(`${url}:batchGet`, {
    method: 'POST', signal: options.signal,
    body: JSON.stringify({ documents: [...requested.keys()],
      ...(options.fieldPaths?.length ? { mask: { fieldPaths: options.fieldPaths } } : {}) }),
  });
  if (!response.ok) throw new Error(await readError(response, 'Unable to load document batch.'));
  const rows: unknown = await response.json();
  if (!Array.isArray(rows)) throw new Error('Invalid document batch response.');
  let readTimeMs = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object' || (!!row.found === !!row.missing)) throw new Error('Invalid document batch result.');
    const name = row.found?.name ?? row.missing;
    const id = requested.get(name);
    if (id === undefined || Object.hasOwn(result, id)) throw new Error('Unexpected document batch identity.');
    if (typeof row.readTime === 'string') readTimeMs = Date.parse(row.readTime);
    result[id] = row.found ? { ...decodeFirestoreFields(row.found.fields ?? {}), id } as T : null;
  }
  // An omitted response is unknown, never a confirmed missing document.
  return { documents: result, readTimeMs };
}

/** Exact document reads with the current user's token and normal Firestore Rules. */
export async function batchGetFirestoreDocuments<T extends { id: string }>(
  collectionPath: string, ids: string[], options: BatchReadOptions = {},
): Promise<Record<string, T | null>> {
  return (await readDocumentBatch<T>(collectionPath, ids, options)).documents;
}

/** Reads the document's Firestore read time independently of the browser clock. */
export async function getFirestoreDocumentReadTime(collectionPath: string, id: string): Promise<number> {
  const { documents, readTimeMs } = await readDocumentBatch(collectionPath, [id], { fieldPaths: ['id'] });
  if (!documents[id] || !Number.isFinite(readTimeMs) || readTimeMs <= 0) {
    throw new Error('Could not confirm the server time for this document.');
  }
  return readTimeMs;
}

type ListOptions<T> = {
  expectedUid?: string;
  fieldPaths?: string[];
  whereEqual?: { fieldPath: string; value: string };
  onFirstPage?: (documents: T[]) => void;
};

export async function listFirestoreCollection<T extends { id: string }>(
  collectionPath: string, pageSize = 250, options: ListOptions<T> = {},
): Promise<T[]> {
  const { whereEqual, fieldPaths, expectedUid } = options;
  const result: T[] = [];
  if (whereEqual) {
    // Read only records for the selected owner. Page by Firestore's stable document name.
    let after = '';
    do {
      const response = await authenticatedFetch(`${baseUrl()}:runQuery`, {
        method: 'POST',
        body: JSON.stringify({ structuredQuery: {
          from: [{ collectionId: collectionPath }],
          where: { fieldFilter: { field: { fieldPath: whereEqual.fieldPath }, op: 'EQUAL', value: { stringValue: whereEqual.value } } },
          ...(fieldPaths?.length ? { select: { fields: fieldPaths.map(fieldPath => ({ fieldPath })) } } : {}),
          orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }],
          ...(after ? { startAt: { values: [{ referenceValue: after }], before: false } } : {}),
          limit: pageSize,
        } }),
      }, expectedUid);
      if (!response.ok) throw await firebaseResponseError(response, 'Unable to load matching records.');
      const rows = await readFirebaseJson<FirestoreRunQueryRow[]>(response);
      const docs = rows.flatMap(row => row.document ? [row.document] : []);
      for (const doc of docs) result.push(decodeDocument<T>(doc));
      if (docs.length < pageSize) break;
      const next = docs.at(-1)?.name;
      if (!next || next === after) throw new Error('Invalid directory cursor.');
      if (!after) options.onFirstPage?.([...result]);
      after = next;
    } while (after);
    return result;
  }
  let pageToken = '';
  do {
    const query = new URLSearchParams({ pageSize: String(pageSize) });
    for (const field of fieldPaths ?? []) query.append('mask.fieldPaths', field);
    if (pageToken) query.set('pageToken', pageToken);
    const response = await authenticatedFetch(`${baseUrl()}/${collectionPath}?${query.toString()}`, undefined, expectedUid);
    if (!response.ok) throw new Error(await readError(response, `Unable to list ${collectionPath}.`));
    const payload = await response.json() as FirestoreListResponse;
    for (const document of payload.documents ?? []) result.push(decodeDocument<T>(document));
    if (!pageToken && payload.nextPageToken) options.onFirstPage?.([...result]);
    pageToken = payload.nextPageToken ?? '';
  } while (pageToken);
  return result;
}

export async function queryFirestoreCollectionDateRange<T extends { id: string }>(args: {
  collectionId: string;
  fieldPath: string;
  startInclusive: string;
  endInclusive: string;
  limit?: number;
}): Promise<T[]> {
  const limit = Math.max(1, Math.min(5000, Math.round(args.limit ?? 1000)));
  const response = await authenticatedFetch(`${baseUrl()}:runQuery`, {
    method: 'POST',
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: args.collectionId }],
        where: {
          compositeFilter: {
            op: 'AND',
            filters: [
              {
                fieldFilter: {
                  field: { fieldPath: args.fieldPath },
                  op: 'GREATER_THAN_OR_EQUAL',
                  value: { stringValue: args.startInclusive },
                },
              },
              {
                fieldFilter: {
                  field: { fieldPath: args.fieldPath },
                  op: 'LESS_THAN_OR_EQUAL',
                  value: { stringValue: args.endInclusive },
                },
              },
            ],
          },
        },
        orderBy: [{ field: { fieldPath: args.fieldPath }, direction: 'ASCENDING' }],
        limit,
      },
    }),
  });
  if (!response.ok) throw new Error(await readError(response, `Unable to query ${args.collectionId} by ${args.fieldPath}.`));
  const rows = await response.json() as FirestoreRunQueryRow[];
  return rows.flatMap((row) => row.document ? [decodeDocument<T>(row.document)] : []);
}

export async function saveFirestoreDocument<T extends { id: string }>(
  collectionPath: string, document: T, options: { expectedUid?: string; createOnly?: boolean } = {},
): Promise<T> {
  const { id, ...data } = document;
  const precondition = options.createOnly ? '?currentDocument.exists=false' : '';
  const response = await authenticatedFetch(`${baseUrl()}/${collectionPath}/${encodeURIComponent(id)}${precondition}`, {
    method: 'PATCH',
    body: JSON.stringify({ fields: encodeFirestoreFields(data as Record<string, unknown>) }),
  }, options.expectedUid);
  if (!response.ok) throw new Error(await readError(response, `Unable to save ${collectionPath}/${id}.`));
  const payload = await response.json() as FirestoreDocument;
  return { ...decodeFirestoreFields(payload.fields ?? {}), id } as T;
}

export async function updateFirestoreDocument<T extends { id: string }>(collectionPath: string, id: string, changes: Record<string, unknown>): Promise<T> {
  const encoded = encodeFirestoreFields(changes);
  const paths = Object.keys(encoded);
  if (!paths.length) {
    const current = await getFirestoreDocument<T>(collectionPath, id);
    if (!current) throw new Error(`${collectionPath}/${id} does not exist.`);
    return current;
  }
  const query = new URLSearchParams();
  for (const path of paths) query.append('updateMask.fieldPaths', path);
  const response = await authenticatedFetch(`${baseUrl()}/${collectionPath}/${encodeURIComponent(id)}?${query.toString()}`, {
    method: 'PATCH',
    body: JSON.stringify({ fields: encoded }),
  });
  if (!response.ok) throw new Error(await readError(response, `Unable to update ${collectionPath}/${id}.`));
  const payload = await response.json() as FirestoreDocument;
  return { ...decodeFirestoreFields(payload.fields ?? {}), id } as T;
}

export async function getFirebaseUserProfile<T extends { id: string }>(uid: string): Promise<T | null> {
  return getFirestoreDocument<T>('users', uid);
}

/** Read/modify/patch with a server-enforced version check; never replace unrelated fields. */
export async function mutateFirestoreDocument<T extends { id: string }>(
  collectionPath: string,
  id: string,
  changesFor: (current: T | null) => Record<string, unknown> | null,
): Promise<T> {
  const url = `${baseUrl()}/${collectionPath}/${encodeURIComponent(id)}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const read = await authenticatedFetch(url);
    if (!read.ok && read.status !== 404) throw new Error(await readError(read, 'Unable to read the current payroll record.'));
    const raw = read.status === 404 ? null : await read.json() as FirestoreDocument;
    if (raw && !raw.updateTime) throw new Error('The payroll record has no concurrency version. Refresh and retry.');
    const current = raw ? { ...decodeFirestoreFields(raw.fields ?? {}), id } as T : null;
    const changes = changesFor(current);
    if (!changes && current) return current;
    if (!changes || !Object.keys(changes).length) throw new Error('No payroll changes to save.');
    const encoded = encodeFirestoreFields(changes);
    if (!Object.keys(encoded).length) throw new Error('No serializable payroll changes to save.');
    const query = new URLSearchParams();
    for (const key of Object.keys(encoded)) query.append('updateMask.fieldPaths', key);
    query.set(raw ? 'currentDocument.updateTime' : 'currentDocument.exists', raw?.updateTime ?? 'false');
    const written = await authenticatedFetch(`${url}?${query}`, { method: 'PATCH', body: JSON.stringify({ fields: encoded }) });
    if (written.ok) return decodeDocument<T>(await written.json() as FirestoreDocument);
    const failure = await written.json().catch(() => null) as { error?: { status?: string; message?: string } } | null;
    // A fresh read fixes the failed document-version precondition before retrying.
    if (['FAILED_PRECONDITION', 'ABORTED', 'ALREADY_EXISTS'].includes(failure?.error?.status ?? '') && attempt < 2) continue;
    throw new Error(failure?.error?.message ?? 'Unable to save payroll changes. Refresh and retry.');
  }
  throw new Error('Payroll changed concurrently. Refresh and retry.');
}

/** Web-compatible optimistic transaction: one masked write plus version checks
 * for every read, including absent adjacent days. Like the Firebase web SDK,
 * use batchGet/commit rather than IAM-only readWrite beginTransaction.
 * Reads/verify operations never materialize missing days. Rules still apply.
 */
export async function mutateFirestoreDocumentWithReads<T extends { id: string }>(
  collectionPath: string, id: string, readIds: string[],
  changesFor: (current: T | null, records: Record<string, T | null>) => Record<string, unknown> | null,
): Promise<T> {
  const ids = [...new Set([id, ...readIds])];
  if (ids.length > 20 || [collectionPath, ...ids].some((value) => !value || value.includes('/') || value === '.' || value === '..')) throw new Error('Invalid attendance transaction.');
  const url = baseUrl();
  const prefix = url.slice('https://firestore.googleapis.com/v1/'.length);
  const names = new Map(ids.map((key) => [`${prefix}/${collectionPath}/${key}`, key]));
  const read = await authenticatedFetch(`${url}:batchGet`, { method: 'POST', body: JSON.stringify({ documents: [...names.keys()] }) });
  if (!read.ok) {
    const error = await firebaseResponseError(read, 'Unable to read attendance records.');
    error.message = `Attendance could not be checked before saving. ${error.message}`;
    throw error;
  }
  const rows = await readFirebaseJson<Array<{ found?: FirestoreDocument; missing?: string }>>(read);
  if (!Array.isArray(rows)) throw new Error('Invalid attendance read response.');
  const records: Record<string, T | null> = Object.create(null);
  const versions = new Map<string, { updateTime: string } | { exists: false }>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') throw new Error('Invalid attendance read response.');
    const name = row.found?.name ?? row.missing ?? '', key = names.get(name);
    if (!key || Object.hasOwn(records, key) || (!!row.found === !!row.missing)) throw new Error('Invalid attendance read response.');
    if (row.found && (typeof row.found.updateTime !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(row.found.updateTime))) {
      throw new Error('Missing attendance document version. Refresh and retry.');
    }
    records[key] = row.found ? decodeDocument<T>(row.found) : null;
    versions.set(name, row.found ? { updateTime: row.found.updateTime! } : { exists: false });
  }
  if (Object.keys(records).length !== ids.length) throw new Error('Incomplete attendance read. Refresh and retry.');
  const current = records[id], changes = changesFor(current, records);
  if (!changes && current) return current;
  if (!changes) throw new Error('No attendance changes to save.');
  const fields = encodeFirestoreFields(changes);
  if (!Object.keys(fields).length) throw new Error('No serializable attendance changes to save.');
  const target = `${prefix}/${collectionPath}/${id}`;
  const commit = await authenticatedFetch(`${url}:commit`, { method: 'POST', body: JSON.stringify({ writes: [{
    update: { name: target, fields },
    updateMask: { fieldPaths: Object.keys(fields) },
    currentDocument: versions.get(target),
  }, ...[...versions].filter(([name]) => name !== target).map(([name, version]) => ({ verify: name, currentDocument: version }))] }) });
  if (!commit.ok) {
    const error = await firebaseResponseError(commit, 'Unable to save attendance.');
    error.message = ['FAILED_PRECONDITION', 'ABORTED', 'ALREADY_EXISTS'].includes(error.code)
      ? 'Attendance changed while saving. Refresh and review before retrying.'
      : `Attendance could not be saved. ${error.message}`;
    throw error;
  }
  return { ...current, ...decodeFirestoreFields(fields), id } as T;
}
