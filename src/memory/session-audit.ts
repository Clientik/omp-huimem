import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { MemoryStore, scrub } from './core';
import { guardScopePath, type EpisodeEvidence } from './scopes';
import { attachments, ENTRY_ID, LINK_PREFIX, parseLink, SESSION_ID, sourceMessage, textOf, type NativeLink } from './native-links';

type Visit=(file:string, visit:(entry:any)=>void, options:{maxBytes:number;onMalformedRecord:()=>void;throwIfMissing:true})=>Promise<unknown>;
export type NativeProject={root:string;sessionDir:string;blobDir:string;visit:Visit};
export async function nativeProject(ctx:any,agentDir:string):Promise<NativeProject> {
  const sessionDir=ctx.sessionManager?.getSessionDir?.();
  if(!sessionDir || !isAbsolute(sessionDir)) throw new Error('SESSION_UNAVAILABLE');
  const {visitEntriesFromFileStream:visit}=await import('@oh-my-pi/pi-coding-agent');
  if(typeof visit!=='function') throw new Error('SESSION_UNAVAILABLE');
  return {root:ctx.cwd,sessionDir:guardScopePath(sessionDir),blobDir:guardScopePath(join(agentDir,'blobs')),visit};
}

export function readLink(s:MemoryStore,id:string) {
  const row=s.db.query<{value:string},[string]>('SELECT value FROM meta WHERE key=?').get(LINK_PREFIX+id);
  return row?parseLink(row.value):undefined;
}

const digest=(bytes:string|Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const signature=(role:string,text:string,files:string[])=>digest(JSON.stringify([role,text,files]));
export function readLinks(s:MemoryStore) {
  const byEpisode=new Map<string,NativeLink>(),sessions=new Map<string,Map<string,string>>();
  const rows=s.db.query<{id:string;role:string;text:string;value:string},[number,string]>(
    `SELECT e.id,e.role,e.text,m.value FROM meta m LEFT JOIN episodes e ON e.id=substr(m.key,?) WHERE m.key GLOB ?`);
  for(const row of rows.iterate(LINK_PREFIX.length+1,LINK_PREFIX+'*')) {
    if(!row.id) throw new Error('SESSION_LINK');
    const link=parseLink(row.value);
    const pins=sessions.get(link.session)??new Map<string,string>();
    if(pins.has(link.entry)) throw new Error('SESSION_LINK');
    pins.set(link.entry,signature(row.role,row.text,link.files));
    sessions.set(link.session,pins);byEpisode.set(row.id,link);
  }
  const count=s.db.query<{n:number},[]>('SELECT COUNT(*) n FROM episodes').get()!.n;
  return {sessions,byEpisode,unlinked:count-byEpisode.size};
}
export type LinkIndex=ReturnType<typeof readLinks>;

// The operator verified this legacy match locally. Never reassign either
// endpoint or rewrite an episode (including its original role or timestamp).
export function bindOriginal(s:MemoryStore,episode:EpisodeEvidence,item:Awaited<ReturnType<typeof originalMessage>>) {
  const link:NativeLink={session:item.session,entry:item.entry,files:item.attachments.map(f=>f.hash)};
  s.db.transaction(()=>{
    const stored=s.episode(episode.id);
    if(stored?.text!==item.text || stored.role!==item.role || stored.time!==episode.time ||
       !(Math.abs(Date.parse(item.time)-Date.parse(stored.time))<=MemoryStore.DEDUP_WINDOW_MS)) throw new Error('SESSION_CHANGED');
    const index=readLinks(s);
    if(index.byEpisode.has(episode.id) || index.sessions.get(item.session)?.has(item.entry)) throw new Error('SESSION_LINK');
    s.db.query('INSERT INTO meta(key,value) VALUES (?,?)').run(LINK_PREFIX+episode.id,JSON.stringify(link));
  }).immediate();
}

// Only the host's current project bucket. Never accept a session filename from
// the project database, tool input or an imported archive.
function journals(p:NativeProject) {
  const files=new Map<string,string>();
  const dir=guardScopePath(p.sessionDir);
  if(!lstatSync(dir,{throwIfNoEntry:false})) return files;
  for(const name of readdirSync(dir).sort().reverse()) {
    if(!name.endsWith('.jsonl')) continue;
    const id=name.slice(name.lastIndexOf('_')+1,-6);
    if(!SESSION_ID.test(id)) continue;
    if(files.has(id)) throw new Error('SESSION_AMBIGUOUS');
    files.set(id,join(dir,name));
  }
  return files;
}

function blobFile(dir:string,hash:string,maxBytes=Infinity) {
  if(!hash) throw new Error('ATTACHMENT_FORMAT');
  const path=guardScopePath(join(dir,hash));
  const st=lstatSync(path,{throwIfNoEntry:false});
  if(!st) throw new Error('ATTACHMENT_MISSING');
  // Native OMP creates a second hard link named <hash>.<extension>. It
  // still reads the same bytes; verify the digest, not the link count.
  if(!st.isFile() || !st.size) throw new Error('ATTACHMENT_DAMAGED');
  if(st.size>maxBytes) throw new Error('ATTACHMENT_SIZE');
  return path;
}
function attachment(dir:string,ref:ReturnType<typeof attachments>[number]) {
  const {kind,mime,hash,inline}=ref;
  return {kind,mime,hash,async load(maxBytes=Infinity){
    if(inline && Buffer.byteLength(inline,'base64')>maxBytes) throw new Error('ATTACHMENT_SIZE');
    const data=inline?Buffer.from(inline,'base64'):await readFile(blobFile(dir,hash,maxBytes));
    if(data.length>maxBytes) throw new Error('ATTACHMENT_SIZE');
    if(!data.length || digest(data)!==hash) throw new Error('ATTACHMENT_DAMAGED');
    return data;
  }};
}

type Message={session:string;entry:string;role:string;text:string;time:string;files:ReturnType<typeof attachments>};
// OMP decodes its own journal. Work on one bounded prefix; never load the
// transcript into model context or resolve paths mentioned in its text.
async function visitMessages(p:NativeProject,file:string,id:string,each:(m:Message)=>void) {
  const st=lstatSync(guardScopePath(file),{throwIfNoEntry:false});
  if(!st?.isFile() || st.nlink!==1) throw new Error('SESSION_MISSING');
  let header=false,bad=false;
  const seen=new Set<string>();
  await p.visit(file,e=>{
    if(!header) {
      if(e.type!=='session'||e.id!==id||typeof e.cwd!=='string'||!isAbsolute(e.cwd)||relative(p.root,e.cwd)!=='') throw new Error('SESSION_PROJECT');
      header=true;return;
    }
    if(e.type==='session') throw new Error('SESSION_CORRUPT');
    const m=sourceMessage(e);
    if(m && !Number.isFinite(Date.parse(e.timestamp))) throw new Error('SESSION_CORRUPT');
    if(!m) return;
    if(seen.has(e.id)) throw new Error('SESSION_AMBIGUOUS');
    seen.add(e.id);
    each({session:id,entry:e.id,role:m.role,time:new Date(e.timestamp).toISOString(),text:scrub(textOf(m.content)),files:attachments(m)});
  },{throwIfMissing:true,maxBytes:st.size,onMalformedRecord:()=>{bad=true;}});
  if(!header||bad) throw new Error('SESSION_CORRUPT');
}

const counters=()=>({available:0,missing:0,damaged:0,unsupported:0,verified:0,broken:0});
type FileState='available'|'missing'|'damaged'|'unsupported';
async function checkBlob(dir:string,hash:string):Promise<FileState> {
  try {
    const sum=createHash('sha256');
    for await(const chunk of createReadStream(blobFile(dir,hash))) sum.update(chunk);
    return sum.digest('hex')===hash?'available':'damaged';
  } catch(e) {return e instanceof Error && e.message==='ATTACHMENT_MISSING'?'missing':'damaged';}
}
async function inspectSession(p:NativeProject,links:LinkIndex,file:string,id:string,cache:Map<string,FileState>) {
  const pins=links.sessions.get(id),counts=counters(),hashes=new Map<string,number>(),proof=createHash('sha256');
  await visitMessages(p,file,id,m=>{
    const sig=signature(m.role,m.text,m.files.map(f=>f.hash));
    proof.update(JSON.stringify([m.entry,sig]));
    if(pins?.get(m.entry)===sig) counts.verified++;
    for(const f of m.files) {
      if(!f.hash) counts.unsupported++;
      else if(f.inline) counts.available++;
      else hashes.set(f.hash,(hashes.get(f.hash)??0)+1);
    }
  });
  counts.broken=(pins?.size??0)-counts.verified;
  for(const [hash,n] of hashes) {
    const state=cache.get(hash)??await checkBlob(p.blobDir,hash);
    cache.set(hash,state);counts[state]+=n;
  }
  return {...counts,id,file,proof:proof.digest('hex')};
}

export async function verifySession(p:NativeProject,links:LinkIndex,file:string,id:string) {
  if(!links.sessions.has(id)) throw new Error('SESSION_UNLINKED');
  const r=await inspectSession(p,links,file,id,new Map());
  if(r.broken) throw new Error('SESSION_CHANGED');
  if(r.missing) throw new Error('ATTACHMENT_MISSING');
  if(r.damaged) throw new Error('ATTACHMENT_DAMAGED');
  if(r.unsupported) throw new Error('ATTACHMENT_FORMAT');
  return r.proof;
}

export async function auditProject(p:NativeProject,links:LinkIndex) {
  const files=journals(p),cache=new Map<string,FileState>(),totals=counters();
  const sessions:Array<Awaited<ReturnType<typeof inspectSession>> & {error?:string}>=[];
  for(const id of new Set([...files.keys(),...links.sessions.keys()])) {
    const file=files.get(id);
    try {
      if(!file) throw new Error('SESSION_MISSING');
      sessions.push(await inspectSession(p,links,file,id,cache));
    } catch(e) {
      const error=e instanceof Error && /^SESSION_[A-Z_]+$/.test(e.message)?e.message:'SESSION_UNAVAILABLE';
      sessions.push({...counters(),id,file:'',proof:'',broken:links.sessions.get(id)?.size??0,error});
    }
  }
  for(const row of sessions) for(const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k]+=row[k];
  return {...totals,sessions,unlinked:links.unlinked,unreadable:sessions.filter(s=>s.error).length};
}

const opened=(p:NativeProject,m:Message)=>({session:m.session,entry:m.entry,role:m.role,text:m.text,time:m.time,
  attachments:m.files.map(f=>attachment(p.blobDir,f))});
export async function originalMessage(p:NativeProject,episode:EpisodeEvidence,link?:NativeLink) {
  let match:Message|undefined,ambiguous=false;
  const files=journals(p);
  if(link&&!files.has(link.session)) throw new Error('SESSION_MISSING');
  for(const [session,file] of files) {
    if(link && link.session!==session) continue;
    await visitMessages(p,file,session,m=>{
      if(m.role!==episode.role||m.text!==episode.text) return;
      if(link) {
        if(link.entry!==m.entry || link.files.length!==m.files.length || m.files.some((f,i)=>f.hash!==link.files[i])) return;
      } else if(!(Math.abs(Date.parse(m.time)-Date.parse(episode.time))<=MemoryStore.DEDUP_WINDOW_MS)) return;
      if(match) ambiguous=true;
      match=m;
    });
  }
  if(ambiguous) throw new Error('SESSION_AMBIGUOUS');
  if(!match) throw new Error(link?'SESSION_CHANGED':'SESSION_MISSING');
  return opened(p,match);
}

// Legacy searches are opt-in. The address returned to the model pins the exact
// caption and ordered attachment set, not just a hit position in a moving list.
function address(m:Message) {
  return [m.session,m.entry,signature(m.role,m.text,m.files.map(f=>f.hash))].join('/');
}
export async function searchAttachments(p:NativeProject,query:string,offset:number,limit:number) {
  const terms=query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches:{id:string;time:string;caption:string;attachments:string[]}[]=[];
  let unreadable=0;
  for(const [id,file] of journals(p)) {
    const start=matches.length;
    try {
      await visitMessages(p,file,id,m=>{
        if(m.role!=='user'||!m.files.length) return;
        const text=m.text.toLowerCase();
        if(terms.every(word=>text.includes(word))) matches.push({id:address(m),time:m.time,caption:m.text.slice(0,320),attachments:m.files.map(f=>f.mime)});
      });
    } catch {matches.length=start;unreadable++;}
  }
  matches.sort((a,b)=>Date.parse(b.time)-Date.parse(a.time));
  return {hits:matches.slice(offset,offset+limit),nextOffset:offset+limit<matches.length?offset+limit:null,unreadable};
}
export async function locatedMessage(p:NativeProject,id:string) {
  const [session,entry]=id.split('/');
  if(!SESSION_ID.test(session)||!ENTRY_ID.test(entry)) throw new Error('ATTACHMENT_INPUT');
  const file=journals(p).get(session);
  if(!file) throw new Error('SESSION_MISSING');
  let match:Message|undefined;
  await visitMessages(p,file,session,m=>{
    if(m.role==='user' && m.entry===entry && address(m)===id) match=m;
  });
  if(!match) throw new Error('SESSION_CHANGED');
  return opened(p,match);
}
