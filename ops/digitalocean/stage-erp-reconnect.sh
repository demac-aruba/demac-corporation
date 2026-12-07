#!/usr/bin/env bash
# Used by the approved release job. SSH is the restricted deployment identity.
# The running unit, local auth store and Firestore dispatch gate are untouched.
set -euo pipefail
umask 077
mode=${1:?inspect or stage}
case "$mode" in inspect|stage) ;; *) exit 2 ;; esac
: "${RUNNER_TEMP:?}" "${DO_SSH_KEY_B64:?DigitalOcean deploy credential is missing}"
remote_host='159.223.160.239'
remote="demac-deploy@$remote_host"
work="$(mktemp -d "$RUNNER_TEMP/reconnect-host-XXXXXX")"
trap 'rm -rf -- "$work"' EXIT
printf '%s' "$DO_SSH_KEY_B64" | base64 --decode > "$work/deploy-key"
unset DO_SSH_KEY_B64
chmod 0600 "$work/deploy-key"
ssh-keygen -y -f "$work/deploy-key" >/dev/null
# Honor a provisioned server host key; older installations use remote-ops host discovery.
if [[ -n "${DO_KNOWN_HOSTS:-}" ]]; then
  printf '%s\n' "$DO_KNOWN_HOSTS" > "$work/known_hosts"
else
  ssh-keyscan -T 10 -H "$remote_host" > "$work/known_hosts"
fi
ssh_opts=(-i "$work/deploy-key" -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=10
  -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$work/known_hosts")
ssh "${ssh_opts[@]}" "$remote" 'bash -s' <<'REMOTE'
set -euo pipefail
[[ "$(id -un)" == demac-deploy ]]
test -x /usr/local/bin/wacli
/usr/bin/python3 -I -c 'import fcntl, sqlite3; assert hasattr(sqlite3.Connection, "backup")'
check_help() {
  local output="$1"
  shift
  for flag in "$@"; do
    [[ "$output" == *"$flag"* ]] || { echo "Installed wacli lacks $flag" >&2; exit 2; }
  done
}
check_help "$(/usr/local/bin/wacli --help)" --read-only --store --events --json
check_help "$(/usr/local/bin/wacli auth --help)" --idle-exit --history-days --history-max-per-chat
check_help "$(/usr/local/bin/wacli sync --help)" --follow --download-media --max-reconnect --stale-threshold --presence-mode --send-spacing --max-db-size --webhook-allow-private --webhook-secret --webhook-events
echo 'DigitalOcean deploy identity and installed capabilities verified.'
REMOTE
[[ "$mode" == stage ]] || exit 0
: "${GITHUB_SHA:?}"
[[ "$GITHUB_SHA" =~ ^[a-f0-9]{40}$ ]]
candidate=${2:?verified bundle path}
bash ops/digitalocean/run/task.sh --verify-artifact "$candidate"
checksum="$(sha256sum "$candidate" | cut -d' ' -f1)"
printf '{"releaseCommit":"%s","sha256":"%s"}\n' "$GITHUB_SHA" "$checksum" > "$work/manifest.json"
dir=/home/demac-deploy/stage/whatsapp-reconnect
ssh "${ssh_opts[@]}" "$remote" "install -d -m 0700 $dir"
scp -q "${ssh_opts[@]}" "$candidate" "$remote:$dir/server-$GITHUB_SHA.tmp"
scp -q "${ssh_opts[@]}" "$work/manifest.json" "$remote:$dir/manifest-$GITHUB_SHA.tmp"
ssh "${ssh_opts[@]}" "$remote" "bash -s -- $GITHUB_SHA $checksum" <<'REMOTE'
set -euo pipefail
cd /home/demac-deploy/stage/whatsapp-reconnect
[[ "$1" =~ ^[0-9a-f]{40}$ && "$2" =~ ^[0-9a-f]{64}$ ]]
printf '%s  %s\n' "$2" "server-$1.tmp" | sha256sum --check --status
chmod 0600 "server-$1.tmp" "manifest-$1.tmp"
mv -f "server-$1.tmp" server-v2.mjs
mv -f "manifest-$1.tmp" manifest.json
echo 'Bundle staged. First enrollment requires the root installer.'
REMOTE
