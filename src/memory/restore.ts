import { Database } from 'bun:sqlite';
import { chmodSync, closeSync, copyFileSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { MemoryStore } from './core';
import { learningRead, learningReport, learningStatus } from './learning';
import { guardScopePath } from './scopes';

const stat=(path:string)=>lstatSync(path,{throwIfNoEntry:false});
function requireEmpty(target:string) {
  guardScopePath(target);
  for(const suffix of ['','-wal','-shm','-journal']) if(stat(target+suffix))
    throw new Error('RESTORE_TARGET: preserve the existing database and companion files. Restore only into an empty destination.');
}

// SQLite must never open the original backup. Recover WAL frames in the private
// copy only. Rebuilding tables (e.g. VACUUM) could renumber the learning cursor.
function recoverWal(path:string) {
  const db=new Database(path,{readwrite:true,strict:true});
  try {
    const result=db.query('PRAGMA wal_checkpoint(PASSIVE)').get() as {busy:number;log:number;checkpointed:number};
    if(result.busy || result.log<=0 || result.checkpointed!==result.log)
      throw new Error('RESTORE_CHECKPOINT: could not recover the complete WAL. Use a fresh offline copy.');
  } finally {db.close();}
}
export function validateBackup(staging:string) {
  const store=new MemoryStore(staging,{readOnly:true});
  try {
    if(store.db.query("SELECT 1 FROM sqlite_master WHERE type IN ('trigger','view')").get())
      throw new Error('FOREIGN_SCHEMA: unexpected SQLite triggers or views');
    if(store.db.query("SELECT 1 FROM meta WHERE key='learning.v1.owner'").get())
      throw new Error('RESTORE_REVIEW_ACTIVE: stop learning in the original project and make a new backup.');
    const {records}=store.visibleCounts();
    store.db.query('SELECT run,summary,time FROM checkpoints LIMIT 0').all();
    const {reviewedBatches}=learningReport(store); // Validates the cursor hash and all receipt bodies and counts.
    const {lastPacket}=learningStatus(store);
    if(lastPacket ? !learningRead(store,lastPacket).found : reviewedBatches!==0)
      throw new Error('LEARN_STATE: the last review receipt is missing.');
    const episodes=store.db.query<{n:number},[]>('SELECT count(*) n FROM episodes').get()!.n;
    return {episodes,records};
  } finally {store.close();}
}

// Only the confirmed, idle main-session UI can install a trusted offline copy.
// Settings, Markdown, personal and session stores are not part of this transfer.
export function restoreProjectBackup(root:string,backupMemoryDir:string):void {
  if(!isAbsolute(backupMemoryDir)) throw new Error('RESTORE_BACKUP: choose the absolute path to the backup .memory folder.');
  if(!stat(guardScopePath(resolve(root,'.memory/MEMORY.md')))?.isFile()) throw new Error('RESTORE_TARGET: missing project MEMORY.md.');
  const target=resolve(root,'.memory/runtime/state.sqlite');
  requireEmpty(target);
  const source=guardScopePath(join(backupMemoryDir,'runtime','state.sqlite')),wal=stat(source+'-wal');
  if(!stat(source)?.isFile() || (wal && !wal.isFile()) || stat(source+'-journal'))
    throw new Error('RESTORE_BACKUP: use a complete, stopped project backup with runtime/state.sqlite and no open journal.');
  mkdirSync(dirname(target),{recursive:true,mode:0o700});
  const staging=mkdtempSync(join(dirname(target),'restore-'));
  try {
    const copy=join(staging,'.memory','runtime','state.sqlite');
    mkdirSync(dirname(copy),{recursive:true,mode:0o700});
    copyFileSync(source,copy);
    chmodSync(copy,0o600);
    if(wal?.size) {
      copyFileSync(source+'-wal',copy+'-wal');
      chmodSync(copy+'-wal',0o600);
      recoverWal(copy);
    }
    validateBackup(staging);
    const fd=openSync(copy,'r+');
    try {fsyncSync(fd);} finally {closeSync(fd);}
    requireEmpty(target);
    // Same volume, atomic and exclusive even if a different session won the race.
    linkSync(copy,target);
  } finally {rmSync(staging,{recursive:true,force:true});}
}
