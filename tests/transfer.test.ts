import { expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/memory/core';
import { learningComplete, learningNext, learningRead, learningReport, learningStatus } from '../src/memory/learning';
import { sessionRoot } from '../src/memory/scopes';
import { exportTransfer, importTransfer, inspectTransfer, prepareImport, TRANSFER_PATH } from '../src/memory/transfer';

function project(fn:(root:string)=>void) {
  const root=mkProject();
  try { fn(root); } finally { rmSync(root,{recursive:true,force:true}); }
}
function mkProject() {
  const root=mkdtempSync(join(tmpdir(),'huimem-transfer-'));
  mkdirSync(join(root,'.memory'),{recursive:true});
  writeFileSync(join(root,'.memory','MEMORY.md'),'Human project notes');
  return root;
}
const transferFile=(root:string)=>join(root,TRANSFER_PATH);
function seed(s:MemoryStore,count=10) {
  s.db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
  const ids=Array.from({length:count},(_,i)=>s.capture('seed','user','Original message '+i));
  const offer=learningNext(s);
  learningComplete(s,{id:offer.id!,outcome:'nothing-durable',summary:'No lasting requirement.',records:[]});
  return ids;
}
function commitOne(s:MemoryStore,id:string,text:string) {
  const episode=s.capture('seed','user',text);
  s.commit('transfer-'+id,[{id,kind:'fact',status:'active',text,expectedVersion:0,source:{episode,quote:text},dependsOn:[]}],'Transfer source');
}
function rewriteScope(root:string, from:string, to:string) {
  const path=transferFile(root), buffer=readFileSync(path);
  expect(buffer.subarray(12,12+buffer.readUInt32LE(8)).toString('utf8')).toContain(`"${from}"`);
  writeFileSync(path,Buffer.from(buffer.toString('latin1').replace(`"${from}"`,`"${to}"`),'latin1'));
}

test('inspect reports zeros before the first export; export and inspect then agree',()=>project(root=>{
  expect(inspectTransfer(root)).toEqual({exists:false,bytes:0,sessions:0,episodes:0,records:0});
  const s=new MemoryStore(root); seed(s); commitOne(s,'storage','Use SQLite for local storage.'); s.close();
  const exported=exportTransfer(root);
  expect(exported).toMatchObject({exists:true,sessions:0,episodes:11,records:1});
  expect(exported.hash).toMatch(/^[0-9a-f]{64}$/);
  expect(inspectTransfer(root)).toEqual(exported);
}));

test('committed WAL frames are folded into the snapshot and restored into an empty project',()=>project(root=>{
  const s=new MemoryStore(root);
  s.db.exec('PRAGMA wal_autocheckpoint=0');
  const ids=Array.from({length:5},(_,i)=>s.capture('wal','user','Uncheckpointed message '+i));
  expect(statSync(join(root,'.memory','runtime','state.sqlite-wal')).size).toBeGreaterThan(32);
  const exported=exportTransfer(root); // The store is still open: the WAL must still be folded in.
  s.close();
  const target=mkProject();
  try {
    copyFileSync(transferFile(root),transferFile(target));
    expect(importTransfer(target,exported.hash!)).toEqual({});
    const t=new MemoryStore(target);
    try { for(const id of ids) expect(t.episode(id)).not.toBeNull(); } finally {t.close();}
  } finally {rmSync(target,{recursive:true,force:true});}
}));

test('session scope databases travel with the project and keep their original IDs',()=>project(root=>{
  const s=new MemoryStore(root); seed(s,2);
  const session=new MemoryStore(sessionRoot(root,'native-session-id'));
  const ids=Array.from({length:3},(_,i)=>session.capture('chat','user','Session message '+i));
  session.close();
  const exported=exportTransfer(root); s.close();
  expect(exported.sessions).toBe(1);
  const target=mkProject();
  try {
    copyFileSync(transferFile(root),transferFile(target));
    importTransfer(target,exported.hash!);
    const dir=sessionRoot(target,'native-session-id');
    expect(existsSync(join(dir,'.memory','runtime','state.sqlite'))).toBe(true);
    const t=new MemoryStore(dir);
    try { for(const id of ids) expect(t.episode(id)).not.toBeNull(); } finally {t.close();}
  } finally {rmSync(target,{recursive:true,force:true});}
}));

test('learning receipts survive the roundtrip and a second update extends the original project',()=>project(root=>{
  let s=new MemoryStore(root); seed(s); s.close();
  const first=exportTransfer(root);
  const target=mkProject();
  try {
    copyFileSync(transferFile(root),transferFile(target));
    importTransfer(target,first.hash!);
    s=new MemoryStore(target);
    expect(learningReport(s).reviewedBatches).toBe(1);
    const {lastPacket}=learningStatus(s);
    expect(lastPacket && learningRead(s,lastPacket).found).toBe(true);
    commitOne(s,'storage','Use SQLite for local storage.');
    const next=learningNext(s);
    learningComplete(s,{id:next.id!,outcome:'nothing-durable',summary:'No additional decision.',records:[]});
    s.close();
    const second=exportTransfer(target,first.hash);
    copyFileSync(transferFile(target),transferFile(root)); // The human moved the file (e.g. via Git).
    importTransfer(root,inspectTransfer(root).hash!);
    s=new MemoryStore(root);
    try {
      expect(s.current('storage')).not.toBeNull();
      expect(learningReport(s).reviewedBatches).toBe(2);
      expect(learningRead(s,next.id!).found).toBe(true);
      expect(second.sessions).toBe(0);
    } finally {s.close();}
  } finally {rmSync(target,{recursive:true,force:true});}
}));

test('a stale or foreign local database refuses the import',()=>project(root=>{
  let s=new MemoryStore(root); commitOne(s,'shared','Original wording.'); s.close();
  const exported=exportTransfer(root);
  const other=mkProject();
  try {
    copyFileSync(transferFile(root),transferFile(other));
    s=new MemoryStore(other); commitOne(s,'local','This project has its own history.'); s.close();
    expect(()=>importTransfer(other,exported.hash!)).toThrow('TRANSFER_DIVERGED');
    for(const suffix of ['','-wal','-shm']) rmSync(join(other,'.memory','runtime','state.sqlite'+suffix),{force:true});
    s=new MemoryStore(other); commitOne(s,'shared','Different wording for the same ID.'); s.close();
    expect(()=>importTransfer(other,exported.hash!)).toThrow('TRANSFER_DIVERGED');
  } finally {rmSync(other,{recursive:true,force:true});}
}));

test('a checkout cannot overwrite an incoming snapshot with independent local work',()=>project(root=>{
  const s=new MemoryStore(root); seed(s,1); s.close();
  const original=exportTransfer(root);
  project(other=>{
    copyFileSync(transferFile(root),transferFile(other));
    const d=new MemoryStore(other);commitOne(d,'local','An unrelated change.');d.close();
    expect(()=>exportTransfer(other,original.hash)).toThrow('TRANSFER_DIVERGED');
    expect(inspectTransfer(other).hash).toBe(original.hash);
  });
}));

test('an orphan WAL stops the entire import, including a session scope',()=>project(root=>{
  const s=new MemoryStore(root);seed(s,2);s.close();
  const scope=new MemoryStore(sessionRoot(root,'native'));seed(scope,1);scope.close();
  const snapshot=exportTransfer(root);
  project(other=>{
    copyFileSync(transferFile(root),transferFile(other));
    const dir=join(sessionRoot(other,'native'),'.memory/runtime'),wal=join(dir,'state.sqlite-wal');
    mkdirSync(dir,{recursive:true});writeFileSync(wal,'only local history');
    expect(()=>importTransfer(other,snapshot.hash!)).toThrow('TRANSFER_BUSY');
    expect(readFileSync(wal,'utf8')).toBe('only local history');
    expect(existsSync(join(other,'.memory/runtime/state.sqlite'))).toBe(false);
  });
}));

test('a snapshot changed after the preview blocks export and import until re-inspected',()=>project(root=>{
  const s=new MemoryStore(root); seed(s,2); s.close();
  const first=exportTransfer(root);
  copyFileSync(transferFile(root),transferFile(root)+'.preview');
  const s2=new MemoryStore(root); commitOne(s2,'late','Written after the preview.'); s2.close();
  const second=exportTransfer(root,first.hash);
  writeFileSync(transferFile(root),readFileSync(transferFile(root)+'.preview')); // Roll the file back to the previewed bytes.
  expect(()=>importTransfer(root,second.hash!)).toThrow('TRANSFER_CHANGED');
  expect(()=>exportTransfer(root,second.hash)).toThrow('TRANSFER_CHANGED');
  expect(exportTransfer(root,inspectTransfer(root).hash).records).toBe(1);
  expect(()=>exportTransfer(root,'0'.repeat(64))).toThrow('TRANSFER_CHANGED'); // A hash of a file that no longer exists.
  unlinkSync(transferFile(root));
  expect(()=>exportTransfer(root,first.hash)).toThrow('TRANSFER_CHANGED'); // Previewed a file that disappeared.
  expect(()=>importTransfer(root,'not-a-hash')).toThrow('TRANSFER_INPUT');
}));

test('export refuses to overwrite an existing snapshot without a hash',()=>project(root=>{
  const s=new MemoryStore(root); seed(s,2); s.close();
  exportTransfer(root);
  expect(()=>exportTransfer(root)).toThrow('TRANSFER_CHANGED');
}));

test('corrupt or unsafe transfer files fail closed',()=>project(root=>{
  const s=new MemoryStore(root); seed(s,2); s.close();
  const exported=exportTransfer(root);
  const path=transferFile(root), original=readFileSync(path);
  const attempt=(fn:()=>void,code:string)=>{expect(fn).toThrow(code); writeFileSync(path,original);};
  writeFileSync(path,original.subarray(0,Math.floor(original.length/2)));
  attempt(()=>inspectTransfer(root),'TRANSFER_CORRUPT');
  const flipped=Buffer.from(original); flipped[flipped.length-1]^=0xff;
  writeFileSync(path,flipped);
  attempt(()=>inspectTransfer(root),'TRANSFER_CORRUPT');
  writeFileSync(path,Buffer.concat([original,Buffer.from('x')]));
  attempt(()=>inspectTransfer(root),'TRANSFER_CORRUPT');
  writeFileSync(path,Buffer.concat([Buffer.from('X'),original.subarray(1)]));
  attempt(()=>inspectTransfer(root),'TRANSFER_CORRUPT');
  rewriteScope(root,'project','invalid');
  attempt(()=>inspectTransfer(root),'TRANSFER_CORRUPT');
  expect(importTransfer(root,exported.hash!)).toEqual({});
  const linked=join(root,'linked');
  symlinkSync(root,linked,process.platform==='win32'?'junction':'dir');
  try { expect(()=>inspectTransfer(linked)).toThrow('SCOPE_PATH'); }
  finally { rmSync(linked,{recursive:true,force:true}); }
}));

test('import replaces only the databases it carries and never touches documents',()=>project(root=>{
  let s=new MemoryStore(root); seed(s,3); s.close();
  const first=exportTransfer(root);
  writeFileSync(join(root,'.memory','settings.json'),'{"required":[]}');
  expect(importTransfer(root,first.hash!)).toEqual({}); // Nothing changed: no backup, no replacement.
  const target=mkProject();
  try {
    copyFileSync(transferFile(root),transferFile(target));
    importTransfer(target,first.hash!);
    s=new MemoryStore(target); commitOne(s,'late','Work done in the other checkout.'); s.close();
    const second=exportTransfer(target,first.hash);
    copyFileSync(transferFile(target),transferFile(root)); // The human moved the newer file here.
    const installed=importTransfer(root,inspectTransfer(root).hash!);
    expect(installed.backup && existsSync(join(installed.backup,'.memory','runtime','state.sqlite'))).toBe(true);
    s=new MemoryStore(root);
    try { expect(s.current('late')).not.toBeNull(); } finally {s.close();}
    expect(readFileSync(join(root,'.memory','MEMORY.md'),'utf8')).toBe('Human project notes');
    expect(readFileSync(join(root,'.memory','settings.json'),'utf8')).toBe('{"required":[]}');
    const backup=new MemoryStore(installed.backup!,{readOnly:true});
    try {expect(backup.current('late')).toBeNull();expect(learningStatus(backup).reviewedBatches).toBe(1);} finally {backup.close();}
  } finally {
    rmSync(target,{recursive:true,force:true});
  }
}));

test('import refuses an idle but still open WAL database, including an empty WAL',()=>project(root=>{
  const s=new MemoryStore(root);
  try {
    seed(s,2);
    const snapshot=exportTransfer(root);
    s.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const wal=join(root,'.memory/runtime/state.sqlite-wal');
    expect(statSync(wal).size).toBe(0);
    expect(()=>importTransfer(root,snapshot.hash!)).toThrow('TRANSFER_BUSY');
    expect(statSync(wal).size).toBe(0);
    expect(learningReport(s).reviewedBatches).toBe(1);
  } finally {s.close();}
}));

test('an open rollback journal beside a local database blocks the import',()=>project(root=>{
  const s=new MemoryStore(root); seed(s,2); s.close();
  const exported=exportTransfer(root);
  writeFileSync(join(root,'.memory','runtime','state.sqlite-journal'),'x');
  expect(()=>importTransfer(root,exported.hash!)).toThrow('TRANSFER_BUSY');
  unlinkSync(join(root,'.memory','runtime','state.sqlite-journal'));
  expect(importTransfer(root,exported.hash!)).toEqual({});
}));

test('export refuses a project without a database and an incomplete session scope',()=>project(root=>{
  expect(()=>exportTransfer(root)).toThrow('TRANSFER_SOURCE');
  const s=new MemoryStore(root); seed(s,2); s.close();
  mkdirSync(join(root,'.memory','runtime','scopes','f'.repeat(64)),{recursive:true});
  expect(()=>exportTransfer(root)).toThrow('TRANSFER_SOURCE');
}));

test('a preview joins independent tails, keeps both inputs and republishes only a known registry',()=>project(origin=>{
  let s=new MemoryStore(origin);const ids=seed(s,3);s.close();
  const first=exportTransfer(origin);
  project(root=>{
    copyFileSync(transferFile(origin),transferFile(root));importTransfer(root,first.hash!);
    s=new MemoryStore(root);commitOne(s,'local-policy','Do not log addresses.');s.close();
    s=new MemoryStore(origin);commitOne(s,'remote-policy','Retain audit IDs.');s.close();
    const incoming=exportTransfer(origin,first.hash);
    copyFileSync(transferFile(origin),transferFile(root));
    const file=join(root,'.memory/runtime/state.sqlite'),before=readFileSync(file);
    const review=prepareImport(root,incoming.hash!);
    expect(review.merge).toMatchObject({localOnly:1,incomingOnly:1,versions:1});
    expect(readFileSync(file).equals(before)).toBe(true);
    const {backup}=review.apply();
    expect(readFileSync(join(backup!,'.memory/runtime/state.sqlite')).equals(before)).toBe(true);
    expect(readFileSync(join(backup!,'incoming.huimem')).equals(readFileSync(transferFile(root)))).toBe(true);
    const view=readFileSync(join(root,'.memory/RECORDS.md'),'utf8');
    expect(view).toContain('local-policy');expect(view).toContain('remote-policy');
    const restored=new MemoryStore(root);
    try {
      expect(restored.current('local-policy')?.source.quote).toBe('Do not log addresses.');
      expect(restored.current('remote-policy')?.source.quote).toBe('Retain audit IDs.');
      expect(restored.episode(ids[0])?.text).toBe('Original message 0');
      expect(learningReport(restored).reviewedBatches).toBe(1);
      expect(learningNext(restored).sources.map(x=>x.text)).toEqual(['Retain audit IDs.','Do not log addresses.']);
    } finally {restored.close();}
    expect(exportTransfer(root,incoming.hash).episodes).toBe(5);
  });
}));

test('a changed checkout or incoming file invalidates confirmation, including a manual RECORDS edit',()=>project(source=>{
  const s=new MemoryStore(source);commitOne(s,'policy','Signed only.');s.close();
  const first=exportTransfer(source);
  project(root=>{
    copyFileSync(transferFile(source),transferFile(root));importTransfer(root,first.hash!);
    const extra=new MemoryStore(source);commitOne(extra,'new','No exceptions.');extra.close();
    const second=exportTransfer(source,first.hash);
    copyFileSync(transferFile(source),transferFile(root));
    let preview=prepareImport(root,second.hash!);
    const later=new MemoryStore(root);later.capture('other','user','Concurrent work.');later.close();
    const db=join(root,'.memory/runtime/state.sqlite'),before=readFileSync(db);
    expect(()=>preview.apply()).toThrow('TRANSFER_CHANGED');
    preview=prepareImport(root,second.hash!);
    writeFileSync(transferFile(root),'changed');
    expect(()=>preview.apply()).toThrow('TRANSFER_CHANGED');
    copyFileSync(transferFile(source),transferFile(root));
    const records=join(root,'.memory/RECORDS.md');
    writeFileSync(records,'Handwritten notes.');
    expect(()=>prepareImport(root,second.hash!)).toThrow('TRANSFER_CONFLICT');
    expect(readFileSync(records,'utf8')).toBe('Handwritten notes.');
    expect(readFileSync(db).equals(before)).toBe(true);
  });
}));

test('a stale snapshot cannot roll back newer local work or replace a competing Wiki page',()=>project(root=>{
  let s=new MemoryStore(root);seed(s,2);s.close();
  const wiki=join(root,'.memory/wiki');
  mkdirSync(wiki);
  const page=join(wiki,'setup.md');
  writeFileSync(page,'First instructions.');
  const old=exportTransfer(root);
  s=new MemoryStore(root);commitOne(s,'newer','Newer instructions.');s.close();
  const db=join(root,'.memory/runtime/state.sqlite'),before=readFileSync(db);
  expect(prepareImport(root,old.hash!).changed).toBe(false);
  writeFileSync(page,'Different instructions.');
  expect(()=>prepareImport(root,old.hash!)).toThrow('TRANSFER_DIVERGED');
  expect(readFileSync(page,'utf8')).toBe('Different instructions.');
  expect(readFileSync(db).equals(before)).toBe(true);
}));

test('different wording on one accepted source requires a second choice and keeps the original database',()=>project(a=>{
  let s=new MemoryStore(a);
  const quote='Use a signed build.',episode=s.capture('shared','user',quote);
  s.close();
  const initial=exportTransfer(a);
  project(b=>{
    copyFileSync(transferFile(a),transferFile(b));importTransfer(b,initial.hash!);
    for(const [root,text] of [[a,'Sign builds.'],[b,'Builds must be signed.']]) {
      s=new MemoryStore(root);
      s.commit('wording-'+text,[{id:'signing',kind:'decision',status:'accepted',rationale:quote,source:{episode,quote},text,expectedVersion:0}],'Signing');
      s.close();
    }
    const snapshot=exportTransfer(a,initial.hash);
    copyFileSync(transferFile(a),transferFile(b));
    const db=join(b,'.memory/runtime/state.sqlite'),before=readFileSync(db);
    const plan=prepareImport(b,snapshot.hash!);
    expect(plan.merge?.alternatives.join()).toContain('signing');
    expect(()=>plan.apply()).toThrow('TRANSFER_CONFIRM');
    expect(readFileSync(db).equals(before)).toBe(true);
    const result=plan.apply({acceptAlternatives:true});
    expect(readFileSync(join(result.backup!,'.memory/runtime/state.sqlite')).equals(before)).toBe(true);
    s=new MemoryStore(b,{readOnly:true});
    try {expect(s.current('signing')?.text).toBe('Sign builds.');} finally {s.close();}
  });
}));
