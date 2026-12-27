import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { SESSION_ID } from './native-links';
import { guardScopePath, isWithinScope } from './scopes';

export type Transport = {
  root:string; agentDir:string; sessionDir:string; currentId:string;
  ready:()=>boolean;
  verify:(file:string,blobDir:string,id:string)=>Promise<string>;
};
export type ArchiveEntry={id:string;hash:string;bytes:number};
const SHA=/^[0-9a-f]{64}$/;
const archives=(root:string)=>guardScopePath(join(root,'.memory','omp-sessions'));
const stat=(file:string)=>lstatSync(file,{throwIfNoEntry:false});
function current(ctx:Transport,id:string) {
  if(!ctx.ready()) throw new Error('SESSION_CHANGED');
  if(!SESSION_ID.test(id)) throw new Error('SESSION_UNAVAILABLE');
  if(id===ctx.currentId) throw new Error('SESSION_BUSY');
}

// Only the installed OMP handles its journal, tar format, blobs and leases.
// Never search the checkout for executables or run a command through a shell.
const execute=promisify(execFile);
export async function omp(agentDir:string,args:string[]) {
  const exe=/^omp(\.exe)?$/i.test(basename(process.execPath))?process.execPath:Bun.which('omp',{cwd:agentDir});
  if(!exe || !isAbsolute(exe) || !/^omp(\.exe)?$/i.test(basename(exe))) throw new Error('SESSION_UNAVAILABLE');
  const env:NodeJS.ProcessEnv={...process.env,PI_CODING_AGENT_DIR:guardScopePath(agentDir)};
  delete env.OMP_PROFILE;delete env.PI_PROFILE;
  try {
    const r=await execute(exe,['session',...args],{env,cwd:agentDir,encoding:'utf8',timeout:120_000,windowsHide:true});
    // Native pack can succeed with a warning and omit blobs, including ones
    // in tool results and subagents that are not huimem evidence.
    if(args[0]==='pack' && /referenced blob\(s\) are missing/i.test(r.stderr)) throw new Error('ATTACHMENT_MISSING');
    return r.stdout.trim();
  } catch(e) {
    if(e instanceof Error && e.message==='ATTACHMENT_MISSING') throw e;
    if(/another live omp process/i.test(String(e))) throw new Error('SESSION_BUSY');
    throw new Error('SESSION_UNAVAILABLE',{cause:e});
  }
}
async function checkLease(ctx:Transport,id:string) {
  const text=await omp(ctx.agentDir,['lease','--json','--',id]);
  let report;
  try { report=JSON.parse(text); } catch {throw new Error('SESSION_UNAVAILABLE');}
  if(!Array.isArray(report?.held)||!Array.isArray(report.unknown)) throw new Error('SESSION_UNAVAILABLE');
  if(report.held.length || report.unknown.length) throw new Error('SESSION_BUSY');
  current(ctx,id);
}
async function digest(file:string) {
  const sum=createHash('sha256');
  for await(const chunk of createReadStream(file)) sum.update(chunk);
  return sum.digest('hex');
}

// Native unpack normally replaces a local prefix or creates a fork. huimem
// accepts neither: check every bucket, not only the current project name.
export function requireAbsent(ctx:Pick<Transport,'agentDir'|'sessionDir'>,id:string) {
  const base=guardScopePath(join(ctx.agentDir,'sessions')),dirs=new Set([guardScopePath(ctx.sessionDir)]);
  if(stat(base)) for(const entry of readdirSync(base,{withFileTypes:true})) {
    if(entry.isSymbolicLink()) throw new Error('SCOPE_PATH');
    if(entry.isDirectory()) dirs.add(join(base,entry.name));
  }
  for(const dir of dirs) if(stat(dir) && readdirSync(dir).some(name=>name.endsWith(`_${id}.jsonl`))) throw new Error('SESSION_EXISTS');
}
async function unpackTo(ctx:Transport,archive:string,agentDir:string,id:string) {
  const file=await omp(agentDir,['unpack',archive,'--cwd',ctx.root]);
  if(!isAbsolute(file) || !isWithinScope(file,join(agentDir,'sessions')) || !basename(file).endsWith(`_${id}.jsonl`)) throw new Error('SESSION_CHANGED');
  const proof=await ctx.verify(file,join(agentDir,'blobs'),id);
  current(ctx,id);
  return {file,proof};
}

export function listArchives(root:string):ArchiveEntry[] {
  const dir=archives(root),items:ArchiveEntry[]=[];
  if(!stat(dir)) return items;
  for(const name of readdirSync(dir).sort()) {
    const id=name.slice(0,36),hash=name.slice(37,-4);
    if(!SESSION_ID.test(id)||!SHA.test(hash)||name!==`${id}-${hash}.tar`) continue;
    const st=stat(join(dir,name));
    if(st?.isFile() && st.nlink===1) items.push({id,hash,bytes:st.size});
  }
  return items;
}

export async function packSession(ctx:Transport,id:string,file:string):Promise<ArchiveEntry> {
  current(ctx,id);
  const source=guardScopePath(file),info=stat(source);
  if(dirname(source)!==guardScopePath(ctx.sessionDir)||!basename(source).endsWith(`_${id}.jsonl`)||!info?.isFile()||info.nlink!==1)
    throw new Error('SESSION_UNAVAILABLE');
  await checkLease(ctx,id);
  const proof=await ctx.verify(source,join(ctx.agentDir,'blobs'),id);
  current(ctx,id);
  const runtime=guardScopePath(join(ctx.root,'.memory','runtime'));
  mkdirSync(runtime,{recursive:true});
  const tar=join(runtime,`.session-${randomUUID()}.tar`),temp=mkdtempSync(join(tmpdir(),'huimem-preflight-'));
  try {
    await omp(ctx.agentDir,['pack',source,tar]);
    current(ctx,id);
    const trial=await unpackTo(ctx,tar,temp,id);
    if(trial.proof!==proof) throw new Error('SESSION_CHANGED');
    const hash=await digest(tar),bytes=stat(tar)!.size;
    current(ctx,id);
    const dir=archives(ctx.root),target=join(dir,`${id}-${hash}.tar`);
    mkdirSync(dir,{recursive:true});
    const existing=listArchives(ctx.root).find(a=>a.id===id);
    if(existing) {
      if(existing.hash!==hash) throw new Error('SESSION_CHANGED');
      if(existing.bytes!==bytes || await digest(target)!==hash) throw new Error('SESSION_CORRUPT');
      current(ctx,id);
      return existing;
    }
    // Atomic, no clobber even if a file appears after the preview.
    linkSync(tar,target);
    return {id,hash,bytes};
  } finally {rmSync(tar,{force:true});rmSync(temp,{recursive:true,force:true});}
}

export async function unpackSession(ctx:Transport,{id,hash,bytes}:ArchiveEntry):Promise<string> {
  current(ctx,id);
  if(!SHA.test(hash)) throw new Error('SESSION_UNAVAILABLE');
  const file=guardScopePath(join(archives(ctx.root),`${id}-${hash}.tar`)),info=stat(file);
  if(!info?.isFile() || info.nlink!==1 || info.size!==bytes) throw new Error('SESSION_CORRUPT');
  const temp=mkdtempSync(join(tmpdir(),'huimem-import-'));
  try {
    // Both invocations must read the very same checked bytes, even if a pull
    // replaces the checkout file between preflight and final installation.
    const tar=join(temp,'session.tar');
    await copyFile(file,tar,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE);
    if(await digest(tar)!==hash) throw new Error('SESSION_CORRUPT');
    current(ctx,id);
    requireAbsent(ctx,id);
    const trial=await unpackTo(ctx,tar,temp,id);
    await checkLease(ctx,id);
    requireAbsent(ctx,id);
    const result=await unpackTo(ctx,tar,ctx.agentDir,id);
    if(result.proof!==trial.proof) throw new Error('SESSION_CHANGED');
    return result.file;
  } finally {rmSync(temp,{recursive:true,force:true});}
}
