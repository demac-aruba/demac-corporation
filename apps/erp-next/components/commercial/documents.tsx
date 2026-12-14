'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { CommercialRequestError, commercialRequest } from '@/lib/commercial-workspace';
import { loadFirebaseWebSession } from '@/lib/firebase/session';
import { DocumentDetail, type DocumentAccess, type DocumentRead } from './documents-detail';
import { DocumentEditor } from './documents-editor';
import { clearPending, readPending, storePending, type PendingCommand } from './documents-recovery';
import {
  documentLabel,
  money,
  statusLabel,
  type DocumentType,
  type CommercialDocument,
  type SourceReceipt,
} from './documents-types';
import styles from './documents.module.css';

export function CommercialDocuments({ type }: { type: DocumentType }) {
  const { principal } = useAuth();
  return <Workspace key={principal.userId + '-' + type} type={type} uid={principal.userId} />;
}
type Page = { documents: CommercialDocument[]; nextCursor: string | null };
const fallbackError = (e: unknown) => (e instanceof Error ? e.message : 'No se pudo completar la solicitud.');

function Workspace({ type, uid }: { type: DocumentType; uid: string }) {
  const [access, setAccess] = useState<DocumentAccess | null>(null),
    [records, setRecords] = useState<CommercialDocument[]>([]);
  const [cursor, setCursor] = useState(''),
    [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<DocumentRead | null>(null),
    [reading, setReading] = useState(false);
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
    async (id: string) => {
      const n = ++readGeneration.current;
      setReading(true);
      setSelected(null);
      try {
        const result = await commercialRequest<DocumentRead>('get_document', { id });
        if (active() && n === readGeneration.current) {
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
    [active],
  );
  const loadPermissions = useCallback(async () => {
    try {
      const { permissions } = await commercialRequest<{ permissions: DocumentAccess }>('list_accounts');
      if (active()) setAccess(permissions);
    } catch (e) {
      if (active()) setError(fallbackError(e));
    }
  }, [active]);
  useEffect(() => {
    alive.current = true;
    const params = new URLSearchParams(window.location.search),
      appointment = params.get('appointmentId'),
      id = params.get('id');
    try {
      setPending(readPending(window.sessionStorage, uid));
    } catch (e) {
      setError(fallbackError(e));
      setStorageError(true);
    }
    void loadPermissions();
    void loadList();
    if (id) void readDocument(id);
    else if (type === 'invoice' && appointment) {
      setAppointment(appointment);
      setEditor(true);
    }
    return () => {
      alive.current = false;
      listGeneration.current++;
      readGeneration.current++;
    };
  }, [uid, type, loadPermissions, loadList, readDocument]);

  async function send(command: PendingCommand) {
    if (flight.current || storageError || !active())
      throw Error('La operación no está disponible. Actualiza la pantalla.');
    flight.current = true;
    setWriting(true);
    setError('');
    setNotice('');
    try {
      storePending(window.sessionStorage, command);
      setPending(command);
      let result: { document?: CommercialDocument; receipt?: SourceReceipt; adjustment?: { number: string } };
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
      clearPending(window.sessionStorage, command);
      setPending(null);
      if (command.action === 'save_item_account') {
        setNotice('Cuenta predeterminada guardada.');
        return;
      }
      if (result.document) {
        const doc = result.document;
        if (doc.type !== type) {
          window.location.assign(
            '/' + (doc.type === 'invoice' ? 'invoices' : 'estimates') + '/?id=' + encodeURIComponent(doc.id),
          );
          return;
        }
        setNotice(result.adjustment?.number
          ? result.adjustment.number + (command.action === 'issue_credit_note'
            ? ' · Nota de crédito emitida.'
            : ' · Reembolso registrado.')
          : result.receipt?.number
          ? result.receipt.number + (command.action === 'record_estimate_payment'
            ? ' · Anticipo registrado en Cash.'
            : ' · Pago registrado.')
          : doc.number + ' · Operación registrada.');
        setEditor(false);
        setEditingDoc(null);
        setAppointment('');
        await readDocument(doc.id);
        await loadList();
      } else if (command.action === 'update_invoice_stock') {
        setNotice('Movimiento de inventario registrado.');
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
  async function submit(action: string, data: Record<string, unknown>) {
    if (pending) throw Error('Recupera primero la operación anterior.');
    await send({ userId: uid, requestId: crypto.randomUUID(), action, data });
  }
  const lock = writing || !!pending || storageError;
  function start() {
    ++readGeneration.current;
    setReading(false);
    setSelected(null);
    setEditingDoc(null);
    setAppointment('');
    setEditor(true);
    setNotice('');
    setError('');
  }
  function reopen() {
    setError('');
    void loadPermissions();
    void loadList();
    if (selected) void readDocument(selected.document.id);
  }
  return (
    <main className={styles.workspace}>
      <header className={styles.head}>
        <div>
          <h1>{type === 'invoice' ? 'Facturas' : 'Cotizaciones'}</h1>
        </div>
        <div className={styles.actions}>
          <a className="btn" href="/catalog/">
            Catálogo
          </a>
          <a className="btn" href="/expenses/accounts/">
            Plan de cuentas
          </a>
          <button type="button" className="btn" disabled={lock || loading} onClick={reopen}>
            Actualizar
          </button>
          {access?.canSell && (
            <button type="button" className="btn primary" disabled={lock} onClick={start}>
              Nueva {documentLabel[type].toLowerCase()}
            </button>
          )}
        </div>
      </header>
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className={styles.notice}>
          {notice}
        </p>
      )}
      {pending && (
        <div role="status" className={styles.notice}>
          Hay una operación pendiente de confirmación.{' '}
          <button
            className="btn"
            type="button"
            disabled={writing}
            onClick={() => void send(pending).catch(() => undefined)}
          >
            {writing ? 'Confirmando…' : 'Recuperar resultado'}
          </button>
        </div>
      )}
      {editor && access?.canSell && (
        <DocumentEditor
          key={editingDoc?.id || appointmentId || 'new'}
          type={type}
          canClassify={access.canClassify}
          canDiscount={access.canDiscount}
          initial={editingDoc}
          appointmentId={appointmentId}
          locked={lock}
          onSubmit={submit}
          onCancel={() => {
            setEditor(false);
            setEditingDoc(null);
            setAppointment('');
          }}
        />
      )}
      {reading && <p role="status">Cargando documento…</p>}
      {selected && !editor && access && (
        <DocumentDetail
          key={selected.document.id + ':' + selected.document.version}
          result={selected}
          access={access}
          locked={lock}
          onSubmit={submit}
          edit={() => {
            setEditingDoc(selected.document);
            setEditor(true);
            setAppointment('');
          }}
          reload={() => void readDocument(selected.document.id)}
        />
      )}
      <section className={styles.panel}>
        <h2>{type === 'invoice' ? 'Registro de facturas' : 'Registro de cotizaciones'}</h2>
        {records.length > 0 && (
          <div className={styles.scroll}>
            <table>
              <thead>
                <tr>
                  <th>Número</th>
                  <th>Cliente</th>
                  <th>Fecha</th>
                  <th>Estado</th>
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
                        onClick={() => void readDocument(d.id)}
                      >
                        {d.number}
                      </button>
                    </td>
                    <td>{d.customerName}</td>
                    <td>{d.date}</td>
                    <td>{statusLabel[d.status]}</td>
                    <td>
                      {money(d.totalCents)}
                      {!!d.creditedCents && <small>Venta neta {money(d.totalCents - d.creditedCents)}</small>}
                      {!!d.refundDueCents && <small>Por devolver {money(d.refundDueCents)}</small>}
                      {d.type === 'estimate' && d.status === 'approved' && !!d.receivedCents && d.balanceCents != null && (
                        <small>Anticipos {money(d.receivedCents)} · Pendiente {money(d.balanceCents)}</small>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {loading ? (
          <p role="status">Consultando documentos…</p>
        ) : !records.length && !error ? (
          <p>Todavía no hay documentos emitidos.</p>
        ) : null}
        {cursor && (
          <button
            type="button"
            className="btn"
            disabled={loading || lock}
            onClick={() => void loadList(cursor)}
          >
            Cargar más documentos
          </button>
        )}
      </section>
    </main>
  );
}
