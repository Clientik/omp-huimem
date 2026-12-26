import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { validateBackup } from './restore';
import { guardScopePath } from './scopes';
import { PLUGIN_VERSION } from './version';

// One explicit, Git-portable snapshot of every huimem SQLite database in the
// project: the primary store plus each native-session scope store. The file is
// a container of raw page images, so rowids, IDs and the learning cursor keep
// their exact values; nothing is rebuilt or vacuumed. Only the UI asks the
// human, and only then is the file read or written.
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
  const db=new Database(path,{readonly:true,strict:true});
  try {
    db.exec('BEGIN');
    const size=db.query<{bytes:number},[]>('SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size').get()!.bytes;
    if(size>MAX_DB) fail('TRANSFER_LIMIT',`${label} exceeds the ${MAX_DB/1024/1024} MiB database limit`);
    return db.serialize();
  } finally {db.close();}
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
    if(!WIKI_PATTERN.test(name) || !st?.isFile()) fail('TRANSFER_SOURCE',`unexpected entry "${name}" in the Wiki directory`);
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
  return {path,...validateBackup(base)};
}

// ---------- public API ----------

// Preview for the UI: container structure, checksums and full huimem validation
// of every database, or zeros when the project has no transfer file yet.
export function inspectTransfer(root:string):TransferSummary {
  const file=guardScopePath(resolve(root,TRANSFER_PATH)), st=stat(file);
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
  const file=guardScopePath(resolve(root,TRANSFER_PATH));
  const previous=stat(file)?readContainer(file):undefined;
  checkGeneration(previous?.hash,expectedHash);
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
      const image=snapshotImage(target.dbPath,target.label);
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
  const header=containerHeader(entries);
  bytes+=header.length;
  if(bytes>MAX_FILE) fail('TRANSFER_LIMIT','snapshot exceeds 512 MiB');
  const temporary=join(root,'.memory','runtime',`.transfer-${randomUUID()}.tmp`);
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
function prepareOffline(path:string) {
  const wal=stat(path+'-wal'),shm=stat(path+'-shm');
  if(wal?.isFile() && wal.size===0 && wal.nlink===1 && !stat(path+'-journal')
    && (!shm || (shm.isFile() && shm.nlink===1))) {
    const db=new Database(path,{readwrite:true,strict:true});
    try {db.exec('SELECT 1 FROM sqlite_schema LIMIT 1');} finally {db.close();}
  }
  offline(path);
}

// Confirmed install of a trusted offline copy. Every incoming database is fully
// validated first; then each local database must be safely extended by it. Only
// the databases and Wiki pages the file carries are replaced, behind a private
// rollback backup. Documents, settings and the search index are never touched.
export function importTransfer(root:string, expectedHash:string):{backup?:string} {
  if(typeof expectedHash!=='string' || !/^[0-9a-f]{64}$/.test(expectedHash))
    fail('TRANSFER_INPUT','pass the 64-character hash returned by the transfer preview');
  const base=resolve(root), container=readContainer(guardScopePath(resolve(root,TRANSFER_PATH)));
  if(container.hash!==expectedHash) fail('TRANSFER_CHANGED','the transfer file changed after the preview; inspect again');
  if(!stat(guardScopePath(join(base,'.memory/MEMORY.md')))?.isFile())
    fail('TRANSFER_TARGET','missing project .memory/MEMORY.md; choose a huimem project destination');
  const plan:{entry:ReadEntry;path:string;original?:string}[]=[];
  const staging=mkdtempSync(join(tmpdir(),'huimem-transfer-'));
  try {
    for(const entry of container.entries) {
      const blob=blobOf(container,entry), path=guardScopePath(entryPath(base,entry));
      const local=stat(path);
      if(local && (!local.isFile() || local.nlink!==1)) fail('TRANSFER_TARGET','the destination is not an ordinary, private file');
      if(entry.kind==='wiki') {
        if(!local) plan.push({entry,path});
        else if(local.size!==entry.bytes || digest(readFileSync(path))!==entry.sha256)
          fail('TRANSFER_DIVERGED',`${entry.scope}: Wiki page ${entry.name} differs locally; reconcile both copies first`);
        continue;
      }
      const incoming=validateStaged(staging,blob);
      if(!local) {offline(path);plan.push({entry,path});continue;}
      prepareOffline(path);
      if(local.size>MAX_DB) fail('TRANSFER_LIMIT','local database exceeds 256 MiB');
      const original=readFileSync(path),hash=digest(original);
      if(hash===entry.sha256) continue;
      requireExtension(validateStaged(staging,original).path,incoming.path,entry.scope);
      plan.push({entry,path,original:hash});
    }
  } finally {rmSync(staging,{recursive:true,force:true});}
  if(!plan.length) return {};
  const runtime=guardScopePath(join(base,'.memory','runtime'));
  mkdirSync(runtime,{recursive:true,mode:0o700});
  const work=mkdtempSync(join(runtime,'import-'));
  const backup=plan.some(item=>item.original)?mkdtempSync(join(runtime,'transfer-')):undefined;
  const installed:{path:string;previous?:string}[]=[];
  try {
    // Validate the whole plan before publishing. Replace only a byte-identical
    // predecessor, or use an exclusive link if no file existed at preview time.
    for(const [index,item] of plan.entries()) {
      const {entry,path,original}=item;
      const temp=join(work,String(index));
      const fd=openSync(temp,'wx',0o600);
      try {writeFileSync(fd,blobOf(container,entry)); fsyncSync(fd);} finally {closeSync(fd);}
      mkdirSync(dirname(guardScopePath(path)),{recursive:true,mode:0o700});
      if(entry.kind==='db') offline(path);
      if(original && backup) {
        const previous=join(backup,relative(base,path));
        mkdirSync(dirname(previous),{recursive:true,mode:0o700});
        const old=readFileSync(path);
        if(digest(old)!==original) fail('TRANSFER_CHANGED','the local database changed; review it again');
        writeFileSync(previous,old,{flag:'wx',mode:0o600,flush:true});
        offline(path);
        renameSync(temp,path);
        installed.push({path,previous});
      } else {
        linkSync(temp,path);
        installed.push({path});
      }
    }
    return backup?{backup}:{};
  } catch(error) {
    for(const done of installed.reverse()) {
      if(done.previous) renameSync(done.previous,done.path);
      else unlinkSync(done.path);
    }
    throw error;
  } finally {rmSync(work,{recursive:true,force:true});}
}
