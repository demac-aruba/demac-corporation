import contextlib, fcntl, hashlib, json, os, pathlib, pwd, signal, sqlite3, subprocess, sys, tempfile, unittest
from pathlib import Path
MODULE = (Path(__file__).resolve().parent.parent / 'deploy' / 'session-check.mjs').read_text()
SOURCE = MODULE.split('const program = String.raw'+chr(96),1)[1].split(chr(96),1)[0]
ACCOUNT = '12025550101'
SELF = ACCOUNT + ':4@s.whatsapp.net'
OTHER = '12025550102:3@s.whatsapp.net'
SNAP = '.erp-session-before-sqlite-recovery-v1'
PENDING = '.erp-session-recovery-pending'
# Simulate a crash during a SQLite spill, in disposable synthetic files only.
CRASH = """
import os,sqlite3,signal,sys
db=sqlite3.connect(sys.argv[1])
db.execute('pragma synchronous=FULL')
db.execute('pragma cache_size=5')
db.execute('begin immediate')
db.execute("update data set value=1")
os.kill(os.getpid(),signal.SIGKILL)
"""
WAL_CRASH = """
import os,sqlite3,signal,sys
db=sqlite3.connect(sys.argv[1])
db.execute('pragma journal_mode=WAL')
db.execute('pragma wal_autocheckpoint=0')
db.execute('update data set value=2')
db.commit()
os.kill(os.getpid(),signal.SIGKILL)
"""
class Cases(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory(prefix='synthetic-recovery-')
        self.addCleanup(self.scratch.cleanup)
        self.store = Path(self.scratch.name).resolve()
        self.lock = self.store / 'LOCK'
        self.lock.touch(mode=0o600)
        self.db = self.store / 'session.db'
        self.journal = self.store / 'session.db-journal'
        self.snapshot = self.store / SNAP
        self.pending = self.store / PENDING
        self.src = SOURCE.replace("ROOT = pathlib.Path('/var/lib/demac-wacli-test')",f"ROOT = pathlib.Path({str(self.store)!r})").replace("SERVICE = 'demac-wacli'",f"SERVICE = {pwd.getpwuid(os.geteuid()).pw_name!r}")
        self.assertNotIn('/var/lib/demac-wacli-test',self.src)
    def init(self,jids=(SELF,),hot=True):
        with contextlib.closing(sqlite3.connect(self.db)) as c:
            c.execute('pragma page_size=1024')
            c.execute('pragma journal_mode=DELETE')
            c.execute('CREATE TABLE whatsmeow_device(jid TEXT)')
            c.executemany('INSERT INTO whatsmeow_device VALUES (?)',[(v,) for v in jids])
            c.execute('CREATE TABLE data(value INTEGER, chunk BLOB)')
            c.executemany('INSERT INTO data VALUES (?,zeroblob(950))',[(0,)]*500)
            c.commit()
        self.db.chmod(0o600)
        if hot:
            res = subprocess.run([sys.executable,'-I','-c',CRASH,str(self.db)],capture_output=True,timeout=8)
            self.assertEqual(res.returncode,-signal.SIGKILL)
            self.assertGreater(self.journal.stat().st_size,512)
    def image(self):
        return {x.name:hashlib.sha256(x.read_bytes()).hexdigest() for x in self.store.glob('session.db*')}
    def wal(self):
        self.init(hot=False)
        child=subprocess.run([sys.executable,'-I','-c',WAL_CRASH,str(self.db)],capture_output=True,timeout=8)
        self.assertEqual(child.returncode,-signal.SIGKILL)
        self.assertEqual(set(self.image()),{'session.db','session.db-wal','session.db-shm'})
    def invoke(self,*args,code=None):
        r=subprocess.run([sys.executable,'-I','-c',code or self.src,str(self.store),ACCOUNT,*args],capture_output=True,text=True,timeout=10)
        self.assertEqual(r.returncode,0)
        self.assertEqual(r.stderr,'')
        self.assertRegex(r.stdout,r'^[a-z_]+\n$')
        return r.stdout.strip()
    def unchanged(self,expected):
        before=self.image()
        self.assertEqual(self.invoke('recover'),expected)
        self.assertEqual(self.image(),before)
        self.assertFalse(self.snapshot.exists())
    def test_readonly_default_and_rollback(self):
        self.init()
        before=self.image()
        self.assertEqual(self.invoke(),'readonly_rollback')
        self.assertEqual(self.image(),before)
        self.assertFalse(self.snapshot.exists())
        self.assertEqual(self.invoke('recover'),'recovered_linked')
        self.assertFalse(self.pending.exists())
        self.assertFalse(self.journal.exists())
        self.assertEqual(self.invoke('recover'),'readable_linked')
        self.assertEqual(json.loads((self.snapshot/'sha256.json').read_bytes()),before)
        for name,checksum in before.items():
            self.assertEqual(hashlib.sha256((self.snapshot/name).read_bytes()).hexdigest(),checksum)
            self.assertEqual((self.snapshot/name).stat().st_mode&0o777,0o400)
        self.assertEqual(self.snapshot.stat().st_mode & 0o777,0o500)
        with contextlib.closing(sqlite3.connect(self.db.as_uri()+'?mode=ro',uri=True)) as c:
            self.assertEqual(c.execute('SELECT sum(value),count(*) FROM data').fetchone(),(0,500))
            self.assertEqual(c.execute('pragma integrity_check').fetchone(),('ok',))
    def test_hot_empty(self):
        self.init(jids=())
        self.assertEqual(self.invoke('recover'),'recovered_empty')
        self.assertEqual(self.invoke(),'readable_empty')
    def test_foreign_session(self):
        self.init(jids=(OTHER,))
        self.unchanged('wrong_session')
    def test_multi_session(self):
        self.init(jids=(SELF,OTHER))
        self.unchanged('ambiguous_session')
    def test_invalid_jid(self):
        self.init(jids=(ACCOUNT+'@lid',))
        self.unchanged('wrong_session')
    def test_normal_stays_clean(self):
        self.init(hot=False)
        self.unchanged('readable_linked')
    def test_clean_wal_does_not_create_sidecars(self):
        self.init(hot=False)
        with contextlib.closing(sqlite3.connect(self.db)) as c:
            self.assertEqual(c.execute('PRAGMA journal_mode=WAL').fetchone()[0],'wal')
        self.assertEqual(set(self.image()),{'session.db'})
        self.unchanged('readable_linked')
    def test_interrupted_wal_still_readable(self):
        self.wal()
        self.unchanged('readable_linked')
    def test_stale_journal_on_wal_store(self):
        self.init(hot=False)
        with contextlib.closing(sqlite3.connect(self.db)) as c:
            self.assertEqual(c.execute('PRAGMA journal_mode=WAL').fetchone()[0],'wal')
        self.journal.touch(mode=0o600)
        self.unchanged('ambiguous_sidecars')
    def test_readonly_recovery_diagnosed_with_active_shm_lock(self):
        self.wal()
        shm=self.store/'session.db-shm'
        shm.write_bytes(bytes(shm.stat().st_size))
        before=self.image()
        with shm.open('rb') as lock:
            # Simulate a separate process with an active SQLite DMS lock.
            fcntl.lockf(lock,fcntl.LOCK_SH|fcntl.LOCK_NB,1,128)
            self.assertEqual(self.invoke(),'readonly_recovery')
            self.assertEqual(self.invoke('recover'),'readonly_recovery')
        self.assertEqual(before,self.image())
        self.assertFalse(self.snapshot.exists())
        self.assertFalse(self.pending.exists())
    def test_incomplete_wal(self):
        self.wal()
        (self.store/'session.db-shm').unlink()
        self.unchanged('ambiguous_sidecars')
    def test_pending_symlink_blocks_all_modes(self):
        self.init()
        self.pending.symlink_to(self.store/'missing')
        self.assertEqual(self.invoke(),'pending_recovery')
        self.unchanged('pending_recovery')
    def test_interrupted_recovery_stays_blocked(self):
        self.init()
        before=self.image()
        replaced=self.src.replace('        require(check(ROOT, account, verify=True)', '        os.kill(os.getpid(), 9)\n        require(check(ROOT, account, verify=True)')
        self.assertNotEqual(self.src,replaced)
        r=subprocess.run([sys.executable,'-I','-c',replaced,str(self.store),ACCOUNT,'recover'],capture_output=True,timeout=10)
        self.assertEqual(r.returncode,-signal.SIGKILL)
        self.assertEqual((r.stdout,r.stderr),(b'',b''))
        self.assertTrue(self.pending.is_file())
        self.assertEqual(self.pending.stat().st_mode & 0o777,0o600)
        self.assertEqual(json.loads((self.snapshot/'sha256.json').read_bytes()),before)
        after=self.image()
        self.assertNotEqual(before,after)
        self.assertEqual(self.invoke(),'pending_recovery')
        self.assertEqual(self.invoke('recover'),'pending_recovery')
        self.assertTrue(self.pending.is_file())
        self.assertEqual(self.image(),after)
    def test_missing_lock(self):
        self.init()
        self.lock.unlink()
        self.unchanged('unsafe_lock')
        self.assertFalse(self.lock.exists())
    def test_lock_conflict(self):
        self.init()
        with self.lock.open('rb') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            self.unchanged('busy')
    def test_snapshot_cannot_be_overwritten(self):
        self.init()
        self.snapshot.mkdir(0o700)
        original=self.snapshot/'never-touch'
        original.write_bytes(b'synthetic')
        before=self.image()
        self.assertEqual(self.invoke('recover'),'snapshot_exists')
        self.assertEqual(original.read_bytes(),b'synthetic')
        self.assertEqual(before,self.image())
    def test_revoked(self):
        self.init()
        (self.store/'SESSION_REVOKED').touch(mode=0o600)
        self.unchanged('revoked')
    def test_corrupt_file(self):
        self.db.write_bytes(b'f'*4096)
        self.db.chmod(0o600)
        self.unchanged('status_read_failed')
    def test_missing_db(self):
        self.unchanged('missing_database')
    def test_unsafe_mode(self):
        self.init()
        self.db.chmod(0o644)
        self.unchanged('unsafe_file')
    def test_symlink(self):
        self.init()
        elsewhere=self.store/'other'
        self.db.rename(elsewhere)
        self.db.symlink_to(elsewhere)
        self.unchanged('unsafe_file')
    def test_hardlink(self):
        self.init()
        os.link(self.journal,self.store/'other')
        self.unchanged('unsafe_file')
    def test_ambiguous_journals(self):
        self.init()
        for name in ['session.db-shm','session.db-wal']:
            (self.store/name).touch(mode=0o600)
        self.unchanged('ambiguous_sidecars')
    def test_bad_paths(self):
        self.init()
        before=self.image()
        self.assertEqual(self.invoke('recover',code=SOURCE),'invalid_input')
        self.assertEqual(self.invoke('repair'),'invalid_input')
        self.assertEqual(self.image(),before)
    def test_changed_file_prevents_recovery(self):
        self.init()
        before=self.image()
        altered=self.src.replace('    snapshot(info, hashes)','    snapshot(info, hashes)\n    os.utime(ROOT / DB, None)')
        self.assertEqual(self.invoke('recover',code=altered),'source_changed')
        self.assertEqual(before,self.image())
    def test_insufficient_space(self):
        self.init()
        before=self.image()
        self.assertEqual(self.invoke('recover',code=self.src.replace('shutil.disk_usage(ROOT).free','0')),'low_space')
        self.assertEqual(self.image(),before)
        self.assertFalse(self.snapshot.exists())

if __name__=='__main__':
    os.umask(0o077)
    unittest.main(verbosity=2)
