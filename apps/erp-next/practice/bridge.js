// This file runs inside an opaque frame. No real user token or network fallback.
import { openPrint } from './printing';
import { practiceHref } from './ui';

let counter = 0;
const pending = new Map();
const channel = new MessageChannel();
let recovery = new Map();

function persist(next) {
  const value = JSON.stringify([...next]);
  if (value.length > 500000) throw Error('Demasiados datos pendientes de recuperación.');
  channel.port1.postMessage({type:'recovery', value});
  recovery = next;
}

export const practiceStorage = {
  getItem: key => recovery.get(key) ?? null,
  setItem: (key,value) => persist(new Map(recovery).set(key,String(value))),
  removeItem: key => { const next = new Map(recovery); next.delete(key); persist(next); },
};

export function start(render) {
  const nonce = new URLSearchParams(window.location.search).get('bridge');
  if (!nonce || window.parent === window) return;
  channel.port1.onmessage = ({data}) => {
    if (data.type === 'ready') {
      recovery = new Map(JSON.parse(data.recovery));
      render();
      return;
    }
    pending.get(data.id)?.(data);
  };
  window.parent.postMessage({type:'demac-practice', nonce}, window.location.origin, [channel.port2]);
}

function send(channelName, payload, signal) {
  return new Promise((resolve, reject) => {
    const id = ++counter;
    function done() {
      clearTimeout(timer);
      pending.delete(id);
      signal?.removeEventListener('abort', interrupted);
    }
    function interrupted() {
      done();
      reject(new DOMException('Solicitud de prueba interrumpida.', 'AbortError'));
    }
    const timer = setTimeout(interrupted, 52000);
    if (signal?.aborted) return interrupted();
    signal?.addEventListener('abort', interrupted, {once:true});
    pending.set(id, data => { done(); resolve(data); });
    channel.port1.postMessage({id, channel:channelName, payload});
  });
}

async function read(channel, payload) {
  const {result} = await send(channel, payload);
  if (!result.ok) throw Error(result.error?.message || 'No fue posible completar la prueba.');
  return result.data;
}

export const onExit = () => channel.port1.postMessage({type:'exit'});
export const onReset = () => read('reset', {confirm:'REINICIAR'});
export const listFirestoreCollection = collection => read('directory', {collection});
export const getFirestoreDocument = (collection,id) => read('directory', {collection,id});

export function firebaseTransportUrl(url) {
  switch (url) {
    case 'https://us-central1-practice.cloudfunctions.net/commercialWorkspace': return 'commercial';
    case 'https://us-central1-practice.cloudfunctions.net/inventoryAuthority': return 'inventory';
    case 'https://us-central1-practice.cloudfunctions.net/officeBookingAuthority': return 'office';
    default: throw Error('Destino no disponible en pruebas.');
  }
}

export async function practiceFetch(target, options) {
  if (!['commercial','inventory','office'].includes(target) || options.method !== 'POST') throw Error('Operación externa bloqueada.');
  const {status, result} = await send(target, JSON.parse(options.body), options.signal);
  return Response.json(target === 'commercial' || !result.ok ? result : result.data, {status});
}

export const principal = {active:true, role:'super_admin', userId:'demo-office', displayName:'Administración de prueba'};
export const useAuth = () => ({principal, status:'ready', mode:'firebase'});
export const loadFirebasePrincipal = async () => principal;
export const firebaseClientConfig = {projectId:'practice'};
export const loadFirebaseWebSession = () => ({uid:principal.userId, idToken:'practice'});
export const requireFirebaseWebSession = async () => loadFirebaseWebSession();
export const uploadVanToolPhoto = async () => {
  throw Error('En pruebas no se suben fotos al almacén real de archivos.');
};

function route() {
  return new URL('/' + window.location.hash.slice(1), 'https://practice.invalid');
}
function changeRoute(url) {
  const path = new URL(String(url), route());
  window.location.hash = practiceHref(path.pathname + path.search);
}
export const practiceLocation = {
  get href() { return route().href; },
  get search() { return route().search; },
  get pathname() { return route().pathname; },
  hash:'',
  assign: changeRoute,
};
export const practiceHistory = {
  state: null,
  replaceState: (_state, _title, url) => changeRoute(url),
  pushState: (_state, _title, url) => changeRoute(url),
};
export const useSearchParams = () => route().searchParams;
export const useRouter = () => ({ refresh() {} });
export { openPrint };
