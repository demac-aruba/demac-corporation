'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { BASE, MERGED, plan, prepareSource } = require('./operator-route-release.cjs');

const root = path.resolve(__dirname, '..');
const target = 'officeBookingAuthority';
const files = plan.targets[target].files;
const read = (sha, file) => execFileSync('git', ['show', sha + ':functions/' + file], { cwd: root, encoding: 'utf8' });
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'operator-route-release-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baseline = path.join(dir, 'baseline');
  fs.mkdirSync(baseline);
  for (const file of files) fs.writeFileSync(path.join(baseline, file), read(BASE, file));
  return { baseline, candidate: path.join(dir, 'candidate') };
}

test('six approved runtime changes preserve live-only source and reverse cleanly', t => {
  assert.deepEqual(Object.keys(plan.targets), [target]);
  assert.equal(files.length, 6);
  const { baseline, candidate } = fixture(t);
  const marker = '// Existing unrelated live-only behavior\n';
  for (const file of files) fs.appendFileSync(path.join(baseline, file), marker);
  fs.writeFileSync(path.join(baseline, 'unrelated.js'), marker);
  const digest = prepareSource(root, baseline, candidate, files, target);
  assert.match(digest, /^[a-f0-9]{64}$/);
  for (const file of files) assert.equal(fs.readFileSync(path.join(candidate, file), 'utf8'), read(MERGED, file) + marker);
  assert.equal(fs.readFileSync(path.join(candidate, 'unrelated.js'), 'utf8'), marker);
});

test('an incompatible live change aborts without modifying the source', t => {
  const { baseline, candidate } = fixture(t);
  const entry = path.join(baseline, 'officeBookingAuthority.js');
  fs.writeFileSync(entry, '// Different Office implementation\n');
  assert.throws(() => prepareSource(root, baseline, candidate, files, target), /conflicts with deployed officeBookingAuthority/);
  assert.equal(fs.readFileSync(entry, 'utf8'), '// Different Office implementation\n');
  assert.throws(() => prepareSource(root, baseline, candidate, files, 'anotherFunction'), /anotherFunction/);
});
