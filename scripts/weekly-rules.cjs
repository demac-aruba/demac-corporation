'use strict';

// PR 658. Only the Firebase Rules source and release pointer are accessed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { BASE, RELEASE, hash } = require('./van-roster-rules.cjs');

const PROJECT = 'projects/demac-corporation';
const RULESET = /^projects\/demac-corporation\/rulesets\/[a-zA-Z0-9_-]+$/;
const ORIGINAL = 'ca8f202be0d1d3c9ecc5b5f856e25f29ec252ec0';
const ORIGINAL_HASH = '8c98fda38fe67e28cb4837e1361843bc86c0920f3d1d677a244d57be33942b1a';
const APPROVED_HASH = 'f38424276e82c9c8cbeee89bc1b79c3a5762eb46f771b6bd6d890bc4b0df768e';
const BRANCH = 'release/van-weekly-schedule';
const BEFORE = `    match /vanHalfDaySchedules/{scheduleId} {
      allow read: if activeStaff();
      allow create, update, delete: if operationsRole();
    }`;
const AFTER = `    match /vanHalfDaySchedules/{scheduleId} {
      allow read: if activeStaff();
      // Only the weekly schedule command can append versions and protect bookings.
      allow create, update, delete: if false;
    }`;
const sourceBody = content => ({ source: { files: [{name:'firestore.rules', content}] } });
function scope(source) {
  assert.equal(source.split('vanHalfDaySchedules').length, 2, 'Unexpected schedule scope');
  assert.ok(source.includes(BEFORE) || source.includes(AFTER), 'Unreviewed weekly schedule ACL');
  // The only collection wildcard must be the default deny.
  assert.equal((source.match(/match\s+\/\s*\{/g) || []).length, 1, 'Unexpected wildcard');
  assert.ok(source.includes('    match /{document=**} {\n      allow read, write: if false;\n    }'), 'Missing catch-all denial');
  return source.replace(BEFORE, AFTER);
}
function verifyProduct(before, candidate) {
  assert.equal(hash(before), ORIGINAL_HASH, 'Unexpected baseline');
  assert.equal(hash(candidate), APPROVED_HASH, 'Unexpected checkout');
  assert.ok(scope(before) === candidate, 'Not the exact PR 658 Rules change');
}
async function readSource(api, name) {
  assert.match(name, RULESET);
  const rules = await api(name);
  assert.equal(rules.name, name);
  assert.equal(rules.source.files.length, 1);
  const [file] = rules.source.files;
  assert.equal(file.name, 'firestore.rules');
  assert.equal(typeof file.content, 'string');
  return file.content;
}
async function inspect(api) {
  const release = await api(RELEASE);
  assert.equal(release.name, RELEASE);
  assert.ok(release.updateTime);
  const source = await readSource(api, release.rulesetName);
  return { source, metadata: { rulesetName: release.rulesetName, updateTime: release.updateTime, sourceHash: hash(source) } };
}
async function compile(api, candidate) {
  const result = await api(PROJECT + ':test', 'POST', sourceBody(candidate));
  const errors = (result.issues || []).filter(issue => issue.severity === 'ERROR');
  assert.equal(errors.length, 0, 'Firebase Rules compiler rejected candidate');
}
async function audit(api) {
  const live = await inspect(api);
  const candidate = scope(live.source);
  await compile(api, candidate);
  return { baseline: live.metadata, candidateHash: hash(candidate), approvedHash: APPROVED_HASH };
}
async function publish(api, evidence, gate, save) {
  gate();
  assert.equal(evidence.approvedHash, APPROVED_HASH);
  const live = await inspect(api);
  const candidate = scope(live.source);
  assert.equal(hash(candidate), evidence.candidateHash, 'Candidate differs from audit');
  const record = stage => save({ ...evidence, stage });
  if (live.metadata.sourceHash === evidence.candidateHash) {
    return save({ ...evidence, stage: 'complete', active: live.metadata, alreadyApplied: true });
  }
  assert.deepEqual(live.metadata, evidence.baseline, 'Rules advanced after audit');
  await compile(api, candidate);
  gate();
  const created = await api(PROJECT + '/rulesets', 'POST', sourceBody(candidate));
  assert.equal(hash(await readSource(api, created.name)), evidence.candidateHash, 'Created source differs from audit');
  evidence = { ...evidence, createdRuleset: created.name };
  record('candidate-created');
  // The production workflow lock and immediate recheck bound the window on
  // Rules' release API, which does not expose a conditional pointer update.
  gate();
  assert.deepEqual((await inspect(api)).metadata, evidence.baseline, 'Rules changed before publication');
  record('publish-intent');
  let failed = false;
  try {
    await api(RELEASE, 'PATCH', { release: { name: RELEASE, rulesetName: created.name }, updateMask: 'rulesetName' });
  } catch { failed = true; }
  // Lost responses are resolved by inspecting the active immutable source.
  const { metadata: active } = await inspect(api);
  assert.equal(active.rulesetName, created.name, 'Rules activation unconfirmed');
  assert.equal(active.sourceHash, evidence.candidateHash);
  save({ ...evidence, stage: 'complete', active, reconciled: failed });
}
async function verify(api, evidence) {
  const { source, metadata } = await inspect(api);
  assert.ok(scope(source) === source, 'Weekly schedule denial is not active');
  assert.equal(metadata.sourceHash, evidence?.candidateHash || APPROVED_HASH);
  if (evidence?.active) assert.deepEqual(metadata, evidence.active);
  return metadata;
}
const git = (...args) => execFileSync('git', args, {encoding:'utf8', stdio:['ignore','pipe','pipe']});
async function main(mode) {
  const { GITHUB_REPOSITORY: repo, GITHUB_REF_NAME: branch, GITHUB_SHA: sha, RUNNER_TEMP: tmp } = process.env;
  assert.equal(repo, 'demac-aruba/demac-corporation');
  assert.ok(['audit','publish','verify'].includes(mode));
  assert.ok(branch === BRANCH || (mode !== 'publish' && branch === 'audit/van-weekly-schedule'));
  assert.ok(path.isAbsolute(tmp));
  assert.equal(git('rev-parse','HEAD').trim(), sha);
  verifyProduct(git('show', ORIGINAL + ':firestore.rules'), git('show','HEAD:firestore.rules'));
  const gate = () => {
    const remote = ref => git('ls-remote','origin','refs/heads/' + ref).split(/\s/)[0];
    assert.equal(remote(BRANCH), sha, 'Release branch moved');
    const main = remote('main');
    assert.match(main, /^[0-9a-f]{40}$/);
    assert.equal(hash(git('show',main + ':firestore.rules')), APPROVED_HASH, 'Main Rules changed');
  };
  const token = execFileSync('gcloud',['auth','print-access-token'],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  const api = async (resource, method='GET', body) => {
    const res = await fetch(BASE + resource, {method, redirect:'error', signal:AbortSignal.timeout(30000),
      headers:{Authorization:'Bearer ' + token, 'Content-Type':'application/json'},
      ...(body ? {body:JSON.stringify(body)} : {})});
    if (!res.ok) throw Error('Firebase Rules ' + method + ' HTTP ' + res.status);
    return res.json();
  };
  const file = dir => path.join(tmp,dir,'rules.json');
  const load = dir => JSON.parse(fs.readFileSync(file(dir),'utf8'));
  const save = evidence => {
    const dir = mode === 'audit' ? 'weekly-audit' : 'weekly-publish';
    fs.mkdirSync(path.dirname(file(dir)),{recursive:true});
    fs.writeFileSync(file(dir), JSON.stringify(evidence,null,2));
    console.log('Weekly Rules',mode,evidence.stage || 'compiled',evidence.candidateHash);
  };
  if (mode === 'audit') {
    const evidence = await audit(api);
    console.log('Active Rules match PR baseline:', evidence.baseline.sourceHash === ORIGINAL_HASH);
    save(evidence);
  } else if (mode === 'publish') {
    await publish(api, load('prior-audit'), gate, save);
  } else {
    const dir = ['weekly-publish','prior-audit','weekly-audit'].find(d => fs.existsSync(file(d)));
    const current = await verify(api, dir && load(dir));
    console.log('Weekly Rules active and verified', current.sourceHash);
  }
}
module.exports = { audit, publish, verify, verifyProduct, BEFORE, AFTER, PROJECT, RELEASE, APPROVED_HASH };
if (require.main === module) main(process.argv[2]).catch(error => {
  console.error(String(error.message).split('\n')[0].slice(0, 200));
  process.exitCode = 1;
});
