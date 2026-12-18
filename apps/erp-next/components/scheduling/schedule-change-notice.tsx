'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createOfficeLifecycleRequestId,
  getOfficeChangeRecipients,
  OfficeBookingRequestError,
  officeBookingOutcomeUnknown,
  sendOfficeChangeNotification,
  type OfficeChangeRecipients,
  type OfficeScheduleChange,
} from '../../lib/office-booking-authority';
import { ChargeIcon } from './appointment-charge-icons';
import { useBookingDialog } from './use-booking-dialog';
import styles from './schedule-change-notice.module.css';

type Row = {
  change: OfficeScheduleChange;
  options?: OfficeChangeRecipients;
  selected: string[];
  queued: number;
  loading?: boolean;
  error?: string;
  retryId?: string;
};

type Props = {
  changes: OfficeScheduleChange[];
  uid: string;
  onClose: (summary: string) => void;
};

function queueLabel(count: number) {
  return count === 1 ? '1 mensaje en cola' : `${count} mensajes en cola`;
}

const roleLabels = new Map([
  ['customer / owner', 'Propietario / cliente'], ['contact', 'Contacto'], ['property contact', 'Persona de contacto'],
]);

function contactLabel(role: string, phone: string) {
  const number = phone.replace(/^297(\d{3})(\d{4})$/, '+297 $1 $2');
  return [roleLabels.get(role?.trim().toLowerCase()) ?? role, number].filter(Boolean).join(' · ');
}

function sendError(cause: unknown) {
  const reason = cause instanceof OfficeBookingRequestError ? cause.reason : undefined;
  if (reason === 'whatsapp-disabled') return 'Los envíos de WhatsApp están desactivados. La cita ya se guardó.';
  if (reason === 'whatsapp-provider-unsupported') return 'El proveedor de WhatsApp configurado no admite avisos de cambio de horario.';
  return 'No se aceptó la solicitud. Vuelve a revisar los contactos de esta cita.';
}

function when(date: string, time: string, includeDate = true) {
  const [hour, minute] = time.split(':').map(Number);
  const clock = `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
  if (!includeDate) return clock;
  const day = new Date(`${date}T12:00:00Z`).toLocaleDateString('es', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'America/Aruba',
  });
  return `${day} · ${clock}`;
}

/** The schedule is already settled. Only the explicit send button can enqueue a message. */
export function ScheduleChangeNotice({ changes, uid, onClose }: Props) {
  const [rows, setRows] = useState<Row[]>(() => changes.map(change => ({ change, selected: [], queued: 0, loading: true })));
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const reads = useRef<AbortController | null>(null);
  const update = useCallback((change: OfficeScheduleChange, patch: Partial<Row>) => {
    setRows(current => current.map(row => row.change === change ? { ...row, ...patch } : row));
  }, []);
  const read = useCallback(async (change: OfficeScheduleChange) => {
    const signal = reads.current?.signal;
    if (!signal || signal.aborted) return;
    update(change, { loading: true, error: undefined, selected: [] });
    try {
      const options = await getOfficeChangeRecipients(change, uid, signal);
      if (!signal.aborted) update(change, { options, loading: false, queued: options.queuedCount });
    } catch {
      if (!signal.aborted) update(change, { loading: false, error: 'No se pudieron verificar los contactos de esta cita.' });
    }
  }, [uid, update]);
  useEffect(() => {
    const controller = new AbortController();
    reads.current = controller;
    changes.forEach(change => void read(change));
    return () => controller.abort();
  }, [changes, read]);

  const queued = rows.reduce((sum, row) => sum + row.queued, 0);
  const selected = rows.reduce((sum, row) => sum + row.selected.length, 0);
  const close = () => {
    if (inFlight.current) return;
    onClose([
      queued && `${queueLabel(queued)} por WhatsApp.`,
      rows.some(row => row.retryId) ? 'Hay solicitudes sin verificar. Revisa la cola de WhatsApp.'
        : !queued && 'No se agregaron avisos a la cola de WhatsApp.',
    ].filter(Boolean).join(' '));
  };
  const dialog = useBookingDialog(close, sending);
  const disabled = sending || !selected || rows.some(row => row.loading);
  const send = async () => {
    if (disabled || inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    const results = await Promise.all(rows.map(async row => {
      if (!row.selected.length || row.queued || !row.options) return row;
      const requestId = row.retryId ?? createOfficeLifecycleRequestId('change-notice');
      try {
        const result = await sendOfficeChangeNotification(row.change, row.selected, requestId, uid);
        return { ...row, queued: result.queuedCount, selected: [], error: undefined, retryId: undefined };
      } catch (cause) {
        // A lost acknowledgement may follow a successful commit. Freeze both
        // the request ID and the original recipients for an exact manual retry.
        if (officeBookingOutcomeUnknown(cause)) return {
          ...row, retryId: requestId, error: 'No se pudo verificar la solicitud. Vuelve a pulsar Enviar para comprobarla con los mismos contactos.',
        };
        return { ...row, selected: [], retryId: undefined, error: sendError(cause) };
      }
    }));
    inFlight.current = false;
    setSending(false);
    if (results.some(row => row.error)) {
      setRows(results);
      return;
    }
    onClose(`${queueLabel(results.reduce((sum, row) => sum + row.queued, 0))} por WhatsApp.`);
  };

  return <div className={styles.overlay}>
    <aside className={styles.dialog} ref={dialog} role="dialog" aria-modal="true" data-schedule-change-notice
      aria-labelledby="change-notice-title" aria-describedby="change-notice-help" tabIndex={-1}>
      <header>
        <div className={styles.saved}><ChargeIcon name="check"/> Cambio guardado</div>
        <h2 id="change-notice-title">¿Avisar del nuevo horario por WhatsApp?</h2>
        <p id="change-notice-help">Elige a quién avisar. Si ya acordaste el cambio por teléfono, puedes omitir este paso.</p>
      </header>
      <div className={styles.body}>
        {rows.map(({ change, options, selected: keys, loading, error, retryId, queued: count }, index) => {
          const hold = options?.status === 'temporary_hold';
          return <section key={change.appointmentId} data-change-appointment={change.appointmentId}
            aria-label={options?.customerName || `Cita ${index + 1}`}>
            <div className={styles.appointment}>
              <div className={styles.name}>
                <h3>{options?.customerName || `Cita ${index + 1}`}</h3>
                {hold && <span className={styles.hold}>Reserva temporal</span>}
              </div>
              {options && <div className={styles.time}>
                <span>{when(options.previousDate, options.previousTime, options.previousDate !== options.date)}</span>
                <span aria-hidden="true">→</span>
                <strong>{when(options.date, options.time)}</strong>
              </div>}
              {hold && <p>El aviso indica que el horario es provisional. La reserva sigue sin confirmar.</p>}
            </div>
            {loading ? <div className={styles.info} role="status">Buscando contactos…</div>
              : count ? <div className={styles.saved} role="status"><ChargeIcon name="check"/>{queueLabel(count)}</div>
              : <>
                {error && <div role="alert" className={styles.error}>{error}
                  {!retryId && <button type="button" disabled={sending} onClick={() => void read(change)}>Reintentar</button>}
                </div>}
                {(!error || retryId) && options && (!options.recipients.length
                  ? <div className={styles.info}>No hay contactos disponibles para WhatsApp.</div>
                  : options.recipients.map(recipient => {
                    const key = recipient.recipientKey;
                    const checked = keys.includes(key);
                    return <div className={styles.contact} key={key}>
                      <label>
                        <input type="checkbox" aria-label={`Avisar a ${recipient.name}`} checked={checked} disabled={sending || Boolean(retryId)}
                          onChange={() => update(change, { selected: checked ? keys.filter(k => k !== key) : [...keys, key] })} />
                        <div>
                          <div className={styles.name}>
                            <strong>{recipient.name}</strong>
                            {recipient.originalConfirmation && <span className={styles.original}>Confirmación inicial</span>}
                          </div>
                          <div className={styles.phone}>{contactLabel(recipient.role, recipient.phone)}</div>
                        </div>
                      </label>
                      <details>
                        <summary>Ver mensaje</summary>
                        <p>{recipient.message}</p>
                      </details>
                    </div>;
                  }))}
              </>}
          </section>;
        })}
      </div>
      <footer>
        <button type="button" disabled={sending} onClick={close}>{queued || rows.some(row => row.retryId) ? 'Cerrar' : 'Omitir'}</button>
        <button type="button" className={styles.send} disabled={disabled} onClick={() => void send()}>
          <ChargeIcon name="whatsapp"/>{sending ? 'Solicitando envío…' : `Enviar por WhatsApp (${selected})`}
        </button>
      </footer>
    </aside>
  </div>;
}
