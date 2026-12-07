'use strict';

// Release only the reviewed source delta into existing Gen2 deployments. The
// control endpoint deployment, host enrollment and original queue are separate.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { targets, prepareSource } = require('./whatsapp-reconnect-source-plan.cjs');
const { discoverAbsentMonitors, inventoryPath } = require('./whatsapp-reconnect-monitor-presence.cjs');
const { createSourceStorage } = require('./whatsapp-reconnect-source-storage.cjs');
const { validateLock } = require('./booking-dwelling-candidate-validation.cjs');
const { releaseConfig, runtimeSourceHash } = require('./booking-dwelling-release.cjs');
const { manifest } = require('./appointment-finance-release-audit.cjs');
const { verifyTraffic } = require('./appointment-finance-release.cjs');
const { updateSource } = require('./appointment-finance-source-update.cjs');

const PROJECT = 'demac-corporation';
const REGION = 'us-central1';
const REPOSITORY = 'demac-aruba/demac-corporation';
const BASE = '8dbf5cb03e5ad39833f7ae6791a5e9ccdf796f1d';
const REVIEWED = 'dd1b4705fb27522179341ef7fa1fba3b8da54520';
const resource = 'projects/' + PROJECT + '/locations/' + REGION;
const apiOrigin = 'https://cloudfunctions.googleapis.com/v2/';

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])]));
}
function hash(value) {
  const bytes = Buffer.isBuffer(value) ? value : JSON.stringify(stable(value));
  return createHash('sha256').update(bytes).digest('hex');
}
function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, ...options });
}

function requireSameTarget(before, current, name) {
  assert.deepEqual(current.configHash, before.configHash, name + ': runtime configuration drift');
  assert.deepEqual(current.iamHash, before.iamHash, name + ': service IAM drift');
  assert.deepEqual(current.schedulerHash, before.schedulerHash, name + ': scheduler drift');
}
function checkRevision(before, current, candidateHash, name) {
  requireSameTarget(before, current, name);
  if (before.sourceHash !== current.sourceHash) {
    assert.equal(current.sourceHash, candidateHash, name + ': live source changed during release');
    return;
  }
  assert.equal(current.fn.serviceConfig.revision, before.fn.serviceConfig.revision, name + ': baseline revision changed');
}

// Compare auth/trigger/secret settings by fingerprint. Keep raw service and
// scheduler configuration in runner memory, never in the build receipt.
function inspectConfig(name, cloud) {
  const fn = JSON.parse(cloud(['functions', 'describe', name, '--gen2', '--region=' + REGION, '--project=' + PROJECT, '--format=json']));
  assert.equal(fn.name, resource + '/functions/' + name);
  assert.equal(fn.buildConfig.entryPoint, name);
  assert.equal(fn.buildConfig.runtime, 'nodejs22', name + ': unsupported deployed runtime');
  const serviceName = fn.serviceConfig.service;
  assert.match(serviceName || '', /^projects\/(demac-corporation|1053571783393)\/locations\/us-central1\/services\/[a-z0-9-]+$/, name + ': unexpected Cloud Run service');
  const serviceArgs = [serviceName.split('/').pop(), '--region=' + REGION, '--project=' + PROJECT, '--format=json'];
  const service = JSON.parse(cloud(['run', 'services', 'describe', ...serviceArgs]));
  if (fn.state === 'ACTIVE') verifyTraffic(service, fn.serviceConfig.revision);
  const iam = JSON.parse(cloud(['run', 'services', 'get-iam-policy', ...serviceArgs]));
  let schedulerHash = null;
  if (targets[name].scheduler) {
    const job = JSON.parse(cloud(['scheduler', 'jobs', 'describe', 'firebase-schedule-' + name + '-' + REGION,
      '--project=' + PROJECT, '--location=' + REGION, '--format=json']));
    schedulerHash = hash(Object.fromEntries(['name', 'schedule', 'timeZone', 'state', 'httpTarget', 'pubsubTarget', 'retryConfig', 'attemptDeadline'].map(k => [k, job[k]])));
  }
  return { fn, configHash: hash({ config: releaseConfig(fn), labels: fn.labels || {}, kmsKeyName: fn.kmsKeyName }), iamHash: hash(iam), schedulerHash };
}

function assertReviewedCode(root, git, releaseSha) {
  assert.match(releaseSha, /^[a-f0-9]{40}$/);
  assert.equal(git(['rev-parse', 'HEAD']), releaseSha, 'Runner checkout differs from the release commit');
  assert.equal(git(['ls-remote', 'origin', 'refs/heads/main']).split(/\s/)[0], releaseSha, 'Release must be the current main commit');
  git(['merge-base', '--is-ancestor', REVIEWED, releaseSha]);
  const files = [...new Set(Object.values(targets).flatMap(target => target.files))];
  for (const file of files) {
    assert.equal(git(['rev-parse', releaseSha + ':functions/' + file]), git(['rev-parse', REVIEWED + ':functions/' + file]),
      'A later change to ' + file + ' needs release review');
  }
  assert.ok(path.isAbsolute(root));
}

function validateRuntime(root, out, name, candidate) {
  const pkg = JSON.parse(fs.readFileSync(path.join(candidate, 'package.json')));
  const lock = fs.readFileSync(path.join(candidate, 'package-lock.json'));
  validateLock(lock, pkg);
  const deps = path.join(out, 'dependencies-' + hash(lock));
  const home = path.join(out, 'smoke-home');
  fs.mkdirSync(home, { recursive: true });
  const env = {
    PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8',
    GCLOUD_PROJECT: 'demo-demac-reconnect', FIREBASE_CONFIG: JSON.stringify({ projectId: 'demo-demac-reconnect', storageBucket: 'demo-demac-reconnect.appspot.com' }),
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:1', FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:1',
    FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:1',
  };
  if (!fs.existsSync(path.join(deps, '.complete'))) {
    fs.mkdirSync(deps, { recursive: true });
    for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(candidate, f), path.join(deps, f));
    run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: deps, env, timeout: 300000 });
    fs.writeFileSync(path.join(deps, '.complete'), '');
  }
  const guard = path.join(root, 'scripts/booking-dwelling-test-network.cjs');
  run(process.execPath, ['--require', guard, '-e', [
    'const assert = require("node:assert/strict");',
    'const path = require("node:path");',
    'const [dir, name, authority] = process.argv.slice(1);',
    'const mod = require(dir);',
    'const owner = require(path.join(dir, authority));',
    'assert.equal(typeof mod[name], "function");',
    'assert.equal(mod[name], owner[name], "Active export comes from the wrong module");',
  ].join('\n'), candidate, name, targets[name].root], { cwd: candidate, env: { ...env, NODE_PATH: path.join(deps, 'node_modules') }, timeout: 45000 });
}

function safeProblem(err) {
  // CLI exceptions can contain secret-bearing arguments, source fragments, environment or URLs.
  if (err && (err.cmd || err.stderr != null || Array.isArray(err.output) || /^Command failed:/.test(err.message || ''))) {
    const errText = String(err.stderr || err.output?.[2] || '');
    // gcloud may return numeric HTTP errors instead of canonical RPC codes.
    const http = errText.match(/(?:HTTP(?:Error)?(?:\/\d(?:\.\d)?)?|status(?: code)?|ResponseError:\s*status)\s*[=:]?\s*[\[]?(401|403|404|429)\b/i);
    const categories = { 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED', 404: 'NOT_FOUND', 429: 'RESOURCE_EXHAUSTED' };
    const reason = errText.match(/\b(PERMISSION_DENIED|UNAUTHENTICATED|NOT_FOUND|RESOURCE_EXHAUSTED|FAILED_PRECONDITION|ABORTED|EAI_AGAIN|ECONNRESET|E403|E404|MODULE_NOT_FOUND|SyntaxError|AssertionError)\b/);
    return 'Command failed (' + (reason?.[1] || categories[http?.[1]] || 'exit ' + (Number.isInteger(err.status) ? err.status : 'unknown')) + ')';
  }
  // JSON parser messages can quote private payloads; native system errors can
  // include paths to credentials or source archives.
  if (err instanceof SyntaxError) return 'Malformed JSON or source syntax';
  if (err instanceof TypeError || err instanceof RangeError) return 'Invalid runtime input';
  if (err?.syscall || err?.path || err?.dest) return 'Filesystem or runtime operation failed';
  return String(err.message || 'Unknown error').split('\n')[0].replace(/https?:\/\/\S+/g, '[URL]').slice(0, 260);
}

// Only checked-in filenames and digests leave the runner. Credentials, archive
// contents and arbitrary filenames must never be part of a diagnostic.
function sourceFingerprints(name, directory) {
  assert.ok(Object.hasOwn(targets, name));
  const result = {};
  for (const file of targets[name].files) {
    assert.match(file, /^[a-zA-Z][a-zA-Z0-9]*\.js$/);
    const full = path.join(directory, file);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat) continue;
    assert.ok(stat.isFile() && fs.realpathSync(full) === path.resolve(full), 'Unsafe source file for fingerprint');
    const bytes = fs.readFileSync(full);
    result[file] = { sha256: hash(bytes), gitBlob: createHash('sha1')
      .update('blob ' + bytes.length + '\0').update(bytes).digest('hex') };
  }
  return result;
}

async function main(mode) {
  assert.ok(['preflight', 'deploy'].includes(mode), 'Pass preflight or deploy');
  assert.equal(process.versions.node.split('.')[0], '22', 'Match the production runtime');
  assert.equal(process.env.GITHUB_REPOSITORY, REPOSITORY);
  if (mode === 'deploy') {
    assert.equal(process.env.GITHUB_EVENT_NAME, 'workflow_dispatch', 'Manual release dispatch required');
    assert.equal(process.env.GITHUB_REF, 'refs/heads/main', 'Approved main revision required');
  }
  assert.ok(path.isAbsolute(process.env.RUNNER_TEMP || ''), 'Runner workspace required');
  const root = process.cwd(), releaseSha = process.env.GITHUB_SHA;
  const git = args => run('git', args, { cwd: root }).trim();
  const sourceGate = () => assertReviewedCode(root, git, releaseSha);
  const cloud = args => run('gcloud', args, { timeout: 120000 });
  const out = path.join(process.env.RUNNER_TEMP, 'whatsapp-reconnect-source');
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  const working = fs.mkdtempSync(path.join(out, 'run-'));
  const receipt = { releaseSha, reviewed: REVIEWED, mode, phase: 'verify-main', functions: [] };
  const save = () => fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
  const stage = (phase, fn) => { receipt.phase = phase; if (fn) receipt.current = fn; else delete receipt.current; save(); };
  let token, expires = 0;
  async function api(suffix, method = 'GET', data) {
    const readingInventory = method === 'GET' && suffix.split('?')[0] === inventoryPath;
    assert.ok(suffix.startsWith(resource + '/') || readingInventory, 'Unexpected Cloud resource');
    if (expires < Date.now()) { token = cloud(['auth', 'print-access-token']).trim(); expires = Date.now() + 30 * 60 * 1000; }
    const res = await fetch(apiOrigin + suffix, { method, redirect: 'error', headers: { Authorization: 'Bearer ' + token,
      ...(data ? { 'Content-Type': 'application/json' } : {}) }, ...(data ? { body: JSON.stringify(data) } : {}), signal: AbortSignal.timeout(30000) });
    if (!res.ok) {
      const payload = await res.json().catch(() => null);
      const error = new Error('Cloud Functions ' + method + ' returned HTTP ' + res.status);
      error.httpStatus = res.status;
      error.rpcStatus = payload?.error?.status;
      throw error;
    }
    return res.json();
  }
  async function operations() {
    const found = []; let token;
    do {
      const page = await api(resource + '/operations?pageSize=100' + (token ? '&pageToken=' + encodeURIComponent(token) : ''));
      found.push(...(page.operations || [])); token = page.nextPageToken;
    } while (token);
    return found;
  }
  try {
    sourceGate();
    const storage = createSourceStorage({ out: working, cloud, sourceSha: releaseSha });
    stage('verify-private-recovery-bucket');
    await storage.preparePrivacy();
    const plan = [];
    const absent = new Set();
    const discoverMonitors = () => discoverAbsentMonitors({ read: suffix => api(suffix), operations });
    let initialPresence;
    for (const name of Object.keys(targets)) {
      const entry = { name, status: 'checking' };
      receipt.functions.push(entry);
      try {
        if (targets[name].root === 'whatsappMonitor.js') {
          stage('verify-monitor-presence', name);
          initialPresence ??= discoverMonitors();
          if ((await initialPresence).has(name)) {
            absent.add(name);
            entry.status = 'not-deployed';
            save();
            console.log(name + ': not-deployed (confirmed by Cloud Functions inventory)');
            continue;
          }
        }
        stage('inspect-target', name);
        const cfg = inspectConfig(name, cloud);
        assert.equal(cfg.fn.state, 'ACTIVE', name + ': current deployment must be ACTIVE for preflight');
        const current = storage.download(cfg.fn.buildConfig.source.storageSource, name + '-source');
        const before = { ...cfg, sourceHash: runtimeSourceHash(current.files) };
        entry.beforeRevision = before.fn.serviceConfig.revision;
        entry.beforeSourceHash = before.sourceHash;
        entry.modules = sourceFingerprints(name, current.directory);
        stage('prepare-reviewed-source', name);
        const candidate = path.join(working, name + '-reviewed');
        const { changed } = prepareSource({ name, source: current.directory, candidate, root, base: BASE, reviewed: REVIEWED });
        stage('verify-active-entrypoint', name);
        validateRuntime(root, working, name, candidate);
        const candidateHash = runtimeSourceHash(manifest(candidate));
        const item = { name, before, current, candidate, candidateHash, entry };
        Object.assign(entry, { status: changed.length ? 'prepared' : 'already-current', changed,
          candidateSourceHash: candidateHash,
          baselineSource: before.fn.buildConfig.source.storageSource, configHash: before.configHash, iamHash: before.iamHash, schedulerHash: before.schedulerHash });
        plan.push(item);
      } catch (err) {
        entry.status = 'blocked'; entry.stage = receipt.phase; entry.problem = safeProblem(err);
        for (const [file, digests] of Object.entries(entry.modules || {})) {
          console.log(name + '/' + file + ' gitBlob=' + digests.gitBlob + ' sha256=' + digests.sha256);
        }
      }
      save();
      console.log(name + ': ' + entry.status + (entry.problem ? ' — ' + entry.problem : ''));
    }
    assert.ok(plan.length + absent.size === Object.keys(targets).length, 'Some live targets failed preflight. Review the functions in summary.json.');
    if (mode === 'preflight') { stage('preflight-complete'); return; }
    const verifyMonitorPresence = async () => {
      assert.deepEqual(await discoverMonitors(), absent, 'Monitor deployment changed during the release');
    };
    stage('recheck-monitor-presence');
    await verifyMonitorPresence();
    for (const item of plan.filter(x => x.entry.changed.length)) {
      stage('retain-private-baseline-and-candidate', item.name);
      item.entry.recovery = await storage.retain(item.name + 'Baseline', item.current);
      item.entry.transport = await storage.retain(item.name, { directory: item.candidate });
      save();
    }
    // Preserve a complete recovery receipt even if a later target needs intervention.
    for (const item of plan) {
      sourceGate();
      const { name, before, entry, candidateHash } = item;
      stage('publish-source-only', name);
      const inspect = async ({ allowFailed = false } = {}) => {
        const cfg = inspectConfig(name, cloud);
        if (!allowFailed) assert.equal(cfg.fn.state, 'ACTIVE', name + ': live function is not ACTIVE');
        const archive = storage.download(cfg.fn.buildConfig.source.storageSource, name + '-verify');
        const current = { ...cfg, sourceHash: runtimeSourceHash(archive.files) };
        checkRevision(before, current, candidateHash, name);
        return { fn: cfg.fn, alreadyApplied: current.sourceHash === candidateHash };
      };
      if (entry.changed.length) {
        const patch = storage.patchFor(name, entry.transport);
        assert.equal(patch.name, resource + '/functions/' + name);
        const after = await updateSource({ patch, baselineRevision: before.fn.serviceConfig.revision, inspect, operations,
          sourceMatches: storage.sourceMatches(name, entry.transport), getOperation: operation => api(operation),
          publish: async body => {
            sourceGate();
            await inspect();
            return api(patch.name + '?updateMask=buildConfig.source', 'PATCH', body);
          },
          wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
          record: op => { if (op.name) entry.operation = op.name; save(); },
        });
        entry.afterRevision = after.fn.serviceConfig.revision;
      } else {
        const same = await inspect();
        assert.ok(same.alreadyApplied);
        entry.afterRevision = same.fn.serviceConfig.revision;
      }
      entry.status = 'verified'; save();
      console.log(name + ': verified revision ' + entry.afterRevision);
    }
    sourceGate();
    stage('verify-final-monitor-presence');
    await verifyMonitorPresence();
    for (const item of plan) {
      stage('verify-final-traffic', item.name);
      const current = inspectConfig(item.name, cloud);
      requireSameTarget(item.before, current, item.name);
      assert.equal(current.fn.state, 'ACTIVE');
      assert.equal(current.fn.serviceConfig.revision, item.entry.afterRevision, item.name + ': traffic advanced during release');
    }
    stage('complete');
  } catch (err) {
    receipt.problem = safeProblem(err); save();
    throw Error(receipt.phase + (receipt.current ? ' (' + receipt.current + ')' : '') + ': ' + receipt.problem);
  }
}

module.exports = { sourceFingerprints, checkRevision, requireSameTarget, assertReviewedCode, safeProblem, validateRuntime, inspectConfig };
if (require.main === module) main(process.argv[2]).catch(err => { console.error(safeProblem(err)); process.exitCode = 1; });
