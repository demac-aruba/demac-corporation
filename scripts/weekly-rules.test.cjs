'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const { audit, publish, verify, verifyProduct, BEFORE, AFTER, PROJECT, RELEASE, APPROVED_HASH } = require('./weekly-rules.cjs');
const expected = fs.readFileSync('firestore.rules', 'utf8');
const original = expected.replace(AFTER, BEFORE);

function fixture(initial = original) {
  const oldName = PROJECT + '/rulesets/baseline';
  const newName = PROJECT + '/rulesets/candidate';
  const release = {name: RELEASE, rulesetName: oldName, updateTime:'t1'};
  const bundle = content => ({source:{files:[{name:'firestore.rules',content}]}});
  const rules = {[oldName]:bundle(initial)};
  const options = { issues:[] };
  const calls = [];
  const stages = [];
  async function api(resource, method='GET', body) {
    calls.push([method, resource]);
    if (method === 'GET') {
      if (resource === RELEASE) return {...release};
      assert.ok(Object.hasOwn(rules, resource));
      return {name:resource, ...rules[resource]};
    }
    if (resource === PROJECT + ':test' && method === 'POST') {
      assert.deepEqual(body,bundle(initial.replace(BEFORE,AFTER)));
      return {issues:options.issues};
    }
    if (resource === PROJECT + '/rulesets' && method === 'POST') {
      rules[newName] = options.badCopy ? bundle(original) : body;
      if (options.concurrent) release.updateTime = 't2';
      return {name:newName};
    }
    assert.equal(method,'PATCH');
    assert.equal(resource, RELEASE);
    assert.deepEqual(body, {release:{name:RELEASE,rulesetName:newName},updateMask:'rulesetName'});
    if (!options.rejected) Object.assign(release,{rulesetName:newName,updateTime:'t3'});
    if (options.rejected || options.lost) throw Error('response lost');
  }
  const run = (evidence,gate=()=>{}) => publish(api,evidence,gate,event => stages.push(event));
  return { api, run, stages, calls, options, release, oldName, newName, rules };
}
test('approved delta restricts the exact one schedule ACL', () => {
  verifyProduct(original, expected);
  assert.throws(() => verifyProduct(original, expected + '\n'));
  assert.throws(() => verifyProduct(original + '\n', expected));
});
test('Rules audit only inspects and compiles, rejects errors', async () => {
  const f = fixture();
  f.options.issues.push({severity:'WARNING'});
  const result = await audit(f.api);
  assert.equal(result.candidateHash,APPROVED_HASH);
  assert.equal(result.baseline.rulesetName,f.oldName);
  assert.deepEqual(f.calls,[['GET',RELEASE],['GET',f.oldName],['POST',PROJECT + ':test']]);
  f.options.issues.push({severity:'ERROR'});
  await assert.rejects(audit(f.api),/compiler/);
  await assert.rejects(f.run(result),/compiler/);
  assert.equal(f.release.rulesetName,f.oldName);
});
test('unknown schedule rules, duplicated blocks or a new wildcard fail closed', async () => {
  for (const source of [original.replace(BEFORE,''), original + BEFORE,original + 'match /{other=**} {}',
    original.replace('match /{document=**}', 'match /{other=**}'), original.replace(BEFORE,BEFORE.replace('operationsRole()','true'))]) {
    await assert.rejects(audit(fixture(source).api));
  }
});
test('activation retains immutable baseline evidence, verifies source and is idempotent', async () => {
  const f = fixture();
  const evidence = await audit(f.api);
  await assert.rejects(verify(f.api,evidence));
  await f.run(evidence);
  assert.deepEqual(f.stages.map(s=>s.stage),['candidate-created','publish-intent','complete']);
  assert.equal(f.stages[1].baseline.rulesetName,f.oldName);
  assert.equal(f.rules[f.oldName].source.files[0].content,original);
  assert.equal(f.rules[f.newName].source.files[0].content,expected);
  await verify(f.api,f.stages.at(-1));
  await verify(f.api);
  await f.run(evidence);
  assert.equal(f.stages.at(-1).alreadyApplied,true);
  assert.equal(f.calls.filter(([method])=>method==='PATCH').length,1);
});
test('existing unrelated production policy is preserved as audited', async () => {
  const prefix = '// existing production comment\n';
  const f = fixture(prefix + original);
  const evidence = await audit(f.api);
  await f.run(evidence);
  assert.equal(f.rules[f.newName].source.files[0].content, prefix + expected);
  await verify(f.api,evidence);
});
test('stale audit, changed checkout, staging mismatch, concurrent policy or lost gate stop activation', async () => {
  for (const reason of ['baseline','candidate','approved','concurrent','badCopy','gate']) {
    const f = fixture();
    const evidence = await audit(f.api);
    if (reason === 'baseline') f.release.updateTime = 't2';
    if (reason === 'candidate') evidence.candidateHash = 'stale';
    if (reason === 'approved') evidence.approvedHash = 'stale';
    f.options[reason] = true;
    await assert.rejects(f.run(evidence,()=>{ if (reason === 'gate' && f.stages.length) throw Error('gate'); }));
    assert.equal(f.release.rulesetName,f.oldName);
    assert.ok(f.calls.every(([method])=>method!=='PATCH'));
  }
});
test('an interrupted activation succeeds only if read-back confirms the expected pointer and bytes', async () => {
  const f = fixture();
  f.options.lost = true;
  await f.run(await audit(f.api));
  assert.ok(f.stages.at(-1).reconciled);
  const rejected = fixture();
  rejected.options.rejected = true;
  await assert.rejects(rejected.run(await audit(rejected.api)),/unconfirmed/);
  assert.equal(rejected.stages.at(-1).stage,'publish-intent');
});
