import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { guardScopePath } from './scopes';

// A pre-push hook cannot change the commits Git has already selected. Ask about
// the actual outgoing history before handing the original refs to Git LFS.
function guard(ru:boolean,legacy=false) {
  const included=ru?'В отправке есть изменения полной памяти. Отправить вместе с историей переписки?':'This push changes full memory. Send it including conversation history?';
  const absent=ru?'Нового снимка памяти в коммитах нет. Отправить без обновления памяти?':'No new memory snapshot committed. Push without updating memory?';
  const cancel=ru?'Отправка отменена. Проверьте коммиты. Для нового снимка: /huimem → Ещё → Перенос памяти.':'Push cancelled. Check your commits. To prepare a snapshot: /huimem → More → Transfer memory.';
  return `#!/bin/sh
# huimem push confirmation v${legacy?1:2}
refs=$(cat) || exit 1
[ -n "$refs" ] || exit 0
prompt='${absent}'
while read -r src new dst old; do
  case "$new$old" in *[!0-9a-f]*) exit 1;; esac
  case "$new" in *[!0]*) ;; *) continue;; esac
  range=$new
  if git cat-file -e "$old^{commit}" 2>/dev/null; then range="$old..$new"; fi
  changed=$(git rev-list --full-history -1 "$range" -- .memory/transfer.huimem .memory/runtime${legacy?'':' .memory/omp-sessions'}) || exit 1
  if [ -n "$changed" ]; then prompt='${included}'; break; fi
done <<HUIMEM_REFS
$refs
HUIMEM_REFS
printf '%s [y/N] ' "$prompt" >&2
answer=
if ( : </dev/tty ) 2>/dev/null; then read -r answer </dev/tty || answer=; fi
case "$answer" in y|Y|yes|YES|да|Да|ДА) ;; *) echo '${cancel}' >&2; exit 1;; esac
exec 0<<HUIMEM_REFS
$refs
HUIMEM_REFS
# end huimem push confirmation
`;
}
const guards=[guard(false),guard(true),guard(false,true),guard(true,true)];
const lfs=/^#!\/bin\/sh\r?\ncommand -v git-lfs >\/dev\/null 2>&1 \|\| \{ [^\r\n]+; exit 2; \}\r?\ngit lfs pre-push "\$@"\r?\n?$/;
export type PushGuard={state:'unavailable'|'custom'|'off'|'on'|'legacy';path?:string;content?:string;tracked:boolean};

const git=(root:string,args:string[])=>spawnSync('git',['--no-optional-locks','-c','core.fsmonitor=false','-C',root,...args],
  {encoding:'utf8',timeout:3000,windowsHide:true,maxBuffer:256*1024});

export function tracksDatabase(root:string) {
  const paths=['.memory/runtime/state.sqlite',':(glob).memory/runtime/scopes/*/.memory/runtime/state.sqlite'];
  const result=git(root,['ls-files','--',...paths.flatMap(path=>[path,path+'-wal',path+'-shm',path+'-journal'])]);
  return result.status===0 ? result.stdout.length>0 : undefined;
}

// Never install into a global hooksPath, a shared worktree, an ancestor checkout
// or a link. Inspect hooks only on an explicit visit to the transfer screen.
export function pushGuard(root:string):PushGuard {
  const unavailable:PushGuard={state:'unavailable',tracked:false};
  if(!lstatSync(resolve(root,'.git'),{throwIfNoEntry:false})?.isDirectory()) return unavailable;
  const result=git(root,['rev-parse','--absolute-git-dir','--path-format=absolute','--git-path','hooks/pre-push']);
  if(result.status!==0) return unavailable;
  const [dir,hook]=result.stdout.trim().split(/\r?\n/);
  const tracked=tracksDatabase(root)===true;
  const custom:PushGuard={state:'custom',tracked};
  if(!hook || resolve(dir)!==resolve(root,'.git') || resolve(hook)!==resolve(root,'.git/hooks/pre-push')) return custom;
  const path=guardScopePath(hook),st=lstatSync(path,{throwIfNoEntry:false});
  if(!st) return {state:'off',path,tracked};
  if(!st.isFile() || st.size>16384 || st.nlink!==1 || (process.platform!=='win32' && !(st.mode&0o100))) return custom;
  const content=readFileSync(path,'utf8'),prefix=guards.find(header=>content.startsWith(header));
  if(prefix && (content===prefix || lfs.test(content.slice(prefix.length)))) return {state:guards.indexOf(prefix)<2?'on':'legacy',path,content,tracked};
  return lfs.test(content) ? {state:'off',path,content,tracked} : custom;
}
export function setPushGuard(root:string,preview:PushGuard,ru:boolean) {
  const {path,state,content}=pushGuard(root);
  if(!path || path!==preview.path || state!==preview.state || content!==preview.content)
    throw new Error('PUSH_GUARD: Git hook changed. Reopen the transfer menu.');
  const tail=state==='off'?content??'':content!.slice(guards.find(g=>content!.startsWith(g))!.length);
  const next=state==='on'?tail:guards[Number(ru)]+tail;
  if(!next) {unlinkSync(path);return;}
  mkdirSync(dirname(path),{recursive:true});
  if(content===undefined) {writeFileSync(path,next,{flag:'wx',mode:0o755});return;}
  const tmp=path+'.'+randomUUID();
  try {
    writeFileSync(tmp,next,{flag:'wx',mode:lstatSync(path).mode & 0o777});
    if(readFileSync(path,'utf8')!==content) throw new Error('PUSH_GUARD: Git hook changed.');
    renameSync(tmp,path);
  }finally{if(existsSync(tmp)) unlinkSync(tmp);}
}
