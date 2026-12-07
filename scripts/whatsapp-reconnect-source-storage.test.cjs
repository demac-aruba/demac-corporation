'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createSourceStorage, extractSource, sourceUrl } = require('./whatsapp-reconnect-source-storage.cjs');

const sha = 'a'.repeat(40);
const bucket = 'gcf-v2-sources-1053571783393-us-central1';
const source = { bucket, object: 'wacliOutboundPoll/function-source.zip', generation: '42' };
const zipScript = `
import sys, zipfile, json
with zipfile.ZipFile(sys.argv[1], 'w') as archive:
    for name, mode, data in json.loads(sys.argv[2]):
        member=zipfile.ZipInfo(name)
        member.create_system=3
        member.external_attr=mode << 16
        archive.writestr(member, data)
`;

function scratch(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnect-storage-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('preflight and immutable download perform no cloud writes; subsequent reads reuse verified bytes', t => {
  const out = scratch(t);
  const zip = path.join(out, 'fixture.zip');
  execFileSync('python3', ['-c', zipScript, zip, JSON.stringify([['src/app.js', 0o100644, 'fixture']])]);
  let copies = 0;
  const cloud = args => {
    if (args[1] === 'buckets' && args[2] === 'describe') return JSON.stringify({ uniform_bucket_level_access: true, public_access_prevention: 'enforced' });
    if (args[1] === 'buckets' && args[2] === 'get-iam-policy') return '{"bindings":[]}';
    if (args[1] === 'objects' && args[2] === 'describe') { assert.equal(args[3], sourceUrl(source)); return String(fs.statSync(zip).size); }
    if (args[1] === 'cp') {
      assert.equal(args[2], sourceUrl(source));
      assert.ok(args[3].startsWith(out + path.sep));
      fs.copyFileSync(zip, args[3]);
      copies++;
      return '';
    }
    assert.fail('Unexpected cloud command');
  };
  const storage = createSourceStorage({ out, cloud, sourceSha: sha });
  assert.equal(storage.preparePrivacy().inheritedPrivacy.mode, 'bucket-public-access-prevention');
  const one = storage.download(source, 'poll');
  assert.equal(fs.readFileSync(path.join(one.directory, 'src/app.js'), 'utf8'), 'fixture');
  assert.match(one.files['src/app.js'], /^[a-f0-9]{64}$/);
  assert.equal(storage.download(source, 'poll-proof'), one);
  assert.equal(copies, 1);
  for (const change of [{ bucket: 'other' }, { object: '../wrong' }, { object: 'source*' }, { generation: null }]) {
    assert.throws(() => storage.download({ ...source, ...change }, 'poll'));
  }
});

test('extraction rejects ambiguous archive paths and nonregular members and removes the partial destination', t => {
  const out = scratch(t);
  const examples = [
    [['../fixture', 0o100600, 'unused']],
    [['link', 0o120777, 'unused']],
    [['/absolute', 0o100600, 'unused']],
    [['pkg', 0o100600, 'a'], ['pkg/index.js', 0o100600, 'b']],
    [['file.js', 0o100600, 'a'], ['file.js', 0o100600, 'b']],
  ];
  for (const [i, rows] of examples.entries()) {
    const zip = path.join(out, i + '.zip');
    const dest = path.join(out, 'unpacked-' + i);
    execFileSync('python3', ['-c', zipScript, zip, JSON.stringify(rows)], { stdio: 'pipe' });
    assert.throws(() => extractSource(zip, dest), /Invalid, unsafe or unreadable/);
    assert.equal(fs.existsSync(dest), false);
  }
});

test('a publication receipt must bind the immutable recovery object to the reviewed commit and function', t => {
  const out = scratch(t);
  const storage = createSourceStorage({ out, cloud: () => assert.fail('No cloud requests allowed'), sourceSha: sha });
  const name = 'wacliOutboundPoll';
  const object = 'codex-release-recovery/appointment-finance/' + sha + '/' + name + '-candidate.zip';
  const receipt = { uri: 'gs://' + bucket + '/' + object, privateRetained: true, extractionVerified: true,
    anonymousAccessDenied: true, sha256: 'c'.repeat(64), generation: '12', format: 'zip' };
  const patch = storage.patchFor(name, receipt);
  assert.deepEqual(patch.buildConfig, { source: { storageSource: { bucket, object, generation: '12' } } });
  assert.equal(patch.name, 'projects/demac-corporation/locations/us-central1/functions/' + name);
  assert.throws(() => storage.patchFor('wacliOutboundAck', receipt));
  assert.throws(() => storage.patchFor(name, { ...receipt, anonymousAccessDenied: false }));
  assert.throws(() => storage.patchFor(name, { ...receipt, generation: '0' }));
});
