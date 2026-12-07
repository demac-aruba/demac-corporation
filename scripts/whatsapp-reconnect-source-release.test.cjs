'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkRevision, requireSameTarget, safeProblem, inspectConfig } = require('./whatsapp-reconnect-source-release.cjs');

const baseline = { fn: { serviceConfig: { revision: 'before' } }, sourceHash: 'before', schedulerHash: 's', iamHash: 'i', configHash: 'c' };
test('same baseline or exact candidate can be reconciled; concurrent source, revision or config is blocked', () => {
  checkRevision(baseline, baseline, 'approved', 'sender');
  checkRevision(baseline, { ...baseline, sourceHash: 'approved', fn: { serviceConfig: { revision: 'reviewed' } } }, 'approved', 'sender');
  assert.throws(() => checkRevision(baseline, { ...baseline, sourceHash: 'unknown' }, 'approved', 'sender'), /live source/);
  assert.throws(() => checkRevision(baseline, { ...baseline, fn: { serviceConfig: { revision: 'unknown' } } }, 'approved', 'sender'), /baseline revision/);
  for (const field of ['configHash','iamHash','schedulerHash']) {
    assert.throws(() => requireSameTarget(baseline, { ...baseline, [field]: 'other' }, 'sender'), /drift/);
  }
});

test('preflight reads an existing named function, traffic, IAM and scheduler with no active operation', () => {
  const calls = [];
  const name = 'sendDailyTechnicianSchedules';
  const fn = {
    name: 'projects/demac-corporation/locations/us-central1/functions/' + name,
    state: 'ACTIVE', buildConfig: { runtime: 'nodejs22', entryPoint: name }, labels: { managed: 'true' },
    serviceConfig: { service: 'projects/1053571783393/locations/us-central1/services/senddailytechnicianschedules', revision: 'rev-v1' },
  };
  const cloud = args => {
    calls.push(args.slice(0,3).join(' '));
    assert.ok(args.includes('--project=demac-corporation'));
    if (args[0] === 'functions') return JSON.stringify(fn);
    if (args[0] === 'scheduler') return JSON.stringify({ name: 'scheduler', schedule: '0 8 * * *', timeZone: 'America/Aruba' });
    if (args[2] === 'get-iam-policy') return JSON.stringify({ bindings: [] });
    return JSON.stringify({ metadata: { generation: '2' }, status: { observedGeneration: 2, latestReadyRevisionName: 'rev-v1',
      conditions: [{ type: 'Ready', status: 'True' }], traffic: [{ revisionName: 'rev-v1', percent: 100 }] } });
  };
  const result = inspectConfig(name, cloud);
  assert.deepEqual(calls, ['functions describe ' + name, 'run services describe', 'run services get-iam-policy', 'scheduler jobs describe']);
  assert.match(result.configHash, /^[a-f0-9]{64}$/);
  assert.match(result.schedulerHash, /^[a-f0-9]{64}$/);
  fn.serviceConfig.service = 'projects/other/locations/us-central1/services/x';
  assert.throws(() => inspectConfig(name, cloud), /unexpected Cloud Run service/);
});

test('reports actionable cloud error category without command arguments, raw credentials or full response', () => {
  const err = Object.assign(Error('secret-example'), { cmd: 'private-command', stderr: 'secret-example PERMISSION_DENIED', status: 1 });
  assert.equal(safeProblem(err), 'Command failed (PERMISSION_DENIED)');
});

test('gcloud exec errors without cmd cannot expose command lines or source bytes', () => {
  for (const [stderr, category] of [['ResponseError: status=[404]', 'NOT_FOUND'], ['HTTPError 403', 'PERMISSION_DENIED'],
    ['private-text', 'exit 1'], ['UNAUTHENTICATED private-text', 'UNAUTHENTICATED']]) {
    const err = Object.assign(Error('Command failed: secret-arg'), { stderr: Buffer.from(stderr), status: 1 });
    assert.equal(safeProblem(err), 'Command failed (' + category + ')');
  }
});

test('fingerprints match Git for known source only and reject symlinks', t => {
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
  const { execFileSync } = require('node:child_process');
  const { sourceFingerprints } = require('./whatsapp-reconnect-source-release.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-fingerprint-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = 'whatsappWacliGateway.js', bytes = Buffer.from('known-code\n');
  fs.writeFileSync(path.join(dir, file), bytes);
  fs.writeFileSync(path.join(dir, 'other.js'), 'unrelated');
  const result = sourceFingerprints('wacliOutboundAck', dir);
  assert.deepEqual(Object.keys(result), [file]);
  assert.equal(result[file].gitBlob, execFileSync('git', ['hash-object', '--stdin'], { input: bytes }).toString().trim());
  assert.equal(result[file].sha256, require('node:crypto').createHash('sha256').update(bytes).digest('hex'));
  fs.symlinkSync('other.js', path.join(dir, 'whatsappReferenceBundle.js'));
  assert.throws(() => sourceFingerprints('wacliOutboundAck', dir), /Unsafe/);
});

test('malformed source metadata and filesystem paths are never disclosed', () => {
  let parserError;
  try { JSON.parse('private-value raw'); } catch (err) { parserError = err; }
  assert.equal(safeProblem(parserError), 'Malformed JSON or source syntax');
  assert.equal(safeProblem(Object.assign(Error('private-path'), { syscall: 'open' })), 'Filesystem or runtime operation failed');
});
