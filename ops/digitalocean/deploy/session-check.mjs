import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const results = new Set([
  'readonly_rollback', 'readonly_recovery', 'unsafe_file', 'revoked', 'missing_database',
  'ambiguous_sidecars', 'invalid_schema', 'ambiguous_session', 'wrong_session', 'integrity_failed',
  'source_changed', 'snapshot_failed', 'readable_linked', 'readable_empty', 'status_read_failed',
  'journal_mismatch', 'snapshot_exists', 'low_space', 'copy_changed', 'copy_failed', 'check_failed',
  'recovery_unverified', 'recovered_linked', 'recovered_empty', 'invalid_input', 'unsafe_store',
  'unsafe_lock', 'busy', 'pending_recovery', 'unavailable',
]);

export const safeResult = value => results.has(value) ? value : 'unavailable';

// The service already depends on Python sqlite3 for the protected pairing store.
// Embed the helper in the reviewed single-file artifact, without shell evaluation.
const program = String.raw`
# Run once as the bridge account with no active child. The default mode only probes.
import contextlib, fcntl, hashlib, json, os, pathlib, pwd, re, shutil, sqlite3, stat, sys, tempfile

ROOT = pathlib.Path('/var/lib/demac-wacli-test')
SERVICE = 'demac-wacli'
SNAP = '.erp-session-before-sqlite-recovery-v1'
PENDING = '.erp-session-recovery-pending'
DB = 'session.db'
SIDE = (DB + '-journal', DB + '-wal', DB + '-shm')
NAMES = (DB,) + SIDE
CODES = {'SQLITE_READONLY_ROLLBACK': 'readonly_rollback',
         'SQLITE_READONLY_RECOVERY': 'readonly_recovery'}
OPEN = os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK
UID = os.geteuid()

class Stop(Exception):
    pass

def require(condition, reason):
    if not condition:
        raise Stop(reason)

def stamp(st):
    return (st.st_dev, st.st_ino, st.st_size, st.st_ctime_ns, st.st_mtime_ns)

def private(st):
    require(stat.S_ISREG(st.st_mode) and st.st_uid == UID and st.st_nlink == 1
            and not st.st_mode & 0o077, 'unsafe_file')
    return stamp(st)

def inventory():
    require(not os.path.lexists(ROOT / 'SESSION_REVOKED'), 'revoked')
    result = {}
    for name in NAMES:
        try:
            result[name] = private((ROOT / name).lstat())
        except FileNotFoundError:
            pass
    require(DB in result and result[DB][2] >= 512, 'missing_database')
    with_wal = DB + '-wal' in result
    require(with_wal == (DB + '-shm' in result) and not (with_wal and DB + '-journal' in result),
            'ambiguous_sidecars')
    if len(result) > 1:
        # SQLite header bytes 18 and 19 must agree with the sidecars. A stale
        # rollback file next to a WAL database can otherwise create a new WAL
        # even on a read-only connection.
        with os.fdopen(os.open(ROOT / DB, OPEN | os.O_RDONLY), 'rb') as src:
            require(private(os.fstat(src.fileno())) == result[DB], 'source_changed')
            versions = os.pread(src.fileno(), 2, 18)
            require(versions == (bytes([2,2]) if with_wal else bytes([1,1])), 'ambiguous_sidecars')
    return result

def check(db_dir, account, writable=False, verify=False):
    # No application DML, DDL, PRAGMA changes to the file, or database creation.
    # The first SELECT may trigger SQLite's own hot-journal recovery in rw mode.
    uri = (db_dir / DB).as_uri() + ('?mode=rw' if writable else '?mode=ro&readonly_shm=1')
    # Match the pinned client's clean-store query. Opening a clean WAL database
    # with mode=ro alone can create a new, empty WAL in a writable directory.
    if not writable and not any(os.path.lexists(db_dir / side) for side in SIDE):
        uri += '&immutable=1'
    with contextlib.closing(sqlite3.connect(uri, uri=True, timeout=1, isolation_level=None)) as conn:
        conn.execute('PRAGMA trusted_schema=OFF')
        conn.execute('PRAGMA temp_store=MEMORY')
        conn.execute('PRAGMA query_only=ON')
        require(conn.execute("SELECT type FROM sqlite_master WHERE name='whatsmeow_device'").fetchall()
                == [('table',)], 'invalid_schema')
        rows = conn.execute('SELECT jid FROM whatsmeow_device NOT INDEXED LIMIT 2').fetchall()
        require(len(rows) <= 1, 'ambiguous_session')
        if rows:
            value = rows[0][0]
            match = isinstance(value, str) and re.fullmatch(r'([0-9]{8,15})(?::[0-9]+)?@s\.whatsapp\.net', value)
            require(match and match[1] == account, 'wrong_session')
        if verify:
            require(conn.execute('PRAGMA integrity_check(1)').fetchall() == [('ok',)], 'integrity_failed')
        return bool(rows)

def copy_or_hash(folder, info, target=None):
    result = {}
    for name, identity in info.items():
        digest = hashlib.sha256()
        with contextlib.ExitStack() as stack:
            src = stack.enter_context(os.fdopen(os.open(folder / name, OPEN | os.O_RDONLY), 'rb'))
            require(private(os.fstat(src.fileno())) == identity, 'source_changed')
            out = stack.enter_context((target / name).open('xb')) if target else None
            total = 0
            while data := src.read(1024 * 1024):
                total += len(data)
                require(total <= identity[2], 'source_changed')
                digest.update(data)
                if out:
                    out.write(data)
            require(total == identity[2] and private(os.fstat(src.fileno())) == identity, 'source_changed')
            if out:
                out.flush()
                os.fsync(out.fileno())
        result[name] = digest.hexdigest()
    return result

def sync_dir(path):
    fd = os.open(path, OPEN | os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)

def snapshot(info, hashes):
    dest = ROOT / SNAP
    dest.mkdir(0o700, exist_ok=False)
    require(copy_or_hash(ROOT, info, dest) == hashes, 'source_changed')
    for name in info:
        (dest / name).chmod(0o400)
    copied = {name: private((dest / name).lstat()) for name in info}
    require(copy_or_hash(dest, copied) == hashes, 'snapshot_failed')
    manifest = dest / 'sha256.json'
    with manifest.open('x') as f:
        json.dump(hashes, f, sort_keys=True)
        f.flush()
        os.fsync(f.fileno())
    manifest.chmod(0o400)
    require(json.loads(manifest.read_bytes()) == hashes, 'snapshot_failed')
    dest.chmod(0o500)
    sync_dir(dest)
    sync_dir(ROOT)

def run_locked(account, action, lock):
    require(not os.path.lexists(ROOT / PENDING), 'pending_recovery')
    lock_id = private(os.fstat(lock))
    root_id = stamp(ROOT.lstat())[:2]
    def unchanged(info):
        require(stamp(ROOT.lstat())[:2] == root_id and private((ROOT / 'LOCK').lstat()) == lock_id
                and inventory() == info, 'source_changed')
    info = inventory()
    unchanged(info)
    try:
        linked = check(ROOT, account)
        return 'readable_linked' if linked else 'readable_empty'
    except sqlite3.Error as exc:
        reason = CODES.get(getattr(exc, 'sqlite_errorname', ''))
        require(reason is not None, 'status_read_failed')
    # Another reader can hold the shared WAL index even when the CLI lock is
    # free. Report that case without opening the original in writable mode.
    if action == 'diagnose' or reason != 'readonly_rollback':
        return reason
    unchanged(info)
    journal = DB + '-journal'
    require(journal in info and info[journal][2] > 512, 'journal_mismatch')
    require(not os.path.lexists(ROOT / SNAP), 'snapshot_exists')
    require(shutil.disk_usage(ROOT).free > 3 * sum(v[2] for v in info.values()) + 64 * 1024**2, 'low_space')
    # Let SQLite restore a disposable copy first. A failed or foreign copy never
    # permits a writable handle to the original database.
    with tempfile.TemporaryDirectory(prefix='.erp-session-check-', dir=ROOT) as temp:
        work = pathlib.Path(temp)
        hashes = copy_or_hash(ROOT, info, work)
        unchanged(info)
        try:
            expected = check(work, account, writable=True, verify=True)
            require(check(work, account, verify=True) == expected, 'copy_changed')
        except sqlite3.Error:
            raise Stop('copy_failed')
    unchanged(info)
    snapshot(info, hashes)
    unchanged(info)
    require(copy_or_hash(ROOT, info) == hashes, 'source_changed')
    unchanged(info)
    marker = ROOT / PENDING
    fd = os.open(marker, OPEN | os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        marker_id = private(os.fstat(fd))
        os.fsync(fd)
    finally:
        os.close(fd)
    sync_dir(ROOT)
    unchanged(info)
    try:
        require(check(ROOT, account, writable=True, verify=True) == expected, 'check_failed')
        require(check(ROOT, account, verify=True) == expected, 'check_failed')
    except sqlite3.Error:
        raise Stop('recovery_unverified')
    sync_dir(ROOT)
    require(private(marker.lstat()) == marker_id, 'pending_recovery')
    marker.unlink()
    sync_dir(ROOT)
    return 'recovered_linked' if expected else 'recovered_empty'

def run(args):
    os.umask(0o077)
    require(len(args) in (2, 3), 'invalid_input')
    action = args[2] if len(args) == 3 else 'diagnose'
    require(action in ('diagnose','recover') and args[0] == str(ROOT)
            and re.fullmatch('[0-9]{8,15}', args[1]), 'invalid_input')
    require(UID != 0 and pwd.getpwuid(UID).pw_name == SERVICE and ROOT.resolve(strict=True) == ROOT,
            'unsafe_store')
    directory = ROOT.lstat()
    require(stat.S_ISDIR(directory.st_mode) and directory.st_uid == UID
            and stat.S_IMODE(directory.st_mode) == 0o700, 'unsafe_store')
    require(not os.path.lexists(ROOT / PENDING), 'pending_recovery')
    try:
        lock = os.open(ROOT / 'LOCK', OPEN | os.O_RDONLY)
    except OSError:
        raise Stop('unsafe_lock')
    try:
        private(os.fstat(lock))
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Stop('busy')
        return run_locked(args[1], action, lock)
    finally:
        os.close(lock)

try:
    result = run(sys.argv[1:])
except Stop as e:
    result = str(e)
except Exception:
    result = 'unavailable'
print(result)
`;

export async function inspectSessionStore(store, account, mode) {
  if (!['diagnose', 'recover'].includes(mode)) return 'invalid_input';
  try {
    const { stdout } = await run('/usr/bin/python3', ['-I', '-c', program, store, account, mode], {
      timeout: 20000, maxBuffer: 1024, env: { PATH: '/usr/bin:/bin' },
    });
    return safeResult(stdout.trim());
  } catch {
    return 'unavailable';
  }
}
