import { navigationGroups } from '../navigation';
import { firebaseClientConfig } from './client-config';
import { browserRevision, currentLogin } from './login-revision';
import { loadFirebaseWebSession, type FirebaseWebSession } from './session';

// AuthProvider also wraps the public website. Do not enroll public pages or frames.
function privatePage() {
  if (window.top !== window || !window.isSecureContext || !window.SharedWorker) return false;
  const path = window.location.pathname.replace(/\/$/, '');
  return path === '/login' || path === '/pruebas' || path === '/quickbooks/connect'
    || path === '/quickbooks/disconnect' || path === '/quickbooks/compare'
    || navigationGroups.some(group => group.items.some(item => path === item.href || path.startsWith(item.href + '/')));
}

function connect(revision: string) {
  return new SharedWorker('/erp-tabs-v1.js', 'erp:' + firebaseClientConfig.projectId + ':' + revision);
}

/** Only a server-verified tab may respond. No principal, UI state or draft crosses tabs. */
export function offerSession(uid: string, revision: string) {
  let worker: SharedWorker | undefined;
  function start() {
    if (worker || !privatePage() || !currentLogin(revision)) return;
    try {
      worker = connect(revision);
      worker.port.onmessage = ({ ports: [reply] }) => {
        if (!reply) return;
        try {
          const session = loadFirebaseWebSession();
          if (worker && privatePage() && session?.uid === uid && session.browserRevision === revision) {
            reply.postMessage(session);
          }
        } finally { reply.close(); }
      };
      worker.port.postMessage('ready');
    } catch { stop(); }
  }
  function stop() {
    worker?.port.postMessage('leave');
    worker?.port.close();
    worker = undefined;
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
    const replies: MessagePort[] = [];
    const timer = window.setTimeout(() => finish(null), 1500);
    function finish(session: FirebaseWebSession | null) {
      window.clearTimeout(timer);
      worker?.port.close();
      for (const port of replies) port.close();
      resolve(session);
    }
    try {
      worker = connect(revision);
      worker.onerror = () => finish(null);
      worker.port.onmessage = ({ ports: [port] }) => {
        if (!port) return finish(null);
        replies.push(port);
        port.onmessage = ({ data }) => {
          if (data?.browserRevision === revision && currentLogin(revision) && privatePage()) finish(data);
        };
      };
      worker.port.postMessage('request');
    } catch { finish(null); }
  });
}
