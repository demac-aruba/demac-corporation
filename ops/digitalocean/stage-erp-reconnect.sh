#!/usr/bin/env bash
# Used by the approved release job. SSH is the restricted deployment identity.
# The running unit, local auth store and Firestore dispatch gate are untouched.
set -euo pipefail
umask 077
mode=${1:?inspect or stage}
case "$mode" in inspect|stage) ;; *) exit 2 ;; esac
: "${RUNNER_TEMP:?}" "${DO_SSH_KEY_B64:?DigitalOcean deploy credential is missing}"
archive_name=wacli_0.27.0_linux_amd64.tar.gz
archive_url="https://github.com/openclaw/wacli/releases/download/v0.27.0/$archive_name"
archive_sha=5ef2b0553c590454acc233fb0cfcd58fb712ece4ed33186ae341d69db877302c
binary_sha=8f1c5fdee821fad9b9c030888a288370fd45356f9c31698a2f05f16ae511df70
remote_host='159.223.160.239'
remote="demac-deploy@$remote_host"
work="$(mktemp -d "$RUNNER_TEMP/reconnect-host-XXXXXX")"
remote_tmp=''
cleanup() {
  if [[ "$remote_tmp" =~ ^/home/demac-deploy/stage/whatsapp-probe\.[A-Za-z0-9]{10}$ ]]; then
    ssh "${ssh_opts[@]}" "$remote" "rm -rf -- '$remote_tmp'" </dev/null || true
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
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
# Fetch the licensed release archive on the runner. HTTPS redirects are limited to
# HTTPS for GitHub's release-asset CDN. The reviewed hashes are pinned above.
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
  --tlsv1.2 --retry 2 --max-time 120 --output "$work/$archive_name" "$archive_url"
printf '%s  %s\n' "$archive_sha" "$work/$archive_name" | sha256sum --check --status || {
  echo 'Downloaded wacli archive differs from the reviewed release.' >&2; exit 2;
}
remote_tmp="$(ssh "${ssh_opts[@]}" "$remote" 'umask 077; mktemp -d /home/demac-deploy/stage/whatsapp-probe.XXXXXXXXXX')"
[[ "$remote_tmp" =~ ^/home/demac-deploy/stage/whatsapp-probe\.[A-Za-z0-9]{10}$ ]]
scp -q "${ssh_opts[@]}" "$work/$archive_name" "$remote:$remote_tmp/$archive_name"
ssh "${ssh_opts[@]}" "$remote" "bash -s -- $remote_tmp $archive_name $archive_sha $binary_sha" <<'CHECK_CLIENT'
set -euo pipefail
umask 077
[[ "$(id -un)" == demac-deploy && "$(uname -s)" == Linux && "$(uname -m)" == x86_64 ]] || {
  echo 'The approved wacli release requires the Linux/amd64 deployment host.' >&2; exit 2;
}
/usr/bin/python3 -I -c 'import fcntl, sqlite3; assert hasattr(sqlite3.Connection, "backup")'
cd -- "$1"
printf '%s  %s\n' "$3" "$2" | sha256sum --check --status || { echo 'Staged wacli archive checksum failed.' >&2; exit 2; }
tar -xzOf "$2" ./wacli > wacli
printf '%s  %s\n' "$4" wacli | sha256sum --check --status || { echo 'Staged wacli binary checksum failed.' >&2; exit 2; }
chmod 0700 wacli
mkdir -m 0700 home store

# Help commands only; no service account, live store or host environment.
client_help() {
  timeout 15s env -i HOME="$PWD/home" PATH=/usr/bin:/bin "$PWD/wacli" --store "$PWD/store" "$@" --help </dev/null
}
check_help() {
  local output="$1"
  shift
  for flag in "$@"; do
    [[ "$output" == *"$flag"* ]] || { echo "Staged wacli lacks $flag" >&2; exit 2; }
  done
}
root_help="$(client_help)"
auth_help="$(client_help auth)"
sync_help="$(client_help sync)"
check_help "$root_help" --read-only --store --events --json
check_help "$auth_help" --idle-exit --history-days --history-max-per-chat
check_help "$sync_help" --follow --download-media --max-reconnect --stale-threshold --presence-mode --send-spacing --max-db-size --webhook-allow-private --webhook-secret --webhook-events
echo 'Approved client verified on DigitalOcean in an isolated store.'
CHECK_CLIENT
[[ "$mode" == stage ]] || exit 0
: "${GITHUB_SHA:?}"
[[ "$GITHUB_SHA" =~ ^[a-f0-9]{40}$ ]]
candidate=${2:?verified bundle path}
bash ops/digitalocean/run/task.sh --verify-artifact "$candidate"
checksum="$(sha256sum "$candidate" | cut -d' ' -f1)"
printf '{"releaseCommit":"%s","sha256":"%s"}\n' "$GITHUB_SHA" "$checksum" > "$work/manifest.json"
scp -q "${ssh_opts[@]}" "$candidate" "$remote:$remote_tmp/server-v2.mjs"
scp -q "${ssh_opts[@]}" "$work/manifest.json" "$remote:$remote_tmp/manifest.json"
ssh "${ssh_opts[@]}" "$remote" "bash -s -- $remote_tmp $GITHUB_SHA $checksum $archive_name $archive_sha" <<'PUBLISH_STAGE'
set -euo pipefail
umask 077
cd -- "$1"
[[ "$2" =~ ^[a-f0-9]{40}$ && "$3" =~ ^[0-9a-f]{64}$ ]]
printf '%s  %s\n' "$3" server-v2.mjs "$5" "$4" | sha256sum --check --status
printf '{"releaseCommit":"%s","sha256":"%s"}\n' "$2" "$3" | cmp -s - manifest.json
dir=/home/demac-deploy/stage/whatsapp-reconnect
install -d -m 0700 "$dir"
chmod 0600 "$4" server-v2.mjs manifest.json
mv -f -- "$4" "$dir/$4"
mv -f -- server-v2.mjs "$dir/server-v2.mjs"
mv -f -- manifest.json "$dir/manifest.json"
echo 'Bridge and licensed client archive staged. First enrollment requires the root installer.'
PUBLISH_STAGE
