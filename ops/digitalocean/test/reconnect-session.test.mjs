import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { createPairingStore, listenEvents, ReconnectSession, verifiedAccount } from '../deploy/reconnect-session.mjs';

test('event parser handles fragmentation and drops diagnostics, terminal QR and oversized records', () => {
  const stream = new PassThrough();
  const records = [];
  listenEvents(stream, r => records.push(r));
  stream.write('literal diagnostic\n' + JSON.stringify({event:'ignored',data:'q'.repeat(8500)}) + '\n{"eve');
  stream.end('nt":"qr_code","data":{"code":"synthetic"}}\n');
  assert.deepEqual(records, [{event:'qr_code',data:{code:'synthetic'}}]);
});

test('account verification requires a stored WhatsApp account and consistent corroborating digits', () => {
  assert.equal(verifiedAccount({authenticated: true, linked_jid: '15550100001:3@s.whatsapp.net'}), '15550100001');
  assert.equal(verifiedAccount({authenticated: true, phone: '+15550100001'}), '15550100001');
  assert.equal(verifiedAccount({authenticated: true, linked_jid:'15550100002@s.whatsapp.net',phone:'15550100001'}), null);
  assert.equal(verifiedAccount({authenticated: false, phone:'15550100001'}), null);
});

function seedSession(folder, account, tag) {
  execFileSync('/usr/bin/python3', ['-I','-c', `
import sqlite3,sys,pathlib
db=sqlite3.connect(pathlib.Path(sys.argv[1]) / "session.db")
db.execute("create table whatsmeow_device(jid text, test_tag text)")
if sys.argv[2]: db.execute("insert into whatsmeow_device values(?,?)",(sys.argv[2]+"@s.whatsapp.net",sys.argv[3]))
db.commit()
`, folder, account, tag]);
}
function storedTag(folder) {
  return execFileSync('/usr/bin/python3',['-I','-c',`
import sqlite3,sys,pathlib
print(sqlite3.connect(pathlib.Path(sys.argv[1]) / "session.db").execute("select test_tag from whatsmeow_device").fetchone()[0])
`, folder], {encoding:'utf8'}).trim();
}

test('private QR session adopts only the intended revoked credential; live accounts and history are preserved', async (t) => {
  const store = await mkdtemp(path.join(os.tmpdir(),'demac-test-pair-'));
  t.after(() => rm(store,{recursive:true,force:true}));
  const account = '15550100001';
  const pairing = await createPairingStore(store,account);
  await writeFile(path.join(store,'wacli.db'), 'existing history');
  seedSession(store,account,'original');
  await pairing.prepare();
  seedSession(pairing.path,account,'new');
  await assert.rejects(pairing.adopt());
  assert.equal(storedTag(store),'original','existing active device is protected');
  await writeFile(path.join(store,'SESSION_REVOKED'),'revoked');
  await pairing.prepare();
  seedSession(pairing.path,'15550100002','wrong');
  await assert.rejects(pairing.adopt());
  assert.equal(storedTag(store),'original','unexpected new account cannot replace retained credentials');
  await pairing.prepare();
  seedSession(pairing.path,account,'new');
  assert.equal(await pairing.adopt(),true);
  assert.equal(storedTag(store),'new');
  assert.equal(await readFile(path.join(store,'wacli.db'),'utf8'),'existing history');
  assert.equal((await readdir(store)).some(f => f==='SESSION_REVOKED' || f.startsWith('.erp-')),false);
});

test('a wrong account retained under revocation cannot be replaced', async (t) => {
  const store = await mkdtemp(path.join(os.tmpdir(),'demac-test-pair-'));
  t.after(() => rm(store,{recursive:true,force:true}));
  const pairing = await createPairingStore(store,'15550100001');
  seedSession(store,'15550100002','foreign');
  await writeFile(path.join(store,'SESSION_REVOKED'),'revoked');
  await pairing.prepare();
  seedSession(pairing.path,'15550100001','expected');
  await assert.rejects(pairing.adopt());
  assert.equal(storedTag(store),'foreign');
});

test('a lost control reply immediately fences the daemon and only a new live transport can send', async () => {
  let time=10000, child, controlFails=false, calls=[];
  const revision=randomUUID(), account='15550100001';
  const session=new ReconnectSession({
    expectedAccount:account, now:()=>time,
    readStatus:async()=>({authenticated:true,phone:account}), checkSocket:async()=>true,
    launch:(_mode, event, exit)=>{child={event,exit};return ()=>{child=null;exit();};},
    post:async request=>{
      calls.push(request);
      if(controlFails) throw new Error('network');
      return {ok:true,command:'idle',revision,paused:!request.live,connectionId:request.connectionId};
    },
  });
  await session.tick();
  child.event({event:'connected'});
  time+=4000; await session.tick();
  const initial=session.permit();
  assert.ok(initial?.id);
  controlFails=true; time+=5000; await session.tick();
  assert.equal(initial.abort.signal.aborted,true);
  assert.equal(session.permit(),null);
  assert.equal(child,null);
  controlFails=false; time+=4000; await session.tick();
  child.event({event:'connected'}); time+=4000; await session.tick();
  assert.ok(session.permit()?.id);
  assert.notEqual(initial.id,session.permit().id);
  assert.ok(calls.some(r=>r.live===false));
  session.close();
});

test('one-use authorization must succeed on the same live connection immediately before a physical send', async () => {
  const session=new ReconnectSession({expectedAccount:'15550100001',now:()=>123});
  const live={id:randomUUID(),abort:new AbortController(),verified:true};
  session.connection=live;
  session.approved=live.id;
  session.permitExpires=1000;
  let sends=0;
  const send=async signal=>{assert.equal(signal,live.abort.signal);sends++;return {sent:true};};
  const allow=async()=>({ok:true,authorized:true});
  assert.equal(await session.dispatch(live,null,allow,send),null);
  assert.equal(await session.dispatch(live,'epoch',async()=>{throw new Error('unknown result');},send),null);
  assert.equal(await session.dispatch(live,'epoch',async()=>({ok:true,authorized:false}),send),null);
  assert.equal(sends,0);
  assert.deepEqual(await session.dispatch(live,'epoch',allow,send),{sent:true});
  assert.equal(await session.dispatch(live,'epoch',async()=>{session.invalidate();return allow();},send),null);
  assert.equal(sends,1);
});
