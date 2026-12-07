'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const PROJECT = 'demac-corporation';
const POLL = 'wacliOutboundPoll';
const QR = 'WHATSAPP_RECONNECT_QR_KEY';
const BEARER = 'WACLI_BRIDGE_TOKEN';
const ACCESSOR = 'roles/secretmanager.secretAccessor';
const LABEL = 'erp-whatsapp-reconnect';

function gcloud(args, options = {}) {
  const result = spawnSync('gcloud', [...args, '--project=' + PROJECT, '--quiet'], {
    input: options.input, encoding: 'utf8', timeout: 90000,
    env: { ...process.env, CLOUDSDK_CORE_LOG_HTTP: 'false', CLOUDSDK_CORE_DISABLE_FILE_LOGGING: 'true', CLOUDSDK_CORE_VERBOSITY: 'error' },
  });
  if (result.error || result.status !== 0) {
    // Never forward arbitrary CLI output from a command that was given key material.
    const code = /\b(NOT_FOUND|ALREADY_EXISTS|PERMISSION_DENIED)\b/.exec(result.stderr || '')?.[1] || 'FAILED';
    if (options.allowMissing && code === 'NOT_FOUND') return null;
    const err = new Error('Google Cloud ' + args.slice(0, 2).join(' ') + ' returned ' + code + '.');
    err.code = code;
    throw err;
  }
  if (args.includes('--format=none') || !result.stdout.trim()) return null;
  try { return JSON.parse(result.stdout); }
  catch { throw new Error('Google Cloud returned invalid resource metadata.'); }
}

function run(mode, { cloud = gcloud, env = process.env } = {}) {
  assert.ok(['preflight', 'prepare'].includes(mode), 'Use preflight or prepare.');
  if (mode === 'prepare') {
    assert.ok(env.GITHUB_ACTIONS === 'true' && env.GITHUB_EVENT_NAME === 'workflow_dispatch'
      && env.GITHUB_REPOSITORY === 'demac-aruba/demac-corporation' && env.GITHUB_REF === 'refs/heads/main'
      && /^[a-f0-9]{40}$/.test(env.GITHUB_SHA || ''), 'Preparation requires the approved production release workflow on main.');
  }
  const project = cloud(['projects', 'describe', PROJECT, '--format=json(projectId,projectNumber)']);
  assert.equal(project.projectId, PROJECT);
  const number = String(project.projectNumber);
  assert.match(number, /^\d+$/);
  const poll = cloud(['functions', 'describe', POLL, '--gen2', '--region=us-central1',
    '--format=json(name,state,buildConfig.entryPoint,serviceConfig.serviceAccountEmail,serviceConfig.secretEnvironmentVariables)']);
  assert.ok([PROJECT, number].some(p => poll.name === 'projects/' + p + '/locations/us-central1/functions/' + POLL));
  assert.equal(poll.state, 'ACTIVE');
  assert.equal(poll.buildConfig.entryPoint, POLL);
  const runtime = poll.serviceConfig.serviceAccountEmail;
  assert.ok(typeof runtime === 'string' && (/^[a-z][a-z0-9-]*@demac-corporation\.iam\.gserviceaccount\.com$/.test(runtime)
    || runtime === PROJECT + '@appspot.gserviceaccount.com' || runtime === number + '-compute@developer.gserviceaccount.com'),
  'Outbound connector must use a service account of the DEMAC project.');
  const bindings = poll.serviceConfig.secretEnvironmentVariables.filter(x => x.key === BEARER);
  assert.ok(bindings.length === 1 && bindings[0].secret === BEARER
    && (!bindings[0].projectId || [PROJECT, number].includes(String(bindings[0].projectId))),
  'Outbound poll does not bind the expected corporate bridge secret.');

  const prefix = 'projects/' + number + '/secrets/';
  function latest(secret) {
    const v = cloud(['secrets', 'versions', 'describe', 'latest', '--secret=' + secret, '--format=json(name,state)']);
    assert.ok(v?.state === 'ENABLED' && v.name.startsWith(prefix + secret + '/versions/')
      && /^\d+$/.test(v.name.slice((prefix + secret + '/versions/').length)), secret + ' requires an enabled latest version.');
    return v.name.split('/').pop();
  }
  const bearerVersion = latest(BEARER);
  assert.ok(['latest', bearerVersion].includes(String(bindings[0].version)), 'The outbound bearer binding differs from the release version.');
  const qrMetadata = () => cloud(['secrets', 'describe', QR, '--format=json(name,labels)'], { allowMissing: true });
  let metadata = qrMetadata();
  const receipt = { mode, runtime, bridgeBinding: 'verified', qrVersion: null, qrAccess: 'unprovisioned' };
  if (!metadata && mode === 'preflight') return receipt;

  function initialize(args) {
    const bytes = randomBytes(32);
    const input = Buffer.from(bytes.toString('base64'), 'ascii');
    bytes.fill(0);
    try { cloud([...args, '--data-file=-', '--format=none'], { input }); }
    finally { input.fill(0); }
  }
  if (!metadata) {
    try {
      initialize(['secrets', 'create', QR, '--replication-policy=automatic', '--labels=component=' + LABEL]);
    } catch (err) {
      if (err.code !== 'ALREADY_EXISTS') throw err;
    }
    metadata = qrMetadata();
  }
  assert.ok(metadata?.name === prefix + QR, 'Unexpected QR secret or project.');
  const versions = cloud(['secrets', 'versions', 'list', QR, '--limit=1', '--format=json(name,state)']);
  assert.ok(Array.isArray(versions));
  if (!versions.length) {
    receipt.qrAccess = 'empty';
    if (mode === 'preflight') return receipt;
    // A preceding serialized release could have stopped between creating the
    // secret and uploading its first version. Never replace an existing version.
    assert.equal(metadata.labels?.component, LABEL, 'Existing empty secret requires its owner to initialize the first version.');
    initialize(['secrets', 'versions', 'add', QR]);
  }
  receipt.qrVersion = latest(QR);
  const member = 'serviceAccount:' + runtime;
  const policy = () => cloud(['secrets', 'get-iam-policy', QR, '--format=json(bindings)']);
  function grants(p) {
    return (p.bindings || []).filter(b => b.role === ACCESSOR && b.members?.includes(member));
  }
  const existing = grants(policy());
  if (existing.some(b => !b.condition)) { receipt.qrAccess = 'secret-accessor'; return receipt; }
  if (existing.length) {
    // Preserve restrictions chosen by the owner; the bridge preflight checks their effectiveness.
    receipt.qrAccess = 'conditional-secret-accessor';
    return receipt;
  }
  // A previously approved inherited accessor can already cover this secret.
  // Filter to this runtime; reading a project policy is optional and never changes it.
  let inherited = [];
  try {
    inherited = cloud(['projects', 'get-iam-policy', PROJECT, '--flatten=bindings',
      '--filter=bindings.members:' + member, '--format=json(bindings.role,bindings.condition,bindings.members)']);
  } catch (err) {
    if (err.code !== 'PERMISSION_DENIED') throw err;
  }
  if (inherited.some(({ bindings: b }) => b?.members?.includes(member) && !b.condition && [ACCESSOR, 'roles/secretmanager.admin'].includes(b.role))) {
    receipt.qrAccess = 'inherited-secret-accessor';
    return receipt;
  }
  receipt.qrAccess = 'no-direct-binding';
  if (mode === 'prepare') {
    cloud(['secrets', 'add-iam-policy-binding', QR, '--member=' + member,
      '--role=' + ACCESSOR, '--condition=None', '--format=none']);
    assert.ok(grants(policy()).some(b => !b.condition), 'QR secret accessor binding was not confirmed.');
    receipt.qrAccess = 'secret-accessor';
  }
  return receipt;
}

if (require.main === module) {
  try { console.log(JSON.stringify(run(process.argv[2]))); }
  catch (err) { console.error(err.message); process.exitCode = 1; }
}
module.exports = { run };
