import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { RECORDS_PATH, stageProjection, syncProjection } from './projection';
import { reconcileDatabase } from './reconcile';
import { validateBackup } from './restore';
import { guardScopePath, isWithinScope, privateScopeDirectory } from './scopes';
import { PLUGIN_VERSION } from './version';

// Both private recovery and Git snapshots use the same validated page images.
// Only an explicit comparison may reconcile two histories on isolated copies.
export const TRANSFER_PATH = '.memory/transfer.huimem';

export type TransferSummary = {exists:boolean; hash?:string; bytes:number; sessions:number; episodes:number; records:number};
type Entry = {kind:'db'|'wiki'; scope:string; name:string; bytes:number; sha256:string};
type ReadEntry = Entry & {offset:number};

const MAGIC='HUIMEMX1', FORMAT=1;
const MAX_FILE=512*1024*1024, MAX_DB=256*1024*1024, MAX_WIKI=64*1024, MAX_ENTRIES=512, MAX_HEADER=64*1024;
const SCOPE_PATTERN=/^(?:project|session:[0-9a-f]{64})$/;
const WIKI_PATTERN=/^[a-z0-9][a-z0-9_-]{0,79}\.md$/;
// These tables are regenerated or bounded rolling logs. The mutable learning
// cursor is checked separately; all immutable receipts must survive unchanged.
const derived=new Set(['health','projection','events','context_receipts','retrieval_receipts']);
const volatile="('schema','plugin','upgradeFrom','learning.v1')";
const stat=(path:string)=>lstatSync(path,{throwIfNoEntry:false});
const fail=(code:string,detail:string):never=>{throw new Error(`${code}: ${detail}`);};
const digest=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');

function scopeRoot(root:string, scope:string):string {
  if(scope==='project') return root;
  if(!SCOPE_PATTERN.test(scope)) return fail('TRANSFER_CORRUPT',`unknown memory scope "${scope}" in the transfer file`);
  return join(root,'.memory','runtime','scopes',scope.slice('session:'.length));
}
function entryPath(root:string, entry:Entry):string {
  const base=scopeRoot(root,entry.scope);
  if(entry.kind==='db') {
    if(entry.name!=='state.sqlite') return fail('TRANSFER_CORRUPT',`unexpected database name "${entry.name}" in the transfer file`);
    return join(base,'.memory','runtime','state.sqlite');
  }
  if(!WIKI_PATTERN.test(entry.name)) return fail('TRANSFER_CORRUPT',`unexpected Wiki page name "${entry.name}" in the transfer file`);
  return join(base,'.memory','wiki',entry.name);
}

// ---------- container ----------

function readContainer(path:string):{hash:string; buffer:Buffer; entries:ReadEntry[]} {
  const st=stat(path);
  if(!st || !st.isFile()) return fail('TRANSFER_MISSING','no .memory/transfer.huimem snapshot file in this project');
  if(st.size>MAX_FILE) fail('TRANSFER_LIMIT',`the transfer file exceeds its ${MAX_FILE/1024/1024} MiB limit`);
  const buffer=readFileSync(path);
  if(buffer.length<1024 && buffer.toString('utf8').startsWith('version https://git-lfs.github.com/spec/v1'))
    fail('GIT_LFS_POINTER','run git lfs pull to download the actual snapshot');
  if(buffer.length<12 || buffer.subarray(0,8).toString('latin1')!==MAGIC)
    fail('TRANSFER_CORRUPT','the file is not a huimem transfer snapshot');
  const headerLength=buffer.readUInt32LE(8);
  if(headerLength>MAX_HEADER || buffer.length<12+headerLength) fail('TRANSFER_CORRUPT','the transfer header is damaged');
  let header:{format?:unknown; entries?:unknown};
  try {header=JSON.parse(buffer.subarray(12,12+headerLength).toString('utf8'));}
  catch {return fail('TRANSFER_CORRUPT','the transfer header is not valid JSON');}
  if(!header || typeof header!=='object') return fail('TRANSFER_CORRUPT','missing transfer header');
  if(header.format!==FORMAT) fail('TRANSFER_UNSUPPORTED','unsupported snapshot version; check the huimem version on both devices');
  if(!Array.isArray(header.entries) || header.entries.length>MAX_ENTRIES) return fail('TRANSFER_CORRUPT','the transfer entry list is invalid');
  const seen=new Set<string>(), databases=new Set<string>();
  const entries:ReadEntry[]=[]; let offset=12+headerLength;
  for(const raw of header.entries) {
    if(!raw || typeof raw!=='object' || (raw.kind!=='db'&&raw.kind!=='wiki') || typeof raw.scope!=='string' || typeof raw.name!=='string'
      || !Number.isSafeInteger(raw.bytes)||raw.bytes<0||raw.bytes>(raw.kind==='db'?MAX_DB:MAX_WIKI)
      || typeof raw.sha256!=='string'||!/^[0-9a-f]{64}$/.test(raw.sha256))
      fail('TRANSFER_CORRUPT','a transfer entry is invalid');
    const path=entryPath('.',raw);
    if(seen.has(path)) fail('TRANSFER_CORRUPT','duplicate transfer entry');
    seen.add(path);
    if(raw.kind==='db') databases.add(raw.scope);
    if(offset+raw.bytes>buffer.length) fail('TRANSFER_CORRUPT','the transfer file is truncated');
    if(digest(buffer.subarray(offset,offset+raw.bytes))!==raw.sha256)
      fail('TRANSFER_CORRUPT',`${raw.scope}/${raw.name} does not match its recorded checksum`);
    entries.push({...raw,offset}); offset+=raw.bytes;
  }
  if(offset!==buffer.length) fail('TRANSFER_CORRUPT','the transfer file has unexpected trailing bytes');
  if(!databases.has('project') || entries.some(e=>!databases.has(e.scope)))
    fail('TRANSFER_CORRUPT','missing project or session database');
  return {hash:digest(buffer),buffer,entries};
}
const blobOf=(container:{buffer:Buffer},entry:ReadEntry)=>container.buffer.subarray(entry.offset,entry.offset+entry.bytes);

function containerHeader(entries:Entry[]):Buffer {
  const headerJson=JSON.stringify({format:FORMAT,plugin:PLUGIN_VERSION,created:new Date().toISOString(),entries});
  const header=Buffer.from(headerJson,'utf8');
  if(header.length>MAX_HEADER) fail('TRANSFER_LIMIT','the transfer entry list is too large');
  const buffer=Buffer.allocUnsafe(12+header.length);
  buffer.write(MAGIC,0,'latin1');
  buffer.writeUInt32LE(header.length,8);
  header.copy(buffer,12);
  return buffer;
}

// ---------- source snapshots ----------

// SQLite supplies the logical database including committed WAL pages. Never
// combine separate copies of a live main file and a moving journal.
function snapshotImage(path:string,label:string) {
  if(stat(path+'-journal')) fail('TRANSFER_BUSY',`${label} has an open journal; close all writers first`);
  for(const suffix of ['','-wal','-shm']) {
    const st=stat(path+suffix);
    if(st && (!st.isFile() || st.nlink!==1)) fail('TRANSFER_SOURCE',`${label} contains a linked or non-regular file`);
  }
  const idle=!hasJournal(path);
  const db=new Database(path,{readonly:true,strict:true});
  try {
    db.exec('BEGIN');
    const size=db.query<{bytes:number},[]>('SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size').get()!.bytes;
    if(size>MAX_DB) fail('TRANSFER_LIMIT',`${label} exceeds the ${MAX_DB/1024/1024} MiB database limit`);
    return db.serialize();
  } finally {
    db.close();
    if(idle) closeEmptyWal(path);
  }
}

// ---------- discovery ----------

type Target = {scope:string; base:string; dbPath:string; label:string};

function discoverTargets(root:string):Target[] {
  const runtime=guardScopePath(join(root,'.memory','runtime'));
  const primary=guardScopePath(join(runtime,'state.sqlite'));
  if(!stat(primary)?.isFile()) fail('TRANSFER_SOURCE','this project has no huimem database yet; nothing to export');
  const targets:Target[]=[{scope:'project',base:root,dbPath:primary,label:'the project database'}];
  const scopes=guardScopePath(join(runtime,'scopes'));
  if(stat(scopes)?.isDirectory()) for(const name of readdirSync(scopes).sort()) {
    if(!/^[0-9a-f]{64}$/.test(name)) fail('TRANSFER_SOURCE',`unexpected entry "${name}" under .memory/runtime/scopes`);
    const base=guardScopePath(join(scopes,name)), db=guardScopePath(join(base,'.memory','runtime','state.sqlite')), st=stat(db);
    if(!st) fail('TRANSFER_SOURCE',`session scope ${name.slice(0,12)} has no state.sqlite; finish or remove it before exporting`);
    if(!st.isFile()) fail('TRANSFER_SOURCE',`session scope ${name.slice(0,12)} is not a regular database file`);
    targets.push({scope:'session:'+name,base,dbPath:db,label:`session scope ${name.slice(0,12)}`});
  }
  return targets;
}
function discoverWiki(base:string):{name:string;bytes:Buffer}[] {
  const dir=guardScopePath(join(base,'.memory','wiki'));
  if(!stat(dir)?.isDirectory()) return [];
  const pages:{name:string;bytes:Buffer}[]=[];
  for(const name of readdirSync(dir).sort()) {
    const path=join(dir,name), st=stat(path);
    if(!WIKI_PATTERN.test(name) || !st?.isFile() || st.nlink!==1) fail('TRANSFER_SOURCE',`unexpected entry "${name}" in the Wiki directory`);
    if(st.size>MAX_WIKI) fail('TRANSFER_LIMIT',`Wiki page ${name} exceeds ${MAX_WIKI} bytes`);
    pages.push({name,bytes:readFileSync(path)});
  }
  return pages;
}
function validateStaged(staging:string,image:Uint8Array) {
  // Isolate each image, including any sidecars created by a read-only open.
  const base=mkdtempSync(join(staging,'db-'));
  const path=join(base,'.memory','runtime','state.sqlite');
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  writeFileSync(path,image,{flag:'wx',mode:0o600});
  return {base,path,...validateBackup(base)};
}

// ---------- public API ----------

// Preview for the UI: container structure, checksums and full huimem validation
// of every database, or zeros when the project has no transfer file yet.
export function inspectTransfer(root:string,source=resolve(root,TRANSFER_PATH)):TransferSummary {
  const file=guardScopePath(source), st=stat(file);
  if(!st) return {exists:false,bytes:0,sessions:0,episodes:0,records:0};
  const container=readContainer(file);
  let sessions=0, episodes=0, records=0;
  const staging=mkdtempSync(join(tmpdir(),'huimem-transfer-'));
  try {
    for(const entry of container.entries) if(entry.kind==='db') {
      const counts=validateStaged(staging,blobOf(container,entry));
      if(entry.scope!=='project') sessions++;
      episodes+=counts.episodes; records+=counts.records;
    }
  } finally {rmSync(staging,{recursive:true,force:true});}
  return {exists:true,hash:container.hash,bytes:st.size,sessions,episodes,records};
}

function checkGeneration(hash:string|undefined, expectedHash:string|undefined):void {
  if(hash===undefined) {
    if(expectedHash!==undefined) fail('TRANSFER_CHANGED','the transfer file disappeared after the preview; inspect again');
  } else if(expectedHash===undefined) fail('TRANSFER_CHANGED','a transfer file already exists; pass its preview hash to replace it');
  else if(expectedHash!==hash) fail('TRANSFER_CHANGED','the transfer file changed after the preview; inspect again');
}

// One consistent image per database (committed WAL folded in), plus Wiki pages,
// written atomically. expectedHash is the hash from the preview of the existing
// snapshot; without a snapshot it must stay undefined.
export function exportTransfer(root:string, expectedHash?:string):TransferSummary {
  return writeTransfer(root,resolve(root,TRANSFER_PATH),expectedHash);
}

// Only the profile-owned backup may follow the current file generation without
// a preview. Still require every saved history to be an exact prefix.
export function saveRecovery(root:string,destination:string):TransferSummary {
  return writeTransfer(root,destination,undefined,true);
}

function writeTransfer(root:string,destination:string,expectedHash?:string,privateCopy=false,settled=false):TransferSummary {
  const file=guardScopePath(destination);
  const previous=stat(file)?readContainer(file):undefined;
  if(settled && previous) fail('SYNC_CHANGED','outgoing file already exists');
  if(privateCopy) expectedHash=previous?.hash;
  else checkGeneration(previous?.hash,expectedHash);
  const prior=new Map(previous?.entries.filter(e=>e.kind==='db').map(e=>[e.scope,e]));
  const entries:Entry[]=[], blobs:Uint8Array[]=[];
  let sessions=0, episodes=0, records=0, bytes=0;
  const add=(entry:Entry,blob:Uint8Array)=>{
    bytes+=entry.bytes;
    if(bytes>MAX_FILE || entries.length>=MAX_ENTRIES) fail('TRANSFER_LIMIT','snapshot exceeds the size or entry limit');
    entries.push(entry);blobs.push(blob);
  };
  const staging=mkdtempSync(join(tmpdir(),'huimem-transfer-'));
  try {
    for(const target of discoverTargets(root)) {
      if(settled) offline(target.dbPath);
      const image=settled?readFileSync(target.dbPath):snapshotImage(target.dbPath,target.label);
      if(settled) offline(target.dbPath);
      const counts=validateStaged(staging,image),sha256=digest(image);
      const old=prior.get(target.scope);
      if(previous && old && old.sha256!==sha256) {
        const source=validateStaged(staging,blobOf(previous,old));
        requireExtension(source.path,counts.path,target.scope);
      }
      prior.delete(target.scope);
      add({kind:'db',scope:target.scope,name:'state.sqlite',bytes:image.length,sha256},image);
      if(target.scope!=='project') sessions++;
      episodes+=counts.episodes; records+=counts.records;
      for(const page of discoverWiki(target.base)) {
        add({kind:'wiki',scope:target.scope,name:page.name,bytes:page.bytes.length,sha256:digest(page.bytes)},page.bytes);
      }
    }
  } finally {rmSync(staging,{recursive:true,force:true});}
  if(prior.size) fail('TRANSFER_DIVERGED','the previous snapshot contains session history missing from this checkout; import it first');
  if(previous && previous.entries.length===entries.length && entries.every((e,i)=>{
    const old=previous.entries[i];
    return e.scope===old.scope && e.name===old.name && e.sha256===old.sha256;
  })) return {exists:true,hash:previous.hash,bytes:previous.buffer.length,sessions,episodes,records};
  const header=containerHeader(entries);
  bytes+=header.length;
  if(bytes>MAX_FILE) fail('TRANSFER_LIMIT','snapshot exceeds 512 MiB');
  const temporary=join(privateCopy?dirname(file):join(root,'.memory','runtime'),`.transfer-${randomUUID()}.tmp`);
  const hash=createHash('sha256');
  try {
    const fd=openSync(temporary,'wx',0o600);
    try {
      for(const blob of [header,...blobs]) {writeFileSync(fd,blob);hash.update(blob);}
      fsyncSync(fd);
    } finally {closeSync(fd);}
    checkGeneration(stat(file)?digest(readFileSync(guardScopePath(file))):undefined,expectedHash);
    if(previous) renameSync(temporary,file);
    else linkSync(temporary,file);
  } finally {if(existsSync(temporary)) unlinkSync(temporary);}
  return {exists:true,hash:hash.digest('hex'),bytes,sessions,episodes,records};
}

// Local rows the incoming database does not carry identically mean the copy is
// stale or diverged. Rolling logs and derived caches are excluded: huimem itself
// trims and rebuilds them. Volatile meta keys name the last writer, not history.
function requireExtension(localPath:string, incomingPath:string, scope:string):void {
  const db=new Database(localPath,{readonly:true,strict:true});
  try {
    db.query('ATTACH DATABASE ? AS inc').run(incomingPath);
    const tables=(schema:string)=>db.query<{name:string},[]>(`SELECT name FROM ${schema}.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`).all().map(row=>row.name);
    const incoming=new Set(tables('inc'));
    for(const name of tables('main')) {
      if(derived.has(name)) continue;
      if(!incoming.has(name)) fail('TRANSFER_DIVERGED',`${scope}: local table ${name} is absent from the transfer file`);
      const side=(schema:string)=>name==='meta'
        ? `SELECT * FROM ${schema}.meta WHERE key NOT IN ${volatile}`
        : `SELECT ${name==='episodes'?'rowid,':''}* FROM ${schema}."${name.replaceAll('"','""')}"`;
      if(db.query(`SELECT 1 FROM (${side('main')} EXCEPT ${side('inc')}) LIMIT 1`).get())
        fail('TRANSFER_DIVERGED',`${scope}: the other copy does not preserve local ${name} history`);
    }
    const cursor=(schema:string)=>db.query<{pos:number;off:number;n:number;last:string},[]>(
      `SELECT json_extract(value,'$.cursor.position') pos, json_extract(value,'$.cursor.offset') off,
       json_extract(value,'$.reviewedBatches') n, json_extract(value,'$.lastPacket') last FROM ${schema}.meta WHERE key='learning.v1'`).get();
    const a=cursor('main'),b=cursor('inc');
    if(a && (!b || b.n<a.n || b.pos<a.pos || (b.pos===a.pos && b.off<a.off)
      || (a.n===b.n && (a.last!==b.last || a.pos!==b.pos || a.off!==b.off))))
      fail('TRANSFER_DIVERGED',`${scope}: incompatible learning progress`);
    db.exec('DETACH inc');
  } finally {db.close();}
}
const hasJournal=(path:string)=>['-wal','-shm','-journal'].some(s=>stat(path+s));

// An idle connection can keep a WAL open even with no writer transaction.
// Never remove companion files: they may hold the only copy of local work.
function offline(path:string) {
  if(hasJournal(path)) fail('TRANSFER_BUSY','preserve all SQLite files and close other sessions before importing');
}

// A read-only SQLite connection (e.g. export) may leave an empty WAL behind.
// Only SQLite may clean it up, on the last writable close. Never recover a
// non-empty WAL here or open an orphan, journal, or linked sidecar for writing.
function closeEmptyWal(path:string) {
  const wal=stat(path+'-wal'),shm=stat(path+'-shm');
  if(wal?.isFile() && wal.size===0 && wal.nlink===1 && !stat(path+'-journal')
    && (!shm || (shm.isFile() && shm.nlink===1))) {
    const db=new Database(path,{readwrite:true,strict:true});
    try {db.exec('SELECT 1 FROM sqlite_schema LIMIT 1');} finally {db.close();}
  }
}
function prepareOffline(path:string) {
  closeEmptyWal(path);
  offline(path);
}

// Offline device sync compares payloads, not the clock or container metadata.
// The acknowledged generation covers every page and every session store.
function payload(entries:Entry[]){
  return digest(Buffer.from(JSON.stringify(entries.map(e=>[e.scope,e.kind,e.name,e.sha256]))));
}
function settledEntries(root:string){
  const entries:Entry[]=[],chunk=Buffer.allocUnsafe(256*1024);
  for(const {dbPath,scope,base} of discoverTargets(root)){
    const st=stat(dbPath)!;
    if(st.nlink!==1 || st.size>MAX_DB) fail('TRANSFER_SOURCE','not a private database within limits');
    prepareOffline(dbPath);
    const hash=createHash('sha256'),fd=openSync(dbPath,'r');
    try {
      for(let n;(n=readSync(fd,chunk))>0;) hash.update(chunk.subarray(0,n));
    } finally {closeSync(fd);}
    offline(dbPath);
    entries.push({kind:'db',name:'state.sqlite',scope,bytes:st.size,sha256:hash.digest('hex')});
    for(const {name,bytes} of discoverWiki(base))
      entries.push({kind:'wiki',name,scope,bytes:bytes.length,sha256:digest(bytes)});
  }
  return entries;
}
export const generation=(root:string)=>payload(settledEntries(root));
export function snapshot(root:string,file:string,expected:string){
  if(isWithinScope(file,root)) fail('SYNC_PROFILE','private staging required');
  if(generation(root)!==expected) fail('SYNC_CHANGED','outgoing memory changed');
  writeTransfer(root,file,undefined,true,true);
  if(payload(readContainer(file).entries)!==expected) fail('SYNC_CHANGED','outgoing snapshot changed');
}
type DeviceCheck={local:string;incoming:string};
export function receiveSnapshot(root:string,file:string,local:string,incoming:string,backupRoot:string){
  if(isWithinScope(file,root) || isWithinScope(backupRoot,root)) fail('SYNC_PROFILE','private staging required');
  const plan=planImport(root,fileHash(file,MAX_FILE)??'',file,false,{local,incoming});
  if(generation(root)!==local) fail('SYNC_CHANGED','local memory changed during comparison');
  plan.apply({backupRoot});
  if(generation(root)!==incoming) fail('SYNC_CHANGED','memory changed during installation');
}

type Staged=ReturnType<typeof validateStaged>;
type TargetFile={path:string;original?:string;db?:boolean;content?:Uint8Array};
type Merge=ReturnType<typeof reconcileDatabase>;

function registry(path:string) {
  const db=new Database(path,{readonly:true,strict:true});
  try {
    if(db.query("SELECT 1 FROM sqlite_schema WHERE name='projection'").get())
      return db.query<{body:string;last_hash:string|null},[]>('SELECT body,last_hash FROM projection WHERE id=1').get();
  } finally {db.close();}
}

function finishMerge(incoming:Staged) {
  const db=new Database(incoming.path,{readwrite:true,strict:true});
  try {
    stageProjection(db);
    if(!['synced','empty'].includes(syncProjection(db,incoming.base).state))
      fail('TRANSFER_CONFLICT','could not rebuild RECORDS.md');
    if(db.query<{integrity_check:string},[]>('PRAGMA integrity_check').get()?.integrity_check!=='ok' ||
      db.query('PRAGMA foreign_key_check').get()) fail('DATABASE_INTEGRITY','failed integrity checks after merge');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {db.close();}
  validateBackup(incoming.base);
  if(stat(incoming.path+'-wal')?.size) fail('TRANSFER_BUSY','uncheckpointed changes after merge');
  if(stat(incoming.path)!.size>MAX_DB) fail('TRANSFER_LIMIT','merged database exceeds 256 MiB');
  return readFileSync(incoming.path);
}

function fileHash(path:string,limit=MAX_DB) {
  const st=stat(guardScopePath(path));
  if(!st) return;
  if(!st.isFile() || st.nlink!==1) fail('TRANSFER_TARGET','expected an ordinary, private file');
  if(st.size>limit) fail('TRANSFER_LIMIT','file exceeds the transfer limit');
  return digest(readFileSync(path));
}

// Never trust a generated header as proof of ownership. A checkout can carry
// either side's published view, but a third, edited document must survive.
function planRegistry(plan:TargetFile[],base:string,incoming:Staged,local?:Staged,oldBody?:string) {
  const view=registry(incoming.path);
  if(!view) return;
  const path=join(base,RECORDS_PATH),original=fileHash(path),content=Buffer.from(view.body);
  if(original===digest(content)) {plan.push({path,original});return;}
  if(original) {
    const prior=local && registry(local.path);
    const known=[prior?.last_hash,prior?.body && digest(Buffer.from(prior.body)),oldBody && digest(Buffer.from(oldBody))];
    if(!known.includes(original)) fail('TRANSFER_CONFLICT','RECORDS.md contains other edits; preserve it and compare both copies');
  }
  plan.push({path,original,content});
}

// Programmatic import is strictly fast-forward. Only the operator's menu may
// request a merge preview and explicitly approve the exact result it shows.
export function importTransfer(root:string,expectedHash:string) {
  return planImport(root,expectedHash,resolve(root,TRANSFER_PATH),false).apply();
}
export function prepareImport(root:string,expectedHash:string,source=resolve(root,TRANSFER_PATH)) {
  return planImport(root,expectedHash,source,true);
}
function planImport(root:string,expectedHash:string,source:string,allowMerge:boolean,device?:DeviceCheck) {
  if(typeof expectedHash!=='string' || !/^[0-9a-f]{64}$/.test(expectedHash))
    fail('TRANSFER_INPUT','pass the 64-character hash returned by the transfer preview');
  const base=resolve(root),file=guardScopePath(source),container=readContainer(file);
  if(container.hash!==expectedHash) fail('TRANSFER_CHANGED','the transfer file changed after the preview; inspect again');
  if(!stat(guardScopePath(join(base,'.memory/MEMORY.md')))?.isFile())
    fail('TRANSFER_TARGET','missing project .memory/MEMORY.md; choose a huimem project destination');
  if(device){
    const current=settledEntries(root);
    if(payload(current)!==device.local || payload(container.entries)!==device.incoming)
      fail('SYNC_CHANGED','memory changed after the handshake');
    const offered=new Set(container.entries.map(entry=>entryPath(base,entry)));
    if(current.some(entry=>!offered.has(entryPath(base,entry)))) fail('SYNC_CONFLICT','deletions do not propagate');
  }
  const plan:TargetFile[]=[];
  let merge:Merge|undefined;
  const staging=mkdtempSync(join(tmpdir(),'huimem-transfer-'));
  try {
    for(const entry of container.entries) {
      const blob=blobOf(container,entry), path=guardScopePath(entryPath(base,entry));
      const local=stat(path);
      if(local && (!local.isFile() || local.nlink!==1)) fail('TRANSFER_TARGET','the destination is not an ordinary, private file');
      if(entry.kind==='wiki') {
        if(!local) plan.push({path,content:blob});
        else if(local.size===entry.bytes && digest(readFileSync(path))===entry.sha256) plan.push({path,original:entry.sha256});
        else if(device) plan.push({path,original:fileHash(path,MAX_WIKI),content:blob});
        else
          fail('TRANSFER_DIVERGED',`${entry.scope}: Wiki page ${entry.name} differs locally; reconcile both copies first`);
        continue;
      }
      const incoming=validateStaged(staging,blob);
      if(!local) {
        offline(path);
        plan.push({path,db:true,content:blob});
        planRegistry(plan,scopeRoot(base,entry.scope),incoming);
        continue;
      }
      prepareOffline(path);
      if(local.size>MAX_DB) fail('TRANSFER_LIMIT','local database exceeds 256 MiB');
      const original=readFileSync(path),hash=digest(original);
      if(hash===entry.sha256) {
        plan.push({path,db:true,original:hash});
        planRegistry(plan,scopeRoot(base,entry.scope),incoming);
        continue;
      }
      const current=validateStaged(staging,original);
      let content:Uint8Array=blob,oldBody:string|undefined;
      try { requireExtension(current.path,incoming.path,entry.scope); }
      catch(error) {
        if(!allowMerge || !(error instanceof Error && error.message.startsWith('TRANSFER_DIVERGED:'))) throw error;
        // A backup may simply be older. Never roll back the working database.
        try {
          requireExtension(incoming.path,current.path,entry.scope);
          plan.push({path,db:true,original:hash});
          planRegistry(plan,scopeRoot(base,entry.scope),current,current,registry(incoming.path)?.body);
          continue;
        } catch(reverse) {
          if(!(reverse instanceof Error && reverse.message.startsWith('TRANSFER_DIVERGED:'))) throw reverse;
        }
        oldBody=registry(incoming.path)?.body;
        const joined=reconcileDatabase(current,incoming,entry.scope);
        merge??={localOnly:0,incomingOnly:0,versions:0,alternatives:[]};
        merge.localOnly+=joined.localOnly;merge.incomingOnly+=joined.incomingOnly;merge.versions+=joined.versions;
        merge.alternatives.push(...joined.alternatives.map(id=>`${entry.scope}: ${id}`));
        content=finishMerge(incoming);
      }
      plan.push({path,db:true,original:hash,content});
      planRegistry(plan,scopeRoot(base,entry.scope),incoming,current,oldBody);
    }
  } finally {rmSync(staging,{recursive:true,force:true});}
  const changes=plan.filter(item=>item.content!==undefined);
  const needsChoice=!!merge?.alternatives.length;
  return {merge,changed:changes.length>0,apply(options?:{acceptAlternatives?:boolean;backupRoot?:string}):{backup?:string} {
    if(needsChoice && options?.acceptAlternatives!==true) fail('TRANSFER_CONFIRM','review alternative versions before installing');
    checkGeneration(fileHash(file,MAX_FILE),expectedHash);
    for(const item of plan) checkTarget(item);
    if(!changes.length) return {};
    return installFiles(base,changes,merge?container.buffer:undefined,options?.backupRoot);
  }};
}

function checkTarget(item:TargetFile) {
  if(item.db) offline(item.path);
  if(fileHash(item.path)!==item.original) fail('TRANSFER_CHANGED','a local file changed; review it again');
}

function installFiles(base:string,plan:TargetFile[],incoming?:Buffer,backupRoot?:string):{backup?:string} {
  const runtime=guardScopePath(join(base,'.memory','runtime'));
  mkdirSync(runtime,{recursive:true,mode:0o700});
  let backup:string|undefined;
  if(plan.some(item=>item.original)) {
    if(backupRoot && isWithinScope(backupRoot,base)) fail('TRANSFER_PROFILE','use an OMP profile outside the project');
    backup=mkdtempSync(join(backupRoot?privateScopeDirectory(backupRoot):runtime,'transfer-'));
  }
  const work=mkdtempSync(join(runtime,'import-'));
  const installed:{item:TargetFile;previous?:string}[]=[];
  try {
    // Finish writing and flushing all rollback material before the first swap.
    if(backup && incoming) writeFileSync(join(backup,'incoming.huimem'),incoming,{flag:'wx',mode:0o600,flush:true});
    for(const [index,{path,original,content}] of plan.entries()) {
      writeFileSync(join(work,String(index)),content!,{flag:'wx',mode:0o600,flush:true});
      mkdirSync(dirname(guardScopePath(path)),{recursive:true,mode:0o700});
      if(original && backup) {
        const previous=join(backup,relative(base,path));
        mkdirSync(dirname(previous),{recursive:true,mode:0o700});
        const old=readFileSync(path);
        if(digest(old)!==original) fail('TRANSFER_CHANGED','the local database changed; review it again');
        writeFileSync(previous,old,{flag:'wx',mode:0o600,flush:true});
      }
    }
    for(const [index,item] of plan.entries()) {
      const {path,original}=item,temp=join(work,String(index));
      checkTarget(item);
      if(original && backup) {
        const previous=join(backup,relative(base,path));
        renameSync(temp,path);
        installed.push({item,previous});
      } else {
        linkSync(temp,path);
        installed.push({item});
        unlinkSync(temp);
      }
    }
    for(const item of plan) {
      if(item.db) offline(item.path);
      if(fileHash(item.path)!==digest(item.content!)) fail('TRANSFER_CHANGED','installed bytes differ from the checked copy');
    }
    return backup?{backup}:{};
  } catch(error) {
    // Never roll a concurrent writer back over its own newer bytes.
    for(const {item,previous} of installed.reverse()) {
      if((item.db && hasJournal(item.path)) || fileHash(item.path)!==digest(item.content!))
        fail('TRANSFER_CHANGED',`another writer intervened during installation; preserve the checkout${backup?' and '+backup:''}`);
      if(previous) {
        // The profile can be on another volume. Restore by local rename and
        // retain the verified backup even if a later rollback step fails.
        const temp=join(work,'rollback');
        copyFileSync(previous,temp);
        renameSync(temp,item.path);
      } else unlinkSync(item.path);
    }
    throw error;
  } finally {rmSync(work,{recursive:true,force:true});}
}
