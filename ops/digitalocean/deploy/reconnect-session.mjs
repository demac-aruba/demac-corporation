import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { connect } from 'node:net';
import { inspectSessionStore, safeResult } from './session-check.mjs';

const offlineEvents = new Set(['disconnected', 'logged_out', 'stream_replaced', 'stale', 'reconnecting']);
const probeDelayMs = 3000;
const proofDeadlineMs = 90000;
const permitMs = 15000;
const gracefulStopMs = 20000;
const transientCodes = new Set(['ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);
function transientControl(error) {
  return error?.name === 'TimeoutError' || transientCodes.has(error?.cause?.code) ||
    [429, 502, 503, 504].includes(error?.statusCode);
}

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
  return (hard = false, alreadySignalled = false) => {
    if (closed) return;
    // systemd KillMode=control-group already sent SIGTERM to the provider.
    // A second signal makes wacli exit immediately, before SQLite cleanup.
    if (hard || !alreadySignalled) child.kill(hard ? 'SIGKILL' : 'SIGINT');
    if (!hard) setTimeout(() => { if (!closed) child.kill('SIGKILL'); }, gracefulStopMs).unref();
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
    this.offlinePending = false;
    this.inFlight = 0;
    this.restartDelay = 0;
    this.providerFailures = 0;
    this.controlBackoff = 0;
    this.metrics = { controlTimeouts: 0, controlErrors: 0, softRecoveries: 0, providerDrops: 0,
      proofTimeouts: 0, expiredPermits: 0, forcedStops: 0, ambiguous: 0, slowPolls: 0,
      lastControlMs: 0, maxControlMs: 0, lastLoss: 'none', lastLossAtMs: null };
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
      ...this.metrics, sending: this.inFlight > 0,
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

  newProof() {
    this.connection = { id: randomUUID(), abort: new AbortController(), verified: false };
    this.child.proveBy = this.now() + proofDeadlineMs;
    this.nextProbe = this.nextPoll = 0;
  }

  // Physical writes can outlive their IPC client. Only a positively idle, linked
  // worker may survive a transient control outage. Never replay an authorization.
  lose(reason, retainIdle = false) {
    this.metrics.lastLoss = reason;
    this.metrics.lastLossAtMs = this.now();
    const retain = retainIdle && this.now() < this.retainUntil && !this.inFlight && !this.attempt && (this.connection?.verified || this.offlinePending) &&
      this.child?.mode === 'sync' && !this.child.stopping;
    this.invalidate();
    if (retain) {
      this.child.retained = true;
      this.metrics.softRecoveries++;
      this.offlinePending = true;
      this.newProof();
    } else {
      this.stopChild(this.inFlight > 0 && reason !== 'logged_out' && reason !== 'unknown_delivery');
    }
  }

  stopChild(hard = false, alreadySignalled = false) {
    if (!this.child || this.child.stopping) return;
    this.child.stopping = true;
    if (hard) this.metrics.forcedStops++;
    this.child.stop(hard, alreadySignalled);
  }

  close(alreadySignalled = false) {
    this.closed = true;
    this.invalidate();
    this.stopChild(this.inFlight > 0, alreadySignalled);
    this.pendingQr = null;
  }

  // Each proof interval has its own UUID, even on a retained live transport.
  start(mode) {
    if (this.closed || this.child) return;
    const child = { mode, stopping: false, stop: () => {}, proveBy: this.now() + proofDeadlineMs };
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
        this.metrics.providerDrops++;
        if (record.event !== 'logged_out') {
          this.providerFailures++;
          this.restartDelay = Math.min(60000, probeDelayMs * 2 ** Math.min(5, this.providerFailures - 1));
          if (this.attempt && ++this.syncExits >= 3) this.failAttempt();
        }
        this.lose(record.event);
      } else if (record.event === 'connected') {
        if (this.connection) {
          // Some providers can reconnect without an intermediate disconnected event.
          this.metrics.providerDrops++;
          this.lose('reconnected', true);
        } else this.newProof();
      }
    }, () => {
      if (this.child !== child) return;
      this.child = null;
      this.nextProbe = this.now() + Math.max(child.stopping ? 0 : probeDelayMs, this.restartDelay);
      if (mode === 'sync') this.offlinePending = false;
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
    if (this.child?.mode === 'sync' && !this.connection?.verified && this.now() >= this.child.proveBy) {
      this.issue = this.connection ? 'socket_wait' : 'timeout';
      this.metrics.proofTimeouts++;
      this.restartDelay = Math.min(60000, this.restartDelay * 2 || probeDelayMs);
      if (this.attempt) this.failAttempt();
      this.lose('proof_timeout');
      return;
    }
    if (this.child && !this.connection) return;
    if (this.connection?.verified) {
      const live = this.connection;
      this.nextProbe = this.now() + 30000;
      if (!await this.checkSocket() && live === this.connection) {
        this.issue = 'socket_wait';
        this.lose('socket_lost');
      }
      return;
    }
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
        this.nextProbe = this.now() + 30000;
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
      this.lose('operator');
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
    this.inFlight++;
    try {
      return await handOff(permit.abort.signal);
    } catch (error) {
      this.metrics.ambiguous++;
      // The IPC client has already returned. Cancel the worker's context, wait
      // for it to close, and suppress this command even if it may have succeeded.
      if (this.connection === permit) this.lose('unknown_delivery');
      throw error;
    } finally {
      this.inFlight--;
    }
  }

  async tick() {
    if (this.closed) return;
    // A retained provider needs another real login event after a long blind interval.
    if (this.child?.retained && !this.child.stopping && this.now() >= this.retainUntil)
      this.lose('reproof_timeout');
    // Enforce expiry even while a previous control request is still awaiting I/O.
    if (this.approved && this.now() >= this.permitExpires) {
      this.metrics.expiredPermits++;
      this.lose('expired', true);
    }
    if (this.loopBusy) return;
    this.loopBusy = true;
    let posted = false;
    let connection;
    let started;
    try {
      if (this.attempt && this.now() >= this.attemptExpires) {
        this.pendingQr = null;
        if (this.child?.mode === 'auth') this.stopChild();
      }
      await this.advanceLocal();
      if (this.closed || this.now() < this.nextPoll) return;
      connection = this.connection;
      const qr = this.pendingQr;
      const attempt = this.attempt;
      let report = { action: 'poll' };
      if (this.failed && attempt) report = { action: 'failed', attemptId: attempt };
      else if (qr && attempt && this.now() < qr.created + 17000 && this.now() < this.attemptExpires)
        report = { action: 'qr', attemptId: attempt, seq: qr.seq, qr: qr.qr };
      else if (this.offlinePending) report.live = false;
      else if (connection?.verified) {
        report = { action: attempt ? 'connected' : 'poll', account: this.expectedAccount, connectionId: connection.id };
        if (attempt) report.attemptId = attempt;
        else report.live = true;
      } else if (this.outage) report.live = false;
      started = this.now();
      posted = true;
      // The 4.5 s interval leaves room for a 9 s renewal inside the 15 s lease.
      // QR, grant and ACK operations have independent deadlines and no send retries.
      const timeoutMs = report.live === true && this.approved ? 9000 : 6500;
      const reply = await this.post({ ...report, revision: this.revision }, timeoutMs);
      if (this.closed || (connection && this.connection !== connection)) return;
      if (this.child?.retained && this.now() >= this.retainUntil) {
        this.lose('reproof_timeout');
        return;
      }
      if (this.approved && this.now() >= this.permitExpires) {
        this.metrics.expiredPermits++;
        this.lose('expired', true);
        return;
      }
      if (reply?.ok !== true || !(reply.revision === null || uuid.test(reply.revision)) || typeof reply.paused !== 'boolean')
        throw new Error('Invalid connector control response.');
      if (report.live === false && reply.paused) this.offlinePending = false;
      this.controlBackoff = 0;
      this.revision = reply.revision;
      this.paused = reply.paused;
      this.lastCommandAt = this.now();
      if (qr && report.action === 'qr' && this.pendingQr === qr) this.pendingQr = null;
      this.observeAttempt(reply);
      if (this.approved && (reply.paused || reply.connectionId !== connection?.id)) {
        this.lose('permission_lost');
        return;
      }
      this.approved = (report.live === true || report.action === 'connected') && !reply.paused && !this.attempt && connection?.verified && this.connection === connection &&
        reply.connectionId === connection.id ? connection.id : null;
      if (this.approved) {
        this.outage = false;
        this.permitExpires = this.now() + permitMs;
        this.retainUntil = this.now() + 60000;
        this.child.retained = false;
        this.providerFailures = this.restartDelay = 0;
      }
      this.nextPoll = this.now() + (this.attempt || (connection && !this.approved) ? 750 : 4500);
    } catch (error) {
      if (this.closed || (connection && this.connection !== connection)) return;
      const transient = posted && transientControl(error);
      if (posted) {
        this.metrics.controlErrors++;
        if (error?.name === 'TimeoutError') this.metrics.controlTimeouts++;
      }
      if (this.connection) this.lose(transient ? 'control_unavailable' : 'invalid_control', transient);
      this.approved = null;
      this.controlBackoff = this.attempt ? probeDelayMs : Math.min(30000, this.controlBackoff * 2 || probeDelayMs);
      this.nextPoll = this.now() + this.controlBackoff;
    } finally {
      if (posted) {
        const elapsed = Math.max(0, this.now() - started);
        this.metrics.lastControlMs = elapsed;
        this.metrics.maxControlMs = Math.max(elapsed, this.metrics.maxControlMs);
        if (elapsed >= 6000) this.metrics.slowPolls++;
      }
      this.loopBusy = false;
    }
  }
}
