import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, parse, resolve } from 'node:path';
import { guardScopePath, privateScopeDirectory } from './scopes';

export const HISTORY_MISSING='PROJECT_HISTORY_MISSING: project files found without local history. Open /huimem to restore a backup or start from documents.';
export const LFS_POINTER='GIT_LFS_POINTER: the checkout contains a Git LFS pointer, not a database. Close OMP and run git lfs pull.';
export const hasHistory=(root:string)=>existsSync(resolve(root,'.memory/runtime/state.sqlite'));

// A Git checkout need not contain the machine-local SQLite database. A lone
// marker also works in non-Git projects, as before. Never claim we know why a
// database is absent, or that a readable snapshot contains its evidence.
export function historyGap(root:string, justInitialized=false) {
  const db=resolve(root,'.memory/runtime/state.sqlite');
  const st=lstatSync(db,{throwIfNoEntry:false});
  // Smudge may have been skipped or failed. Journals that predate a pointer
  // must not be replayed against a different database downloaded by Git LFS.
  if(st && !(st.isFile() && st.size>0 && st.size<=1024 && readFileSync(db,'utf8').startsWith('version https://git-lfs.github.com/spec/v1'))) return;
  if(['-wal','-shm','-journal'].some(s=>lstatSync(db+s,{throwIfNoEntry:false}))) return 'sidecars';
  if(st) return 'lfs';
  if(['transfer.huimem','RECORDS.md','wiki'].some(p=>existsSync(resolve(root,'.memory',p)))) return 'snapshot';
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
  problem(root:string,ru=false) {
    const gap=this.gap(root);
    if(gap==='sidecars') return ru?'PROJECT_HISTORY_MISSING: журналы SQLite без исходной базы. Сохраните весь runtime и сверьте копии до восстановления.':'PROJECT_HISTORY_MISSING: SQLite journals without their database. Preserve the entire runtime and reconcile offline before restoring.';
    if(gap==='lfs') return ru?'GIT_LFS_POINTER: вместо базы указатель. Закройте OMP и выполните git lfs pull.':LFS_POINTER;
    if(gap) return ru?'PROJECT_HISTORY_MISSING: нет локальной истории. Откройте /huimem для восстановления.':HISTORY_MISSING;
  }
  created(root:string) { this.deferred.delete(root);this.initialized.add(root); }
  defer(root:string) { this.deferred.add(root); }
  async decline(root:string) {
    const path=optOutFile(await this.profile(),root);
    privateScopeDirectory(dirname(path));
    if(!existsSync(path)) writeFileSync(path,'',{flag:'wx',mode:0o600});
    this.defer(root);
  }
  async offer(root:string, deployed:boolean,ru=false) {
    if(this.deferred.has(root)) return;
    if(deployed) {
      const gap=this.gap(root);
      if(gap==='lfs') return ru?'Вместо базы — указатель Git LFS · /huimem':'Git LFS pointer instead of database · /huimem';
      if(gap==='sidecars') return ru?'Остался журнал SQLite без базы · /huimem':'SQLite journal without database · /huimem';
      return gap ? ru?'Нет локальной истории · /huimem для восстановления':'No local history · /huimem to restore or start' : undefined;
    }
    if(root===parse(root).root || root===homedir() || !existsSync(resolve(root,'.git'))) return;
    if(!existsSync(optOutFile(await this.profile(),root))) return ru?'Подключить память? /huimem — включить или пропустить':'Set up memory? /huimem to enable or skip';
  }
}
