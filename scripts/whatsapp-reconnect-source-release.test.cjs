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
