'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { reconcileAckGateway, reconcileAckBundle } = require('./whatsapp-reconnect-ack-compat.cjs');
const { notificationCompatibility } = require('./whatsapp-reconnect-notification-compat.cjs');

const js = names => names.map(name => name + '.js');
const maya = js(['demacCustomerAgentCommunication', 'demacCustomerAgentRuntimeV1', 'whatsappReconnectDispatch']);
const appointments = js(['appointmentNotifications', 'appointmentNotificationService', 'technicianScheduleChangeService', 'technicianDailyScheduleService']);
const dispatch = js(['whatsappWacliGateway', 'whatsappReferenceBundle', 'whatsappReconnectDispatch']);
// The isolated monitor imports scheduling modules solely to inspect plan metadata.
// Its only changed behavior is the classification of an excluded dependency.
const monitor = js(['whatsappMonitorCore', 'whatsappReconnectDispatch']);
function target(root, files, scheduler = false) {
  return Object.freeze({ root: root + '.js', files: Object.freeze(files), scheduler });
}
const targets = Object.freeze({
  processCustomerAgentInbound: target('demacCustomerAgentAllowlistCommunication', maya),
  processCustomerAgentReactivation: target('demacCustomerAgentAllowlistCommunication', maya),
  queueAppointmentConfirmation: target('appointmentNotifications', appointments),
  sendDailyAppointmentReminders: target('appointmentNotifications', js(['appointmentNotifications', 'appointmentNotificationService']), true),
  sendDailyTechnicianSchedules: target('technicianDailySchedules', js(['technicianDailySchedules', 'technicianDailyScheduleService']), true),
  notifyBookingReferenceUpdate: target('bookingVisitReferencesHttp', js(['bookingVisitReferencesHttp', 'technicianDailyScheduleService'])),
  notifyTaskAssigneeOnCreate: target('taskAssignmentNotifications', js(['taskAssignmentNotifications'])),
  processTaskDeadlineReminders: target('taskReminders', js(['taskReminders']), true),
  sendDailyTaskSummaries: target('taskReminders', js(['taskReminders']), true),
  taskTrackerApi: target('taskTrackerApi', js(['taskTrackerApi'])),
  officeBookingAuthority: target('officeBookingAuthorityFacade', js([
    'officeBookingAuthority', 'appointmentNotificationService', 'appointmentCommunicationAuthority',
    'vanScheduleCommunicationAuthority', 'technicianDailyScheduleService',
  ])),
  wacliOutboundPoll: target('whatsappWacliGateway', dispatch),
  wacliOutboundAck: target('whatsappWacliGateway', dispatch),
  whatsappMessagingMonitor: target('whatsappMonitor', monitor),
  whatsappMessagingMonitorTick: target('whatsappMonitor', monitor, true),
  whatsappMessagingObserveOrder: target('whatsappMonitor', monitor),
});

function verifyDependencies(directory, target, name) {
  const pkg = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
  const main = (pkg.main || 'index.js').replace(/^\.\//, '');
  assert.match(main, /^[\w.-]+\.js$/, 'Unrecognized package entry point');
  if (target.root === 'whatsappMonitor.js') {
    assert.equal(main, 'index.js', 'Expected isolated monitoring package');
    assert.equal(pkg.name, 'demac-whatsapp-monitor', 'Expected isolated monitoring package');
  }
  const visited = new Set();
  function visit(file) {
    if (visited.has(file)) return;
    const full = path.resolve(directory, file);
    assert.ok(full.startsWith(directory + path.sep) && fs.existsSync(full) &&
      fs.realpathSync(full) === full && fs.statSync(full).isFile(), name + ': missing or unsafe module ' + file);
    visited.add(file);
    if (file.endsWith('.json')) return;
    for (const match of fs.readFileSync(full, 'utf8').matchAll(/\brequire\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g)) {
      let dep = path.join(path.dirname(file), match[1]);
      if (!path.extname(dep)) dep += '.js';
      visit(dep);
    }
  }
  // Verify touched files are used by the authority, not just present alongside it.
  visit(target.root);
  for (const file of target.files) assert.ok(visited.has(file), name + ': authority does not reference ' + file);
  visited.clear();
  visit(main);
  assert.ok(visited.has(target.root), name + ': entry point is not connected to ' + target.root);
}

function applyModule({ name, file, candidate, root, base, reviewed }) {
  const git = args => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  const tracked = 'functions/' + file;
  const approved = git(['show', reviewed + ':' + tracked]);
  const output = path.join(candidate, file);
  if (fs.existsSync(output)) {
    assert.ok(fs.lstatSync(output).isFile(), 'Unexpected file type: ' + file);
    if (fs.readFileSync(output).equals(approved)) return false;
  }
  if (!git(['ls-tree', '--name-only', base, '--', tracked]).length) {
    assert.ok(!fs.existsSync(output), 'Unresolved deployed source drift in new module ' + file);
    fs.writeFileSync(output, approved, { flag: 'wx' });
    return true;
  }
  assert.ok(fs.existsSync(output), 'Missing deployed module ' + file);
  const original = git(['show', base + ':' + tracked]);
  assert.ok(!original.equals(approved), 'Reviewed delta missing for ' + file);
  const current = fs.readFileSync(output);
  if (current.equals(original)) {
    fs.writeFileSync(output, approved);
    return true;
  }
  const compatible = notificationCompatibility({ name, file, current, approved });
  if (compatible) {
    if (compatible.equals(current)) return false;
    fs.writeFileSync(output, compatible);
    return true;
  }
  // A three-way content merge accepts already-applied or nonoverlapping hunks.
  // A conflict exits before writing any merged bytes into the candidate.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnect-module-'));
  try {
    const ancestor = path.join(scratch, 'ancestor'), next = path.join(scratch, 'reviewed');
    fs.writeFileSync(ancestor, original);
    fs.writeFileSync(next, approved);
    const merged = spawnSync('git', ['merge-file', '-p', '--', output, ancestor, next], {
      cwd: candidate, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
    });
    let result = merged.stdout;
    // git merge-file reports the number of conflicts (capped at 127). A
    // previously prepared ACK can overlap twice when checked again.
    const ackConflict = name === 'wacliOutboundAck' && merged.status > 0 && merged.status <= 127;
    if (ackConflict && file === 'whatsappWacliGateway.js') {
      result = reconcileAckGateway({ current, original, approved });
    } else if (ackConflict && file === 'whatsappReferenceBundle.js') {
      result = reconcileAckBundle({ current, original, approved });
    } else {
      assert.equal(merged.status, 0, 'Unresolved deployed source drift in ' + file);
    }
    if (current.equals(result)) return false;
    fs.writeFileSync(output, result);
    return true;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function prepareSource({ name, source, candidate, root, base, reviewed }) {
  assert.ok(Object.hasOwn(targets, name), 'Unapproved function ' + name);
  assert.match(base, /^[a-f0-9]{40}$/);
  assert.match(reviewed, /^[a-f0-9]{40}$/);
  assert.ok(path.isAbsolute(source) && path.isAbsolute(candidate) && path.isAbsolute(root), 'Absolute paths required');
  assert.ok(!fs.existsSync(candidate), 'Staging directory already exists');
  const spec = targets[name];
  const result = { changed: [], alreadyApplied: [] };
  fs.cpSync(source, candidate, { recursive: true, verbatimSymlinks: true });
  for (const file of spec.files) {
    const changed = applyModule({ name, file, candidate, root, base, reviewed });
    (changed ? result.changed : result.alreadyApplied).push(file);
  }
  verifyDependencies(candidate, spec, name);
  return result;
}

module.exports = { targets, prepareSource };
