import { expect,test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { MemoryStore } from '../src/memory/core';
import { pairFor, enroll, setPaused, readPair, type Pair } from '../src/sync/profile';
import { exchange, plan } from '../src/sync/exchange';
import { Wire } from '../src/sync/wire';
import { UiLanguage } from '../src/ui/language';
import { peerScreen } from '../src/ui/peer-screen';

function checkout(base:string,name:string){
  const root=join(base,name+' checkout'),agentDir=join(base,name+' agent'),sessionDir=join(agentDir,'sessions','test');
  mkdirSync(join(root,'.memory','runtime'),{recursive:true});
  mkdirSync(sessionDir,{recursive:true});
  writeFileSync(join(root,'.memory/MEMORY.md'),'Human instructions');
  return {root,agentDir,sessionDir};
}
const db=(root:string)=>join(root,'.memory/runtime/state.sqlite');
function append(root:string,text:string){
  const s=new MemoryStore(root);try{return s.capture('seed','user',text);}finally{s.close();}
}
async function isolated(run:(a:Pair,b:Pair)=>Promise<void>){
  const base=mkdtempSync(join(tmpdir(),'huimem-devices-'));
  try {
    const a=checkout(base,'first'),b=checkout(base,'second');
    append(a.root,'Original source');copyFileSync(db(a.root),db(b.root));
    const receiver=enroll(b),sender=enroll(a,{host:'work-pc',id:receiver.id});
    await run(sender,receiver);
  } finally {rmSync(base,{recursive:true,force:true});}
}
async function sync(a:Pair,b:Pair){
  const one=new PassThrough(),two=new PassThrough();
  const ends=await Promise.allSettled([exchange(a,new Wire(two,one)).finally(()=>one.end()),exchange(b,new Wire(one,two)).finally(()=>two.end())]);
  for(const end of ends) if(end.status==='rejected') throw end.reason;
}

test('enrollment is local to both the profile and checkout and cannot be granted by a project setting',()=>isolated(async(a,b)=>{
  const other=checkout(a.dir,'foreign');
  writeFileSync(join(other.root,'.memory/settings.json'),JSON.stringify({peer:{host:'my-host',id:b.id}}));
  expect(pairFor(other.root,other.agentDir)).toBeUndefined();
  expect(()=>enroll(other,{id:a.id,host:'-oProxyCommand=wrong'})).toThrow('SYNC_HOST');
  expect(()=>enroll({...other,agentDir:other.root})).toThrow('SYNC_PROFILE');
  expect(()=>enroll({...other,sessionDir:b.sessionDir})).toThrow('SYNC_PROFILE');
  expect(()=>readPair(a.agentDir,'../outside')).toThrow('SYNC_PAIR');
  renameSync(join(a.root,'.memory'),join(a.root,'old'));
  mkdirSync(join(a.root,'.memory'));
  writeFileSync(join(a.root,'.memory/MEMORY.md'),'Different repository');
  expect(()=>readPair(a.agentDir,a.id)).toThrow('SYNC_CHECKOUT');
}));

test('a paired project advances in either direction; a concurrent edit or pause never selects a winner',()=>isolated(async(a,b)=>{
  await sync(a,b);
  const first=append(a.root,'Agreed on A');
  await sync(a,b);
  const source=new MemoryStore(b.root);let second;
  try {expect(source.episode(first)?.text).toBe('Agreed on A');second=source.capture('seed','user','Added on B');}finally{source.close();}
  const before=readFileSync(db(a.root));setPaused(b,true);
  await expect(sync(a,b)).rejects.toThrow();expect(readFileSync(db(a.root))).toEqual(before);
  setPaused(readPair(b.agentDir,b.id),false);
  await sync(a,b);
  const dest=new MemoryStore(a.root);try {expect(dest.episode(second!)?.text).toBe('Added on B');}finally{dest.close();}
  await sync(a,b);
  append(a.root,'Local edit');append(b.root,'Remote edit');
  const local=readFileSync(db(a.root)),remote=readFileSync(db(b.root));
  await expect(sync(a,b)).rejects.toThrow('SYNC_CONFLICT');
  expect(readFileSync(db(a.root))).toEqual(local);expect(readFileSync(db(b.root))).toEqual(remote);
  expect(existsSync(join(a.root,'.memory/transfer.huimem'))).toBe(false);
  expect(existsSync(join(b.root,'.memory/omp-sessions'))).toBe(false);
}),30000);

test('first contact does not import a stranger or disclose a journal when the pair has no shared generation',()=>isolated(async(a,b)=>{
  append(b.root,'Other history');const original=readFileSync(db(a.root));
  await expect(sync(a,b)).rejects.toThrow('SYNC_INITIAL');
  expect(readFileSync(db(a.root))).toEqual(original);
}));

test('no timestamp wins: same length edits are a conflict; private transport rejects duplicate or malformed IDs',()=>{
  const memory='a'.repeat(64),entry={id:'0b951e8b-fa78-4953-8ef2-4328b728edb0',hash:memory,count:5};
  const left={memory,journals:[entry],base:memory};
  expect(()=>plan(left,{...left,journals:[{...entry,hash:'b'.repeat(64)}]})).toThrow('SESSION_CONFLICT');
  expect(()=>plan(left,{...left,journals:[entry,entry]})).toThrow('SYNC_PROTOCOL');
  expect(()=>plan(left,{...left,journals:[{...entry,id:'../foo'}]})).toThrow('SYNC_PROTOCOL');
  expect(()=>plan(left,{...left,memory:'b'.repeat(64),base:'c'.repeat(64)})).toThrow('SYNC_CONFLICT');
});

test('interrupted private upload never publishes a partial destination',async()=>{
  const temp=mkdtempSync(join(tmpdir(),'huimem-wire-')),dst=join(temp,'received');
  try {
    const s=new PassThrough(),w=new Wire(s,s);await w.send({bytes:12});s.end('short');
    await expect(w.receiveFile(dst)).rejects.toThrow('SYNC_TRUNCATED');
    expect(existsSync(dst)).toBe(false);
  }finally{rmSync(temp,{recursive:true,force:true});}
});

test('declining or leaving a pairing prompt grants no future export, including on a later visit',()=>isolated(async(a)=>{
  const project=checkout(a.dir,'consent');copyFileSync(db(a.root),db(project.root));
  const language=new UiLanguage(async()=>project.agentDir);
  let accept=false,ready=true;
  const ui={select:async()=> 'Create a pairing code here',confirm:async()=>accept,notify:()=>{}};
  const ctx={cwd:project.root,sessionManager:{getSessionDir:()=>project.sessionDir},ui};
  const visit=()=>peerScreen(ctx,language,project.agentDir,()=>ready);
  await visit();expect(pairFor(project.root,project.agentDir)).toBeUndefined();
  accept=true;ready=false;
  await visit();expect(pairFor(project.root,project.agentDir)).toBeUndefined();
  ready=true;
  await visit();expect(pairFor(project.root,project.agentDir)?.sessionDir).toBe(project.sessionDir);
}));

test('a tampered file or an overlong control frame is refused before it touches a local journal',async()=>{
  const temp=mkdtempSync(join(tmpdir(),'huimem-corrupt-')),dst=join(temp,'received');
  try {
    const stream=new PassThrough(),wire=new Wire(stream,stream);
    await wire.send({bytes:5});stream.write('wrong');await wire.send({sha256:'f'.repeat(64)});
    await expect(wire.receiveFile(dst)).rejects.toThrow('SYNC_CHECKSUM');
    expect(existsSync(dst)).toBe(false);
    stream.end(Buffer.from([255,255,255,255]));
    await expect(wire.read()).rejects.toThrow('SYNC_PROTOCOL');
  }finally{rmSync(temp,{recursive:true,force:true});}
});
