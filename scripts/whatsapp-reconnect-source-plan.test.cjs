'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prepareSource, targets } = require('./whatsapp-reconnect-source-plan.cjs');

const unchangedTail = '// Unrelated stable logic.\n'.repeat(8);

function fixture(t, { splitHunks = false } = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnect-source-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const root = path.join(workspace, 'repository');
  const tracked = path.join(root, 'functions');
  const source = path.join(workspace, 'running');
  fs.mkdirSync(tracked, { recursive: true });
  function git(...args) {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  }
  git('init', '-q');
  const write = (file, text) => fs.writeFileSync(path.join(tracked, file), text);
  write('package.json', JSON.stringify({ main: 'bootstrap.js' }));
  write('bootstrap.js', "module.exports = require('./whatsappWacliGateway');\n");
  write('whatsappReferenceBundle.js', 'exports.accept = false;\n' + unchangedTail + (splitHunks ? 'exports.fenced = false;\n' : ''));
  write('whatsappWacliGateway.js', "const bundle = require('./whatsappReferenceBundle');\nexports.wacliOutboundAck = () => bundle.accept;\n");
  write('unrelated.js', 'module.exports = 1;\n');
  function commit() {
    git('add', '.');
    git('-c', 'user.name=QA', '-c', 'user.email=qa@example.test', 'commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  }
  const base = commit();
  fs.cpSync(tracked, source, { recursive: true });
  write('whatsappWacliGateway.js', "const bundle = require('./whatsappReferenceBundle');\nconst { permitted } = require('./whatsappReconnectDispatch');\nexports.wacliOutboundAck = () => bundle.accept && permitted;\n");
  write('whatsappReconnectDispatch.js', 'exports.permitted = true;\n');
  write('whatsappReferenceBundle.js', 'exports.accept = true;\n' + unchangedTail + (splitHunks ? 'exports.fenced = true;\n' : ''));
  write('unrelated.js', 'module.exports = 2;\n');
  const reviewed = commit();
  const candidate = path.join(workspace, 'next');
  const prepare = (overrides = {}) => prepareSource({ root, source, candidate, name: 'wacliOutboundAck', base, reviewed, ...overrides });
  return { tracked, source, candidate, prepare };
}

test('scope is the existing thirteen functions and three standalone monitor functions', () => {
  assert.equal(Object.keys(targets).length, 16);
  assert.deepEqual(Object.entries(targets).filter(([, value]) => value.scheduler).map(([name]) => name).sort(), [
    'processTaskDeadlineReminders', 'sendDailyAppointmentReminders', 'sendDailyTaskSummaries',
    'sendDailyTechnicianSchedules', 'whatsappMessagingMonitorTick',
  ]);
  assert.equal(targets.processCustomerAgentInbound.root, 'demacCustomerAgentAllowlistCommunication.js');
  assert.equal(targets.officeBookingAuthority.root, 'officeBookingAuthorityFacade.js');
  for (const { files } of Object.values(targets)) {
    assert.ok(files.every(file => /^[a-zA-Z0-9]+\.js$/.test(file) && file !== 'bootstrap.js'));
  }
  assert.equal(Object.hasOwn(targets, 'whatsappReconnectOperator'), false);
});

test('applies only reviewed runtime hunks, preserves unrelated deployed code, and reruns idempotently', t => {
  const { tracked, source, candidate, prepare } = fixture(t);
  fs.writeFileSync(path.join(source, 'unrelated.js'), 'module.exports = 3;\n');
  fs.appendFileSync(path.join(source, 'whatsappReferenceBundle.js'), '\n// unrelated deployed contract\n');
  const first = prepare();
  assert.deepEqual(first.changed, targets.wacliOutboundAck.files);
  assert.deepEqual(first.alreadyApplied, []);
  assert.equal(fs.readFileSync(path.join(candidate, 'unrelated.js'), 'utf8'), 'module.exports = 3;\n');
  assert.equal(fs.readFileSync(path.join(candidate, 'whatsappReferenceBundle.js'), 'utf8'), 'exports.accept = true;\n' + unchangedTail + '\n// unrelated deployed contract\n');
  assert.ok(!fs.existsSync(path.join(source, 'whatsappReconnectDispatch.js')));
  assert.ok(fs.readFileSync(path.join(candidate, 'whatsappReconnectDispatch.js')).equals(fs.readFileSync(path.join(tracked, 'whatsappReconnectDispatch.js'))));
  assert.deepEqual(prepare({ source: candidate, candidate: candidate + '-again' }), {
    changed: [], alreadyApplied: targets.wacliOutboundAck.files,
  });
});

test('completes partly published source without repeating already deployed modules', t => {
  const { tracked, source, prepare } = fixture(t);
  const file = 'whatsappReconnectDispatch.js';
  fs.copyFileSync(path.join(tracked, file), path.join(source, file));
  const result = prepare();
  assert.deepEqual(result.alreadyApplied, [file]);
  assert.deepEqual(result.changed, ['whatsappWacliGateway.js', 'whatsappReferenceBundle.js']);
});

test('overlapping deployed changes, missing authority and unrelated targets fail preflight', t => {
  const { source, candidate, prepare } = fixture(t);
  fs.writeFileSync(path.join(source, 'whatsappReferenceBundle.js'), 'exports.accept = "custom-pending-policy";\n');
  assert.throws(() => prepare(), /Unresolved deployed source drift in whatsappReferenceBundle.js/);
  fs.writeFileSync(path.join(source, 'whatsappReferenceBundle.js'), 'exports.accept = true;\n' + unchangedTail);
  fs.writeFileSync(path.join(source, 'bootstrap.js'), 'module.exports = {};\n');
  assert.throws(() => prepare({ candidate: candidate + '-wrong-entry' }), /entry point is not connected/);
  fs.writeFileSync(path.join(source, 'bootstrap.js'), "require('./missingRuntimeDependency'); require('./whatsappWacliGateway');\n");
  assert.throws(() => prepare({ candidate: candidate + '-missing' }), /missing or unsafe module missingRuntimeDependency/);
  assert.throws(() => prepare({ name: 'wacliWebhook' }), /Unapproved function/);
});

test('finishes partially deployed hunks in a single module without duplicating the first change', t => {
  const { candidate, source, prepare } = fixture(t, { splitHunks: true });
  fs.writeFileSync(path.join(source, 'whatsappReferenceBundle.js'),
    'exports.accept = true;\n' + unchangedTail + 'exports.fenced = false;\n');
  const result = prepare();
  assert.ok(result.changed.includes('whatsappReferenceBundle.js'));
  assert.equal(fs.readFileSync(path.join(candidate, 'whatsappReferenceBundle.js'), 'utf8'),
    'exports.accept = true;\n' + unchangedTail + 'exports.fenced = true;\n');
});
