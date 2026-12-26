import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { listArchives, packSession, unpackSession, type Transport } from '../src/memory/session-transport';

const native=Bun.which('omp')?test:test.skip;
const id='01a2b406-4f74-702b-b0e0-8d46f0dff72b';
const hash=(bytes:Uint8Array|string)=>createHash('sha256').update(bytes).digest('hex');
async function sample(run:(source:Transport,target:Transport,file:string,archiveDir:string)=>Promise<void>) {
  const base=mkdtempSync(join(tmpdir(),'huimem-native-'));
  try {
    const profile=(name:string):Transport=>{
      const root=join(base,name+' checkout'),agentDir=join(base,name+' profile'),sessionDir=join(agentDir,'sessions','project');
      mkdirSync(sessionDir,{recursive:true});mkdirSync(root);
      return {root,agentDir,sessionDir,currentId:'another',ready:()=>true,verify:async(file,_,expected)=>{
        const rows=readFileSync(file,'utf8').trim().split('\n').map(l=>JSON.parse(l));
        expect(rows.find(e=>e.type==='session')).toMatchObject({id:expected,cwd:root});
        return hash(JSON.stringify(rows.find(e=>e.type==='message').message));
      }};
    };
    const source=profile('A'),target=profile('B'),timestamp='2026-03-04T10:00:00.000Z';
    const file=join(source.sessionDir,`2026-03-04T10-00-00-000Z_${id}.jsonl`);
    writeFileSync(file,[{type:'session',version:3,id,timestamp,cwd:source.root},
      {type:'message',id:'ab123cd4',parentId:null,timestamp,message:{role:'user',timestamp:Date.parse(timestamp),content:'Native message'}}]
      .map(e=>JSON.stringify(e)+'\n').join(''));
    await run(source,target,file,join(source.root,'.memory','omp-sessions'));
  } finally {rmSync(base,{recursive:true,force:true});}
}

test('current session, files outside the session bucket and linked journals cannot be exported',()=>sample(async(s,_,file,dir)=>{
  await expect(packSession({...s,currentId:id},id,file)).rejects.toThrow('SESSION_BUSY');
  await expect(packSession(s,id,join(s.root,basename(file)))).rejects.toThrow('SESSION_UNAVAILABLE');
  const link=join(s.root,'other-bucket');
  symlinkSync(s.sessionDir,link,'junction');
  await expect(packSession({...s,sessionDir:link},id,join(link,basename(file)))).rejects.toThrow('SCOPE_PATH');
  expect(existsSync(dir)).toBe(false);
}));

test('list skips links and foreign names; changed bytes of equal size are refused before extraction',()=>sample(async(s,_,file,dir)=>{
  mkdirSync(dir,{recursive:true});
  const a={id,hash:hash('raw'),bytes:3};
  writeFileSync(join(dir,`${id}-${a.hash}.tar`),'bad');
  writeFileSync(join(dir,'notes.txt'),'x');
  linkSync(file,join(dir,`${id}-${'b'.repeat(64)}.tar`));
  expect(listArchives(s.root)).toEqual([a]);
  await expect(unpackSession({...s,currentId:id},a)).rejects.toThrow('SESSION_BUSY');
  await expect(unpackSession(s,a)).rejects.toThrow('SESSION_CORRUPT');
  expect(readdirSync(s.sessionDir)).toEqual([basename(file)]);
}));

native('real OMP roundtrip through a second checkout; reject a duplicate in any profile bucket',()=>sample(async(s,t,file,dir)=>{
  const a=await packSession(s,id,file),tar=join(dir,`${id}-${a.hash}.tar`);
  expect(hash(readFileSync(tar))).toBe(a.hash);
  expect(listArchives(s.root)).toEqual([a]);
  cpSync(dir,join(t.root,'.memory','omp-sessions'),{recursive:true});
  const landed=await unpackSession(t,a);
  expect(await t.verify(landed,'',id)).toBe(await s.verify(file,'',id));
  const initial=hash(readFileSync(landed));
  await expect(unpackSession(t,a)).rejects.toThrow('SESSION_EXISTS');
  expect(hash(readFileSync(landed))).toBe(initial);
  writeFileSync(tar,'damaged');
  await expect(packSession(s,id,file)).rejects.toThrow('SESSION_CORRUPT');
  expect(readFileSync(tar,'utf8')).toBe('damaged');
}),30000);

native('session switch during verification leaves no published archive',()=>sample(async(s,_,file)=>{
  let current=true;
  await expect(packSession({...s,ready:()=>current,verify:async(...args)=>{current=false;return s.verify(...args);}},id,file)).rejects.toThrow('SESSION_CHANGED');
  expect(listArchives(s.root)).toEqual([]);
}),15000);
