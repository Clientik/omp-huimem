import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, parse, resolve } from 'node:path';
import { guardScopePath, privateScopeDirectory } from './scopes';

export const HISTORY_MISSING='PROJECT_HISTORY_MISSING: project files found without local history. Open /huimem to restore a backup or start from documents.';
export const hasHistory=(root:string)=>existsSync(resolve(root,'.memory/runtime/state.sqlite'));

// A Git checkout need not contain the machine-local SQLite database. A lone
// marker also works in non-Git projects, as before. Never claim we know why a
// database is absent, or that a readable snapshot contains its evidence.
export function historyGap(root:string, justInitialized=false) {
  if(hasHistory(root)) return;
  if(['-wal','-shm','-journal'].some(s=>lstatSync(resolve(root,'.memory/runtime/state.sqlite'+s),{throwIfNoEntry:false}))) return 'sidecars';
  if(existsSync(resolve(root,'.memory/RECORDS.md')) || existsSync(resolve(root,'.memory/wiki'))) return 'snapshot';
  if(!justInitialized && existsSync(resolve(root,'.git')) && ['.git/index','.memory/PROJECT.md','.memory/settings.json'].some(p=>existsSync(resolve(root,p)))) return 'documents';
}

function optOutFile(profile:string,root:string) {
  const path=realpathSync(root);
  const key=createHash('sha256').update(process.platform==='win32'?path.toLowerCase():path).digest('hex');
  return guardScopePath(resolve(profile,'huimem','skip-setup',key));
}

// Human UI preferences only. No path, transcript, permission or setting is
// placed in an unconfigured repository, even for a permanent dismissal.
export class ProjectEntry {
  private readonly deferred=new Set<string>();
  private readonly initialized=new Set<string>();
  constructor(private readonly profile:()=>Promise<string>) {}

  gap(root:string) {
    const fresh=this.initialized.has(root);
    const gap=historyGap(root,fresh);
    if(fresh && hasHistory(root)) this.initialized.delete(root);
    return gap;
  }
  created(root:string) { this.deferred.delete(root);this.initialized.add(root); }
  defer(root:string) { this.deferred.add(root); }
  async decline(root:string) {
    const path=optOutFile(await this.profile(),root);
    privateScopeDirectory(dirname(path));
    if(!existsSync(path)) writeFileSync(path,'',{flag:'wx',mode:0o600});
    this.defer(root);
  }
  async offer(root:string, deployed:boolean) {
    if(this.deferred.has(root)) return;
    if(deployed) return this.gap(root) ? 'No local history · /huimem to restore or start' : undefined;
    if(root===parse(root).root || root===homedir() || !existsSync(resolve(root,'.git'))) return;
    if(!existsSync(optOutFile(await this.profile(),root))) return 'Set up memory? /huimem to enable or skip';
  }
}
