import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, lstatSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { SESSION_ID } from '../memory/native-links';
import { guardScopePath, isWithinScope, privateScopeDirectory } from '../memory/scopes';
import { omp, requireAbsent } from '../memory/session-transport';
import { readPrivate, writePrivate } from './profile';

export type JournalContext={root:string;agentDir:string;sessionDir:string;dir:string};
export type Journal={id:string;count:number;hash:string};
const stat=(path:string)=>lstatSync(guardScopePath(path),{throwIfNoEntry:false});
function files(ctx:JournalContext){
  const dir=guardScopePath(ctx.sessionDir),found=new Map<string,string>();
  if(dirname(dir)!==join(ctx.agentDir,'sessions')) throw new Error('SESSION_PROJECT');
  if(!stat(dir)) return found;
  for(const name of readdirSync(dir).sort()){
    const id=name.slice(-42,-6);
    if(!name.endsWith(`_${id}.jsonl`) || !SESSION_ID.test(id)) continue;
    if(found.has(id)) throw new Error('SESSION_CONFLICT');
    found.set(id,join(dir,name));
  }
  return found;
}
export async function idle(ctx:JournalContext){
  const ids=[...files(ctx).keys()];
  for(let i=0;i<ids.length;i+=256){
    const result=JSON.parse(await omp(ctx.agentDir,['lease','--json','--',...ids.slice(i,i+256)]));
    if(!Array.isArray(result?.held) || !Array.isArray(result.unknown)) throw new Error('SESSION_UNAVAILABLE');
    if(result.held.length || result.unknown.length) throw new Error('SESSION_BUSY');
  }
}
function stamp(path:string){
  const info=lstatSync(guardScopePath(path),{bigint:true});
  if(!info.isFile() || info.nlink!==1n) throw new Error('SCOPE_PATH');
  return [basename(path),info.dev,info.ino,info.size,info.ctimeNs,info.mtimeNs].join(':');
}
function same(a:Journal,b:Journal){return a.id===b.id && a.hash===b.hash && a.count===b.count;}

// JSONL is delimited by LF. Bun's readline also splits U+2028 and U+2029,
// which are legal characters inside an OMP message.
async function* lines(file:string){
  let rest='';
  for await(const chunk of createReadStream(file,{encoding:'utf8',highWaterMark:256*1024})){
    let start=0;
    for(let i=chunk.indexOf('\n');i>=0;i=chunk.indexOf('\n',start)){
      const line=rest+chunk.slice(start,i);
      rest='';start=i+1;
      yield line.endsWith('\r')?line.slice(0,-1):line;
    }
    rest+=chunk.slice(start);
  }
  if(rest) yield rest;
}

// Native pack/unpack may reorder nested compaction fields and strip job UI
// widgets. Compare the data, not cached presentation or object key order.
function comparable(entry:any){
  if(entry.type==='message' && entry.message?.role==='toolResult'){
    const jobs=entry.message.details?.jobs;
    if(Array.isArray(jobs)) for(const job of jobs) if(job && typeof job==='object') delete job.widget;
  }
  return JSON.stringify(entry,(_,value)=>{
    if(!value || typeof value!=='object' || Array.isArray(value)) return value;
    const keys=Object.keys(value);
    if(keys.every((key,i)=>!i || keys[i-1]<key)) return value;
    return Object.fromEntries(keys.sort().map(key=>[key,value[key]]));
  });
}

// Native unpack rewrites the header (cwd, previousSessionFiles, title mirror)
// and appends a local arrival notice. Neither is an original conversation turn.
async function fingerprint(root:string,file:string,id:string,prefix?:Journal):Promise<Journal>{
  const before=stamp(file),hash=createHash('sha256');
  let header=false,count=0,first=true;
  for await(const line of lines(file)){
    if(!line) continue;
    const entry=JSON.parse(line);
    if(first && entry?.type==='title'){first=false;continue;}
    first=false;
    if(!header){
      if(entry?.type!=='session'||entry.id!==id||typeof entry.cwd!=='string'||!isAbsolute(entry.cwd)||relative(root,entry.cwd)!=='')
        throw new Error('SESSION_PROJECT');
      hash.update(JSON.stringify([id,entry.version,entry.timestamp])).update('\n');
      header=true;
    } else {
      if(typeof entry?.type!=='string' || entry.type==='session') throw new Error('SESSION_CORRUPT');
      if(entry.type==='custom_message' && entry.customType==='session-transfer' && entry.details?.kind==='arrived') continue;
      hash.update(comparable(entry)).update('\n');count++;
    }
    if(prefix && count===prefix.count && hash.copy().digest('hex')!==prefix.hash) throw new Error('SESSION_CONFLICT');
  }
  if(!header || before!==stamp(file)) throw new Error('SESSION_CHANGED');
  if(prefix && count<=prefix.count) throw new Error('SESSION_CONFLICT');
  return {id,count,hash:hash.digest('hex')};
}

type Cached={stamp:string;item:Journal};
export async function journals(ctx:JournalContext){
  const path=join(ctx.dir,'journals.json'),cache=readPrivate<Record<string,Cached>>(path,16*1024*1024)??{};
  const result:Journal[]=[];
  let changed=false;
  for(const [id,file] of files(ctx)){
    const key=stamp(file);
    if(cache[id]?.stamp!==key){
      cache[id]={stamp:key,item:await fingerprint(ctx.root,file,id)};changed=true;
    }
    result.push(cache[id].item);
  }
  if(changed) writePrivate(path,cache);
  return result;
}
function archive(ctx:JournalContext,file:string){
  if(!isWithinScope(guardScopePath(file),guardScopePath(ctx.dir))) throw new Error('SCOPE_PATH');
}
export async function pack(ctx:JournalContext,item:Journal,file:string){
  archive(ctx,file);
  if(stat(file)) throw new Error('SESSION_EXISTS');
  const source=files(ctx).get(item.id);
  if(!source) throw new Error('SESSION_MISSING');
  const before=stamp(source);
  if(!same(item,await fingerprint(ctx.root,source,item.id))) throw new Error('SESSION_CHANGED');
  await idle(ctx);
  await omp(ctx.agentDir,['pack',source,file]);
  if(stamp(source)!==before) throw new Error('SESSION_CHANGED');
}

export async function receive(ctx:JournalContext,item:Journal,file:string,previous?:Journal){
  archive(ctx,file);
  const source=stamp(file),local=files(ctx).get(item.id);
  if(!!previous!==!!local) throw new Error('SESSION_CHANGED');
  const old=local && stamp(local);
  if(local && previous){
    if(!same(previous,await fingerprint(ctx.root,local,item.id))) throw new Error('SESSION_CHANGED');
  } else requireAbsent(ctx,item.id);
  const trial=mkdtempSync(join(ctx.dir,'preflight-'));
  const bucket=join(trial,'sessions',basename(ctx.sessionDir));
  const unpack=async(profile:string,dir:string)=>{
    const path=await omp(profile,['unpack',file,'--cwd',ctx.root]);
    if(!isAbsolute(path) || dirname(guardScopePath(path))!==dir || !path.endsWith(`_${item.id}.jsonl`) ||
      local && basename(path)!==basename(local)) throw new Error('SESSION_CONFLICT');
    if(!same(item,await fingerprint(ctx.root,path,item.id,previous))) throw new Error('SESSION_CHANGED');
  };
  try {
    // OMP adds an arrival message to the destination. Feeding a later prefix
    // back over this notice creates a fork, even for an untouched mirror.
    // Prove the entire original prefix against an isolated native import first.
    await unpack(trial,bucket);
  } finally {rmSync(trial,{recursive:true,force:true});}
  if(local && previous){
    const backup=privateScopeDirectory(join(ctx.dir,'backups'));
    await pack(ctx,previous,join(backup,`${item.id}-${randomUUID()}.tar`));
  }
  await idle(ctx);
  if(stamp(file)!==source || local && stamp(local)!==old) throw new Error('SESSION_CHANGED');
  if(!local){
    requireAbsent(ctx,item.id);
    await unpack(ctx.agentDir,ctx.sessionDir);
    return;
  }
  // Keep the original and its sidecars recoverable during native unpack. A
  // competing writer must never be rolled back over, even on a failed import.
  const held=mkdtempSync(join(ctx.dir,'previous-')),saved=join(held,basename(local));
  const sidecars=local.slice(0,-6),savedDir=saved.slice(0,-6);
  if(stat(sidecars) && !stat(sidecars)?.isDirectory()) throw new Error('SCOPE_PATH');
  renameSync(local,saved);
  try {
    if(stat(sidecars)) renameSync(sidecars,savedDir);
    requireAbsent(ctx,item.id);
    await unpack(ctx.agentDir,ctx.sessionDir);
  } catch(error){
    if(!stat(local)){
      if(stat(savedDir) && !stat(sidecars)) renameSync(savedDir,sidecars);
      renameSync(saved,local);
    }
    throw error;
  }
  rmSync(held,{recursive:true,force:true});
}
