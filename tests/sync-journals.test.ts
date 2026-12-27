import { expect,test } from 'bun:test';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname,join } from 'node:path';
import { journals,pack,receive,type JournalContext } from '../src/sync/journals';

const id='01a2b406-4f74-702b-b0e0-8d46f0dff72b',timestamp='2026-03-04T10:00:00.000Z';
const log=(c:JournalContext)=>join(c.sessionDir,`2026-03-04T10-00-00-000Z_${id}.jsonl`);
const msg=(id:string,parentId:string|null,content:string)=>JSON.stringify({type:'message',id,parentId,timestamp,message:{role:'user',timestamp:Date.parse(timestamp),content}})+'\n';
async function sample(run:(a:JournalContext,b:JournalContext)=>Promise<void>){
  const tmp=mkdtempSync(join(tmpdir(),'huimem-journals-'));
  try {
    const ctx=(name:string)=>{
      const root=join(tmp,name+' project'),agentDir=join(tmp,name+' profile'),dir=join(agentDir,'private'),sessionDir=join(agentDir,'sessions','chosen');
      for(const path of [root,dir,sessionDir]) mkdirSync(path,{recursive:true});
      return {root,agentDir,sessionDir,dir};
    };
    const a=ctx('first'),b=ctx('second');
    writeFileSync(log(a),JSON.stringify({type:'session',version:3,id,timestamp,cwd:a.root})+'\n'+msg('ab123cd4',null,'first message'));
    await run(a,b);
  }finally{rmSync(tmp,{recursive:true,force:true});}
}

test('JSONL preserves Unicode line and paragraph separators inside messages across stream chunks',()=>sample(async a=>{
  const body='a'.repeat(270000)+'\u2028ещё\u2029текст';
  appendFileSync(log(a),msg('cd1234ab','ab123cd4',body));
  const [before]=await journals(a);
  expect(before.count).toBe(2);
  writeFileSync(log(a),readFileSync(log(a),'utf8').replace('\u2029текст','\u2029изменение'));
  expect((await journals(a))[0].hash).not.toBe(before.hash);
}));

test('native reserialization keeps a shared prefix but changes to a job result still conflict',()=>sample(async(a,b)=>{
  const compact=(details:unknown)=>JSON.stringify({type:'compaction',details})+'\n';
  const result=(job:unknown)=>JSON.stringify({type:'message',message:{role:'toolResult',details:{jobs:[job]}}})+'\n';
  const start=readFileSync(log(a),'utf8').replace(JSON.stringify(a.root),JSON.stringify(b.root));
  appendFileSync(log(a),compact({summary:{text:'note',count:3}})+result({id:1,widget:{label:'running'},output:'first'}));
  const incoming=start+compact({summary:{count:3,text:'note'}});
  writeFileSync(log(b),incoming+result({id:1,output:'first'}));
  const [before]=await journals(a);
  expect(await journals(b)).toEqual([before]);
  writeFileSync(log(b),incoming+result({id:1,output:'another result'}));
  expect((await journals(b))[0].hash).not.toBe(before.hash);
}));

test('only the authorized OMP bucket is scanned and a cached journal is revalidated after replacement',()=>sample(async(a,b)=>{
  const other=join(a.agentDir,'sessions','other');mkdirSync(other);
  writeFileSync(join(other,`ignored_${id}.jsonl`),'foreign');
  const [before]=await journals(a);expect(before.id).toBe(id);
  appendFileSync(log(a),msg('cd1234ab','ab123cd4','second'));
  expect((await journals(a))[0].hash).not.toBe(before.hash);
  copyFileSync(log(a),log(b));await expect(journals(b)).rejects.toThrow('SESSION_PROJECT');
}));

(Bun.which('omp')?test:test.skip)('native session sync lands a new chat, extends a proven prefix and refuses divergent edits',()=>sample(async(a,b)=>{
  const first=(await journals(a))[0],file=join(a.dir,'one.tar');
  await pack(a,first,file);const trial=join(b.dir,'trial');mkdirSync(trial);
  const result=Bun.spawnSync([Bun.which('omp')!,'session','unpack',file,'--cwd',b.root],{cwd:trial,env:{...process.env,PI_CODING_AGENT_DIR:trial,OMP_PROFILE:'',PI_PROFILE:''}});
  expect(result.exitCode).toBe(0);
  const bucket=dirname(result.stdout.toString().trim());b.sessionDir=join(b.agentDir,bucket.slice(trial.length));
  const tar=join(b.dir,'incoming.tar');copyFileSync(file,tar);
  await receive(b,first,tar,undefined);expect(await journals(b)).toEqual([first]);
  appendFileSync(log(a),msg('cd1234ab','ab123cd4','second'));
  const next=(await journals(a))[0],two=join(a.dir,'two.tar');await pack(a,next,two);copyFileSync(two,tar);
  await receive(b,next,tar,first);expect(readFileSync(log(b),'utf8')).toContain('second');
  expect(readdirSync(join(b.dir,'backups')).some(x=>x.endsWith('.tar'))).toBe(true);
  appendFileSync(log(b),msg('ccddee12','cd1234ab','my edit'));
  appendFileSync(log(a),msg('efe314ab','cd1234ab','their edit')+msg('def14321','efe314ab','more'));
  const changed=(await journals(a))[0],three=join(a.dir,'three.tar');await pack(a,changed,three);copyFileSync(three,tar);
  const old=readFileSync(log(b),'utf8');await expect(receive(b,changed,tar,(await journals(b))[0])).rejects.toThrow('SESSION_CONFLICT');
  expect(readFileSync(log(b),'utf8')).toBe(old);expect(existsSync(join(a.root,'.memory/omp-sessions'))).toBe(false);
}),30000);
