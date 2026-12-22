import { firebaseClientConfig } from './client-config';

// Only a non-authorizing change marker survives the tab. It contains no account
// data, cannot be exchanged for credentials and is never sent to Firebase.
export const REVISION_KEY = 'demac.erp-next.login-change.v1:' + firebaseClientConfig.projectId;

export function browserRevision(): string | null {
  try { return window.localStorage.getItem(REVISION_KEY); }
  catch { return null; }
}

export function currentLogin(revision: unknown) {
  return revision === undefined ? browserRevision() === null
    : typeof revision === 'string' && revision.startsWith('active:') && browserRevision() === revision;
}

export function beginLogin() {
  try {
    const revision = 'active:' + window.crypto.randomUUID();
    window.localStorage.setItem(REVISION_KEY, revision);
    return revision;
  } catch {
    // Where shared storage is unavailable only the ordinary tab session works.
    if (browserRevision() !== null) throw new Error('Browser session storage is unavailable.');
    return undefined;
  }
}

export function endLogin(revision: string | undefined, explicit: boolean) {
  if (!revision || !currentLogin(revision)) return;
  try {
    window.localStorage.setItem(REVISION_KEY, (explicit ? 'logout:' : 'denied:') + window.crypto.randomUUID());
  } catch {
    // Even at quota, removing the marker makes previously tagged sessions stale.
    try { window.localStorage.removeItem(REVISION_KEY); } catch { /* Local lock still runs. */ }
  }
}
