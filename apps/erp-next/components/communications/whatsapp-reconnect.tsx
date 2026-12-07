'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { MONITOR_PATH } from '../../lib/messaging-monitor-types';
import { requestReconnect, type ReconnectStatus } from '../../lib/whatsapp-reconnect-client';
import styles from './whatsapp-reconnect.module.css';

const arubaTime = new Intl.DateTimeFormat('es', {
  timeZone: 'America/Aruba', dateStyle: 'medium', timeStyle: 'medium',
});

function pairing(state?: ReconnectStatus | null) {
  return state?.status === 'connecting' || state?.status === 'qr_ready';
}

function canStart(state: ReconnectStatus | null) {
  return !!state?.canReconnect && ['disconnected', 'failed', 'expired'].includes(state.status);
}

function connectionLabel(state: ReconnectStatus | null) {
  switch (state?.status) {
    case 'connected': return state.paused ? 'WhatsApp conectado · envíos en pausa' : 'WhatsApp conectado · envíos activos';
    case 'disconnected': return 'WhatsApp desconectado';
    case 'connecting': case 'qr_ready': return 'Reconexión de WhatsApp en curso';
    case 'expired': return 'El intento de reconexión caducó';
    case 'failed': return 'La reconexión de WhatsApp falló';
    default: return 'Conexión de WhatsApp sin verificar';
  }
}

function message(error: unknown) {
  return error instanceof Error ? error.message : 'No se pudo verificar la conexión.';
}

// Mount per signed-in operator. No pairing material survives closing the dialog or changing accounts.
type PanelProps = { uid: string; compact?: boolean; onManagedConnection?: (uid: string) => void };

export function WhatsAppReconnectPanel(props: PanelProps) {
  return <ConnectionPanel key={props.uid} {...props} />;
}

function ConnectionPanel({ uid, compact = false, onManagedConnection }: PanelProps) {
  const [state, setState] = useState<ReconnectStatus | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    if (open) return;
    const controller = new AbortController();
    let inFlight = false;
    async function read() {
      if (document.hidden || inFlight) return;
      inFlight = true;
      try {
        const result = await requestReconnect(uid, { action: 'status' }, controller.signal);
        if (!controller.signal.aborted) {
          setState(result.status); setError('');
          if (result.status.status !== 'unknown') onManagedConnection?.(uid);
        }
      } catch (e) {
        if (!controller.signal.aborted) { setState(null); setError(message(e)); }
      } finally { inFlight = false; }
    }
    void read();
    const timer = window.setInterval(read, 60000);
    document.addEventListener('visibilitychange', read);
    return () => { controller.abort(); window.clearInterval(timer); document.removeEventListener('visibilitychange', read); };
  }, [uid, open, refresh, onManagedConnection]);

  const monitorLink = compact ? <a className={styles.monitorLink} href={MONITOR_PATH}>Conexión de WhatsApp</a> : null;
  // Keep the monitor reachable from the standalone inbox even when there is no incident.
  if (compact && !open && (!state || state.status === 'unknown' || (state.status === 'connected' && !state.paused))) return monitorLink;
  const resume = !!state?.ownAttempt && state.canReconnect && pairing(state);
  const hasAction = canStart(state) || resume;
  return <section className={styles.panel} aria-label="Conexión de WhatsApp">
    <div><strong>{connectionLabel(state)}</strong>
      {error ? <p role="status">{error}</p> : null}
      {state?.status === 'connected' && !state.paused && state.cutoffAtMs
        ? <p>Envíos nuevos desde el {arubaTime.format(state.cutoffAtMs)} (Aruba).</p> : null}
      {pairing(state) && !state?.ownAttempt ? <p>Otro operador está atendiendo la reconexión.</p> : null}
      {state && !state.canReconnect && ['failed', 'expired', 'disconnected'].includes(state.status)
        ? <p>Un operador autorizado puede volver a vincular la cuenta.</p> : null}
    </div>
    {monitorLink}
    {hasAction ? <button type="button" className={styles.action} onClick={() => setOpen(true)}>
      {resume ? 'Continuar reconexión' : 'Reconectar WhatsApp'}
    </button> : null}
    {!compact && !hasAction ? <button type="button" className={styles.secondary} onClick={() => setRefresh(n => n + 1)}>Comprobar conexión</button> : null}
    {open && state ? <PairingDialog uid={uid} initial={state} onClose={() => setOpen(false)} /> : null}
  </section>;
}

function PairingDialog({ uid, initial, onClose }: { uid: string; initial: ReconnectStatus; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const live = useRef(initial);
  const [status, setStatus] = useState(initial);
  const [qr, setQr] = useState<{ value: string; expires: number } | null>(null);
  const [error, setError] = useState('');
  const [startError, setStartError] = useState('');
  const [busy, setBusy] = useState(false);
  const currentStart = useRef<AbortController | null>(null);
  const poll = useRef<AbortController | null>(null);
  const requestId = useRef('');

  const update = useCallback((next: ReconnectStatus) => {
    live.current = next;
    setStatus(next);
  }, []);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { currentStart.current?.abort(); element?.close(); };
  }, []);

  useEffect(() => {
    if (!qr) return;
    const timer = window.setTimeout(() => setQr(null), Math.max(0, qr.expires - performance.now()));
    return () => window.clearTimeout(timer);
  }, [qr]);

  useEffect(() => {
    if (busy) return;
    let stopped = false;
    let verifyStatus = false;
    let timer: number;
    async function read() {
      if (document.hidden || stopped || poll.current) return;
      const controller = new AbortController();
      poll.current = controller;
      const current = live.current;
      const attemptId = !verifyStatus && current.ownAttempt && current.canReconnect && pairing(current) ? current.attemptId : null;
      const started = performance.now();
      try {
        const result = await requestReconnect(uid, attemptId ? { action: 'qr', attemptId } : { action: 'status' }, controller.signal);
        if (stopped || controller.signal.aborted) return;
        verifyStatus = false;
        update(result.status);
        if (!canStart(result.status)) setStartError('');
        const expires = started + (result.qr?.lifetimeMs ?? 0);
        setQr(result.qr && expires > performance.now() ? { value: result.qr.value, expires } : null);
        setError('');
      } catch (e) {
        if (!stopped && !controller.signal.aborted) {
          verifyStatus = true;
          setQr(null); setError(message(e));
        }
      } finally {
        if (poll.current === controller) poll.current = null;
        if (!stopped && !controller.signal.aborted && !document.hidden) {
          timer = window.setTimeout(read, pairing(live.current) ? 2500 : 10000);
        }
      }
    }
    function visibility() {
      window.clearTimeout(timer);
      poll.current?.abort();
      poll.current = null;
      setQr(null);
      if (!document.hidden) void read();
    }
    void read();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      poll.current?.abort();
      poll.current = null;
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [uid, busy, update]);

  async function start() {
    if (currentStart.current || !canStart(live.current) || document.hidden) return;
    const controller = new AbortController();
    currentStart.current = controller;
    poll.current?.abort();
    setBusy(true); setQr(null); setError(''); setStartError('');
    try {
      requestId.current ||= crypto.randomUUID();
      const result = await requestReconnect(uid, { action: 'start', requestId: requestId.current }, controller.signal);
      if (controller.signal.aborted) return;
      requestId.current = '';
      update(result.status);
    } catch (e) {
      if (!controller.signal.aborted) setStartError(message(e));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      currentStart.current = null;
    }
  }

  const connected = status.status === 'connected' && !status.paused && !error;
  return <dialog ref={dialog} className={styles.dialog} aria-labelledby="wa-reconnect-title" onCancel={onClose}>
    <div className={styles.heading}><h2 id="wa-reconnect-title">Reconectar WhatsApp</h2>
      <button type="button" className={styles.secondary} aria-label="Cerrar reconexión" onClick={onClose}>Cerrar</button>
    </div>
    {error || startError ? <p role="alert">{error || startError}</p> : null}
    {connected ? <div role="status"><strong>{connectionLabel(status)}</strong>
      {status.cutoffAtMs ? <p>Se reanudaron los envíos desde el {arubaTime.format(status.cutoffAtMs)} (Aruba).</p> : null}
    </div> : <>
      <p>El ERP enviará únicamente mensajes nuevos a partir del momento en que confirme la reconexión.</p>
      {qr ? <div className={styles.code}>
        <QRCodeSVG value={qr.value} title="Código QR de WhatsApp Business" role="img" aria-label="Código QR de WhatsApp Business" size={236} marginSize={4} />
        <p>En el teléfono principal de DEMAC, abre <strong>WhatsApp Business → Dispositivos vinculados → Vincular un dispositivo</strong> y escanea este código.</p>
      </div> : pairing(status) ? <p role="status">{!status.ownAttempt ? 'Otro operador está atendiendo la reconexión.' : status.canReconnect ? 'Esperando el código o la confirmación del teléfono…' : 'Necesitas permiso para gestionar esta conexión.'}</p>
        : status.status !== 'disconnected' ? <p role="status">{connectionLabel(status)}.</p> : null}
      {canStart(status) ? <button type="button" className={styles.action} disabled={busy} onClick={() => void start()}>
        {busy ? 'Solicitando código…' : 'Generar código QR'}
      </button> : null}
    </>}
  </dialog>;
}
