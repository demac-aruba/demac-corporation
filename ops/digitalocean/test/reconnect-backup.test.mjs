import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statfsSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const installer = fileURLToPath(new URL('../install-erp-reconnect.sh', import.meta.url));
const shell = 'source "$1"; backup_store "$2" "$3" "$4"';
const dbs = ['session.db', 'wacli.db'];

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'demac-backup-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const source = path.join(root, 'store');
  const backups = path.join(root, 'backups');
  const dest = path.join(backups, 'checkpoint');
  for (const dir of [source, backups]) mkdirSync(dir, { mode: 0o700 });
  for (const name of dbs) writeFileSync(path.join(source, name), 'fixture-' + name);
  writeFileSync(path.join(source, 'LOCK'), '');
  const args = mode => ['-c', shell, 'fixture', installer, source, dest, mode];
  const run = (mode = 'backup') => spawnSync('bash', args(mode), { encoding: 'utf8' });
  return { root, source, backups, dest, run, args };
}

test('an offline checkpoint restores both SQLite databases including committed WAL data and the revoked marker', t => {
  const { root, source, dest, run } = fixture(t);
  const prepare = `
import os, pathlib, sqlite3, sys
p = pathlib.Path(sys.argv[1])
writers = []
for name in sys.argv[2:]:
    (p / name).unlink()
    db = sqlite3.connect(p / name)
    writers.append(db)
    assert db.execute('PRAGMA journal_mode=WAL').fetchone() == ('wal',)
    db.execute('CREATE TABLE fixture (value text)')
    db.execute('INSERT INTO fixture VALUES (?)', ('synthetic-' + name,))
    db.commit()
os._exit(0)
`;
  assert.equal(spawnSync('python3', ['-I', '-c', prepare, source, ...dbs]).status, 0);
  writeFileSync(path.join(source, 'SESSION_REVOKED'), '');
  writeFileSync(path.join(source, 'unrelated-file'), 'fixture');
  assert.equal(run('space').status, 0);
  assert.equal(existsSync(dest), false);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.deepEqual(readdirSync(dest).sort(), ['SESSION_REVOKED', 'manifest.json',
    'session.db', 'session.db-wal', 'wacli.db', 'wacli.db-wal']);
  assert.equal(statSync(dest).mode & 0o777, 0o700);
  for (const name of readdirSync(dest)) assert.equal(statSync(path.join(dest, name)).mode & 0o777, 0o600);
  const restore = path.join(root, 'restore-fixture');
  mkdirSync(restore);
  for (const name of dbs) {
    for (const suffix of ['', '-wal']) copyFileSync(path.join(dest, name + suffix), path.join(restore, name + suffix));
    const check = 'import sqlite3,sys; assert sqlite3.connect(sys.argv[1]).execute("SELECT value FROM fixture").fetchone() == (sys.argv[2],)';
    const recovered = spawnSync('python3', ['-I', '-c', check, path.join(restore, name), 'synthetic-' + name]);
    assert.equal(recovered.status, 0, recovered.stderr.toString());
  }
  assert.equal(run('verify').status, 0);
});

test('retry preserves the original checkpoint and rejects replaced or incomplete published files', t => {
  const { dest, backups, source, run } = fixture(t);
  writeFileSync(path.join(source, 'session.db-journal'), 'previous rollback journal');
  const partial = path.join(backups, '.checkpoint.partial');
  mkdirSync(partial, { mode: 0o700 });
  writeFileSync(path.join(partial, 'partial.db'), 'interrupted copy');
  assert.equal(run().status, 0);
  assert.equal(existsSync(partial), false);
  assert.equal(readFileSync(path.join(dest, 'session.db-journal'), 'utf8'), 'previous rollback journal');
  const original = readFileSync(path.join(dest, 'manifest.json'));
  writeFileSync(path.join(source, 'session.db'), 'new data written after handoff');
  assert.equal(run().status, 0);
  assert.deepEqual(readFileSync(path.join(dest, 'manifest.json')), original);
  assert.equal(readFileSync(path.join(dest, 'session.db'), 'utf8'), 'fixture-session.db');
  rmSync(path.join(dest, 'session.db'));
  writeFileSync(path.join(dest, 'session.db'), 'fixture-session.db', { mode: 0o600 });
  assert.notEqual(run('verify').status, 0);
  assert.notEqual(run().status, 0);
  chmodSync(path.join(dest, 'manifest.json'), 0o644);
  assert.notEqual(run('space').status, 0);
});

test('a logged-out store retains its history and records absent credentials without creating a session', t => {
  const { source, dest, run } = fixture(t);
  rmSync(path.join(source, 'session.db'));
  writeFileSync(path.join(source, 'SESSION_REVOKED'), '');
  assert.equal(run('space').status, 0);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const manifestFile = path.join(dest, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  assert.equal(manifest.sessionPresent, false);
  assert.deepEqual(readdirSync(dest).sort(), ['SESSION_REVOKED', 'manifest.json', 'wacli.db']);
  assert.equal(existsSync(path.join(source, 'session.db')), false);
  assert.equal(run('verify').status, 0);
  writeFileSync(manifestFile, JSON.stringify({ ...manifest, sessionPresent: true }));
  assert.notEqual(run('verify').status, 0, 'the recorded absence cannot be changed to a present session');
});

test('orphaned credential sidecars fail both fresh and existing checkpoint validation', t => {
  const { source, dest, run } = fixture(t);
  rmSync(path.join(source, 'session.db'));
  for (const suffix of ['-wal', '-journal', '-shm']) {
    const sidecar = path.join(source, 'session.db' + suffix);
    writeFileSync(sidecar, 'orphan');
    assert.match(run('space').stderr, /orphaned session database sidecar/);
    assert.match(run().stderr, /orphaned session database sidecar/);
    assert.equal(existsSync(dest), false);
    rmSync(sidecar);
  }
  assert.equal(run().status, 0);
  // A forged inventory must not sanction a credential sidecar without its database.
  const manifestFile = path.join(dest, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  manifest.files['session.db-wal'] = manifest.files['wacli.db'];
  writeFileSync(manifestFile, JSON.stringify(manifest));
  assert.match(run('verify').stderr, /orphaned session database sidecar/);
  assert.match(run().stderr, /orphaned session database sidecar/);
});

test('busy or missing store lock cannot create a checkpoint', t => {
  const { source, dest, run, args } = fixture(t);
  const lock = path.join(source, 'LOCK');
  const hold = 'import fcntl, subprocess, sys; f=open(sys.argv[1],"rb"); fcntl.flock(f,fcntl.LOCK_EX); sys.exit(subprocess.run(["bash", *sys.argv[2:]]).returncode)';
  const locked = spawnSync('python3', ['-I', '-c', hold, lock, ...args('backup')], { encoding: 'utf8' });
  assert.notEqual(locked.status, 0);
  assert.match(locked.stderr, /still has a writer/);
  assert.equal(existsSync(dest), false);
  rmSync(lock);
  const absent = run();
  assert.notEqual(absent.status, 0);
  assert.match(absent.stderr, /LOCK file is missing/);
  assert.equal(existsSync(lock), false);
});

test('space check and unsafe source members fail before a checkpoint is published', t => {
  const { dest, source, run } = fixture(t);
  const file = path.join(source, 'wacli.db');
  const disk = statfsSync(source);
  truncateSync(file, (disk.bavail + 1) * disk.bsize);
  const space = run('space');
  assert.notEqual(space.status, 0);
  assert.match(space.stderr, /insufficient free space/);
  rmSync(file);
  symlinkSync(path.join(source, 'session.db'), file);
  assert.notEqual(run().status, 0);
  assert.equal(existsSync(dest), false);
  rmSync(file);
  assert.match(run().stderr, /missing required corporate database/);
});
