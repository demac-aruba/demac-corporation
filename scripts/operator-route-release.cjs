'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { manifest } = require('./appointment-finance-release-audit.cjs');
const { applyHunks, runRelease } = require('./internal-van-blocks-release.cjs');

const BASE = '6391ef5f6532caa49eac56b2cdbd17bf5dd6bfbc';
const MERGED = 'ca8f202be0d1d3c9ecc5b5f856e25f29ec252ec0';
const BRANCH = 'release/operator-reschedule-route-warning';
const TARGET = 'officeBookingAuthority';
const files = [
  'bookingAuthorityAppointmentLifecycle.js',
  'bookingAuthorityCore.js',
  'bookingAuthoritySchedulingProvider.js',
  'bookingCapacityAvailability.js',
  'bookingSchedulingPrimitives.js',
  'officeBookingAuthority.js',
];
const tests = [
  'bookingAuthorityAppointmentLifecycle.test.js',
  'bookingAuthorityCore.test.js',
  'bookingAuthoritySchedulingProvider.test.js',
  'bookingCapacityAvailability.test.js',
  'officeBookingAuthority.test.js',
];
function git(args, cwd = process.cwd()) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function verifyProduct() {
  const main = git(['ls-remote', 'origin', 'refs/heads/main']).trim().split(/\s/)[0];
  assert.match(main, /^[a-f0-9]{40}$/);
  if (main !== MERGED) {
    git(['fetch', '--quiet', 'origin', main]);
    git(['merge-base', '--is-ancestor', MERGED, main]);
  }
  const runtimeSources = files.map(name => 'functions/' + name);
  git(['diff', '--exit-code', '--quiet', MERGED, main, '--', ...runtimeSources]);
  git(['diff', '--exit-code', '--quiet', MERGED, 'HEAD', '--', ...runtimeSources, ...tests.map(name => 'functions/' + name)]);
  const actual = git(['diff', '--name-only', BASE, MERGED, '--', 'functions/'])
    .trim().split('\n').filter(name => !name.endsWith('.test.js')).sort();
  assert.deepEqual(actual, runtimeSources, 'Unexpected runtime scope of the merged product change');
}
function prepareSource(root, baseline, candidate, names, target) {
  assert.equal(target, TARGET);
  assert.deepEqual(names, files);
  fs.cpSync(baseline, candidate, { recursive: true });
  const before = manifest(baseline);
  const restore = candidate + '-reverse-proof';
  for (const file of names) {
    const patch = git(['diff', '--no-ext-diff', BASE, MERGED, '--', 'functions/' + file], root);
    assert.ok(patch, 'Missing approved delta for ' + file);
    applyHunks(candidate, patch, file);
  }
  const after = manifest(candidate);
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
  assert.deepEqual(Object.keys(after).filter(file => before[file] !== after[file]).sort(), names);
  fs.cpSync(candidate, restore, { recursive: true });
  try {
    for (const file of names) {
      const reverse = git(['diff', MERGED, BASE, '--', 'functions/' + file], root);
      applyHunks(restore, reverse, file);
    }
    assert.deepEqual(manifest(restore), before, 'Reversing the six reviewed edits did not restore the running source');
  } finally {
    fs.rmSync(restore, { recursive: true, force: true });
  }
  const sorted = Object.fromEntries(Object.keys(after).sort().map(file => [file, after[file]]));
  return crypto.createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}
const plan = {
  branches: [BRANCH],
  isPublish: () => {
    assert.ok(['audit', 'publish'].includes(process.argv[2]), 'Expected audit or publish');
    return process.argv[2] === 'publish';
  },
  exactRefs: branch => [branch],
  verifyProduct,
  output: deploy => deploy ? 'operator-route-publish' : 'operator-route-audit',
  targets: { [TARGET]: { files, tests } },
  prepareSource,
};
module.exports = { BASE, MERGED, plan, prepareSource };
if (require.main === module) {
  runRelease(plan).catch(error => {
    console.error(String(error.message).split('\n')[0].slice(0, 350));
    process.exitCode = 1;
  });
}
