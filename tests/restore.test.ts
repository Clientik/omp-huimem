import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/memory/core';
import { learningComplete, learningNext, learningStatus, openReview } from '../src/memory/learning';
import { restoreProjectBackup } from '../src/memory/restore';

function fixture(fn:(s:MemoryStore,root:string,backup:string,db:string)=>void) {
  const dir=mkdtempSync(join(tmpdir(),'huimem-restore-')),root=join(dir,'checkout'),backup=join(dir,'offline','.memory');
  mkdirSync(join(root,'.memory'),{recursive:true});
  writeFileSync(join(root,'.memory','MEMORY.md'),'Human project notes');
  writeFileSync(join(root,'.memory','RECORDS.md'),'Remote snapshot');
  mkdirSync(join(backup,'runtime'),{recursive:true});
  const s=new MemoryStore(join(dir,'original'));
  try {fn(s,root,backup,join(root,'.memory','runtime','state.sqlite'));}
  finally {s.close();rmSync(dir,{recursive:true,force:true});}
}
function snapshot(s:MemoryStore,backup:string) {
  const src=join(s.root,'.memory','runtime','state.sqlite'),dst=join(backup,'runtime','state.sqlite');
  for(const suffix of ['','-wal']) copyFileSync(src+suffix,dst+suffix);
  return dst;
}
function seed(s:MemoryStore) {
  s.db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
  const ids=Array.from({length:10},(_,i)=>s.capture('seed','user','Original message '+i));
  const offer=learningNext(s);
  learningComplete(s,{id:offer.id!,outcome:'nothing-durable',summary:'No lasting requirement.',records:[]});
  return ids;
}

test('offline WAL is folded into one project database; original IDs, review boundary, local documents and backup bytes survive',()=>fixture((s,root,backup,db)=>{
  const ids=seed(s),src=snapshot(s,backup),wal=readFileSync(src+'-wal'),main=readFileSync(src);
  expect(wal.length).toBeGreaterThan(32);
  restoreProjectBackup(root,backup);
  expect(readdirSync(join(root,'.memory','runtime'))).toEqual(['state.sqlite']);
  expect(readFileSync(src)).toEqual(main);
  expect(readFileSync(src+'-wal')).toEqual(wal);
  expect(existsSync(src+'-shm')).toBe(false);
  expect(readFileSync(join(root,'.memory','MEMORY.md'),'utf8')).toBe('Human project notes');
  expect(readFileSync(join(root,'.memory','RECORDS.md'),'utf8')).toBe('Remote snapshot');
  const reader=new MemoryStore(root,{readOnly:true});
  try {
    expect(learningStatus(reader)).toMatchObject({reviewedBatches:1,pendingSources:2});
    expect(learningNext(reader).sources.map(x=>x.id)).toEqual(ids.slice(8));
    expect(reader.episode(ids[0])?.text).toBe('Original message 0');
  } finally {reader.close();}
  expect(()=>restoreProjectBackup(root,backup)).toThrow('RESTORE_TARGET');
  expect(existsSync(db)).toBe(true);
}));

test('restore refuses partial local history, a journal or redirected paths without touching either repository',()=>fixture((s,root,backup,db)=>{
  seed(s);const src=snapshot(s,backup);
  mkdirSync(join(root,'.memory','runtime'));
  for(const suffix of ['','-wal','-shm','-journal']) {
    writeFileSync(db+suffix,'preserve');
    expect(()=>restoreProjectBackup(root,backup)).toThrow('RESTORE_TARGET');
    expect(readFileSync(db+suffix,'utf8')).toBe('preserve');
    rmSync(db+suffix);
  }
  expect(()=>restoreProjectBackup(root,'.memory')).toThrow('RESTORE_BACKUP');
  const link=join(root,'linked');symlinkSync(backup,link,process.platform==='win32'?'junction':'dir');
  expect(()=>restoreProjectBackup(root,link)).toThrow('SCOPE_PATH');
  writeFileSync(src+'-journal','incomplete');
  expect(()=>restoreProjectBackup(root,backup)).toThrow('RESTORE_BACKUP');
  expect(existsSync(db)).toBe(false);
}));

test('a foreign database or broken WAL is never installed',()=>fixture((s,root,backup,db)=>{
  const foreign=new Database(join(backup,'runtime','state.sqlite'),{create:true});
  try {foreign.exec('CREATE TABLE unrelated(id)');} finally {foreign.close();}
  expect(()=>restoreProjectBackup(root,backup)).toThrow('FOREIGN_SCHEMA');
  seed(s);const src=snapshot(s,backup);
  writeFileSync(src+'-wal','invalid WAL');
  expect(()=>restoreProjectBackup(root,backup)).toThrow('RESTORE_CHECKPOINT');
  expect(existsSync(db)).toBe(false);
  expect(readdirSync(join(root,'.memory','runtime'))).toEqual([]);
}));

for(const damage of ['open review','changed original','lost receipt']) test(`restore refuses ${damage} before publishing`,()=>fixture((s,root,backup,db)=>{
  const ids=seed(s);
  if(damage==='open review') openReview(s,'all',false);
  else if(damage==='changed original') s.db.query('UPDATE episodes SET text=? WHERE id=?').run('changed',ids[7]);
  else s.db.exec("DELETE FROM meta WHERE key GLOB 'learning.v1.receipt:*'");
  snapshot(s,backup);
  expect(()=>restoreProjectBackup(root,backup)).toThrow(damage==='open review'?'RESTORE_REVIEW_ACTIVE':'LEARN_STATE');
  expect(existsSync(db)).toBe(false);
  expect(readdirSync(join(root,'.memory','runtime'))).toEqual([]);
}));
