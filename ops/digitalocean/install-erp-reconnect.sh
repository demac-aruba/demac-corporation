#!/usr/bin/env bash
# One-time handoff of the existing DEMAC WhatsApp store to a supervised non-root bridge.
set -euo pipefail
umask 077
bridge=demac-whatsapp-bridge-v8-test.service
legacy=demac-wacli-sync-v8-test.service
binary=/usr/local/bin/wacli
store=/var/lib/demac-wacli-test
state=/var/lib/demac-whatsapp-bridge
config=/etc/demac-erp-whatsapp-reconnect.env
health=http://127.0.0.1:8787/health
target=/opt/demac-whatsapp-bridge/server-v2.mjs
stage=/home/demac-deploy/stage/whatsapp-reconnect
unit_dir=/etc/systemd/system
receipt=/etc/demac-whatsapp-reconnect-handoff
# Output of esbuild@0.25.12 with the reviewed DO Remote Ops arguments, from repo root.
approved_sha=925de8835f4f5458afe09d7ca34681786109c78bb1f5e46c0d9a07f53126676f
archive_name=wacli_0.27.0_linux_amd64.tar.gz
archive_sha=5ef2b0553c590454acc233fb0cfcd58fb712ece4ed33186ae341d69db877302c
client_sha=8f1c5fdee821fad9b9c030888a288370fd45356f9c31698a2f05f16ae511df70
client_size=28591648

verified_candidate() {
  # Staging is writable by demac-deploy. Pin the root-owned copy by the digest in
  # THIS installer, independently of the digest supplied in the staged manifest.
  python3 -I - "$1" "$2" "$3" <<'PYTHON'
import hashlib, json, os, pathlib, stat, sys

stage, dest, approved = sys.argv[1:]
def read_regular(directory_fd, name, limit):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd)
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or not 0 < st.st_size <= limit:
            raise ValueError("invalid staged file")
        data = f.read(limit + 1)
        if len(data) != st.st_size:
            raise ValueError("staged file changed")
        return data
try:
    fd = os.open(stage, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        manifest = json.loads(read_regular(fd, "manifest.json", 4096))
        code = read_regular(fd, "server-v2.mjs", 1024 * 1024)
    finally:
        os.close(fd)
    commit = manifest["releaseCommit"]
    if not isinstance(commit, str) or len(commit) != 40 or any(c not in "0123456789abcdef" for c in commit):
        raise ValueError("invalid revision")
    if manifest["sha256"] != approved or hashlib.sha256(code).hexdigest() != approved:
        raise ValueError("unapproved bundle")
    pathlib.Path(dest).write_bytes(code)
except (KeyError, OSError, UnicodeError, ValueError, TypeError):
    sys.exit("The staged bridge or release manifest does not match the approved artifact.")
PYTHON
  node --check "$2"
}

# GitHub stages public release assets as a restricted user. Read the archive once
# into immutable bytes and verify them before parsing any tar headers or members.
# The destination is created by root under a private, freshly created directory.
prepare_client() {
  python3 -I - "$stage" "$tmp/client" "$archive_name" "$archive_sha" "$client_sha" "$client_size" <<'PYTHON'
import hashlib, io, os, pathlib, stat, sys, tarfile

stage, output, filename, archive_digest, binary_digest, binary_size = sys.argv[1:]
try:
    directory = os.open(stage, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fd = os.open(filename, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
    finally:
        os.close(directory)
    with os.fdopen(fd, "rb") as source:
        st = os.fstat(source.fileno())
        if not stat.S_ISREG(st.st_mode) or not 0 < st.st_size <= 32 * 1024 * 1024:
            raise ValueError("invalid archive size or type")
        archive = source.read(st.st_size + 1)
        if len(archive) != st.st_size or hashlib.sha256(archive).hexdigest() != archive_digest:
            raise ValueError("unexpected archive")
    dest = pathlib.Path(output)
    dest.mkdir(mode=0o700)
    # Extract only regular file contents, never archive paths, modes or links.
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
        for name in ("wacli", "LICENSE"):
            entry = tar.getmember("./" + name)
            if not entry.isfile() or not 0 < entry.size <= (int(binary_size) if name == "wacli" else 65536):
                raise ValueError("invalid archive member")
            data = tar.extractfile(entry).read()
            if len(data) != entry.size or (name == "wacli" and (
                    len(data) != int(binary_size) or hashlib.sha256(data).hexdigest() != binary_digest)):
                raise ValueError("unexpected archive member")
            (dest / name).write_bytes(data)
            (dest / name).chmod(0o755 if name == "wacli" else 0o644)
    dest.chmod(0o755)
except (KeyError, OSError, ValueError, tarfile.TarError, EOFError):
    sys.exit("The staged WhatsApp client archive or executable does not match the approved release.")
PYTHON
}

installed_client_matches() {
  local dir="${binary%/*}" name
  [[ -d "$dir" && ! -L "$dir" && "$(stat -c '%u:%g:%a' "$dir")" == 0:0:755 ]] || return 1
  for name in wacli LICENSE; do
    [[ -f "$dir/$name" && ! -L "$dir/$name" ]] || return 1
    [[ "$(stat -c '%u:%g:%a' "$dir/$name")" == "0:0:$(stat -c '%a' "$tmp/client/$name")" ]] || return 1
    cmp -s -- "$tmp/client/$name" "$dir/$name" || return 1
  done
}

install_client() {
  local dir="${binary%/*}"
  if [[ -e "$dir" || -L "$dir" ]]; then
    installed_client_matches || { echo 'An unexpected installation already exists at the approved WhatsApp client path.' >&2; return 3; }
  else
    # Both directories are inside the same root-owned filesystem; publish atomically.
    mv -T -- "$tmp/client" "$dir"
  fi
  runuser -u demac-wacli -- test -x "$binary"
}

# The staged entry point calls this as root. No database is opened by SQLite:
# after stopping both services, retain their exact files under the writer's flock.
backup_store() {
  python3 -I - "$1" "$2" "${3:-backup}" <<'PYBACKUP'
import contextlib, fcntl, json, os, pathlib, pwd, shutil, stat, sys

source, destination, mode = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), sys.argv[3]
databases = {"wacli.db", "session.db"}
allowed = sorted(databases | {name + suffix for name in databases for suffix in ("-wal", "-journal")} | {"SESSION_REVOKED"})
flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
owner = os.geteuid()  # the public installer enforces root, fixtures run under their test UID
source_owners = {owner}
try:
    source_owners.add(pwd.getpwnam("demac-wacli").pw_uid)
except KeyError:
    pass  # verify_host checks the service account before entering the production handoff
os.umask(0o077)

def checked_dir(path, private=False):
    s = path.lstat()
    if not stat.S_ISDIR(s.st_mode) or s.st_uid != owner or (s.st_mode & 0o022):
        raise ValueError("the backup directory must be owned by the installer and protected against writes")
    if private and stat.S_IMODE(s.st_mode) != 0o700:
        raise ValueError("the checkpoint directory must have mode 0700")

def check_file(s, owners, private=False):
    if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or s.st_uid not in owners:
        raise ValueError("invalid file type or owner")
    if private and stat.S_IMODE(s.st_mode) != 0o600:
        raise ValueError("invalid checkpoint file permissions")

def stamp(s):
    return [s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns]

def check_inventory(files):
    if not isinstance(files, dict) or "wacli.db" not in files or not files.keys() <= set(allowed):
        raise ValueError("checkpoint inventory is invalid or lacks the history database")
    if "session.db" not in files and any(name.startswith("session.db-") for name in files):
        raise ValueError("orphaned session database sidecar")

def sync_dir(path):
    fd = os.open(path, flags | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)

def validate():
    checked_dir(destination, private=True)
    manifest = destination / "manifest.json"
    st = manifest.lstat()
    check_file(st, {owner}, private=True)
    if st.st_size > 8192:
        raise ValueError("invalid checkpoint manifest")
    with manifest.open(encoding="utf-8") as f:
        data = json.load(f)
    files = data["files"]
    check_inventory(files)
    if (data["version"] != 1 or data["source"] != identity or
            data["sessionPresent"] is not ("session.db" in files)):
        raise ValueError("checkpoint identity or inventory mismatch")
    if set(os.listdir(destination)) != set(files) | {"manifest.json"}:
        raise ValueError("unexpected or missing checkpoint file")
    for name, recorded in files.items():
        st = (destination / name).lstat()
        check_file(st, {owner}, private=True)
        if stamp(st) != recorded or (name in databases and not st.st_size):
            raise ValueError("checkpoint file changed")

def inventory():
    files = {}
    for name in allowed:
        try:
            st = os.stat(name, dir_fd=store_fd, follow_symlinks=False)
        except FileNotFoundError:
            if name == "wacli.db":
                raise ValueError("missing required corporate database " + name)
            continue
        check_file(st, source_owners)
        if name in databases and not st.st_size:
            raise ValueError("empty corporate database " + name)
        files[name] = stamp(st)
    check_inventory(files)
    if "session.db" not in files:
        try:
            os.stat("session.db-shm", dir_fd=store_fd, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise ValueError("orphaned session database sidecar")
    return files

def check_space(files, location):
    fs = os.statvfs(location)
    if sum(s[2] for s in files.values()) + (64 << 20) > fs.f_bavail * fs.f_frsize:
        raise ValueError("insufficient free space for an offline checkpoint plus a 64 MiB reserve")

def save():
    if os.path.lexists(destination):
        validate()
        sync_dir(destination.parent)
        return
    files = inventory()
    check_space(files, destination.parent)
    partial.mkdir(mode=0o700)
    try:
        copies = {}
        for name, original in files.items():
            with os.fdopen(os.open(name, flags, dir_fd=store_fd), "rb") as src, (partial / name).open("xb") as dest:
                if stamp(os.fstat(src.fileno())) != original:
                    raise ValueError("the source changed before backup")
                shutil.copyfileobj(src, dest, length=1024 * 1024)
                dest.flush()
                os.fsync(dest.fileno())
                copied = os.fstat(dest.fileno())
                if copied.st_size != original[2] or stamp(os.fstat(src.fileno())) != original:
                    raise ValueError("the source changed during backup")
                copies[name] = stamp(copied)
        if inventory() != files:
            raise ValueError("the source inventory changed during backup")
        with (partial / "manifest.json").open("x", encoding="utf-8") as output:
            json.dump({"version": 1, "source": identity, "sessionPresent": "session.db" in copies, "files": copies}, output)
            output.flush()
            os.fsync(output.fileno())
        sync_dir(partial)
        partial.rename(destination)
        sync_dir(destination.parent)
    finally:
        if partial.exists():
            shutil.rmtree(partial)

try:
    if mode not in ("space", "backup", "verify"):
        raise ValueError("invalid checkpoint operation")
    with contextlib.ExitStack() as stack:
        store_fd = os.open(source, flags | os.O_DIRECTORY)
        stack.callback(os.close, store_fd)
        store_info = os.fstat(store_fd)
        if store_info.st_uid not in source_owners:
            raise ValueError("unexpected corporate store owner")
        identity = [store_info.st_dev, store_info.st_ino]
        if mode == "space":
            # The main program can perform this check before creating its backup directory.
            parent = destination.parent if os.path.lexists(destination.parent) else destination.parent.parent
            checked_dir(parent)
            if os.path.lexists(destination):
                validate()
            else:
                check_space(inventory(), parent)
        else:
            checked_dir(destination.parent)
            if mode == "verify":
                validate()
            else:
                try:
                    lock = os.open("LOCK", flags, dir_fd=store_fd)
                except FileNotFoundError:
                    raise ValueError("the existing wacli LOCK file is missing; verify the corporate store")
                stack.callback(os.close, lock)
                check_file(os.fstat(lock), source_owners)
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                partial = destination.with_name("." + destination.name + ".partial")
                if os.path.lexists(partial):
                    checked_dir(partial, private=True)
                    shutil.rmtree(partial)
                save()
except BlockingIOError:
    sys.exit("Offline checkpoint unavailable: the corporate store still has a writer.")
except (KeyError, OSError, TypeError, ValueError) as exc:
    sys.exit("Offline checkpoint failed: " + (str(exc) if isinstance(exc, ValueError) else type(exc).__name__))
PYBACKUP
}

# The separate enrollment receipt remembers a snapshot even if its directory
# is lost. Never take a replacement snapshot from an already upgraded store.
staged_backup() {
  local phase="$1" snapshot="${target%/*}/backups/before-erp-wacli-0.27.0"
  local marker="$receipt.store-ready" proof="$approved_sha $account $client_sha"
  if [[ -e "$marker" || -L "$marker" ]]; then
    [[ ! -L "$marker" && -f "$marker" ]] && grep -qxF "$proof" "$marker" || {
      echo 'The existing WhatsApp store backup receipt does not match this enrollment.' >&2; return 3;
    }
    backup_store "$store" "$snapshot" verify
    return
  fi
  if [[ -f "$receipt" ]] && grep -qxF "store-backup $client_sha" "$receipt"; then
    # Recovery can replace a missing service-start marker only from the original snapshot.
    backup_store "$store" "$snapshot" verify || return
  elif [[ "$phase" == verify ]]; then
    echo 'The enrolled client has no verified pre-upgrade store backup.' >&2; return 3
  elif [[ "$phase" == space ]]; then
    backup_store "$store" "$snapshot" space
    return
  else
    backup_store "$store" "$snapshot" backup || return
  fi
  [[ "$phase" != space ]] || return 0
  grep -qxF "$approved_sha $account" "$receipt" || { echo 'Missing staged enrollment receipt.' >&2; return 3; }
  # A crash before publication leaves the bridge stopped. After publication its
  # systemd conditions require both the root-owned marker and snapshot manifest.
  local next
  next="$(mktemp "${receipt}.XXXXXXXX")"
  printf '%s\n%s\n' "$approved_sha $account" "store-backup $client_sha" > "$next"
  durable_replace "$next" "$receipt"
  next="$(mktemp "${receipt}.XXXXXXXX")"
  printf '%s\n' "$proof" > "$next"
  durable_replace "$next" "$marker"
}

# Publish a complete file on the destination filesystem and persist its name
# before subsequent handoff steps can depend on it after power loss.
durable_replace() {
  python3 -I - "$1" "$2" <<'PYREPLACE'
import os, sys
source, destination = sys.argv[1:]
def flush(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
flush(source)
os.replace(source, destination)
flush(os.path.dirname(destination))
PYREPLACE
}

publish_service_file() {
  local mode="$1" source="$2" dest="$3" next
  if [[ "$action" != activate-staged ]]; then
    install -m "$mode" "$source" "$dest"
    return
  fi
  next="$(mktemp "${dest}.XXXXXXXX")"
  install -m "$mode" "$source" "$next"
  durable_replace "$next" "$dest"
}

write_enrollment_env() {
  cat > "$tmp/env" <<CONF
WACLI_ERP_RECONNECT=1
WACLI_EXPECTED_ACCOUNT=$account
WACLI_BINARY=$binary
WACLI_STORE_DIR=$store
BRIDGE_STATE_DIR=$state
HOST=127.0.0.1
PORT=8787
CONF
}

# A receipt issued only after Firebase confirmed its durable pause can authorize
# a stopped-host recovery from a crash between individual systemd/file changes.
handoff_intent() {
  python3 -I - "$1" "$receipt.intent" "$target" "$config" "$tmp/env" "$account" "$approved_sha" "$client_sha" <<'PYINTENT'
import hashlib, json, os, pathlib, re, stat, sys, tempfile

mode, name, target, config, planned, account, bridge_sha, client_sha = sys.argv[1:]
intent = pathlib.Path(name)
def read(path, limit, private=False):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as f:
        s = os.fstat(f.fileno())
        if (not stat.S_ISREG(s.st_mode) or s.st_uid != os.geteuid() or s.st_nlink != 1 or
                s.st_mode & 0o022 or (private and stat.S_IMODE(s.st_mode) != 0o600) or
                not 0 < s.st_size <= limit):
            raise ValueError("untrusted handoff file")
        data = f.read(limit + 1)
        if s.st_size != len(data):
            raise ValueError("handoff file changed")
        return data
def digest(data):
    return hashlib.sha256(data).hexdigest()
try:
    present_target = digest(read(target, 1024 * 1024))
    desired_config = digest(read(planned, 8192, True))
    try:
        contents = read(config, 8192, True)
        if [line for line in contents.splitlines() if line.startswith(b"WACLI_EXPECTED_ACCOUNT=")] != [
                ("WACLI_EXPECTED_ACCOUNT=" + account).encode()]:
            raise ValueError("unexpected configured account")
        present_config = digest(contents)
    except FileNotFoundError:
        present_config = None
    identity = {"account": account, "release": bridge_sha, "client": client_sha, "plannedConfig": desired_config}
    if os.path.lexists(intent):
        record = json.loads(read(intent, 2048, True))
        if (not isinstance(record, dict) or record.get("identity") != identity or
                not re.fullmatch(r"[0-9a-f]{64}", record.get("originalProgram", "")) or
                present_target not in (record["originalProgram"], bridge_sha) or
                present_config not in (record["originalConfig"], desired_config)):
            raise ValueError("recorded handoff does not match")
    else:
        if mode != "record":
            raise ValueError("no confirmed handoff")
        record = {"identity": identity, "originalProgram": present_target, "originalConfig": present_config}
        with tempfile.NamedTemporaryFile(mode="w", dir=intent.parent, delete=False) as f:
            json.dump(record, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(f.name, intent)
        directory = os.open(intent.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
except (OSError, KeyError, TypeError, ValueError):
    sys.exit("The protected enrollment intent, bridge program or account configuration does not match.")
PYINTENT
}

can_resume_staged() {
  [[ "$action" == activate-staged ]] || return 1
  if [[ -e "$receipt.intent" || -L "$receipt.intent" ]]; then
    handoff_intent resume
  else
    # The original fully-installed recovery case, for an earlier installer.
    [[ -f "$receipt" ]] && grep -qxF "$approved_sha $account" "$receipt" &&
      [[ -f "$config" ]] && grep -qxF 'WACLI_ERP_RECONNECT=1' "$config" &&
      grep -qxF "WACLI_BINARY=$binary" "$config" && installed_client_matches &&
      cmp -s "$tmp/candidate.mjs" "$target"
  fi
}

verify_host() {
  for tool in node curl systemctl runuser install; do command -v "$tool" >/dev/null; done
  /usr/bin/python3 -I -c 'import fcntl, pathlib, sqlite3; assert hasattr(sqlite3.Connection, "backup")'
  [[ -x "$binary" && -d "$store" && -d "$state" ]]
  runuser -u demac-wacli -- test -w "$store"
  runuser -u demac-wacli -- test -w "$state"
  root_help="$("$binary" --help)"
  auth_help="$("$binary" auth --help)"
  sync_help="$("$binary" sync --help)"
  for flag in --events --read-only --json --store; do [[ "$root_help" == *"$flag"* ]] || { echo "Missing $flag in wacli." >&2; exit 3; }; done
  for flag in --idle-exit --history-days --history-max-per-chat; do [[ "$auth_help" == *"$flag"* ]] || { echo "Missing $flag in wacli auth." >&2; exit 3; }; done
  for flag in --follow --download-media --max-reconnect --stale-threshold --presence-mode --send-spacing --max-db-size --webhook-allow-private --webhook-secret --webhook-events; do
    [[ "$sync_help" == *"$flag"* ]] || { echo "Missing $flag in wacli sync." >&2; exit 3; }
  done
  # Validate schema and identity even when the sync process owns the store lock.
  runuser -u demac-wacli -- "$binary" --store "$store" --read-only --json auth status 2>/dev/null |
    node -e 'let text="";process.stdin.on("data",s=>text+=s).on("end",()=>{
      const p=JSON.parse(text);const s=p.data??p;
      if(typeof s.authenticated!=="boolean") process.exit(3);
      if(s.authenticated){
        const jid=/^(\d{8,15})(?::\d+)?@s\.whatsapp\.net$/.exec(s.linked_jid??"")?.[1];
        const phone=/^\+?(\d{8,15})$/.exec(s.phone??"")?.[1];
        if((!jid&&!phone)||(jid&&jid!==process.argv[1])||(phone&&phone!==process.argv[1]))process.exit(3);
      }
    });' "$account"
}

cloud_check() {
  local phase="$1" pid="$2"
  node --input-type=module - "$phase" "$pid" "$health" "$store" "$account" "$action" "$target" "$state" <<'JS'
import fs from 'node:fs/promises';
import path from 'node:path';
const [phase, pid, healthUrl, store, account, action, target, expectedState] = process.argv.slice(2);
try {
  let env;
  if (pid !== '0') {
    env = Object.fromEntries((await fs.readFile('/proc/' + pid + '/environ','utf8')).split('\0')
      .filter(s => s.includes('=')).map(s => [s.slice(0,s.indexOf('=')), s.slice(s.indexOf('=')+1)]));
    const health = await fetch(healthUrl, {redirect:'error',signal:AbortSignal.timeout(5000)}).then(r=>r.json());
    if (health.ok !== true || health.connectorMode !== 'outbound-only-v1' || health.wacliStoreDir !== store) throw Error();
    if (!['disabled','ready','paused'].includes(health.operatorReconnect) &&
        !(action.endsWith('-staged') && health.operatorReconnect === undefined)) throw Error();
    if (action.endsWith('-staged')) {
      // The reviewed legacy executable uses this default when BRIDGE_STATE_DIR is unset.
      // Changing it would abandon the durable acknowledgments and incoming event outbox.
      const liveState = env.BRIDGE_STATE_DIR || '/var/lib/demac-whatsapp-bridge';
      const cwd = await fs.readlink('/proc/' + pid + '/cwd');
      if (path.resolve(cwd, liveState) !== expectedState) throw Error();
      const argv = (await fs.readFile('/proc/' + pid + '/cmdline','utf8')).split('\0');
      if (!argv.slice(1).some(arg => /\.mjs$/.test(arg) && path.resolve(cwd, arg) === target)) throw Error();
    }
  } else {
    // Used only to resume a previously fenced, authenticated host handoff.
    // Never execute the systemd EnvironmentFile as shell. Abort on unknown formats.
    const contents = await fs.readFile('/etc/demac-whatsapp-bridge.env', 'utf8');
    env = {};
    for (const line of contents.split(/\r?\n/)) {
      const pair = /^(BRIDGE_TOKEN|WACLI_WEBHOOK_SECRET)=(["']?)([a-zA-Z0-9_+=.\/-]+)\2$/.exec(line);
      if (pair) env[pair[1]] = pair[3];
    }
  }
  if (!env.BRIDGE_TOKEN || !env.WACLI_WEBHOOK_SECRET) throw Error();
  async function call(body) {
    const res = await fetch('https://us-central1-demac-corporation.cloudfunctions.net/wacliReconnectBridge',{
      method:'POST', redirect:'error', signal:AbortSignal.timeout(8000),
      headers:{'Content-Type':'application/json', Authorization:'Bearer '+env.BRIDGE_TOKEN},
      body:JSON.stringify(body)});
    if (!res.ok) throw Error();
    return res.json();
  }
  if (phase === 'preflight') {
    const check = await call({action:'preflight', account});
    if (check.ok !== true || check.protocol !== 1) throw Error();
  } else {
    const first = await call({action:'poll', revision:null});
    if (!uuid(first.revision)) throw Error();
    // A stale caller receives paused:true even if the persisted gate is open.
    // Only a response for the exact observed revision confirms the durable pause.
    const check = await call({action:'poll', revision:first.revision});
    if (check.ok !== true || check.paused !== true || check.command !== 'idle' ||
        check.revision !== first.revision || check.attemptId !== null) throw Error();
  }
} catch {
  console.error(phase === 'preflight' ? 'Preflight failed. Check host identity, running service and Firebase control configuration.' :
    'Firebase did not confirm an idle, durably paused delivery gate. Service handoff stopped.');
  process.exitCode = 3;
}
function uuid(v) { return typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v); }
JS
}

main() {
  action="${1:-}"
  account="${2:-}"
  [[ $EUID -eq 0 ]] || { echo 'Run as root on the DEMAC bridge host.' >&2; exit 2; }
  [[ "$action" == preflight || "$action" == enable || "$action" == preflight-staged || "$action" == activate-staged ]] && [[ "$account" =~ ^[0-9]{8,15}$ ]] || {
    echo "Usage: $0 {preflight|enable|preflight-staged|activate-staged} CORPORATE_PHONE_DIGITS" >&2; exit 2;
  }
  if [[ "$action" == *-staged ]]; then
    [[ "$(uname -s):$(uname -m)" == Linux:x86_64 ]] || { echo 'The approved client requires Linux amd64.' >&2; exit 3; }
    [[ "$(stat -c %u:%a "${target%/*}")" =~ ^0:(700|750|755)$ ]] || { echo 'The bridge installation directory must be owned and writable only by root.' >&2; exit 3; }
    # Use the executable installation filesystem (/run and /tmp may be noexec).
    tmp="$(mktemp -d "${target%/*}/.reconnect-preflight-XXXXXXXX")"
  else
    tmp="$(mktemp -d)"
  fi
  trap 'rm -rf -- "$tmp"' EXIT
  exec 9>/run/lock/demac-erp-whatsapp-install.lock
  flock -n 9 || { echo 'Another WhatsApp maintenance operation is running.' >&2; exit 4; }
  if [[ "$action" == *-staged ]]; then
    prepare_client
    chown root:root "$tmp/client" "$tmp/client/wacli" "$tmp/client/LICENSE"
    # Search permission lets the service account execute the verified public binary;
    # configuration, receipts and all other temporary files use umask 077.
    chmod 0711 "$tmp"
    binary="$tmp/client/wacli"
  fi
  verify_host
  if [[ "$action" == *-staged ]]; then binary="${target%/*}/wacli-0.27.0/wacli"; fi
  pid="$(systemctl show --value -p MainPID "$bridge")"
  [[ "$pid" =~ ^[0-9]+$ ]]
  if [[ "$action" == *-staged ]]; then
    verified_candidate "$stage" "$tmp/candidate.mjs" "$approved_sha"
    staged_backup space
    [[ -f "$target" && ! -L "$target" ]]
    for runtime in node ffmpeg; do
      runuser -u demac-wacli -- test -x "$(command -v "$runtime")"
    done
    systemctl show --value -p ExecStart "$bridge" | grep -Fq server-v2.mjs || { echo 'Unexpected configured WhatsApp bridge program.' >&2; exit 3; }
    for dir in webhook-outbox webhook-dead-letter outbound-acks media-temp; do
      [[ ! -e "$state/$dir" ]] || { runuser -u demac-wacli -- test -w "$state/$dir" && runuser -u demac-wacli -- test -x "$state/$dir"; } || {
        echo 'The bridge service account cannot process its existing state directories.' >&2; exit 3;
      }
    done
  fi
  if [[ "$pid" == 0 ]]; then
    write_enrollment_env
    can_resume_staged || { echo 'A running bridge or a matching previously fenced handoff is required.' >&2; exit 3; }
  fi
  cloud_check preflight "$pid"
  echo 'Compatible binary, existing store and control endpoint verified.'
  [[ "$action" != preflight* ]] || return 0
  if [[ -f "$config" ]]; then
    grep -qxF "WACLI_EXPECTED_ACCOUNT=$account" "$config" || { echo 'An enrollment for another account exists.' >&2; exit 4; }
    if [[ "$action" != activate-staged ]] ||
       { cmp -s "$tmp/candidate.mjs" "$target" && grep -qxF "WACLI_BINARY=$binary" "$config" && installed_client_matches; }; then
      if systemctl is-active --quiet "$bridge" && ! systemctl is-active --quiet "$legacy" &&
        curl -fsS --max-time 4 "$health" | node -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>process.exit(["ready","paused"].includes(JSON.parse(s).operatorReconnect)?0:1))'; then
        [[ "$action" != activate-staged ]] || staged_backup verify
        echo 'Already enrolled. See the ERP Messaging Monitor for connection status.'
        return 0
      fi
    fi
  fi
  activate_services "$pid"
}

activate_services() {
  local pid="$1"
  # No changes to wacli DB, credentials or media. A local unit file may live in /etc,
  # where systemctl mask cannot safely replace it, so use a condition on the durable enrollment.
  cat > "$tmp/sync.conf" <<CONF
[Unit]
ConditionPathExists=!$config
CONF
  : > "$tmp/bridge.conf"
  if [[ "$action" == activate-staged ]]; then
    cat >> "$tmp/bridge.conf" <<CONF
[Unit]
ConditionPathExists=$receipt.store-ready
ConditionPathExists=${target%/*}/backups/before-erp-wacli-0.27.0/manifest.json
CONF
  fi
  cat >> "$tmp/bridge.conf" <<CONF
[Service]
EnvironmentFile=$config
User=demac-wacli
Group=demac-wacli
KillMode=control-group
NoNewPrivileges=true
UMask=0077
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=$state $store
CONF
  write_enrollment_env
  if [[ "$action" == activate-staged && ( -e "${binary%/*}" || -L "${binary%/*}" ) ]]; then
    installed_client_matches || { echo 'An unexpected installation already exists at the approved WhatsApp client path.' >&2; exit 3; }
  fi
  cloud_check fence "$pid"
  echo 'Firebase confirmed the dispatch gate is paused.'
  if [[ "$action" == activate-staged ]]; then
    handoff_intent record
    install_client
    backups="$(dirname "$target")/backups"
    [[ ! -L "$backups" ]] || { echo 'Invalid bridge backup directory.' >&2; exit 3; }
    [[ -d "$backups" ]] || install -d -m 0700 -o root -g root "$backups"
    backup="$backups/server-v2.mjs.before-operator-enrollment"
    if [[ ! -f "$backup" ]]; then
      install -m 0600 "$target" "$tmp/previous.mjs"
      install -m 0600 "$tmp/previous.mjs" "$backup"
    fi
  fi
  install -d -m 0755 "$unit_dir/$legacy.d" "$unit_dir/$bridge.d"
  publish_service_file 0644 "$tmp/sync.conf" "$unit_dir/$legacy.d/90-erp-reconnect.conf"
  publish_service_file 0644 "$tmp/bridge.conf" "$unit_dir/$bridge.d/90-erp-reconnect.conf"
  publish_service_file 0600 "$tmp/env" "$config"
  if [[ "$action" == activate-staged ]]; then
    # No systemctl restart is issued by the legacy bridge deploy helper.
    # Atomic rename puts the approved candidate in place before stopping the current daemon.
    new="$(mktemp "$(dirname "$target")/.erp-reconnect-XXXXXXXX")"
    install -m 0644 -o root -g root "$tmp/candidate.mjs" "$new"
    durable_replace "$new" "$target"
    if [[ ! -f "$receipt" ]] || ! grep -qxF "$approved_sha $account" "$receipt"; then
      printf '%s %s\n' "$approved_sha" "$account" > "$tmp/receipt"
      publish_service_file 0600 "$tmp/receipt" "$receipt"
    fi
  fi
  systemctl daemon-reload
  systemctl stop "$bridge" "$legacy"
  if systemctl is-active --quiet "$legacy" || systemctl is-active --quiet "$bridge"; then
    echo 'Failed to stop both previous owners. The dispatch gate remains paused.' >&2
    exit 5
  fi
  if [[ "$action" == activate-staged ]]; then
    staged_backup backup
  fi
  systemctl start "$bridge"
  for _ in {1..30}; do
    status="$(curl -fsS --max-time 3 "$health" 2>/dev/null |
      node -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{try{console.log(JSON.parse(s).operatorReconnect||"")}catch{}})' || true)"
    if [[ "$status" == ready ]]; then echo 'Enrolled. Corporate account and delivery gate verified.'; exit 0; fi
    sleep 1
  done
  if [[ "$status" == paused ]] && systemctl is-active --quiet "$bridge" && ! systemctl is-active --quiet "$legacy"; then
    echo 'Enrolled. Delivery remains paused. Use the ERP Messaging Monitor to verify the live account or generate its QR.'
    exit 0
  fi
  echo 'Enrollment remains fenced. Inspect the bridge unit and restore the enrolled bundle before enabling delivery.' >&2
  exit 5
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
