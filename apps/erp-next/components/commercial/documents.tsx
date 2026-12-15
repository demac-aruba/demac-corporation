'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { CommercialRequestError, commercialRequest } from '@/lib/commercial-workspace';
import { loadFirebaseWebSession } from '@/lib/firebase/session';
import { isAuthenticatedRouteAllowed } from '@/lib/role-routing';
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

export function CommercialPayments() {
  const { principal } = useAuth();
  const [type, setType] = useState<DocumentType>('invoice');
  if (!isAuthenticatedRouteAllowed('/payments', principal.role))
    return <p role="alert">Necesitas acceso a cobros y anticipos.</p>;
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
const fallbackError = (e: unknown) => (e instanceof Error ? e.message : 'No se pudo completar la solicitud.');

function Workspace({ type, uid, changeCollection }: {
  type: DocumentType;
  uid: string;
  changeCollection?: (type: DocumentType) => void;
}) {
  const [access, setAccess] = useState<DocumentAccess | null>(null),
    [records, setRecords] = useState<CommercialDocument[]>([]);
  const [cursor, setCursor] = useState(''),
    [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<DocumentRead | null>(null),
    [reading, setReading] = useState(false);
  const [lookup, setLookup] = useState('');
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
          if (changeCollection && (result.document.type !== type || result.document.id !== id))
            throw Error('Verifica el número y el tipo de documento seleccionado.');
          if (changeCollection) setLookup(result.document.number);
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
    [active, type, changeCollection],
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
  function selectDocument(id: string) {
    if (lock) return;
    if (changeCollection) setLookup(id);
    setNotice('');
    if (access) setError('');
    void readDocument(id);
  }
  return (
    <main className={styles.workspace}>
      <header className={styles.head}>
        <div>
          <h1>{changeCollection ? 'Cobros y anticipos' : type === 'invoice' ? 'Facturas' : 'Cotizaciones'}</h1>
        </div>
        <div className={styles.actions}>
          {changeCollection ? (
            <>
              <button type="button" className={type === 'invoice' ? 'btn primary' : 'btn'}
                aria-pressed={type === 'invoice'} disabled={lock || editor} onClick={() => changeCollection('invoice')}>
                Facturas
              </button>
              <button type="button" className={type === 'estimate' ? 'btn primary' : 'btn'}
                aria-pressed={type === 'estimate'} disabled={lock || editor} onClick={() => changeCollection('estimate')}>
                Cotizaciones
              </button>
            </>
          ) : (
            <>
              <a className="btn" href="/catalog/">Catálogo</a>
              <a className="btn" href="/expenses/accounts/">Plan de cuentas</a>
            </>
          )}
          <button type="button" className="btn" disabled={lock || loading} onClick={reopen}>
            Actualizar
          </button>
          {!changeCollection && access?.canSell && (
            <button type="button" className="btn primary" disabled={lock} onClick={start}>
              Nueva {documentLabel[type].toLowerCase()}
            </button>
          )}
        </div>
      </header>
      {changeCollection && !editor && (
        <form className={styles.panel} onSubmit={(event) => {
          event.preventDefault();
          const id = lookup.trim().toUpperCase();
          if (id && !reading) selectDocument(id);
        }}>
          <p>{type === 'invoice'
            ? 'Abre una factura para verificar el saldo y registrar el pago. Los cobros de citas se registran desde la cita.'
            : 'Abre una cotización aprobada para registrar un anticipo. Si ya se convirtió, consulta la factura vinculada.'}</p>
          <div className={styles.actions}>
            <label>Número de {documentLabel[type].toLowerCase()}
              <input name="number" required maxLength={80} autoComplete="off" disabled={lock || reading}
                value={lookup} onChange={(event) => setLookup(event.target.value)}
                pattern=".*\S.*" placeholder={type === 'invoice' ? 'DEMAC-INV-AAAA-000001' : 'DEMAC-EST-AAAA-000001'} />
            </label>
            <button className="btn" type="submit" disabled={lock || reading}>Buscar por número</button>
          </div>
        </form>
      )}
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
                        onClick={() => selectDocument(d.id)}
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
