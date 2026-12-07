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
    // Used only to resume a previously fenced, fully installed handoff.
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
  tmp="$(mktemp -d)"
  trap 'rm -rf -- "$tmp"' EXIT
  exec 9>/run/lock/demac-erp-whatsapp-install.lock
  flock -n 9 || { echo 'Another WhatsApp maintenance operation is running.' >&2; exit 4; }
  verify_host
  pid="$(systemctl show --value -p MainPID "$bridge")"
  [[ "$pid" =~ ^[0-9]+$ ]]
  if [[ "$action" == *-staged ]]; then
    verified_candidate "$stage" "$tmp/candidate.mjs" "$approved_sha"
    [[ -f "$target" && ! -L "$target" ]]
    [[ "$(stat -c %u:%a "$(dirname "$target")")" =~ ^0:(700|750|755)$ ]] || { echo 'The bridge installation directory must be owned and writable only by root.' >&2; exit 3; }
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
    [[ "$action" == activate-staged && -f "$receipt" ]] && grep -qxF "$approved_sha $account" "$receipt" &&
       [[ -f "$config" ]] && grep -qxF 'WACLI_ERP_RECONNECT=1' "$config" &&
       cmp -s "$tmp/candidate.mjs" "$target" || { echo 'A running legacy bridge or a fully staged fenced handoff is required.' >&2; exit 3; }
  fi
  cloud_check preflight "$pid"
  echo 'Compatible binary, existing store and control endpoint verified.'
  [[ "$action" != preflight* ]] || return 0
  if [[ -f "$config" ]]; then
    grep -qxF "WACLI_EXPECTED_ACCOUNT=$account" "$config" || { echo 'An enrollment for another account exists.' >&2; exit 4; }
    if [[ "$action" != activate-staged ]] || cmp -s "$tmp/candidate.mjs" "$target"; then
      if systemctl is-active --quiet "$bridge" && ! systemctl is-active --quiet "$legacy" &&
        curl -fsS --max-time 4 "$health" | node -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>process.exit(["ready","paused"].includes(JSON.parse(s).operatorReconnect)?0:1))'; then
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
  cat > "$tmp/bridge.conf" <<CONF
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
  cat > "$tmp/env" <<CONF
WACLI_ERP_RECONNECT=1
WACLI_EXPECTED_ACCOUNT=$account
WACLI_BINARY=$binary
WACLI_STORE_DIR=$store
BRIDGE_STATE_DIR=$state
HOST=127.0.0.1
PORT=8787
CONF
  # Complete all feasibility checks and prepare the immutable candidate before fencing.
  if [[ "$action" == activate-staged ]]; then
    backups="$(dirname "$target")/backups"
    [[ ! -L "$backups" ]] || { echo 'Invalid bridge backup directory.' >&2; exit 3; }
    [[ -d "$backups" ]] || install -d -m 0700 -o root -g root "$backups"
    backup="$backups/server-v2.mjs.before-operator-enrollment"
    if [[ ! -f "$backup" ]]; then
      install -m 0600 "$target" "$tmp/previous.mjs"
      install -m 0600 "$tmp/previous.mjs" "$backup"
    fi
  fi
  cloud_check fence "$pid"
  echo 'Firebase confirmed the dispatch gate is paused.'
  install -d -m 0755 "$unit_dir/$legacy.d" "$unit_dir/$bridge.d"
  install -m 0644 "$tmp/sync.conf" "$unit_dir/$legacy.d/90-erp-reconnect.conf"
  install -m 0644 "$tmp/bridge.conf" "$unit_dir/$bridge.d/90-erp-reconnect.conf"
  install -m 0600 "$tmp/env" "$config"
  if [[ "$action" == activate-staged ]]; then
    # No systemctl restart is issued by the legacy bridge deploy helper.
    # Atomic rename puts the approved candidate in place before stopping the current daemon.
    new="$(mktemp "$(dirname "$target")/.erp-reconnect-XXXXXXXX")"
    install -m 0644 -o root -g root "$tmp/candidate.mjs" "$new"
    mv -fT -- "$new" "$target"
    printf '%s %s\n' "$approved_sha" "$account" > "$tmp/receipt"
    install -m 0600 "$tmp/receipt" "$receipt"
  fi
  systemctl daemon-reload
  systemctl stop "$bridge" "$legacy"
  if systemctl is-active --quiet "$legacy" || systemctl is-active --quiet "$bridge"; then
    echo 'Failed to stop both previous owners. The dispatch gate remains paused.' >&2
    exit 5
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
