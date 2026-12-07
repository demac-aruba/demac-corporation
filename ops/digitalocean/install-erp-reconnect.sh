#!/usr/bin/env bash
# One-time handoff of the existing DEMAC WhatsApp store to a supervised non-root bridge.
set -euo pipefail
umask 077
action="${1:-}"
account="${2:-}"
[[ $EUID -eq 0 ]] || { echo 'Run as root on the DEMAC bridge host.' >&2; exit 2; }
[[ "$action" == preflight || "$action" == enable ]] && [[ "$account" =~ ^[0-9]{8,15}$ ]] || {
  echo "Usage: $0 {preflight|enable} CORPORATE_PHONE_DIGITS" >&2; exit 2;
}
bridge=demac-whatsapp-bridge-v8-test.service
legacy=demac-wacli-sync-v8-test.service
binary=/usr/local/bin/wacli
store=/var/lib/demac-wacli-test
state=/var/lib/demac-whatsapp-bridge
config=/etc/demac-erp-whatsapp-reconnect.env
health=http://127.0.0.1:8787/health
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
pid="$(systemctl show --value -p MainPID "$bridge")"
[[ "$pid" =~ ^[1-9][0-9]*$ ]]
# Read the existing bearer without exposing it in process arguments, logs or shell history.
# The non-mutating observation contacts only the configured private control endpoint.
node --input-type=module - "$pid" "$health" "$store" "$account" <<'JS'
import fs from 'node:fs/promises';
try {
  const env=Object.fromEntries((await fs.readFile(`/proc/${process.argv[2]}/environ`,'utf8')).split('\0')
    .filter(s=>s.includes('=')).map(s=>[s.slice(0,s.indexOf('=')),s.slice(s.indexOf('=')+1)]));
  const health=await fetch(process.argv[3],{redirect:'error',signal:AbortSignal.timeout(5000)}).then(r=>r.json());
  if(!env.BRIDGE_TOKEN || !env.WACLI_WEBHOOK_SECRET || !['disabled','ready','paused'].includes(health.operatorReconnect) ||
     health.wacliStoreDir!==process.argv[4] || health.connectorMode!=='outbound-only-v1') throw Error();
  const response=await fetch('https://us-central1-demac-corporation.cloudfunctions.net/wacliReconnectBridge',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+env.BRIDGE_TOKEN},
    body:JSON.stringify({action:'preflight',account:process.argv[5]})});
  if(!response.ok)throw Error();
  const state=await response.json();
  if(state.ok!==true || state.protocol!==1)throw Error();
} catch {
  console.error('Preflight failed. Verify the deployed bridge, Firebase control configuration and shared bearer.');
  process.exitCode=3;
}
JS
echo 'Compatible binary, existing store and control endpoint verified.'
[[ "$action" == enable ]] || exit 0
if [[ -f "$config" ]]; then
  grep -qxF "WACLI_EXPECTED_ACCOUNT=$account" "$config" || { echo 'An enrollment for another account exists.' >&2; exit 4; }
  if systemctl is-active --quiet "$bridge" && ! systemctl is-active --quiet "$legacy" &&
      curl -fsS --max-time 4 "$health" | node -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>process.exit(["ready","paused"].includes(JSON.parse(s).operatorReconnect)?0:1))'; then
    echo 'Already enrolled. See the ERP Messaging Monitor for connection status.'
    exit 0
  fi
fi
# No changes to wacli DB, credentials or media. A local unit file may live in /etc,
# where systemctl mask cannot safely replace it, so use a condition on the durable enrollment.
install -d -m 0755 "/etc/systemd/system/$legacy.d" "/etc/systemd/system/$bridge.d"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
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
install -m 0644 "$tmp/sync.conf" "/etc/systemd/system/$legacy.d/90-erp-reconnect.conf"
install -m 0644 "$tmp/bridge.conf" "/etc/systemd/system/$bridge.d/90-erp-reconnect.conf"
install -m 0600 "$tmp/env" "$config"
systemctl daemon-reload
systemctl stop "$bridge" "$legacy"
systemctl start "$bridge"
for _ in {1..30}; do
  status="$(curl -fsS --max-time 3 "$health" 2>/dev/null |
    node -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{try{console.log(JSON.parse(s).operatorReconnect||"")}catch{}})' || true)"
  if [[ "$status" == ready ]]; then echo 'Enrolled. Corporate account and delivery gate verified.'; exit 0; fi
  [[ "$status" == paused ]] && observed=paused
  sleep 1
done
if [[ "${observed:-}" == paused ]]; then
  echo 'Enrolled. Delivery remains paused. Use the ERP Messaging Monitor to verify the live account or generate its QR.'
  exit 0
fi
echo 'Enrollment remains fenced. Inspect the bridge unit and restore the enrolled bundle before enabling delivery.' >&2
exit 5
