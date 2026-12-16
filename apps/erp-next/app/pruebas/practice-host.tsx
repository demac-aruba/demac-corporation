'use client';

import { useEffect, useRef, useState } from 'react';
import { useAuth } from '@/components/auth/auth-provider';
import { loadFirebaseWebSession, requireFirebaseWebSession } from '@/lib/firebase/session';
import { firebaseClientConfig } from '@/lib/firebase/client-config';

type Result = {
  ok: boolean;
  generation?: string;
  data?: unknown;
  error?: {code: string; message: string};
};
const channels = new Set(['commercial', 'inventory', 'office', 'directory', 'reset']);
const unavailable = 'No se pudo confirmar la operación de prueba. Comprueba el resultado antes de repetirla.';

// The child has no origin, Firebase credentials, storage access or network access.
// All actions use this fixed practice endpoint, never an address from the frame.
async function request(uid: string, channel: string, generation?: string, payload?: object) {
  const session = await requireFirebaseWebSession();
  if (session.uid !== uid || firebaseClientConfig.projectId !== 'demac-corporation') throw Error('Sesión inválida.');
  const response = await fetch('https://us-central1-demac-corporation.cloudfunctions.net/commercialPractice', {
    method: 'POST', cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    headers: { Authorization: 'Bearer ' + session.idToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({channel, generation, payload}), signal: AbortSignal.timeout(45000),
  });
  const result: Result = await response.json();
  if (loadFirebaseWebSession()?.uid !== uid || !result || response.ok !== result.ok ||
      (result.ok && (typeof result.generation !== 'string' || !result.generation ||
        (channel !== 'open' && channel !== 'reset' && generation !== result.generation)))) throw Error(unavailable);
  return {status: response.status, result};
}

export function PracticeHost() {
  const {principal} = useAuth();
  const uid = principal.userId;
  const frame = useRef<HTMLIFrameElement>(null);
  const [src, setSrc] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    let port: MessagePort | undefined;
    let timer: number | undefined;
    function stop(message: string) {
      active = false;
      window.clearTimeout(timer);
      port?.close();
      setSrc('');
      setError(message);
    }
    const nonce = crypto.randomUUID();
    let generation = '';
    function connect(e: MessageEvent) {
      if (!active || !generation || port || e.origin !== 'null' ||
          e.source !== frame.current?.contentWindow || e.data?.nonce !== nonce ||
          e.data?.type !== 'demac-practice' || e.ports.length !== 1) return;
      window.clearTimeout(timer);
      const storageKey = 'demac.practice.v1.' + encodeURIComponent(uid) + '.' + generation;
      const bridge = port = e.ports[0];
      bridge.onmessage = async ({data}) => {
        if (!active || !data || loadFirebaseWebSession()?.uid !== uid) {
          stop('La sesión cambió. Vuelve a iniciar sesión.');
          return;
        }
        if (data.type === 'exit') { window.location.assign('/dashboard/'); return; }
        if (data.type === 'recovery') {
          try {
            if (typeof data.value !== 'string' || data.value.length > 500000) throw Error();
            window.sessionStorage.setItem(storageKey, data.value);
          } catch { stop('No hay espacio para guardar la recuperación de la prueba en esta pestaña.'); }
          return;
        }
        const {id, channel, payload} = data;
        if (!Number.isSafeInteger(id) || !channels.has(channel) || !payload || typeof payload !== 'object') return;
        try {
          const {status, result} = await request(uid, channel, generation, payload);
          if (!active) return;
          if (status === 401 || status === 403 || result.error?.code === 'stale-generation') {
            stop(result.error?.message || 'Actualiza la página para verificar tu sesión de pruebas.');
          } else if (channel === 'reset' && result.ok) {
            active = false;
            bridge.close();
            sessionStorage.removeItem(storageKey);
            window.location.reload();
          } else bridge.postMessage({id, status, result});
        } catch {
          if (active) bridge.postMessage({id, status: 503, result: {ok: false, error: {code:'unavailable', message: unavailable}}});
        }
      };
      try {
        bridge.postMessage({type:'ready', recovery: sessionStorage.getItem(storageKey) || '[]'});
      } catch { stop('Habilita el almacenamiento de sesión para recuperar operaciones interrumpidas.'); }
    }

    setSrc('');
    setError('');
    window.addEventListener('message', connect);
    void request(uid, 'open').then(({result}) => {
      if (!active) return;
      if (!result.ok || !result.generation) return stop(result.error?.message || unavailable);
      generation = result.generation;
      timer = window.setTimeout(() => stop('No se pudo cargar el entorno de pruebas.'), 30000);
      setSrc('/practice-frame.html?bridge=' + nonce);
    }).catch(() => { if (active) stop('No fue posible abrir las pruebas comerciales. Comprueba la conexión y vuelve a intentarlo.'); });
    return () => {
      active = false;
      window.removeEventListener('message', connect);
      window.clearTimeout(timer);
      port?.close();
    };
  }, [uid]);

  if (src && !error) return <iframe ref={frame} src={src} title="DEMAC · Pruebas comerciales"
    referrerPolicy="no-referrer" sandbox="allow-scripts allow-downloads allow-modals allow-forms"
    style={{position:'fixed', inset:0, width:'100%', height:'100%', border:0, background:'#f5f8fa'}} />;

  return <main style={{minHeight:'100dvh', display:'grid', placeItems:'center', padding:24}}>
    <section style={{maxWidth:490}}>
      <small>DEMAC ERP</small>
      <h1>Pruebas comerciales</h1>
      <p role="status">{error || 'Abriendo tus datos de prueba…'}</p>
      {error && <button className="btn primary" onClick={() => window.location.reload()}>Volver a intentar</button>}
      {' '}<a className="btn" href="/dashboard/">Volver al ERP</a>
    </section>
  </main>;
}
