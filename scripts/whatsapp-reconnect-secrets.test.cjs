'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { run } = require('./whatsapp-reconnect-secrets.cjs');

const project = 'demac-corporation', number = '123456789';
const qr = 'WHATSAPP_RECONNECT_QR_KEY', token = 'WACLI_BRIDGE_TOKEN';
const runtime = 'bridge@' + project + '.iam.gserviceaccount.com';
const env = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REPOSITORY: 'demac-aruba/demac-corporation',
  GITHUB_REF: 'refs/heads/main', GITHUB_SHA: 'a'.repeat(40) };

function fixture() {
  const prefix = 'projects/' + number + '/secrets/';
  const f = { mutations: [], args: [], inherited: [], metadata: null, versions: [], bindings: [], bearerVersion: '7',
    poll: { state: 'ACTIVE', name: 'projects/' + project + '/locations/us-central1/functions/wacliOutboundPoll',
      buildConfig: { entryPoint: 'wacliOutboundPoll' }, serviceConfig: { serviceAccountEmail: runtime,
        secretEnvironmentVariables: [{ key: token, secret: token, projectId: number, version: 'latest' }] } } };
  function setKey(args, input) {
    assert.ok(args.includes('--data-file=-'));
    assert.ok(input.length === 44 && /^[A-Za-z0-9+/]{43}=$/.test(input.toString('ascii')));
    assert.ok(!args.join(' ').includes(input.toString('ascii')));
    f.versions.push({ name: prefix + qr + '/versions/' + (f.versions.length + 1), state: 'ENABLED' });
  }
  const cloud = (args, { input } = {}) => {
    f.args.push(args);
    const cmd = args.slice(0, 2).join(' ');
    if (cmd === 'projects describe') return { projectId: project, projectNumber: number };
    if (cmd === 'projects get-iam-policy') {
      assert.ok(args.includes('--filter=bindings.members:serviceAccount:' + runtime));
      return f.inherited;
    }
    if (cmd === 'functions describe') return f.poll;
    if (cmd === 'secrets describe') return f.metadata;
    if (cmd === 'secrets create') {
      assert.equal(args[2], qr);
      f.metadata = { name: prefix + qr, labels: { component: 'erp-whatsapp-reconnect' } };
      f.mutations.push('create'); setKey(args, input); return;
    }
    if (cmd === 'secrets versions') {
      if (args[2] === 'list') { assert.equal(args[3], qr); return f.versions.slice(-1); }
      if (args[2] === 'describe' && args.includes('--secret=' + token)) return { name: prefix + token + '/versions/' + f.bearerVersion, state: 'ENABLED' };
      if (args[2] === 'describe' && args.includes('--secret=' + qr)) return f.versions.at(-1);
      if (args[2] === 'add') { assert.equal(args[3], qr); f.mutations.push('first-version'); setKey(args, input); return; }
    }
    if (cmd === 'secrets get-iam-policy') { assert.equal(args[2], qr); return { bindings: f.bindings }; }
    if (cmd === 'secrets add-iam-policy-binding') {
      assert.equal(args[2], qr); assert.ok(args.includes('--member=serviceAccount:' + runtime));
      assert.ok(args.includes('--role=roles/secretmanager.secretAccessor'));
      f.mutations.push('accessor'); f.bindings.push({ role: 'roles/secretmanager.secretAccessor', members: ['serviceAccount:' + runtime] });
      return;
    }
    assert.fail('Unexpected cloud operation ' + cmd);
  };
  f.run = (mode, extra = {}) => run(mode, { cloud, env: { ...env, ...extra } });
  return f;
}

test('preflight checks the live bearer binding but does not initialize the new key', () => {
  const f = fixture();
  assert.equal(f.run('preflight').qrAccess, 'unprovisioned');
  assert.deepEqual(f.mutations, []);
  f.poll.serviceConfig.secretEnvironmentVariables[0].projectId = 'foreign-project';
  assert.throws(() => f.run('prepare'), /expected corporate bridge secret/);
  f.poll.serviceConfig.secretEnvironmentVariables[0].projectId = project;
  f.poll.serviceConfig.secretEnvironmentVariables[0].version = '3';
  assert.throws(() => f.run('prepare'), /differs/);
  assert.deepEqual(f.mutations, []);
});

test('preparation initializes once through stdin and grants only the poll runtime access to the QR key', () => {
  const f = fixture();
  assert.throws(() => f.run('prepare', { GITHUB_EVENT_NAME: 'pull_request' }), /approved production/);
  assert.throws(() => f.run('prepare', { GITHUB_REF: 'refs/heads/preview' }), /approved production/);
  f.poll.serviceConfig.serviceAccountEmail = 'bridge@other-project.iam.gserviceaccount.com';
  assert.throws(() => f.run('prepare'), /DEMAC project/);
  f.poll.serviceConfig.serviceAccountEmail = runtime;
  const initial = f.run('prepare');
  assert.deepEqual(f.mutations, ['create', 'accessor']);
  assert.equal(initial.qrVersion, '1');
  assert.equal(initial.qrAccess, 'secret-accessor');
  assert.deepEqual(f.run('prepare'), initial);
  assert.equal(f.run('preflight').qrAccess, 'secret-accessor');
  assert.deepEqual(f.mutations, ['create', 'accessor']);
  assert.ok(!f.args.some(args => args.includes('access') || (args[0] === 'projects' && !['describe', 'get-iam-policy'].includes(args[1]))));
});

test('an interrupted initialization can resume, while disabled versions and owner-defined conditions are preserved', () => {
  const f = fixture();
  f.run('prepare');
  const original = f.versions[0];
  f.versions = [];
  assert.equal(f.run('preflight').qrAccess, 'empty');
  delete f.metadata.labels.component;
  assert.throws(() => f.run('prepare'), /owner/);
  f.metadata.labels.component = 'erp-whatsapp-reconnect';
  assert.equal(f.run('prepare').qrVersion, '1');
  assert.deepEqual(f.mutations, ['create', 'accessor', 'first-version']);
  f.versions = [{ ...original, state: 'DISABLED' }];
  assert.throws(() => f.run('prepare'), /enabled latest version/);
  f.versions = [original];
  f.bindings[0].condition = { title: 'owner-defined' };
  assert.equal(f.run('prepare').qrAccess, 'conditional-secret-accessor');
  assert.deepEqual(f.mutations, ['create', 'accessor', 'first-version']);
});

test('existing inherited Secret Accessor permission does not gain a redundant secret-level role', () => {
  const f = fixture();
  f.inherited = [{ bindings: { role: 'roles/secretmanager.secretAccessor', members: ['serviceAccount:' + runtime] } }];
  assert.equal(f.run('prepare').qrAccess, 'inherited-secret-accessor');
  assert.deepEqual(f.mutations, ['create']);
  assert.equal(f.run('preflight').qrAccess, 'inherited-secret-accessor');
});
