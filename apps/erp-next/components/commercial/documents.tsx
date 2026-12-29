'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Boxes, ChartPie, Check, CircleAlert, Clock3, FileText, Plus, ReceiptText, RefreshCw, Search } from 'lucide-react';
import { useAuth } from '@/components/auth/auth-provider';
import { CommercialRequestError, commercialRequest } from '@/lib/commercial-workspace';
import { loadFirebaseWebSession } from '@/lib/firebase/session';
import { canScheduleDocument, scheduleDocumentHash, startDocumentBooking } from '@/lib/document-booking';
import { isAuthenticatedRouteAllowed } from '@/lib/role-routing';
import { DocumentDetail, type DocumentAccess, type DocumentRead } from './documents-detail';
import { discardDraft } from './document-drafts';
import { DocumentEditor } from './documents-editor';
import type { NextAction } from './document-actions';
import { CreateShortcut } from '../create-shortcut';
import { CustomerPayment, PaymentSummary, type PaymentGroup } from './customer-payment';
import { clearPending, readPending, storePending, type PendingCommand } from './documents-recovery';
import {
  documentLabel,
  money,
  arubaDate,
  paymentStatus,
  type DocumentType,
  type CommercialDocument,
  type SourceReceipt,
} from './documents-types';
import { OfferHistory } from './offer-history';
import styles from './documents.module.css';
import register from './document-register.module.css';
import './document-theme.css';

export function CommercialDocuments({ type }: { type: DocumentType }) {
  const { principal } = useAuth();
  const canSchedule = principal.active && principal.capabilities?.has('scheduling.manage') &&
    principal.capabilities.has('scheduling.view') && isAuthenticatedRouteAllowed('/scheduling', principal.role);
  return <div data-document-theme={type}><Workspace key={principal.userId + '-' + principal.role + '-' + type}
    allowShell={principal.active && ['super_admin', 'operations', 'office_operator', 'finance'].includes(principal.role)} type={type} uid={principal.userId} canSchedule={canSchedule} /></div>;
}

export function CommercialPayments() {
  const { principal } = useAuth();
  const [type, setType] = useState<DocumentType>('invoice');
  if (!isAuthenticatedRouteAllowed('/payments', principal.role))
    return <p role="alert">You need access to payments and deposits.</p>;
  return (
    <Workspace
      key={[principal.userId, principal.role, type].join(':')}
      uid={principal.userId}
      type={type}
      changeCollection={setType}
    />
  );
}
type Page = { documents: CommercialDocument[]; nextCursor: string | null };
const fallbackError = (e: unknown) => (e instanceof Error ? e.message : 'Could not complete the request.');

function RegisterStatus({ status }: { status: ReturnType<typeof paymentStatus> }) {
  const warning = status.startsWith('Overdue') || status === 'Check balance' || status === 'Refund due';
  const waiting = status === 'Unpaid' || status === 'Partially paid';
  const Icon = warning ? CircleAlert : waiting ? Clock3 : Check;
  return <span className={register.status} data-tone={warning ? 'warning' : waiting ? 'pending' : 'complete'}>
    <Icon size={14} aria-hidden />{status}
  </span>;
}

function Workspace({ type, uid, changeCollection, canSchedule, allowShell }: {
  allowShell?: boolean;
  canSchedule?: boolean;
  type: DocumentType;
  uid: string;
  changeCollection?: (type: DocumentType) => void;
}) {
  const [ready, setReady] = useState(false);
  const deferredRegister = useRef(false);
  const [access, setAccess] = useState<DocumentAccess | null>(null),
    [records, setRecords] = useState<CommercialDocument[]>([]);
  const [cursor, setCursor] = useState(''),
    [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<DocumentRead | null>(null),
    [reading, setReading] = useState(false);
  const [nextAction, setNextAction] = useState<NextAction>();
  const [lookup, setLookup] = useState('');
  const [paymentResult, setPaymentResult] = useState<PaymentGroup | null>(null);
  const [editor, setEditor] = useState(false),
    [editingDoc, setEditingDoc] = useState<CommercialDocument | null>(null),
    [appointmentId, setAppointment] = useState('');
  const [pending, setPending] = useState<PendingCommand | null>(null),
    [writing, setWriting] = useState(false),
    [storageError, setStorageError] = useState(false);
  const [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const flight = useRef(false),
    listGeneration = useRef(0),
    readGeneration = useRef(0),
    alive = useRef(true);
  const active = useCallback(() => alive.current && loadFirebaseWebSession()?.uid === uid, [uid]);
  const loadList = useCallback(
    async (next = '') => {
      const n = ++listGeneration.current;
      setLoading(true);
      try {
        const result = await commercialRequest<Page>('list_documents', {
          type,
          limit: 40,
          ...(next ? { cursor: next } : {}),
        });
        if (active() && n === listGeneration.current) {
          setRecords((old) =>
            next
              ? [...old, ...result.documents.filter((d) => !old.some((o) => o.id === d.id))]
              : result.documents,
          );
          setCursor(result.nextCursor || '');
        }
      } catch (e) {
        if (active() && n === listGeneration.current) setError(fallbackError(e));
      } finally {
        if (active() && n === listGeneration.current) setLoading(false);
      }
    },
    [active, type],
  );
  const readDocument = useCallback(
    async (id: string, followUp?: { action: NextAction; version: number }) => {
      const n = ++readGeneration.current;
      setReading(true);
      setSelected(null);
      setNextAction(undefined);
      try {
        const result = await commercialRequest<DocumentRead>('get_document', { id });
        if (active() && n === readGeneration.current) {
          if (result.document.type !== type || result.document.id !== id)
            throw Error('Check the document number and type.');
          if (followUp) {
            if (result.document.version === followUp.version) setNextAction(followUp.action);
            else setError('The saved document changed. Check the latest version before continuing.');
          }
          setLookup(result.document.number);
          setSelected(result);
          setEditor(false);
          setEditingDoc(null);
        }
      } catch (e) {
        if (active() && n === readGeneration.current) setError(fallbackError(e));
      } finally {
        if (active() && n === readGeneration.current) setReading(false);
      }
    },
    [active, type],
  );
  const loadPermissions = useCallback(async () => {
    try {
      const { permissions } = await commercialRequest<{ permissions: DocumentAccess }>('list_accounts');
      if (active()) {
        setAccess(permissions);
        if (!permissions.canSell) setEditor(false);
        if (!permissions.canSell && deferredRegister.current) {
          deferredRegister.current = false;
          void loadList();
        }
      }
    } catch (e) {
      if (active()) setError(fallbackError(e));
    }
  }, [active, loadList]);
  useEffect(() => {
    alive.current = true;
    const params = new URLSearchParams(window.location.search),
      appointment = params.get('appointmentId'),
      id = params.get('id');
    try {
      const previous = readPending(window.sessionStorage, uid);
      setPending(previous);
      // Going straight to a form does not require any invoice or estimate history.
      deferredRegister.current = !previous && !changeCollection && !params.has('id') && !!(
        (params.get('create') === type && !params.has('appointmentId')) || (type === 'invoice' && appointment)
      );
    } catch (e) {
      setError(fallbackError(e));
      setStorageError(true);
    }
    setReady(true);
    void loadPermissions();
    if (!deferredRegister.current) void loadList();
    else setLoading(false);
    if (!changeCollection && id) void readDocument(id);
    else if (!changeCollection && type === 'invoice' && appointment) {
      setAppointment(appointment);
      setEditor(true);
    }
    return () => {
      alive.current = false;
      listGeneration.current++;
      readGeneration.current++;
    };
  }, [uid, type, loadPermissions, loadList, readDocument, changeCollection]);

  async function send(command: PendingCommand, next?: NextAction) {
    if (flight.current || storageError || !active())
      throw Error('This action is unavailable. Refresh the page.');
    const savingDocument = ['create_invoice', 'create_estimate', 'create_appointment_invoice', 'update_invoice', 'update_estimate'].includes(command.action);
    flight.current = true;
    setWriting(true);
    setError('');
    setNotice('');
    try {
      storePending(window.sessionStorage, command);
      setPending(command);
      let result: { paymentGroup?: PaymentGroup; document?: CommercialDocument; receipt?: SourceReceipt; adjustment?: { number: string } };
      try {
        result = await commercialRequest(command.action, command.data, command.requestId, command.userId);
      } catch (e) {
        // Keep an uncertain financial operation, including its exact inputs and ID, across reloads.
        if (
          e instanceof CommercialRequestError &&
          !e.uncertain &&
          active() &&
          !(
            pending &&
            [
              'session-changed',
              'permission-denied',
              'unauthenticated',
              'module-disabled',
              'disabled',
              'unavailable',
            ].includes(e.code)
          )
        ) {
          clearPending(window.sessionStorage, command);
          setPending(null);
        }
        throw e;
      }
      if (!active()) return;
      if (savingDocument) {
        const doc = result.document;
        const expectedType = command.action.endsWith('_invoice') ? 'invoice' : 'estimate';
        if (!doc?.id || doc.number !== doc.id || doc.type !== expectedType || doc.status !== 'issued' ||
            !Number.isSafeInteger(doc.version) || (command.action.startsWith('update_') &&
              (doc.id !== command.data[expectedType + 'Id'] || doc.version !== Number(command.data.expectedVersion) + 1)))
          throw Error('Could not verify the saved document. Use Recover Result before continuing.');
      }
      if (result.document && (command.action === 'create_invoice' || command.action === 'create_estimate')) {
        discardDraft(window.sessionStorage, uid, result.document.type);
      }
      clearPending(window.sessionStorage, command);
      setPending(null);
      if (command.action === 'save_item_account') {
        setNotice('Previous catalog account change confirmed.');
        return;
      }
      if (result.paymentGroup) {
        setPaymentResult(result.paymentGroup);
        if (selected) await readDocument(selected.document.id);
        await loadList();
        return;
      }
      setPaymentResult(null);
      if (result.document) {
        const doc = result.document;
        if (doc.type !== type) {
          window.location.assign(
            '/' + (doc.type === 'invoice' ? 'invoices' : 'estimates') + '/?id=' + encodeURIComponent(doc.id),
          );
          return;
        }
        setNotice(command.action === 'reserve_invoice_products'
          ? doc.number + ' · Warehouse availability checked. Review Product Delivery below.'
          : result.adjustment?.number
          ? result.adjustment.number + (command.action === 'issue_credit_note'
            ? ' · Credit note issued.'
            : ' · Refund recorded.')
          : result.receipt?.number
          ? result.receipt.number + (command.action === 'record_estimate_payment'
            ? ' · Deposit recorded in Cash.'
            : ' · Payment recorded.')
          : savingDocument
          ? doc.number + ' · ' + documentLabel[doc.type] + ' saved.'
          : doc.number + ' · Operation recorded.');
        setEditor(false);
        setEditingDoc(null);
        setAppointment('');
        deferredRegister.current = false;
        // Do not keep the copy dialog disabled while refreshing the register.
        if (savingDocument) void loadList();
        await readDocument(doc.id, next && { action: next, version: doc.version });
        if (!savingDocument) await loadList();
      } else if (command.action === 'update_invoice_stock') {
        setNotice('Inventory movement recorded.');
        await readDocument(String(command.data.invoiceId));
      }
    } catch (e) {
      if (active()) setError(fallbackError(e));
      throw e;
    } finally {
      flight.current = false;
      if (active()) setWriting(false);
    }
  }
  async function submit(action: string, data: Record<string, unknown>, next?: NextAction) {
    if (pending) throw Error('Recover the previous operation first.');
    await send({ userId: uid, requestId: crypto.randomUUID(), action, data }, next);
  }
  const lock = writing || !!pending || storageError;
  const today = arubaDate();
  function start() {
    ++readGeneration.current;
    setReading(false);
    setSelected(null);
    setEditingDoc(null);
    setAppointment('');
    setEditor(true);
    setNotice('');
    if (access) setError('');
  }
  function reopen() {
    setError('');
    void loadPermissions();
    void loadList();
    if (selected) void readDocument(selected.document.id);
  }
  function selectDocument(id: string) {
    if (lock) return;
    setLookup(id);
    setNotice('');
    if (access) setError('');
    void readDocument(id);
  }
  // Display the empty editor immediately for eligible signed-in staff. The server
  // still authorizes quotes, discounts, property creation and every write.
  const canOpen = access ? access.canSell : allowShell && ready && !changeCollection;
  const showEditor = editor && canOpen;
  // Use the exact printed ID even when the document is beyond the current page.
  // Older DEMAC-prefixed numbers and new short numbers can coexist.
  const findByNumber = (
    <form className={styles.actions} role="search" onSubmit={(event) => {
      event.preventDefault();
      const id = lookup.trim().toUpperCase();
      if (id && !reading) selectDocument(id);
    }}>
      <label>{changeCollection && documentLabel[type] + ' number'}
        {!changeCollection && <Search size={18} aria-hidden />}
        <input name="number" aria-label={documentLabel[type] + ' number'} required maxLength={80}
          autoComplete="off" disabled={lock || reading} value={lookup} onChange={(event) => setLookup(event.target.value)}
          pattern=".*\S.*" placeholder={type === 'invoice' ? 'e.g. INV-2027' : 'e.g. EST-123456'}
          title="Enter the full number as printed, including DEMAC- for older documents." />
      </label>
      <button className="btn" type="submit" disabled={lock || reading}>Find by Number</button>
    </form>
  );
  return (
    <main className={showEditor ? styles.editorShell : styles.workspace}>
      {!changeCollection && ready && canOpen && <CreateShortcut onCreate={kind => {
        if (kind === type && !lock && !editor && !reading) start();
      }} />}
      {!showEditor && <header className={changeCollection ? styles.head : register.heading}>
        <div>
          {!changeCollection && <span className={register.docIcon}>
            {type === 'invoice' ? <ReceiptText size={25} aria-hidden /> : <FileText size={25} aria-hidden />}
          </span>}
          <h1>{changeCollection ? 'Payments' : type === 'invoice' ? 'Invoices' : 'Estimates'}</h1>
        </div>
        <div className={styles.actions}>
          {changeCollection ? (
            <>
              <button type="button" className={type === 'invoice' ? 'btn primary' : 'btn'}
                aria-pressed={type === 'invoice'} disabled={lock || editor} onClick={() => changeCollection('invoice')}>
                Invoices
              </button>
              <button type="button" className={type === 'estimate' ? 'btn primary' : 'btn'}
                aria-pressed={type === 'estimate'} disabled={lock || editor} onClick={() => changeCollection('estimate')}>
                Estimates
              </button>
            </>
          ) : (
            <>
              <a className="btn" href="/catalog/"><Boxes size={18} aria-hidden />Catalog</a>
              {access?.canClassify && <a className="btn" href="/expenses/accounts/"><ChartPie size={18} aria-hidden />Chart of Accounts</a>}
            </>
          )}
          <button type="button" className="btn" disabled={lock || loading} onClick={reopen}>
            {!changeCollection && <RefreshCw size={18} aria-hidden />}Refresh
          </button>
          {!changeCollection && canOpen && (
            <button type="button" className="btn primary" disabled={lock} onClick={start}>
              <Plus size={18} aria-hidden />New {documentLabel[type]}
            </button>
          )}
        </div>
      </header>}
      {paymentResult && <PaymentSummary payment={paymentResult} />}
      {changeCollection && !editor && type === 'invoice' && access?.canSell &&
        <CustomerPayment key={paymentResult ? paymentResult.id + String(paymentResult.voided) : 'new'} uid={uid} locked={lock} onSubmit={submit} />}
      {changeCollection && !editor && (
        <div className={styles.panel}>
          <p>{type === 'invoice'
            ? 'Open an invoice to check the balance and record a payment. Record appointment payments from the appointment.'
            : 'Open an approved estimate to record a deposit. If you already converted it, open the linked invoice.'}</p>
          {findByNumber}
        </div>
      )}
      {error && (
        <p role="alert" className={styles.error}>
          {error}
          {!access && <button type="button" className="btn" onClick={() => void loadPermissions()}>Retry permissions</button>}
        </p>
      )}
      {notice && (
        <p role="status" className={styles.notice}>
          {notice}
        </p>
      )}
      {pending && (
        <div role="status" className={styles.notice}>
          An operation is awaiting confirmation.{' '}
          <button
            className="btn"
            type="button"
            disabled={writing}
            onClick={() => void send(pending).catch(() => undefined)}
          >
            {writing ? 'Confirming…' : 'Recover Result'}
          </button>
        </div>
      )}
      {showEditor && (
        <DocumentEditor
          key={editingDoc?.id || appointmentId || 'new'}
          type={type}
          uid={uid}
          authorized={!!access?.canSell}
          canDiscount={!!access?.canDiscount}
          initial={editingDoc}
          appointmentId={appointmentId}
          locked={lock}
          onSubmit={submit}
          onCancel={() => {
            setEditor(false);
            setEditingDoc(null);
            setAppointment('');
            if (deferredRegister.current) {
              deferredRegister.current = false;
              void loadList();
            }
          }}
        />
      )}
      {reading && <p role="status">Loading document…</p>}
      {selected && !editor && access && (
        <DocumentDetail
          key={selected.document.id + ':' + selected.document.version}
          nextAction={nextAction}
          schedule={canSchedule && access.canSell && !selected.bookedAppointmentId && !selected.bookingWarning && canScheduleDocument(selected.document) ? () => {
            if (lock || reading || !active()) return;
            try {
              startDocumentBooking(window.sessionStorage, uid, selected.document);
              window.location.assign('/scheduling/' + scheduleDocumentHash);
            } catch {
              setError('Could not open Scheduling. Check browser storage and try again.');
            }
          } : undefined}
          result={selected}
          access={access}
          locked={lock}
          onSubmit={submit}
          edit={() => {
            setNextAction(undefined);
            setEditingDoc(selected.document);
            setEditor(true);
            setAppointment('');
          }}
          reload={() => void readDocument(selected.document.id)}
        />
      )}
      {!showEditor && !(selected && type === 'invoice') && !deferredRegister.current && !changeCollection && access?.canSell && <OfferHistory records={records} />}
      {!showEditor && !deferredRegister.current && <section className={changeCollection ? styles.panel : register.panel}>
        <div className={changeCollection ? styles.panelHead : register.toolbar}>
          <h2>{type === 'invoice' ? 'Invoice Register' : 'Estimate Register'}</h2>
          {!changeCollection && findByNumber}
        </div>
        {records.length > 0 && (
          <div className={styles.scroll}>
            <table>
              <thead>
                <tr>
                  <th>Number</th>
                  <th>Customer</th>
                  <th>Date</th>
                  {type === 'invoice' && <th>Due date</th>}
                  <th>Status</th>
                  <th>Total</th>
                </tr>
              </thead>
              <tbody>
                {records.map((d) => (
                  <tr key={d.id}>
                    <td>
                      <button
                        type="button"
                        className={styles.link}
                        disabled={lock}
                        onClick={() => selectDocument(d.id)}
                      >
                        {d.number}
                      </button>
                    </td>
                    <td>{d.customerName}</td>
                    <td>{d.date}</td>
                    {type === 'invoice' && <td>{d.dueDate || '—'}</td>}
                    <td>{changeCollection ? paymentStatus(d, today) : <RegisterStatus status={paymentStatus(d, today)} />}</td>
                    <td>
                      {money(d.totalCents)}
                      {d.type === 'invoice' && d.balanceCents != null && d.balanceCents > 0 && paymentStatus(d, today) !== 'Check balance' && (
                        <small>Outstanding {money(d.balanceCents)}</small>
                      )}
                      {!!d.creditedCents && <small>Net sales {money(d.totalCents - d.creditedCents)}</small>}
                      {!!d.refundDueCents && <small>Refund due {money(d.refundDueCents)}</small>}
                      {d.type === 'estimate' && d.status === 'approved' && !!d.receivedCents && d.balanceCents != null && (
                        <small>Deposits {money(d.receivedCents)} · Pending {money(d.balanceCents)}</small>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {loading ? (
          <p role="status">Loading documents…</p>
        ) : !records.length && !error ? (
          <p>No documents have been issued yet.</p>
        ) : null}
        {cursor && (
          <button
            type="button"
            className="btn"
            disabled={loading || lock}
            onClick={() => void loadList(cursor)}
          >
            Load More Documents
          </button>
        )}
      </section>}
    </main>
  );
}
