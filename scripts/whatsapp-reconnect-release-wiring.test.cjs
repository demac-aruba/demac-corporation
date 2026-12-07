'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const workflow = fs.readFileSync(path.join(root, '.github/workflows/whatsapp-operator-reconnect-release.yml'), 'utf8');
const stage = fs.readFileSync(path.join(root, 'ops/digitalocean/stage-erp-reconnect.sh'), 'utf8');

test('the full production release requires a deliberate dispatch for the reviewed main revision', () => {
  const job = workflow.split('\n  release:\n')[1];
  assert.match(job, /needs: validation/);
  assert.match(job, /github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main' && inputs\.expected_sha == github\.sha/);
  assert.match(job, /inputs\.confirmation == 'RELEASE_WHATSAPP_RECONNECT'/);
  assert.match(job, /environment: production/);
  const actions = [
    'stage-erp-reconnect.sh inspect', 'whatsapp-reconnect-secrets.cjs preflight',
    'whatsapp-reconnect-source-release.cjs preflight', 'whatsapp-reconnect-secrets.cjs prepare',
    'whatsapp-reconnect-source-release.cjs deploy', 'gcloud functions deploy', 'stage-erp-reconnect.sh stage',
  ];
  let after = 0;
  for (const action of actions) {
    const at = job.indexOf(action, after);
    assert.ok(at >= after, action);
    after = at + action.length;
  }
  assert.doesNotMatch(workflow, /migrateLegacyMetaTransactionalQueue|taskTrackerProductionActivation|firebase deploy|\/home\/demac-deploy\/run\/task/);
  assert.deepEqual(workflow.match(/path: \$\{\{ runner.temp \}\}\/whatsapp-reconnect-source\/[^\n]+/g),
    ['path: ${{ runner.temp }}/whatsapp-reconnect-source/summary.json']);
});

test('staging checks capability, verifies bytes and publishes manifest last without touching the running unit', () => {
  assert.match(stage, /--history-max-per-chat/);
  assert.match(stage, /--webhook-events/);
  assert.match(stage, /sha256sum --check --status/);
  assert.match(stage, /archive_url="https:\/\/github\.com\/openclaw\/wacli\/releases\/download\/v0\.27\.0\/\$archive_name"/);
  assert.match(stage, /archive_name=wacli_0\.27\.0_linux_amd64\.tar\.gz/);
  assert.match(stage, /archive_sha=5ef2b0553c590454acc233fb0cfcd58fb712ece4ed33186ae341d69db877302c/);
  assert.match(stage, /binary_sha=8f1c5fdee821fad9b9c030888a288370fd45356f9c31698a2f05f16ae511df70/);
  const moves = stage.split('\n').filter(line => line.startsWith('mv -f'));
  assert.deepEqual(moves, [
    'mv -f -- "$4" "$dir/$4"',
    'mv -f -- server-v2.mjs "$dir/server-v2.mjs"',
    'mv -f -- manifest.json "$dir/manifest.json"',
  ]);
  assert.match(stage, /\[\[ "\$mode" == stage \]\] \|\| exit 0/);
  assert.doesNotMatch(stage, /\b(?:sudo|systemctl|runuser)\b|wacliOutboundPoll|wacliOutboundAck|\/v1\/send/);
});

const inspectClient = stage.split("<<'CHECK_CLIENT'\n")[1].split('\nCHECK_CLIENT\n')[0];
const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function probeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnect-client-probe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fixture = path.join(dir, 'fixture');
  fs.mkdirSync(fixture);
  fs.writeFileSync(path.join(fixture, 'id'), '#!/bin/sh\necho demac-deploy\n', { mode: 0o700 });
  const binary = path.join(fixture, 'wacli');
  fs.writeFileSync(binary, `#!/bin/sh
set -eu
test "$HOME" = "$PWD/home" && test "\${UNEXPECTED_HOST_VALUE:-}" = ""
test "$1" = --store && test "$2" = "$PWD/store"
if read -r unused; then exit 1; fi
shift 2
printf '%s\\n' "$*" >> "$PWD/calls"
case "$*" in
  --help) echo '--read-only --store --events --json' ;;
  'auth --help') echo '--idle-exit --history-days --history-max-per-chat' ;;
  'sync --help') echo '--follow --download-media --max-reconnect --stale-threshold --presence-mode --send-spacing --max-db-size --webhook-allow-private --webhook-secret --webhook-events' ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  const archive = path.join(dir, 'client.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', fixture, './wacli']);
  return {
    dir, binary, archive,
    probe(archiveSha, binarySha) {
      return spawnSync('bash', ['-c', inspectClient, 'stage-remote', dir, path.basename(archive), archiveSha, binarySha], {
        encoding: 'utf8',
        input: 'unexpected interactive input\n',
        env: { ...process.env, PATH: fixture + path.delimiter + process.env.PATH, UNEXPECTED_HOST_VALUE: 'present' },
      });
    },
  };
}

test('the host probe calls only help against the disposable store with a clean environment and closed stdin', t => {
  const { dir, archive, binary, probe } = probeFixture(t);
  const result = probe(sha256(archive), sha256(binary));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n'),
    ['--help', 'auth --help', 'sync --help']);
});

test('the host rejects a changed archive or extracted executable before running any client command', t => {
  const { dir, archive, binary, probe } = probeFixture(t);
  const wrong = '0'.repeat(64);
  const badArchive = probe(wrong, sha256(binary));
  assert.equal(badArchive.status, 2);
  assert.match(badArchive.stderr, /archive checksum failed/);
  const badBinary = probe(sha256(archive), wrong);
  assert.equal(badBinary.status, 2);
  assert.match(badBinary.stderr, /binary checksum failed/);
  assert.equal(fs.existsSync(path.join(dir, 'calls')), false);
});
