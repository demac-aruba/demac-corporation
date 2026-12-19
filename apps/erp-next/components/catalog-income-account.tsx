'use client';

import { useEffect, useRef, useState } from 'react';
import { commercialRequest, CommercialRequestError } from '@/lib/commercial-workspace';
import { incomeChoices, type IncomeAccount } from './commercial/documents-types';
import type { CatalogItem } from '@/lib/service-catalog';
import styles from './service-catalog-workspace.module.css';

const presets = [
  { id: 'standard_service', name: 'Standard Service' },
  { id: 'deep_cleaning', name: 'Deep Cleaning' },
  { id: 'standard_installation', name: 'Standard Installation' },
];
type Chart = { uid: string; choices: ReturnType<typeof incomeChoices>; invalidateCheck: () => void };
type Mapping = { catalogItemId?: string; presetId?: string; accountId: string; version: number };
type Pending = { requestId: string; accountId: string; expectedVersion: number };
type Target = { chart: Chart; kind: 'catalogItemId' | 'presetId'; id: string };

async function readChart(uid: string) {
  const response = await commercialRequest<{ accounts: IncomeAccount[]; permissions: { canClassify: boolean } }>(
    'list_accounts', {}, undefined, uid,
  );
  if (response.permissions.canClassify !== true) throw Error();
  return incomeChoices(response.accounts);
}

async function readMappings(uid: string, kind: Target['kind'], ids: string[]) {
  const { items } = await commercialRequest<{ items: Mapping[] }>(
    'get_item_accounts', { [kind + 's']: ids }, undefined, uid,
  );
  const rows = new Map(items.map(row => [row[kind], row]));
  if (rows.size !== items.length || items.some(row => !ids.includes(row[kind] ?? ''))) throw Error();
  return rows;
}

// A staff member who can edit descriptions does not automatically control sales accounts.
export function useIncomeChart(uid?: string) {
  const [chart, setChart] = useState<Chart | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    setChart(null);
    setError('');
    if (!uid) return;
    readChart(uid).then(choices => {
      if (current) setChart({
        uid, choices,
        invalidateCheck: () => setChart(previous => previous?.uid === uid ? { ...previous } : previous),
      });
    }).catch(() => {
      if (current) setError('Could not load income accounts. Refresh the catalog to try again.');
    });
    return () => { current = false; };
  }, [uid]);
  return { chart: uid && chart?.uid === uid ? chart : null, error: uid && error };
}

// An account from another item or session must never be carried into a new selection.
export function CatalogIncomeAccount(props: Target) {
  return <AccountEditor key={JSON.stringify([props.chart.uid, props.kind, props.id])} {...props} />;
}

function AccountEditor({ chart, kind, id }: Target) {
  const { uid, choices } = chart;
  const [current, setCurrent] = useState<Mapping | null>(null);
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);
  const submitting = useRef(false);
  const storageKey = 'demac.erp.catalog-income.v1.' + JSON.stringify([uid, kind, id]);
  const label = kind === 'catalogItemId' ? 'Income account' : 'Appointment income account';

  useEffect(() => {
    let active = true;
    readMappings(uid, kind, [id]).then(rows => {
      if (!active) return;
      const saved = rows.get(id);
      if (saved && (!saved.accountId || !Number.isSafeInteger(saved.version) || saved.version < 1)) throw Error();
      const version = saved?.version ?? 0;
      const raw = sessionStorage.getItem(storageKey);
      const request: Pending | null = raw ? JSON.parse(raw) : null;
      if (request && (typeof request.requestId !== 'string' || !request.requestId ||
          typeof request.accountId !== 'string' || !request.accountId ||
          !Number.isSafeInteger(request.expectedVersion) || request.expectedVersion < 0 ||
          request.expectedVersion > version)) throw Error();
      // A newer authoritative revision supersedes any unconfirmed attempt.
      if (request && version > request.expectedVersion) sessionStorage.removeItem(storageKey);
      const retry = request?.expectedVersion === version ? request : null;
      setPending(retry);
      setCurrent(saved ?? { [kind]: id, accountId: '', version: 0 });
      setDraft(retry?.accountId ?? saved?.accountId ?? '');
      setError('');
    }).catch(() => {
      if (active) setError('Could not verify the saved income account. Reload before making changes.');
    });
    return () => { active = false; };
  }, [uid, kind, id, revision, storageKey]);

  function reload(message = '') {
    setCurrent(null);
    setPending(null);
    setError('');
    setNotice(message);
    setRevision(value => value + 1);
  }

  async function save() {
    if (!current || submitting.current || (!pending && !choices.some(choice => choice.id === draft))) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    const request = pending ?? { accountId: draft, expectedVersion: current.version, requestId: crypto.randomUUID() };
    const encoded = JSON.stringify(request);
    chart.invalidateCheck();
    try {
      sessionStorage.setItem(storageKey, encoded);
      const { accountId, expectedVersion, requestId } = request;
      await commercialRequest('save_item_account', { [kind]: id, accountId, expectedVersion }, requestId, uid);
      if (sessionStorage.getItem(storageKey) === encoded) sessionStorage.removeItem(storageKey);
      reload('Income account saved.');
    } catch (cause) {
      if (cause instanceof CommercialRequestError && cause.uncertain) {
        setPending(request);
      } else {
        if (cause instanceof CommercialRequestError && sessionStorage.getItem(storageKey) === encoded)
          sessionStorage.removeItem(storageKey);
        setCurrent(null);
        setPending(null);
        setError(cause instanceof CommercialRequestError && cause.code === 'aborted'
          ? 'Another user updated this account. Reload to see the latest assignment.'
          : 'Could not save the income account. Check your access and reload.');
      }
    } finally {
      chart.invalidateCheck();
      submitting.current = false;
      setBusy(false);
    }
  }

  const saved = choices.find(choice => choice.id === current?.accountId);
  const selected = choices.find(choice => choice.id === draft);
  return (
    <section className={styles.section} aria-label={label + ' settings'}>
      <h3>{label}</h3>
      {error && <p role="alert">{error}</p>}
      {!current && !error && <p role="status">Checking the saved account…</p>}
      {current && <>
        {saved ? <p>Assigned to {saved.label}</p>
          : <p role="status"><strong>{current.accountId ? 'Account unavailable.' : 'Setup required.'}</strong> Assign an active income account before billing.</p>}
        <div className={styles.actions} style={{ marginTop: 8 }}>
          <select aria-label={label} className={styles.select} style={{ minWidth: 0 }}
            value={selected?.id ?? ''} disabled={busy || !!pending}
            onChange={event => { setDraft(event.target.value); setNotice(''); }}>
            <option value="">Select an income account</option>
            {choices.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
          </select>
          {pending ? <div role="alert">Save unconfirmed. Check the current assignment or retry the same request.</div> : null}
          <button type="button" className={styles.button + ' ' + styles.primary}
            disabled={busy || (!pending && (!selected || draft === current.accountId))}
            onClick={() => void save()}>{busy ? 'Saving…' : pending ? 'Retry account save' : 'Save income account'}</button>
        </div>
        {notice && <p role="status">{notice}</p>}
        <p>Changes apply to new transactions. Issued documents keep their original accounts.</p>
      </>}
      {(error || pending) && <button type="button" className={styles.button} disabled={busy} onClick={() => reload()}>Reload account</button>}
    </section>
  );
}

export function PresetIncomeAccounts({ chart }: { chart: Chart }) {
  const [open, setOpen] = useState(false);
  const [preset, setPreset] = useState('standard_service');
  return (
    <details className={styles.notice} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary style={{ cursor: 'pointer' }}><strong>Appointment service accounts</strong></summary>
      {open && <>
        <p>These accounts apply only to appointment lines recorded without a catalog item.</p>
        <select className={styles.select} aria-label="Appointment service" value={preset}
          onChange={event => setPreset(event.target.value)}>
          {presets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        <CatalogIncomeAccount chart={chart} kind="presetId" id={preset} />
      </>}
    </details>
  );
}

export function CatalogIncomeCheck({ chart, items }: { chart: Chart; items: CatalogItem[] }) {
  const generation = useRef(0);
  const [state, setState] = useState<'idle' | 'checking' | 'failed'>('idle');
  const [snapshot, setSnapshot] = useState<{ at: string; total: number; issues: string[] } | null>(null);
  useEffect(() => {
    setSnapshot(null);
    setState('idle');
    return () => { ++generation.current; };
  }, [items, chart]);

  async function check() {
    const run = ++generation.current;
    setState('checking');
    setSnapshot(null);
    const active = items.filter(item => item.active !== false);
    const issues: string[] = [];
    try {
      const valid = new Set((await readChart(chart.uid)).map(choice => choice.id));
      if (new Set(active.map(item => item.id)).size !== active.length) throw Error();
      for (const kind of ['catalogItemId', 'presetId'] as const) {
        const entries: Pick<CatalogItem, 'id' | 'name' | 'sku'>[] = kind === 'catalogItemId' ? active : presets;
        for (let start = 0; start < entries.length; start += 100) {
          if (generation.current !== run) return;
          const batch = entries.slice(start, start + 100);
          const byId = await readMappings(chart.uid, kind, batch.map(item => item.id));
          for (const item of batch) {
            const row = byId.get(item.id);
            if (row && Number.isSafeInteger(row.version) && row.version > 0 && valid.has(row.accountId)) continue;
            const reference = kind === 'presetId' ? 'Appointment' : item.sku || item.id;
            issues.push([item.name, reference, row ? 'Invalid account' : 'Missing account'].join(' · '));
          }
        }
      }
      if (generation.current !== run) return;
      setSnapshot({ at: new Date().toLocaleString('en-US', { timeZone: 'America/Aruba' }), total: active.length, issues });
      setState('idle');
    } catch {
      if (generation.current === run) setState('failed');
    }
  }

  return <section className={styles.notice} aria-label="Income account review">
    <button type="button" className={styles.button} onClick={() => void check()} disabled={state === 'checking'}>
      {state === 'checking' ? 'Checking accounts…' : 'Check income accounts'}
    </button>{' '}Checks all active items in the loaded catalog and the three appointment services. Refresh the catalog to include recent changes.
    {state === 'failed' && <p role="alert">Incomplete check. Refresh and try again.</p>}
    {snapshot && <>
      <p role="status"><strong>{snapshot.issues.length} need review</strong> · {snapshot.total} active items and {presets.length} appointment services checked · Snapshot {snapshot.at} Aruba</p>
      {snapshot.issues.length > 0 && <ul style={{ maxHeight: 190, overflow: 'auto', overflowWrap: 'anywhere' }}>
        {snapshot.issues.map((issue, index) => <li key={index}>{issue}</li>)}
      </ul>}
    </>}
  </section>;
}
