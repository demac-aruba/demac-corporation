import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { connect } from 'node:net';
import { inspectSessionStore, safeResult } from './session-check.mjs';

const offlineEvents = new Set(['disconnected', 'logged_out', 'stream_replaced']);
const probeDelayMs = 3000;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Never copy provider output into the health response. It can contain a QR, a
// command line or account identifiers. Only return constants defined here.
function issueCode(error, fallback) {
  if (error?.killed || error?.code === 'ETIMEDOUT') return 'timeout';
  const detail = [error?.code, error?.stderr, error?.message].filter(v => typeof v === 'string').join(' ');
  if (/readonly database|read.only database/i.test(detail)) return 'database_readonly';
  if (/database is locked|store is locked|database is busy/i.test(detail)) return 'locked';
  if (/sync storage limit reached/i.test(detail)) return 'history_limit';
  if (/no space left|database or disk is full|ENOSPC/i.test(detail)) return 'storage_full';
  if (/permission denied|EACCES/i.test(detail)) return 'permission';
  if (/database disk image is malformed|not a database/i.test(detail)) return 'database_invalid';
  if (/no such table/i.test(detail)) return 'schema';
  if (/unable to open database|disk I.O error/i.test(detail)) return 'database_access';
  if (/not authenticated|logged out|session revoked/i.test(detail)) return 'unlinked';
  if (/connection refused|no such host|network is unreachable|handshake timeout/i.test(detail)) return 'network';
  return fallback;
}

export function verifiedAccount(status) {
  if (status?.authenticated !== true) return null;
  const jid = /^(\d{8,15})(?::\d+)?@s\.whatsapp\.net$/.exec(status.linked_jid || '');
  const phone = /^\+?(\d{8,15})$/.exec(status.phone || '');
  if ((status.linked_jid && !jid) || (status.phone && !phone) || (jid && phone && jid[1] !== phone[1])) return null;
  return jid?.[1] || phone?.[1] || null;
}

// Drop all plain-text output. Even malformed or overlong lines can contain a credential.
export function listenEvents(stream, receive) {
  let partial = '';
  let oversized = false;
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    const parts = chunk.split('\n');
    for (let i = 0; i < parts.length; i++) {
      if (!oversized && partial.length + parts[i].length <= 8192) partial += parts[i];
      else oversized = true;
      if (i === parts.length - 1) break;
      if (!oversized && partial.startsWith('{')) {
        let record;
        try { record = JSON.parse(partial); } catch { /* non-event diagnostic */ }
        if (typeof record?.event === 'string') receive(record);
      }
      partial = '';
      oversized = false;
    }
  });
}

export function startWacli({ binary, store, webhookSecret, port, mode, onEvent, onExit }) {
  const options = mode === 'auth'
    ? ['auth', '--idle-exit', '2s', '--history-days', '1', '--history-max-per-chat', '1']
    : ['sync', '--follow', '--download-media', '--max-reconnect', '0', '--stale-threshold', '2m',
        '--presence-mode', 'quiet', '--send-spacing', '2s-5s', '--max-db-size', '2GB',
        '--webhook', `http://127.0.0.1:${port}/v1/events`, '--webhook-allow-private',
        '--webhook-secret', webhookSecret, '--webhook-events', 'message,receipt'];
  const child = spawn(binary, ['--store', store, '--events', ...options], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C.UTF-8' },
  });
  let closed = false;
  child.once('error', () => {}); // 'close' follows either exit or spawn failure.
  listenEvents(child.stderr, onEvent);
  child.once('close', () => { closed = true; onExit(); });
  return (hard = false) => {
    if (closed) return;
    child.kill(hard ? 'SIGKILL' : 'SIGINT');
    if (!hard) setTimeout(() => { if (!closed) child.kill('SIGKILL'); }, 5000).unref();
  };
}

export async function hasSendSocket(store) {
  const socketPath = path.join(store, '.send.sock');
  if (!(await lstat(socketPath).catch(() => null))?.isSocket()) return false;
  // SIGKILL can leave a socket inode from a dead daemon. A connection to the local
  // delegate verifies it is listening; no WhatsApp operation is submitted.
  return new Promise(resolve => {
    const socket = connect(socketPath);
    const done = (value) => { socket.destroy(); resolve(value); };
    socket.setTimeout(500, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

// WhatsApp can revoke a link while leaving its credential row behind. Bootstrap the
// new link privately. Restore only its credential DB under the same flock wacli uses.
// sqlite3_backup commits atomically, including WAL pages. The history/index database
// and media directory are never opened by this operation.
const transferSession = `
import fcntl, os, pathlib, re, sqlite3, sys
source, target = map(pathlib.Path, sys.argv[1:3])
phone = sys.argv[3]
os.umask(0o077)
def account(db):
    rows = db.execute("SELECT jid FROM whatsmeow_device LIMIT 2").fetchall()
    if not rows: return None
    if len(rows) != 1: raise ValueError("ambiguous account")
    match = re.fullmatch(r"(\\d{8,15})(?::\\d+)?@s\\.whatsapp\\.net", rows[0][0])
    if not match: raise ValueError("unsupported account")
    return match.group(1)
with open(target / "LOCK", "a+") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    staged = sqlite3.connect((source / "session.db").as_uri() + "?mode=ro", uri=True, timeout=2)
    if account(staged) != phone: raise ValueError("account mismatch")
    dest = target / "session.db"
    revoked = target / "SESSION_REVOKED"
    if dest.exists() and dest.stat().st_size:
        previous = sqlite3.connect(dest.as_uri() + "?mode=ro", uri=True, timeout=2)
        old = account(previous)
        previous.close()
        if old and (old != phone or not revoked.is_file()): raise ValueError("active or unrelated account")
    restored = sqlite3.connect(dest, timeout=2)
    staged.backup(restored)
    restored.close()
    staged.close()
    revoked.unlink(missing_ok=True)
`;

const run = promisify(execFile);
const stagePrefix = '.erp-wacli-pairing-';
export async function createPairingStore(store, expectedAccount) {
  // Only closed, interrupted sessions can exist at startup; the systemd control
  // group stops all previous children before this process can take over.
  for (const entry of await readdir(store, { withFileTypes: true })) {
    if (entry.isDirectory() && /^\.erp-wacli-pairing-[A-Za-z0-9]{6}$/.test(entry.name))
      await rm(path.join(store, entry.name), { recursive: true, force: true });
  }
  let staged = null;
  async function clear() {
    if (staged) await rm(staged, { recursive: true, force: true });
    staged = null;
  }
  return {
    get path() { return staged; },
    recoveryPending: await lstat(path.join(store, '.erp-session-recovery-pending'))
      .then(() => true, error => error?.code !== 'ENOENT'),
    inspectStore: mode => inspectSessionStore(store, expectedAccount, mode),
    async prepare() {
      await clear();
      staged = await mkdtemp(path.join(store, stagePrefix));
    },
    async adopt() {
      try {
        if (!staged) return false;
        await run('/usr/bin/python3', ['-I', '-c', transferSession, staged, store, expectedAccount], {
          timeout: 8000, env: { PATH: '/usr/bin:/bin' },
        });
        return true;
      } finally {
        await clear();
      }
    },
    clear,
  };
}

export class ReconnectSession {
  constructor({ expectedAccount, post, readStatus, checkSocket, launch, pairing = null, inspectStore = null, now = Date.now }) {
    if (!/^\d{8,15}$/.test(expectedAccount || '')) throw new Error('Invalid WACLI_EXPECTED_ACCOUNT.');
    Object.assign(this, { expectedAccount, post, readStatus, checkSocket, launch, pairing, inspectStore, now });
    this.issue = 'none';
    this.recoveryBlocked = pairing?.recoveryPending === true;
    this.storageCheck = this.recoveryBlocked ? 'recovery_unverified' : 'unneeded';
    this.badReads = 0;
    this.syncExits = 0;
    this.recoveryTried = false;
    this.revision = null;
    this.nextProbe = 0;
    this.nextPoll = 0;
    this.sequence = now();
    this.loopBusy = false;
    this.closed = false;
    this.child = null;
    this.connection = null;
    this.approved = null;
    this.outage = false;
    this.attempt = null;
    this.attemptExpires = 0;
    this.pendingQr = null;
    this.failed = false;
    this.phase = 'waiting';
  }

  diagnostics() {
    return {
      worker: this.child?.mode === 'auth' ? 'pair' : this.child?.mode === 'sync' ? 'sync' : 'idle',
      issue: this.issue, storage: this.storageCheck,
      verified: !!this.connection?.verified, attempting: !!this.attempt,
    };
  }

  failAttempt() {
    if (!this.attempt) return;
    this.failed = true;
    this.pendingQr = null;
    this.nextPoll = 0;
  }

  invalidate() {
    this.approved = null;
    this.connection?.abort.abort();
    this.connection = null;
    this.outage = true;
    this.nextPoll = 0;
  }

  stopChild(hard = false) {
    if (!this.child || this.child.stopping) return;
    this.child.stopping = true;
    this.child.stop(hard);
  }

  close() {
    this.closed = true;
    this.invalidate();
    this.stopChild();
    this.pendingQr = null;
  }

  // A fresh UUID belongs to a single live provider socket, independent of queue IDs.
  start(mode) {
    if (this.closed || this.child) return;
    const child = { mode, stopping: false, stop: () => {} };
    this.child = child;
    child.stop = this.launch(mode, (record) => {
      if (this.closed || this.child !== child || child.stopping) return;
      if (record.event === 'error') {
        child.issue = issueCode(record.data, mode === 'auth' ? 'pair_failed' : 'sync_failed');
        this.issue = child.issue;
      }
      if (mode === 'auth') {
        if (record.event === 'qr_code' && this.attempt && this.now() < this.attemptExpires) {
          const qr = record.data?.code;
          if (typeof qr === 'string' && /^[!-~]{8,2048}$/.test(qr)) {
            this.pendingQr = { qr, seq: ++this.sequence, created: this.now() };
            this.nextPoll = 0;
          }
        }
        if (record.event === 'connected') {
          this.pendingQr = null;
          this.phase = 'verifying';
          this.sawScan = true;
          this.stopChild(); // Finish persisting the linked session without waiting for history.
        }
        return;
      }
      if (offlineEvents.has(record.event)) {
        this.issue = record.event === 'logged_out' ? 'unlinked' : 'offline';
        this.invalidate();
        // Cancel delegated sends before this daemon can reconnect and retry a write.
        // Let wacli persist its own revocation marker on logged_out.
        this.stopChild(record.event !== 'logged_out');
      } else if (record.event === 'connected' && !this.connection) {
        this.connection = { id: randomUUID(), abort: new AbortController(), verified: false };
        this.nextPoll = 0;
      }
    }, () => {
      if (this.child !== child) return;
      this.child = null;
      this.nextProbe = this.now() + (child.stopping ? 0 : probeDelayMs);
      if (mode === 'sync') this.invalidate();
      if (!child.stopping) {
        this.issue = child.issue || (mode === 'sync' ? 'sync_exited' : 'pair_failed');
        if (mode === 'sync' && this.attempt && ++this.syncExits >= 3) this.failAttempt();
      }
      if (mode === 'auth' && this.phase === 'pairing') {
        this.failed = true; // No live pairing proof was observed.
        this.pendingQr = null;
      }
    });
  }

  async advanceLocal() {
    if (this.recoveryBlocked) {
      this.failAttempt();
      return;
    }
    if (this.closed || this.now() < this.nextProbe || this.child?.stopping) return;
    if (this.child && (!this.connection || this.connection.verified)) return;
    if (!this.child && this.pairing) {
      if (this.phase === 'verifying' && this.sawScan && this.attempt && this.now() < this.attemptExpires) {
        this.sawScan = false;
        if (!(await this.pairing.adopt().catch(() => false))) this.failed = true;
      } else if (this.pairing.path) {
        await this.pairing.clear();
      }
    }
    const connection = this.connection;
    this.nextProbe = this.now() + probeDelayMs;
    let status;
    try {
      status = await this.readStatus();
      if (typeof status?.authenticated !== 'boolean') throw new Error('Invalid status');
    } catch (error) {
      if (this.closed || this.connection !== connection) return;
      this.issue = issueCode(error, 'status_unavailable');
      this.badReads++;
      // A failed read never means the account is signed out. Diagnose once.
      // Only an unexpired operator request may initiate a protected recovery.
      const recover = this.storageCheck === 'readonly_rollback' &&
        this.attempt && this.revision === this.attempt && this.paused === true &&
        this.now() - this.lastCommandAt < 15000 &&
        this.phase === 'requested' && !this.failed && !this.recoveryTried &&
        this.badReads >= 2 && this.now() + 30000 < this.attemptExpires;
      if (this.inspectStore && !this.child && !connection && (this.storageCheck === 'unneeded' || recover)) {
        if (recover) {
          this.recoveryTried = true;
          this.recoveryBlocked = true;
        }
        this.storageCheck = safeResult(await this.inspectStore(recover ? 'recover' : 'diagnose').catch(() => 'unavailable'));
        if (recover) {
          this.recoveryBlocked = !['recovered_linked', 'recovered_empty', 'readable_linked', 'readable_empty'].includes(this.storageCheck);
          if (this.recoveryBlocked) this.failAttempt();
        }
      }
      if (this.badReads >= 4 && !this.closed) this.failAttempt();
      return;
    }
    this.badReads = 0;
    if (this.closed || this.connection !== connection) return;
    const account = verifiedAccount(status);
    // Unrecognised data, revoked sessions and other company accounts cannot release a send.
    if (account && account !== this.expectedAccount) {
      this.issue = 'account_mismatch';
      this.invalidate();
      this.stopChild();
      if (this.attempt) this.failed = true;
      return;
    }
    if (account === this.expectedAccount) {
      if (!this.child) this.start('sync');
      else if (connection && await this.checkSocket() && this.connection === connection) {
        connection.verified = true;
        this.issue = 'none';
        this.syncExits = 0;
      } else if (connection && this.connection === connection) this.issue = 'socket_wait';
    } else if (!this.child && this.attempt && !this.failed && this.now() < this.attemptExpires) {
      if (this.phase === 'requested' && status?.authenticated === false) {
        try { if (this.pairing) await this.pairing.prepare(); }
        catch (error) {
          this.issue = issueCode(error, 'pair_storage');
          this.failAttempt();
          return;
        }
        if (this.closed || this.now() >= this.attemptExpires) return;
        this.issue = 'none';
        this.sawScan = false;
        this.phase = 'pairing';
        this.start('auth');
      } else if (this.phase === 'verifying' || status?.authenticated === true) {
        this.failed = true;
      }
    } else if (!this.child && status?.authenticated === false) {
      this.outage = true;
      this.issue = 'unlinked';
    }
  }

  observeAttempt(reply) {
    const id = reply.command === 'reconnect' && typeof reply.attemptId === 'string' &&
      Number.isFinite(reply.expiresAtMs) && this.now() < reply.expiresAtMs ? reply.attemptId : null;
    if (id === this.attempt) return;
    if (this.child?.mode === 'auth') this.stopChild();
    this.pendingQr = null;
    this.failed = false;
    this.sawScan = false;
    this.attempt = id;
    this.badReads = 0;
    this.syncExits = 0;
    this.attemptExpires = id ? reply.expiresAtMs : 0;
    this.nextProbe = 0;
    this.phase = id ? 'requested' : 'waiting';
    if (id && this.child?.mode === 'sync') {
      this.invalidate();
      this.stopChild(true);
    }
  }

  permit() {
    return !this.closed && this.connection?.verified && this.approved === this.connection?.id &&
      this.now() < this.permitExpires ? this.connection : null;
  }

  async dispatch(permit, generation, authorize, handOff) {
    if (!permit || this.permit() !== permit || typeof generation !== 'string' || !generation) return null;
    // If Firebase committed the one-use authorization but its reply was lost, this
    // command must remain withheld. Only the verified response permits a physical send.
    const reply = await authorize().catch(() => null);
    if (reply?.ok !== true || reply.authorized !== true || this.permit() !== permit) return null;
    return handOff(permit.abort.signal);
  }

  async tick() {
    if (this.loopBusy || this.closed) return;
    this.loopBusy = true;
    try {
      if (this.approved && this.now() >= this.permitExpires) {
        this.invalidate();
        this.stopChild(true);
      }
      if (this.attempt && this.now() >= this.attemptExpires) {
        this.pendingQr = null;
        if (this.child?.mode === 'auth') this.stopChild();
      }
      await this.advanceLocal();
      if (this.closed || this.now() < this.nextPoll) return;
      const connection = this.connection;
      const qr = this.pendingQr;
      const attempt = this.attempt;
      let report = { action: 'poll' };
      if (this.failed && attempt) report = { action: 'failed', attemptId: attempt };
      else if (qr && attempt && this.now() < qr.created + 17000 && this.now() < this.attemptExpires)
        report = { action: 'qr', attemptId: attempt, seq: qr.seq, qr: qr.qr };
      else if (connection?.verified) {
        report = { action: attempt ? 'connected' : 'poll', account: this.expectedAccount, connectionId: connection.id };
        if (attempt) report.attemptId = attempt;
        else report.live = true;
      } else if (this.outage) report.live = false;
      const reply = await this.post({ ...report, revision: this.revision });
      if (this.closed) return;
      if (reply?.ok !== true || !(reply.revision === null || uuid.test(reply.revision)) || typeof reply.paused !== 'boolean')
        throw new Error('Invalid connector control response.');
      this.revision = reply.revision;
      this.paused = reply.paused;
      this.lastCommandAt = this.now();
      if (qr && report.action === 'qr' && this.pendingQr === qr) this.pendingQr = null;
      this.observeAttempt(reply);
      this.approved = (report.live === true || report.action === 'connected') && !reply.paused && !this.attempt && connection?.verified && this.connection === connection &&
        reply.connectionId === connection.id ? connection.id : null;
      if (this.approved) {
        this.outage = false;
        this.permitExpires = this.now() + 15000;
      }
      this.nextPoll = this.now() + (this.attempt || (connection && !this.approved) ? 750 : 4500);
    } catch {
      // Re-prove a fresh connection after a control failure; no commands cross a blind interval.
      if (this.connection) {
        this.invalidate();
        this.stopChild(true);
      }
      this.approved = null;
      this.nextPoll = this.now() + probeDelayMs;
    } finally {
      this.loopBusy = false;
    }
  }
}
