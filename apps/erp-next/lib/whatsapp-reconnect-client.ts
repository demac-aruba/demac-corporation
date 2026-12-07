'use client';

import { firebaseClientConfig } from './firebase/client-config';
import { firebaseTransportUrl } from './firebase/isolated-preview';
import { requireFirebaseWebSession } from './firebase/session';

const states = ['unknown', 'connected', 'disconnected', 'connecting', 'qr_ready', 'failed', 'expired'] as const;
export type ConnectionState = typeof states[number];

export type ReconnectStatus = {
  status: ConnectionState;
  paused: boolean;
  canReconnect: boolean;
  ownAttempt: boolean;
  attemptId: string | null;
  expiresAtMs: number | null;
  cutoffAtMs: number | null;
  serverAtMs: number;
};

type Request = { action: 'status' } | { action: 'start'; requestId: string } | { action: 'qr'; attemptId: string };
type Qr = { value: string; lifetimeMs: number };

export async function requestReconnect(uid: string, request: Request, signal: AbortSignal): Promise<{ status: ReconnectStatus; qr: Qr | null }> {
  const session = await requireFirebaseWebSession().catch(() => { throw new Error('Vuelve a iniciar sesión en el ERP para comprobar la conexión.'); });
  if (session.uid !== uid) throw new Error('La sesión cambió. Vuelve a abrir el monitor.');
  const url = `https://us-central1-${firebaseClientConfig.projectId}.cloudfunctions.net/whatsappReconnectOperator`;
  const response = await fetch(firebaseTransportUrl(url), {
    method: 'POST',
    headers: { Authorization: `Bearer ${session.idToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  }).catch(() => { throw new Error('No se pudo contactar el servicio de WhatsApp.'); });
  if (!response.ok) {
    if (response.status === 401) throw new Error('Vuelve a iniciar sesión en el ERP.');
    if (response.status === 403) throw new Error('Necesitas permiso para gestionar esta conexión.');
    if (response.status === 409) throw new Error('La conexión cambió. Comprueba su estado antes de continuar.');
    throw new Error('No se pudo verificar la conexión con el servicio de WhatsApp.');
  }
  const body = await response.json();
  if (body?.ok !== true || !states.includes(body.status) || typeof body.paused !== 'boolean'
      || typeof body.canReconnect !== 'boolean' || typeof body.ownAttempt !== 'boolean'
      || !Number.isFinite(body.serverAtMs)) throw new Error('El estado de la conexión no se pudo verificar.');

  // Keep the pairing credential separate from status, including on unexpected server responses.
  const status: ReconnectStatus = {
    status: body.status, paused: body.paused, canReconnect: body.canReconnect, ownAttempt: body.ownAttempt,
    attemptId: typeof body.attemptId === 'string' ? body.attemptId : null,
    expiresAtMs: Number.isFinite(body.expiresAtMs) ? body.expiresAtMs : null,
    cutoffAtMs: Number.isFinite(body.cutoffAtMs) ? body.cutoffAtMs : null,
    serverAtMs: body.serverAtMs,
  };
  const lifetimeMs = Math.min(status.expiresAtMs ?? 0, body.qrExpiresAtMs ?? 0) - status.serverAtMs;
  const qr = request.action === 'qr' && status.ownAttempt && status.canReconnect && status.status === 'qr_ready'
    && status.attemptId === request.attemptId && typeof body.qr === 'string' && body.qr.length > 0
    && body.qr.length <= 2048 && Number.isFinite(lifetimeMs) && lifetimeMs > 0
    ? { value: body.qr, lifetimeMs } : null;
  return { status, qr };
}
