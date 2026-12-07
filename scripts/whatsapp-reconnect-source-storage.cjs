'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { manifest } = require('./appointment-finance-release-audit.cjs');
const { verifyPrivateBucket, verifyInheritedPolicies } = require('./appointment-finance-prepare.cjs');
const { retainZip, sourceVerifier } = require('./appointment-finance-transport.cjs');

const PROJECT = 'demac-corporation';
const BUCKET = 'gcf-v2-sources-1053571783393-us-central1';
const MAX_SIZE = 256 * 1024 * 1024;
const MAX_ENTRIES = 50000;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

const policyHash = value => sha256(JSON.stringify(canonical(value)));

function readPrivacy(cloud, sourceSha) {
  const json = args => JSON.parse(cloud([...args, '--format=json']));
  const bucket = json(['storage', 'buckets', 'describe', 'gs://' + BUCKET]);
  const policy = json(['storage', 'buckets', 'get-iam-policy', 'gs://' + BUCKET]);
  verifyPrivateBucket(bucket, policy);
  const prepared = { sourceSha, recoveryBucketConfigHash: policyHash(bucket), recoveryBucketPolicyHash: policyHash(policy) };
  if ((bucket.public_access_prevention ?? bucket.iamConfiguration?.publicAccessPrevention) === 'enforced') {
    return { ...prepared, inheritedPrivacy: { mode: 'bucket-public-access-prevention' } };
  }
  let effective;
  try {
    effective = json(['org-policies', 'describe', 'constraints/storage.publicAccessPrevention', '--effective', '--project=' + PROJECT]);
  } catch { /* Some deployment identities can read IAM ancestry but not organization policies. */ }
  const rules = effective?.spec?.rules;
  if (Array.isArray(rules) && rules.length && rules.every(rule => rule.enforce === true && !rule.condition)) {
    return { ...prepared, inheritedPrivacy: { mode: 'effective-public-access-prevention', policyHash: policyHash(effective) } };
  }
  const ancestors = json(['projects', 'get-ancestors', PROJECT]);
  const scopes = { project: ['projects'], folder: ['resource-manager', 'folders'], organization: ['organizations'] };
  const policies = ancestors.map(entry => {
    const kind = String(entry.type).toLowerCase();
    assert.ok(Object.hasOwn(scopes, kind), 'Unknown resource ancestry');
    return json([...scopes[kind], 'get-iam-policy', String(entry.id)]);
  });
  verifyInheritedPolicies(ancestors, policies);
  return { ...prepared, inheritedPrivacy: { mode: 'complete-ancestry-iam', levels: ancestors.length, policyHashes: policies.map(policyHash) } };
}

// Inspect all ZIP records before writing any member. Never follow a link, create a
// special file, or hand uploaded filenames to a shell or platform-specific unzip.
function extractSource(zip, destination) {
  assert.ok(fs.statSync(zip).size <= MAX_SIZE, 'Compressed source exceeds the size limit');
  fs.mkdirSync(destination, { mode: 0o700 });
  const extract = String.raw`
import os, pathlib, shutil, stat, sys, zipfile
root = pathlib.Path(sys.argv[2])
limit, count = map(int, sys.argv[3:5])
with zipfile.ZipFile(sys.argv[1]) as archive:
    records = archive.infolist()
    if len(records) > count or sum(row.file_size for row in records) > limit:
        raise ValueError("source archive exceeds its bounds")
    members = {}
    for row in records:
        name = row.orig_filename.rstrip("/") if row.is_dir() else row.orig_filename
        parts = name.split("/")
        if not name or any(p in ("", ".", "..", ".git") for p in parts) or "\\" in name or ":" in name or any(ord(c)<32 or ord(c)==127 for c in name):
            raise ValueError("invalid source archive member")
        kind = stat.S_IFMT(row.external_attr >> 16)
        expected = stat.S_IFDIR if row.is_dir() else stat.S_IFREG
        if kind not in (0, expected) or name in members or row.flag_bits & 0x1 or (row.is_dir() and row.file_size):
            raise ValueError("ambiguous or unsupported source archive member")
        members[name] = row
    for name, row in members.items():
        target = root.joinpath(*name.split("/"))
        for parent in pathlib.PurePosixPath(name).parents:
            if str(parent) in members and not members[str(parent)].is_dir():
                raise ValueError("file shadows a directory")
        if row.is_dir():
            target.mkdir(mode=0o700, parents=True, exist_ok=True)
        else:
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with archive.open(row) as source, open(target, "xb") as dest:
                shutil.copyfileobj(source, dest, 64 * 1024)
            if target.stat().st_size != row.file_size:
                raise ValueError("incomplete source archive member")
            mode = row.external_attr >> 16 & 0o777
            os.chmod(target, mode or 0o600)
`;
  try {
    execFileSync('python3', ['-c', extract, zip, destination, String(MAX_SIZE), String(MAX_ENTRIES)], { stdio: 'pipe' });
  } catch {
    fs.rmSync(destination, { recursive: true, force: true });
    throw new Error('Invalid, unsafe or unreadable function source ZIP');
  }
}

function sourceUrl(source) {
  assert.equal(source?.bucket, BUCKET, 'Unexpected deployed source bucket');
  assert.match(source.object, /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/, 'Invalid object name');
  assert.ok(source.object.split('/').every(part => part && part !== '.' && part !== '..'), 'Invalid object path');
  assert.match(String(source.generation ?? ''), /^[1-9]\d*$/, 'Source requires an immutable generation');
  return 'gs://' + BUCKET + '/' + source.object + '#' + source.generation;
}

function createSourceStorage({ out, cloud, sourceSha, fetcher = fetch }) {
  assert.match(sourceSha, /^[a-f0-9]{40}$/);
  assert.ok(path.isAbsolute(out), 'Use an isolated absolute staging path');
  const downloads = new Map();
  let prepared;
  function preparePrivacy() {
    prepared = readPrivacy(cloud, sourceSha);
    return prepared;
  }
  function download(source, label) {
    const uri = sourceUrl(source);
    assert.match(label, /^[a-zA-Z0-9_-]{1,120}$/);
    if (downloads.has(uri)) return downloads.get(uri);
    const stage = fs.mkdtempSync(path.join(out, label + '-'));
    const zip = path.join(stage, 'source.zip');
    const directory = path.join(stage, 'files');
    const size = String(cloud(['storage', 'objects', 'describe', uri, '--format=value(size)'])).trim();
    assert.match(size, /^\d+$/, 'Could not determine source size');
    assert.ok(Number(size) > 0 && Number(size) <= MAX_SIZE, 'Unexpected deployed source size');
    cloud(['storage', 'cp', uri, zip, '--quiet']);
    assert.equal(fs.statSync(zip).size, Number(size), 'Downloaded source size changed');
    extractSource(zip, directory);
    const archiveHash = sha256(fs.readFileSync(zip));
    fs.unlinkSync(zip);
    const result = { directory, files: manifest(directory), archiveHash, source: { ...source } };
    downloads.set(uri, result);
    return result;
  }
  async function retain(name, item) {
    assert.ok(prepared, 'Verify archive privacy before retaining a release');
    const archiveHash = item.archiveHash || policyHash(manifest(item.directory));
    assert.match(archiveHash, /^[a-f0-9]{64}$/);
    return retainZip({ name, directory: item.directory, archive: { sha256: archiveHash }, out, prepared, cloud, fetcher });
  }
  function patchFor(name, transport) {
    // Target authorization belongs to the release plan. Bind this receipt to
    // the exact target, repository commit, private object and immutable bytes.
    assert.match(name, /^[A-Za-z]+$/);
    const object = 'codex-release-recovery/appointment-finance/' + sourceSha + '/' + name + '-candidate.zip';
    assert.equal(transport.uri, 'gs://' + BUCKET + '/' + object);
    assert.equal(transport.format, 'zip');
    assert.match(transport.sha256, /^[a-f0-9]{64}$/);
    assert.match(transport.generation, /^[1-9]\d*$/);
    for (const key of ['privateRetained', 'extractionVerified', 'anonymousAccessDenied']) assert.equal(transport[key], true);
    return {
      name: 'projects/' + PROJECT + '/locations/us-central1/functions/' + name,
      buildConfig: { source: { storageSource: { bucket: BUCKET, object, generation: transport.generation } } },
    };
  }
  function sourceMatches(name, transport) {
    return sourceVerifier({ name, transport, downloadHash: src => download(src, name + '-proof').archiveHash });
  }
  return { preparePrivacy, download, retain, patchFor, sourceMatches };
}

module.exports = { createSourceStorage, extractSource, sourceUrl };
