'use client';

import { firebaseClientConfig } from './firebase/client-config';
import { firebaseTransportUrl } from './firebase/isolated-preview';
import { loadFirebaseWebSession, requireFirebaseWebSession } from './firebase/session';

import { commercialWorkspaceEnabled } from './commercial-feature';

export { commercialWorkspaceEnabled };

export class CommercialRequestError extends Error {
  constructor(public code: string, message: string, public uncertain = false) {
    super(message);
    this.name = 'CommercialRequestError';
  }
}

export async function commercialRequest<T>(action: string, data: object = {}, requestId?: string, expectedUid?: string): Promise<T> {
  if (!commercialWorkspaceEnabled) throw new CommercialRequestError('disabled', 'El módulo comercial todavía no está habilitado.');
  const session = await requireFirebaseWebSession();
  if (expectedUid && session.uid !== expectedUid) throw new CommercialRequestError('session-changed', 'La sesión cambió. Abre la pantalla con el usuario correspondiente.');
  const url = firebaseTransportUrl(`https://us-central1-${firebaseClientConfig.projectId}.cloudfunctions.net/commercialWorkspace`);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      headers: { Authorization: `Bearer ${session.idToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, data, ...(requestId ? { requestId } : {}) }),
      signal: AbortSignal.timeout(45_000),
    });
  } catch {
    throw new CommercialRequestError('unavailable', 'No se pudo confirmar el resultado de la solicitud.', Boolean(requestId));
  }
  if (loadFirebaseWebSession()?.uid !== session.uid) {
    throw new CommercialRequestError('session-changed', 'La sesión cambió. Vuelve a abrir esta pantalla.', Boolean(requestId));
  }
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || result.ok !== true || !result.data || typeof result.data !== 'object') {
    const code = typeof result?.error?.code === 'string' ? result.error.code : 'unavailable';
    const message = typeof result?.error?.message === 'string' ? result.error.message : 'No se pudo verificar la respuesta del ERP.';
    throw new CommercialRequestError(code, message, Boolean(requestId && (response.status >= 500 || response.status === 408 || response.ok)));
  }
  if (loadFirebaseWebSession()?.uid !== session.uid) throw new CommercialRequestError('session-changed', 'La sesión cambió. Vuelve a abrir esta pantalla.', Boolean(requestId));
  return result.data as T;
}
