import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tracksDatabase } from './push-guard';
import { guardScopePath, isWithinScope, privateScopeDirectory } from './scopes';
import { exportTransfer, saveRecovery } from './transfer';

// Neither an incoming settings.json nor a different checkout can grant export
// permission. Keep the rescue copy out of the worktree, including on Windows.
function profilePath(root:string,profile:string,name:string) {
  const path=realpathSync(root);
  const key=createHash('sha256').update(process.platform==='win32'?path.toLowerCase():path).digest('hex');
  return guardScopePath(join(profile,'huimem','recovery',key,name));
}
export const recoveryPath=(root:string,profile:string)=>profilePath(root,profile,'local.huimem');
const permission=(root:string,profile:string)=>profilePath(root,profile,'prepare');
function privateDir(root:string,path:string) {
  if(isWithinScope(path,realpathSync(root))) throw new Error('TRANSFER_PROFILE: use an OMP profile outside the project');
  return privateScopeDirectory(dirname(path));
}
export function backupTracked(root:string,profile:string) {
  const path=recoveryPath(root,profile);
  privateDir(root,path);
  return saveRecovery(root,path);
}

// An advisory only: timestamps may change without a different history. Never
// choose a winner from them or scan a database in a startup hook.
export function comparisonSuggested(root:string,profile:string) {
  const modified=(path:string)=>lstatSync(path,{throwIfNoEntry:false})?.mtimeMs;
  const saved=modified(recoveryPath(root,profile)),db=modified(join(root,'.memory/runtime/state.sqlite'));
  if(saved && db && db>saved) return true;
  const approved=modified(permission(root,profile)),received=modified(join(root,'.memory/transfer.huimem'));
  return !!(approved && received && received>approved);
}

// Bind consent to both this Git checkout and the last snapshot explicitly
// accepted here. A pull, deletion or a new repository at the same path must
// not turn into a silent export of local messages.
function checkout(root:string) {
  const git=guardScopePath(resolve(root,'.git')),st=lstatSync(git);
  if(!st.isDirectory()) throw new Error('TRANSFER_TARGET: use a local Git checkout');
  return `${st.dev}:${st.ino}:${st.birthtimeMs}`;
}
export function autoPreparation(root:string,profile:string) {
  const path=permission(root,profile),st=lstatSync(path,{throwIfNoEntry:false});
  if(!st || isWithinScope(path,realpathSync(root))) return;
  if(!st.isFile() || st.nlink!==1 || st.size>256) throw new Error('TRANSFER_PROFILE: invalid preparation permission');
  const [id,hash]=readFileSync(path,'utf8').split('\n');
  if(/^[a-f0-9]{64}$/.test(hash) && existsSync(resolve(root,'.git')) && id===checkout(root)) return hash;
}
export function setPreparation(root:string,profile:string,hash?:string) {
  const path=permission(root,profile);
  if(!hash) {unlinkSync(path);return;}
  const dir=privateDir(root,path),tmp=join(dir,`.prepare-${randomUUID()}`);
  try {
    writeFileSync(tmp,`${checkout(root)}\n${hash}\n`,{flag:'wx',mode:0o600,flush:true});
    renameSync(tmp,path);
  } finally {if(existsSync(tmp)) unlinkSync(tmp);}
}
export function prepareForGit(root:string,profile:string,expectedHash:string|undefined,approved:string|undefined) {
  privateDir(root,permission(root,profile));
  checkout(root);
  if(tracksDatabase(root)!==false)
    throw new Error('GIT_TRACKED_DATABASE: do not mix automatic snapshots and a tracked runtime');
  if(autoPreparation(root,profile)!==approved) throw new Error('TRANSFER_CHANGED: export permission changed');
  const result=exportTransfer(root,expectedHash);
  if(result.hash!==approved && autoPreparation(root,profile)===approved) setPreparation(root,profile,result.hash);
  return result;
}
