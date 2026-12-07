import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const installer = fileURLToPath(new URL('../install-erp-reconnect.sh', import.meta.url));
const secret = 'ephemeral-synthetic-token';
const revision = 'b2ebdccd-8c32-4bf4-8504-dbd4ec92f603';

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'demac-handoff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function shell(code, dir, env = {}) {
  const result = spawnSync('bash', ['-c', 'source "$1"\n' + code, 'fixture', installer, dir, '/example/server-v2.mjs'], {
    encoding: 'utf8', timeout: 10000, env: { ...process.env, ...env },
  });
  assert.ifError(result.error);
  return result;
}

test('staged executable must match the separately trusted digest and be a regular file', t => {
  const dir = fixture(t);
  const code = 'export const healthy = true;\n';
  const digest = createHash('sha256').update(code).digest('hex');
  const manifest = { releaseCommit: '1'.repeat(40), sha256: digest };
  const run = () => shell('verified_candidate "$2" "$2/candidate.mjs" "$DIGEST"', dir, { DIGEST: digest });
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  writeFileSync(path.join(dir, 'server-v2.mjs'), code);
  assert.equal(run().status, 0);
  assert.equal(readFileSync(path.join(dir, 'candidate.mjs'), 'utf8'), code);
  const other = 'export const healthy = false;\n';
  writeFileSync(path.join(dir, 'server-v2.mjs'), other);
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...manifest, sha256: createHash('sha256').update(other).digest('hex') }));
  assert.notEqual(run().status, 0, 'a changed manifest cannot authorize different executable bytes');
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  assert.notEqual(run().status, 0, 'changing the staged bundle fails before enrollment');
  rmSync(path.join(dir, 'server-v2.mjs'));
  symlinkSync(path.join(dir, 'candidate.mjs'), path.join(dir, 'server-v2.mjs'));
  assert.notEqual(run().status, 0, 'a symlink is not a staged artifact');
});

test('staged client verifies both trusted hashes before exposing an executable or accepting a linked archive', t => {
  const dir = fixture(t);
  const source = path.join(dir, 'source');
  const archive = path.join(dir, 'client.tar.gz');
  const cli = Buffer.from('synthetic client');
  const license = 'test license';
  mkdirSync(source);
  writeFileSync(path.join(source, 'wacli'), cli);
  writeFileSync(path.join(source, 'LICENSE'), license);
  assert.equal(spawnSync('tar', ['-czf', archive, '-C', source, './wacli', './LICENSE']).status, 0);
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const expected = { ARCHIVE: digest(readFileSync(archive)), BINARY: digest(cli), SIZE: String(cli.length) };
  const run = (env = expected) => {
    rmSync(path.join(dir, 'client'), {recursive: true, force: true});
    return shell('stage="$2"; tmp="$2"; archive_name=client.tar.gz; archive_sha="$ARCHIVE"; client_sha="$BINARY"; client_size="$SIZE"; prepare_client', dir, env);
  };
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(readFileSync(path.join(dir, 'client/wacli')), cli);
  assert.equal(statSync(path.join(dir, 'client/wacli')).mode & 0o777, 0o755);
  assert.equal(readFileSync(path.join(dir, 'client/LICENSE'), 'utf8'), license);
  assert.notEqual(run({...expected, ARCHIVE: '0'.repeat(64)}).status, 0);
  assert.equal(existsSync(path.join(dir, 'client')), false);
  assert.notEqual(run({...expected, BINARY: '0'.repeat(64)}).status, 0);
  assert.equal(existsSync(path.join(dir, 'client/wacli')), false);
  const copy = path.join(dir, 'elsewhere');
  writeFileSync(copy, readFileSync(archive));
  rmSync(archive);
  symlinkSync(copy, archive);
  assert.notEqual(run().status, 0);
  assert.equal(existsSync(path.join(dir, 'client')), false);
});

async function syntheticFetch(url, options) {
  const fs = await import('node:fs');
  const revision = process.env.REVISION;
  if (url === 'http://127.0.0.1:8787/health') {
    return Response.json({ ok:true, connectorMode:'outbound-only-v1', wacliStoreDir:'/var/lib/demac-wacli-test' });
  }
  if (url !== 'https://us-central1-demac-corporation.cloudfunctions.net/wacliReconnectBridge' ||
      options.headers.Authorization !== 'Bearer ' + process.env.BRIDGE_TOKEN || options.redirect !== 'error') throw Error('unexpected target');
  const payload = JSON.parse(options.body);
  fs.appendFileSync(process.env.EVENTS, JSON.stringify(payload) + '\n');
  if (payload.action === 'preflight') return Response.json({ ok:true, protocol:1 });
  if (payload.action !== 'poll' || (payload.revision !== null && payload.revision !== revision)) throw Error('unexpected request');
  return Response.json({ ok:true, paused:payload.revision === null || process.env.CASE !== 'open', command:'idle',
    attemptId:process.env.CASE === 'busy' ? revision : null,
    revision:payload.revision && process.env.CASE === 'racing' ? 'c2ebdccd-8c32-4bf4-8504-dbd4ec92f603' : revision });
}

test('legacy preflight is read-only and the current revision must confirm the durable pause', t => {
  const dir = fixture(t);
  const stub = path.join(dir, 'cloud.mjs');
  const events = path.join(dir, 'requests');
  writeFileSync(stub, 'globalThis.fetch = ' + syntheticFetch.toString());
  function run(phase, scenario, liveState = '') {
    writeFileSync(events, '');
    const p = shell('account=12025550101; action=activate-staged; target="$3"; cloud_check "$PHASE" "$$"; true', dir, {
      BRIDGE_TOKEN: secret, WACLI_WEBHOOK_SECRET: secret, NODE_OPTIONS: '--import=' + stub,
      EVENTS: events, CASE: scenario, PHASE: phase, REVISION: revision, BRIDGE_STATE_DIR: liveState,
    });
    assert.equal((p.stdout + p.stderr).includes(secret), false);
    return { status: p.status, calls: readFileSync(events, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) };
  }
  assert.deepEqual(run('preflight', 'open'), { status: 0, calls: [{ action: 'preflight', account: '12025550101' }] });
  assert.equal(run('preflight', 'open', '/var/lib/demac-whatsapp-bridge/').status, 0);
  const wrongVolume = run('preflight', 'open', '/var/lib/other-demac-bridge');
  assert.notEqual(wrongVolume.status, 0, 'do not redirect existing acknowledgments and outbox to a new directory');
  assert.deepEqual(wrongVolume.calls, [], 'different existing state aborts before touching Firebase');
  const calls = [{ action: 'poll', revision: null }, { action: 'poll', revision }];
  assert.deepEqual(run('fence', 'closed'), { status: 0, calls });
  for (const mode of ['open','racing','busy']) {
    const result = run('fence', mode);
    assert.notEqual(result.status, 0, mode);
    assert.deepEqual(result.calls, calls);
  }
});

test('only a confirmed fence can replace the legacy executable and start one managed bridge', t => {
  const dir = fixture(t);
  for (const subdir of ['units','opt','tmp']) mkdirSync(path.join(dir,subdir));
  writeFileSync(path.join(dir, 'opt/server-v2.mjs'), 'legacy');
  writeFileSync(path.join(dir, 'tmp/candidate.mjs'), 'reviewed');
  const flow = [
    'action=activate-staged; account="${TEST_ACCOUNT:-12025550101}"; tmp="$2/tmp"; unit_dir="$2/units"; trace="$2/trace"',
    'approved_sha="$(sha256sum "$tmp/candidate.mjs" | cut -d" " -f1)"',
    'target="$2/opt/server-v2.mjs"; receipt="$2/receipt"; config="$2/enrolled"; binary="$2/opt/wacli-0.27.0/wacli"',
    'mkdir -p "$tmp/client"; printf reviewed-client > "$tmp/client/wacli"; printf license > "$tmp/client/LICENSE"',
    'chmod 0755 "$tmp/client" "$tmp/client/wacli"; chmod 0644 "$tmp/client/LICENSE"',
    'runuser() { shift 3; "$@"; }',
    // The GitHub runner executes the shell fixture as an unprivileged account.
    'stat() { if [[ "$2" == "%u:%g:%a" ]]; then echo "0:0:$(command stat -c %a "$3")"; else command stat "$@"; fi; }',
    'install() { local directory=0; while [[ "$1" == -* ]]; do case "$1" in -d) directory=1; shift;; -m|-o|-g) shift 2;; *) return 2;; esac; done; if ((directory)); then mkdir -p "$@"; else if [[ "${POWER_CUT:-0}" == 1 && "$1" == "$tmp/env" ]]; then printf partial > "$2"; exit 45; fi; cp -- "$1" "$2"; fi; }',
    'cloud_check() { echo "$1" >> "$trace"; test "$REFUSE" = 0; }',
    'backup_store() { echo "$3" >> "$trace"; if [[ "$3" == backup ]]; then [[ "${FAIL_BACKUP:-0}" == 0 ]] || return 3; mkdir -p "$2"; touch "$2/manifest.json"; else [[ -f "$2/manifest.json" ]]; fi; }',
    'systemctl() {',
    '  case "$1" in',
    '    daemon-reload) echo reload >> "$trace";;',
    '    stop) echo "stop $2 $3" >> "$trace";;',
    '    is-active) return 3;;',
    '    start)',
    '      grep -q "^WACLI_ERP_RECONNECT=1$" "$config" &&',
    '      grep -qxF "WACLI_BINARY=$binary" "$config" &&',
    '      grep -qxF "ConditionPathExists=$receipt.store-ready" "$unit_dir/$bridge.d/90-erp-reconnect.conf" &&',
    '      grep -qxF "ConditionPathExists=${target%/*}/backups/before-erp-wacli-0.27.0/manifest.json" "$unit_dir/$bridge.d/90-erp-reconnect.conf" &&',
    '      grep -qxF "$approved_sha $account $client_sha" "$receipt.store-ready" &&',
    '      grep -Fqx "ConditionPathExists=!$config" "$unit_dir/$legacy.d/90-erp-reconnect.conf" &&',
    '      cmp -s "$tmp/candidate.mjs" "$target" || return 1',
    '      echo "start $2" >> "$trace";;',
    '    *) return 2;;',
    '  esac',
    '}',
    "curl() { echo '{\"operatorReconnect\":\"ready\"}'; }",
    'if [[ "${STOPPED:-0}" == 1 ]]; then write_enrollment_env; can_resume_staged || exit 36; fi',
    'activate_services "${PID:-99}"',
  ].join('\n');
  assert.notEqual(shell(flow, dir, { REFUSE: '1' }).status, 0);
  assert.equal(readFileSync(path.join(dir,'trace'),'utf8'), 'fence\n');
  assert.equal(readFileSync(path.join(dir,'opt/server-v2.mjs'),'utf8'), 'legacy');
  assert.equal(existsSync(path.join(dir, 'receipt.intent')), false, 'an open cloud gate cannot authorize later recovery');
  const unrelatedStop = shell(flow, dir, { REFUSE: '0', STOPPED: '1', PID: '0' });
  assert.equal(unrelatedStop.status, 36, 'a stopped service alone cannot authorize enrollment');
  writeFileSync(path.join(dir,'trace'),'');
  const interrupted = shell(flow, dir, { REFUSE: '0', POWER_CUT: '1' });
  assert.equal(interrupted.status, 45);
  assert.equal(existsSync(path.join(dir,'receipt.intent')), true);
  assert.equal(statSync(path.join(dir,'receipt.intent')).mode & 0o777, 0o600);
  assert.equal(existsSync(path.join(dir,'enrolled')), false);
  assert.equal(existsSync(path.join(dir,'receipt.store-ready')), false);
  assert.equal(readFileSync(path.join(dir,'opt/server-v2.mjs'),'utf8'), 'legacy');
  assert.match(readFileSync(path.join(dir, 'units/demac-whatsapp-bridge-v8-test.service.d/90-erp-reconnect.conf'), 'utf8'), /ConditionPathExists=.*store-ready/);
  const wrongAccount = shell(flow, dir, { REFUSE: '0', STOPPED: '1', TEST_ACCOUNT: '12025550102' });
  assert.equal(wrongAccount.status, 36, 'the recorded intent is bound to the corporate account');
  writeFileSync(path.join(dir, 'enrolled'), 'WACLI_EXPECTED_ACCOUNT=12025550102\n', {mode: 0o600});
  assert.equal(shell(flow, dir, { REFUSE: '0', STOPPED: '1' }).status, 36, 'a conflicting on-disk account blocks recovery');
  rmSync(path.join(dir,'enrolled'));
  writeFileSync(path.join(dir,'trace'),'');
  const reopened = shell(flow, dir, { REFUSE: '1', STOPPED: '1', PID: '0' });
  assert.notEqual(reopened.status, 0, 'recovery must re-confirm the cloud gate');
  assert.equal(readFileSync(path.join(dir,'trace'),'utf8'), 'fence\n');
  assert.equal(existsSync(path.join(dir,'enrolled')), false);
  writeFileSync(path.join(dir,'trace'),'');
  const blocked = shell(flow, dir, { REFUSE: '0', FAIL_BACKUP: '1', STOPPED:'1', PID: '0' });
  assert.notEqual(blocked.status, 0);
  assert.deepEqual(readFileSync(path.join(dir,'trace'),'utf8').trim().split('\n'), [
    'fence','reload','stop demac-whatsapp-bridge-v8-test.service demac-wacli-sync-v8-test.service', 'backup',
  ]);
  assert.equal(existsSync(path.join(dir,'receipt.store-ready')), false, 'restarting the host cannot start the new writer yet');
  writeFileSync(path.join(dir,'trace'),'');
  const ok = shell(flow, dir, { REFUSE: '0', STOPPED: '1', PID: '0' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(readFileSync(path.join(dir,'trace'),'utf8').trim().split('\n'), [
    'fence','reload','stop demac-whatsapp-bridge-v8-test.service demac-wacli-sync-v8-test.service',
    'backup','start demac-whatsapp-bridge-v8-test.service',
  ]);
  assert.equal(readFileSync(path.join(dir,'opt/backups/server-v2.mjs.before-operator-enrollment'),'utf8'), 'legacy');
  assert.equal(readFileSync(path.join(dir,'opt/wacli-0.27.0/LICENSE'),'utf8'), 'license');
  rmSync(path.join(dir,'receipt.store-ready'));
  const markerOnly = shell([
    'receipt="$2/receipt"; target="$2/opt/server-v2.mjs"; account=12025550101',
    'approved_sha="$(sha256sum "$2/tmp/candidate.mjs" | cut -d" " -f1)"',
    'backup_store() { [[ "$3" == verify && -f "$2/manifest.json" ]]; }',
    'staged_backup space; [[ ! -e "$receipt.store-ready" ]]',
    'staged_backup verify; grep -qxF "$approved_sha $account $client_sha" "$receipt.store-ready"',
  ].join('\n'), dir);
  assert.equal(markerOnly.status, 0, 'a verified authorized activation repairs a missing marker without resnapshotting');
  rmSync(path.join(dir,'receipt.store-ready'));
  rmSync(path.join(dir,'opt/backups/before-erp-wacli-0.27.0/manifest.json'));
  writeFileSync(path.join(dir,'trace'),'');
  const lost = shell(flow, dir, { REFUSE: '0' });
  assert.notEqual(lost.status, 0, 'a missing original checkpoint cannot be replaced from the migrated store');
  assert.equal(readFileSync(path.join(dir,'trace'),'utf8').trim().split('\n').at(-1), 'verify');
  assert.equal(existsSync(path.join(dir,'receipt.store-ready')), false);
  writeFileSync(path.join(dir,'opt/wacli-0.27.0/wacli'), 'unexpected binary');
  writeFileSync(path.join(dir,'trace'),'');
  const tampered = shell(flow, dir, { REFUSE: '0' });
  assert.notEqual(tampered.status, 0);
  assert.match(tampered.stderr, /unexpected installation/);
  assert.equal(readFileSync(path.join(dir,'trace'),'utf8'), '', 'reject a replaced client before touching the gate or services');
});

test('a wacli binary without bounded pairing support fails before touching services', t => {
  const dir = fixture(t);
  const cli = path.join(dir, 'wacli');
  writeFileSync(cli, [
    '#!/bin/bash',
    'case "$1" in',
    ' --help) echo "--events --read-only --json --store";;',
    ' auth) echo "--idle-exit --history-days";;',
    ' sync) echo "--follow --download-media --max-reconnect";;',
    ' *) exit 1;;',
    'esac',
  ].join('\n'), { mode: 0o700 });
  const test = [
    'binary="$2/wacli"; store="$2"; state="$2"',
    'runuser() { shift 3; "$@"; }',
    'systemctl() { echo "unexpected systemctl" >&2; exit 99; }',
    'verify_host; echo "incorrectly accepted"',
  ].join('\n');
  const result = shell(test, dir);
  assert.equal(result.status, 3);
  assert.match(result.stderr, /Missing --history-max-per-chat/);
  assert.doesNotMatch(result.stderr, /unexpected systemctl/);
});
