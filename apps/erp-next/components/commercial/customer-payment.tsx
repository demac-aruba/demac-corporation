'use client';

import { useEffect, useRef, useState } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { commercialRequest } from '@/lib/commercial-workspace';
import { listFirestoreCollection } from '@/lib/firebase/firestore-rest';
import type { LiveCrmClient } from '@/lib/live-crm';
import { arubaDate, billingName, methodLabel, money, parseAfl, type SourceReceipt } from './documents-types';
import type { SubmitCommand } from './documents-editor';
import styles from './documents.module.css';

type OpenInvoice = {
  invoiceId: string; date: string; dueDate: string; property: string;
  appointmentId: string; version: number; balanceCents: number;
};
type Page = { customerId: string; invoices: OpenInvoice[]; nextCursor: string | null };
type Controls = { locked: boolean; onSubmit: SubmitCommand };
export type PaymentGroup = {
  id: string; customerId: string; customerName: string; amountCents: number; receivedDate: string; method: string;
  reference: string; voided?: boolean;
  allocations: { invoiceId: string; number: string; version: number; amountCents: number; balanceCents: number }[];
};

const name = (client: LiveCrmClient) => billingName(client) || client.id;
const match = (text: string) => String(text).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f\s()+-]/g, '');
const decimal = (value: number) => (value / 100).toFixed(2);
const reason = (e: unknown) => e instanceof Error ? e.message : 'Refresh and review this payment.';

export function PaymentSummary({ payment }: { payment: PaymentGroup }) {
  return <section className={styles.summary} role="status" style={{ overflowWrap: 'anywhere' }}>
    <strong>{payment.customerName || payment.customerId}</strong>
    <strong>{payment.voided ? 'Payment voided' : 'Payment recorded'} · {money(payment.amountCents)}
      {' · '}{payment.receivedDate} · {methodLabel[payment.method]} {payment.reference}</strong>
    {payment.allocations.map(row => <span key={row.invoiceId}>
      <a href={'/invoices/?id=' + encodeURIComponent(row.invoiceId)}>{row.invoiceId}</a>
      {' · '}{row.number} · {money(row.amountCents)} · Balance after entry {money(row.balanceCents)}
    </span>)}
  </section>;
}

export function CustomerPayment({ uid, locked, onSubmit }: Controls & { uid: string }) {
  const [open, setOpen] = useState(false);
  return <section className={styles.panel}>
    <div className={styles.panelHead}>
      <h2>Customer payments</h2>
      <button className="btn" type="button" aria-expanded={open} disabled={locked} onClick={() => setOpen(!open)}>
        {open ? 'Close Payment' : 'Pay Multiple Invoices'}
      </button>
    </div>
    {open && <PaymentForm uid={uid} locked={locked} onSubmit={onSubmit} />}
  </section>;
}

function PaymentForm({ uid, locked, onSubmit }: Controls & { uid: string }) {
  const [clients, setClients] = useState<LiveCrmClient[] | null>(null);
  const [query, setQuery] = useState('');
  const [customerId, setCustomer] = useState('');
  const [invoices, setInvoices] = useState<OpenInvoice[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState('transfer');
  const [reference, setReference] = useState('');
  const [date, setDate] = useState(arubaDate);
  const generation = useRef(0);
  useEffect(() => {
    let active = true;
    listFirestoreCollection<LiveCrmClient>('clients', 1000).then(rows => {
      if (active) setClients(rows.filter(c => c.active !== false).sort((a,b) => name(a).localeCompare(name(b))));
    }).catch(() => { if (active) setError('Could not load customers. Close and reopen this payment.'); });
    return () => { active = false; ++generation.current; };
  }, [uid]);

  async function load(id: string, next?: string) {
    const current = ++generation.current;
    setError('');
    if (!next) {
      setCustomer(id);
      setCursor(null);
      setAmounts({});
      setInvoices([]);
      setAmount('');
      setReference('');
      setMethod('transfer');
      setDate(arubaDate());
    }
    setLoading(!!id);
    if (!id) return;
    try {
      const page = await commercialRequest<Page>('list_open_invoices', { customerId: id, cursor: next || null }, undefined, uid);
      if (current !== generation.current) return;
      const rows = next ? [...invoices, ...page.invoices] : page.invoices;
      if (page.customerId !== id || (next && page.nextCursor === next) ||
          rows.some(r => !r.invoiceId || !Number.isSafeInteger(r.balanceCents) || r.balanceCents <= 0) ||
          new Set(rows.map(r => r.invoiceId)).size !== rows.length) throw Error('Refresh the open invoices.');
      setInvoices(rows.sort((a, b) => (a.dueDate || a.date).localeCompare(b.dueDate || b.date)));
      setCursor(page.nextCursor);
    } catch (e) {
      if (current === generation.current) setError(reason(e));
    } finally {
      if (current === generation.current) setLoading(false);
    }
  }
  const candidates = (clients || []).filter(c => !query ||
    [name(c), c.name, c.legalName, c.company, c.phone, c.whatsapp, c.id].some(v => v && match(v).includes(match(query))));
  const selected = invoices.filter(row => !row.appointmentId && !!amounts[row.invoiceId]);
  const total = parseAfl(amount);
  const invalid = (row: OpenInvoice) => {
    const cents = parseAfl(amounts[row.invoiceId] || '');
    return !cents || cents > row.balanceCents || row.date > date;
  };
  const applied = selected.reduce((sum, row) => sum + (parseAfl(amounts[row.invoiceId]) ?? 0), 0);
  const valid = !locked && !loading && customerId && !error && total && total <= 100000000 && applied === total &&
    selected.length >= 2 && selected.length <= 20 && !selected.some(invalid) &&
    date && date <= arubaDate() && (method === 'cash' || reference.trim());
  async function post() {
    if (!valid) return;
    const allocations = selected.map(row => ({ invoiceId: row.invoiceId, expectedVersion: row.version,
      amount: decimal(parseAfl(amounts[row.invoiceId])!) }));
    try {
      await onSubmit('record_customer_payment', { customerId, receivedDate: date, amount: decimal(total!),
        method, reference: reference.trim(), allocations });
    } catch { /* The workspace displays errors and retains uncertain commands for exact retry. */ }
  }
  return <fieldset className={styles.fields} disabled={locked}>
    <p>Enter one payment, then apply the full amount to 2–20 open invoices for the same customer.</p>
    <div className={styles.grid}>
      <label>Search by name or phone
        <input value={query} disabled={!clients} onChange={e => { setQuery(e.target.value); void load(''); }} />
      </label>
      <label>Paying customer
        <select value={customerId} disabled={!clients} onChange={e => void load(e.target.value)}>
          <option value="">{clients ? 'Select a customer' : 'Loading customers…'}</option>
          {candidates.slice(0, 100).map(c => <option key={c.id} value={c.id}>
            {name(c)} · {c.phone || c.whatsapp || c.id}
          </option>)}
        </select>
      </label>
    </div>
    {candidates.length > 100 && <small>Showing the first 100 matches. Narrow your search for more results.</small>}
    {error && <p className={styles.error} role="alert">{error}</p>}
    {loading && <p role="status">Checking open invoices…</p>}
    {customerId && !loading && !error && !invoices.length && <p>{cursor ? 'No open invoices in this batch.' : 'No open invoices.'}</p>}
    {customerId && <div className={styles.actions}>
      <button className="btn" type="button" disabled={loading} onClick={() => void load(customerId)}>Reset and Refresh Invoices</button>
      {cursor && <button className="btn" type="button" disabled={loading}
        onClick={() => void load(customerId, cursor)}>Load More Invoices</button>}
    </div>}
    {invoices.length > 0 && <>
      <div className={styles.grid}>
        <label>Payment total (Afl)
          <input inputMode="decimal" placeholder="0.00" value={amount} onChange={e => setAmount(e.target.value)} />
        </label>
        <label>Payment date
          <input type="date" max={arubaDate()} value={date} onChange={e => setDate(e.target.value)} />
        </label>
        <label>Payment method
          <select value={method} onChange={e => setMethod(e.target.value)}>
            {Object.entries(methodLabel).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
          </select>
        </label>
        <label>Payment reference{method === 'cash' && ' (optional)'}
          <input value={reference} maxLength={180} onChange={e => setReference(e.target.value)} />
        </label>
      </div>
      <div className={styles.fields} style={{ maxHeight: 420, overflowY: 'auto' }}>
        {invoices.map(row => {
          const apply = (value: string) => setAmounts(old => ({ ...old, [row.invoiceId]: value }));
          const value = amounts[row.invoiceId] || '';
          const bad = !!value && invalid(row);
          return <div key={row.invoiceId} className={styles.entry}>
            <div className={styles.grid}>
              <div style={{ overflowWrap: 'anywhere' }}><strong>{row.invoiceId}</strong>
                <p>{row.property}</p>
                <small>Issued {row.date}{row.dueDate && ' · Due ' + row.dueDate}</small>
              </div>
              <div>Balance <strong>{money(row.balanceCents)}</strong>
                {row.appointmentId ? <p>Collect on appointment {row.appointmentId}.</p>
                  : <p><button className={styles.link} type="button"
                      onClick={() => apply(decimal(row.balanceCents))}>Use balance</button></p>}
              </div>
              {!row.appointmentId && <label>Apply (Afl)
                <input aria-label={'Apply to ' + row.invoiceId} inputMode="decimal" value={value} aria-invalid={bad}
                  onChange={e => apply(e.target.value)} placeholder="0.00" />
                {bad && <small>{row.date > date ? 'Payment predates this invoice.' : 'Enter a positive amount up to the balance.'}</small>}
              </label>}
            </div>
          </div>;
        })}
      </div>
      <div className={styles.summary} aria-live="polite">
        <strong>{selected.length} invoices · Applied {money(applied)}</strong>
        {total != null && <span>{total < applied ? 'Overallocated ' : 'Unapplied '}{money(Math.abs(total - applied))}</span>}
      </div>
      {selected.length > 20 && <p className={styles.error}>Choose up to 20 invoices for this payment.</p>}
      {!!total && total > 100000000 && <p className={styles.error}>The payment exceeds the maximum amount of {money(100000000)}.</p>}
      <button className="btn primary" type="button" disabled={!valid} onClick={() => void post()}>Record Customer Payment</button>
    </>}
  </fieldset>;
}

export function VoidCustomerPayment({ receipt, locked, onSubmit }: Controls & { receipt: SourceReceipt }) {
  const { principal } = useAuth();
  const [group, setGroup] = useState<PaymentGroup | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  async function review() {
    setLoading(true);
    setError('');
    try {
      const result = await commercialRequest<{ paymentGroup: PaymentGroup }>('get_customer_payment',
        { groupId: receipt.paymentGroupId }, undefined, principal.userId);
      if (result.paymentGroup.id !== receipt.paymentGroupId ||
          !result.paymentGroup.allocations.some(a => a.number === receipt.number && a.amountCents === receipt.amountCents))
        throw Error('Review this payment before continuing.');
      setGroup(result.paymentGroup);
    } catch (e) { setError(reason(e)); }
    finally { setLoading(false); }
  }
  return <div className={styles.fields}>
    {!group ? <button type="button" disabled={locked || loading} className={styles.link} onClick={() => void review()}>
      Review Grouped Payment
    </button> : <fieldset className={styles.fields} disabled={locked}>
      <strong>{group.customerName || group.customerId} · Void the full payment of {money(group.amountCents)}?</strong>
      <p>Only for a recording error. This reopens the following balances without sending money.</p>
      {group.allocations.map(a => <small key={a.number}>{a.invoiceId} · {a.number} · {money(a.amountCents)}</small>)}
      <label>Reason for voiding<input maxLength={500} value={note} onChange={e => setNote(e.target.value)} /></label>
      <div className={styles.actions}>
        <button className="btn" type="button" onClick={() => { setGroup(null); setNote(''); }}>Cancel</button>
        <button className="btn" type="button" disabled={note.trim().length < 4} onClick={() => {
          void onSubmit('void_customer_payment', { groupId: group.id, versions: group.allocations.map(a => a.version),
            reason: note.trim() }).catch(() => undefined);
        }}>Confirm Full Void</button>
      </div>
    </fieldset>}
    {error && <span role="alert">{error}</span>}
  </div>;
}
