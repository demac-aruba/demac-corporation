import { navigationGroups } from '../navigation';
import { firebaseClientConfig } from './client-config';
import { browserRevision, currentLogin } from './login-revision';
import { loadFirebaseWebSession, type FirebaseWebSession } from './session';

// AuthProvider also wraps the public website. Do not enroll public pages or frames.
function privatePage() {
  if (window.top !== window || !window.isSecureContext || !window.SharedWorker || !window.BroadcastChannel) return false;
  const path = window.location.pathname.replace(/\/$/, '');
  return path === '/login' || path === '/pruebas' || path === '/quickbooks/connect'
    || path === '/quickbooks/disconnect' || path === '/quickbooks/compare'
    || navigationGroups.some(group => group.items.some(item => path === item.href || path.startsWith(item.href + '/')));
}

const project = 'demac.erp-next.tabs.v1:' + firebaseClientConfig.projectId + ':';
const timeoutMs = 1500;

function connect(request: string) {
  return new SharedWorker('/erp-tabs-v1.js', project + request);
}

/** Only a server-verified tab may respond. The broadcast carries just a random
 * request ID. Open a private port on demand, with no worker on ordinary loads. */
export function offerSession(uid: string, revision: string) {
  let channel: BroadcastChannel | undefined;
  function start() {
    if (channel || !privatePage() || !currentLogin(revision)) return;
    try {
      channel = new BroadcastChannel(project + revision);
      channel.onmessage = ({ data }) => {
        if (typeof data !== 'string' || !/^[a-f0-9-]{36}$/.test(data) || !privatePage() || !currentLogin(revision)) return;
        try {
          const worker = connect(data);
          const timer = window.setTimeout(() => worker.port.close(), timeoutMs);
          worker.port.onmessage = ({ ports: [reply] }) => {
            window.clearTimeout(timer);
            worker.port.close();
            if (!reply) return;
            try {
              const session = loadFirebaseWebSession();
              if (channel && privatePage() && session?.uid === uid && session.browserRevision === revision) {
                reply.postMessage(session);
              }
            } catch { /* A storage failure cannot authorize another tab. */ }
            finally { reply.close(); }
          };
          worker.port.postMessage('offer');
        } catch { /* The requester will fall back to sign-in. */ }
      };
    } catch { stop(); }
  }
  function stop() {
    channel?.close();
    channel = undefined;
  }
  start();
  window.addEventListener('pagehide', stop);
  window.addEventListener('pageshow', start);
  return () => {
    window.removeEventListener('pagehide', stop);
    window.removeEventListener('pageshow', start);
    stop();
  };
}

export function requestTabSession(): Promise<FirebaseWebSession | null> {
  const revision = browserRevision();
  if (!revision?.startsWith('active:') || !privatePage()) return Promise.resolve(null);
  return new Promise(resolve => {
    let worker: SharedWorker;
    let reply: MessagePort | undefined;
    const timer = window.setTimeout(() => finish(null), timeoutMs);
    function finish(session: FirebaseWebSession | null) {
      window.clearTimeout(timer);
      worker?.port.close();
      reply?.close();
      resolve(session);
    }
    try {
      const request = crypto.randomUUID();
      worker = connect(request);
      worker.onerror = () => finish(null);
      worker.port.onmessage = ({ data, ports: [port] }) => {
        if (data === 'listening' && currentLogin(revision)) {
          try {
            const channel = new BroadcastChannel(project + revision);
            channel.postMessage(request);
            channel.close();
          } catch { finish(null); }
          return;
        }
        if (!port) return finish(null);
        reply = port;
        port.onmessage = ({ data }) => {
          if (data?.browserRevision === revision && currentLogin(revision) && privatePage()) finish(data);
        };
      };
      worker.port.postMessage('request');
    } catch { finish(null); }
  });
}
