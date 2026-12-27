import { expect,test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/memory/core';
import { generation, receiveSnapshot, snapshot } from '../src/memory/transfer';

function copies(run:(a:string,b:string,file:string,backup:string,base:string)=>void){
  const tmp=mkdtempSync(join(tmpdir(),'huimem-two-')),a=join(tmp,'a'),b=join(tmp,'b');
  try {
    for(const root of [a,b]){
      mkdirSync(join(root,'.memory/wiki'),{recursive:true});mkdirSync(join(root,'.memory/runtime'));
      writeFileSync(join(root,'.memory/MEMORY.md'),'notes');writeFileSync(page(root),'old');
    }
    const s=new MemoryStore(a);s.capture('seed','user','original');s.close();
    copyFileSync(db(a),db(b));run(a,b,join(tmp,'private.huimem'),join(tmp,'backup'),generation(a));
  } finally {rmSync(tmp,{recursive:true,force:true});}
}
const db=(root:string)=>join(root,'.memory/runtime/state.sqlite');
const page=(root:string)=>join(root,'.memory/wiki/topic.md');

test('an acknowledged Wiki can advance without disabling strict import checks or losing the old page',()=>copies((a,b,file,backup,base)=>{
  writeFileSync(page(a),'new');const next=generation(a);snapshot(a,file,next);
  expect(()=>receiveSnapshot(b,file,base,base,backup)).toThrow('SYNC_CHANGED');
  expect(readFileSync(page(b),'utf8')).toBe('old');
  receiveSnapshot(b,file,base,next,backup);
  expect(readFileSync(page(b),'utf8')).toBe('new');
  expect(readFileSync(page(join(backup,readdirSync(backup)[0])),'utf8')).toBe('old');
  expect(existsSync(join(a,'.memory/transfer.huimem'))).toBe(false);
}));

test('a removed page, unexpected local change and uncheckpointed writer never get overwritten',()=>copies((a,b,file,backup,base)=>{
  unlinkSync(page(a));const next=generation(a);snapshot(a,file,next);
  expect(()=>receiveSnapshot(b,file,base,next,backup)).toThrow('SYNC_CONFLICT');
  writeFileSync(page(b),'manual change');
  expect(()=>receiveSnapshot(b,file,base,next,backup)).toThrow('SYNC_CHANGED');
  expect(readFileSync(page(b),'utf8')).toBe('manual change');
  const s=new MemoryStore(b);
  try {s.capture('active','user','held WAL');expect(()=>generation(b)).toThrow('TRANSFER_BUSY');}finally{s.close();}
}));

test('a valid older snapshot cannot undo a newer local history even if a stale baseline is supplied',()=>copies((a,b,file,backup,base)=>{
  snapshot(a,file,base);const s=new MemoryStore(b);const id=s.capture('chat','user','keep me');s.close();
  expect(()=>receiveSnapshot(b,file,generation(b),base,backup)).toThrow('TRANSFER_DIVERGED');
  const t=new MemoryStore(b,{readOnly:true});try{expect(t.episode(id)?.text).toBe('keep me');}finally{t.close();}
}));
