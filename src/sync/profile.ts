import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { guardScopePath, isWithinScope, privateScopeDirectory } from '../memory/scopes';
import { tracksDatabase } from '../memory/push-guard';
import { SETTINGS_PATH } from '../memory/settings';

type Project={root:string;agentDir:string;sessionDir:string};
export type Pair=Project & {id:string;dir:string;host?:string;checkout:string;paused:boolean};
export type Report={code:string;at:string;lastSuccess?:string};
const ID=/^[a-f0-9]{32}$/;
const HOST=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const home=(profile:string)=>guardScopePath(join(profile,'huimem','peers'));
const stat=(path:string)=>lstatSync(guardScopePath(path),{throwIfNoEntry:false});

// Neither an imported snapshot nor a checkout at the old address can grant access.
function binding({root,agentDir,sessionDir}:Project){
  if(![root,agentDir,sessionDir].every(p=>typeof p==='string' && isAbsolute(p) && guardScopePath(p)===p) ||
    isWithinScope(agentDir,root) || isWithinScope(root,agentDir) || dirname(sessionDir)!==join(agentDir,'sessions'))
    throw new Error('SYNC_PROFILE');
  const identity=(path:string)=>{
    const s=stat(path);
    if(!s?.isDirectory()) throw new Error('SYNC_CHECKOUT');
    return [s.dev,s.ino,s.birthtimeMs].join(':');
  };
  const git=join(root,'.git');
  return [identity(root),identity(join(root,'.memory')),stat(git)?identity(git):'-'].join('/');
}
export function readPrivate<T>(file:string,limit=16384):T|undefined {
  const s=stat(file);
  if(!s) return;
  if(!s.isFile() || s.nlink!==1 || s.size>limit) throw new Error('SYNC_PROFILE');
  return JSON.parse(readFileSync(file,'utf8'));
}
export function writePrivate(file:string,value:unknown){
  const tmp=guardScopePath(file)+'.'+randomUUID();
  try {
    writeFileSync(tmp,JSON.stringify(value)+'\n',{mode:0o600,flag:'wx',flush:true});
    renameSync(tmp,file);
  } finally {if(existsSync(tmp)) unlinkSync(tmp);}
}
export function pairIds(agentDir:string){
  const base=home(agentDir);
  return stat(base)?readdirSync(base).filter(id=>ID.test(id)&&!!stat(join(base,id,'pair.json'))):[];
}
export function readPair(agentDir:string,id:string):Pair {
  if(!ID.test(id)) throw new Error('SYNC_PAIR');
  const dir=join(home(agentDir),id),p=readPrivate<Pair>(join(dir,'pair.json'));
  if(!p || p.id!==id || p.agentDir!==agentDir || p.dir!==dir || typeof p.paused!=='boolean' ||
    (p.host!==undefined && (typeof p.host!=='string' || !HOST.test(p.host)))) throw new Error('SYNC_PAIR');
  if(p.checkout!==binding(p)) throw new Error('SYNC_CHECKOUT');
  return p;
}
export function pairFor(root:string,agentDir:string){
  for(const id of pairIds(agentDir)){
    const saved=readPrivate<Pair>(join(home(agentDir),id,'pair.json'));
    if(saved && relative(saved.root,root)==='') return readPair(agentDir,id);
  }
}
function permitted(root:string){
  const settings=readPrivate<{enabled?:boolean}>(join(root,SETTINGS_PATH),1024*1024);
  if(settings?.enabled===false) throw new Error('SYNC_PAUSED');
  if(!stat(join(root,'.memory/MEMORY.md'))?.isFile() || !stat(join(root,'.memory/runtime/state.sqlite'))?.isFile()) throw new Error('SYNC_CHECKOUT');
  if(stat(join(root,'.git')) && tracksDatabase(root)!==false) throw new Error('GIT_TRACKED_DATABASE');
}
export function enroll(project:Project,remote?:{host:string;id:string}):Pair {
  if(remote && !HOST.test(remote.host)) throw new Error('SYNC_HOST');
  const id=remote?.id??randomBytes(16).toString('hex');
  if(!ID.test(id)) throw new Error('SYNC_PAIR');
  const checkout=binding(project),{agentDir,root,sessionDir}=project;
  permitted(root);
  if(pairFor(root,agentDir)) throw new Error('SYNC_EXISTS');
  const dir=privateScopeDirectory(join(home(agentDir),id));
  const pair={root,sessionDir,agentDir,id,dir,checkout,host:remote?.host,paused:false};
  writeFileSync(guardScopePath(join(dir,'pair.json')),JSON.stringify(pair),{flag:'wx',mode:0o600,flush:true});
  return pair;
}
export function setPaused(pair:Pair,paused:boolean){
  const current=readPair(pair.agentDir,pair.id);
  if(current.checkout!==pair.checkout || current.host!==pair.host || current.root!==pair.root) throw new Error('SYNC_CHANGED');
  writePrivate(join(pair.dir,'pair.json'),{...current,paused});
}
export function verifyPermission(pair:Pair){
  const current=readPair(pair.agentDir,pair.id);
  if(current.paused) throw new Error('SYNC_PAUSED');
  if(current.checkout!==pair.checkout || current.host!==pair.host || current.sessionDir!==pair.sessionDir || current.root!==pair.root) throw new Error('SYNC_CHANGED');
  permitted(current.root);
}
export function report(pair:Pair){return readPrivate<Report>(join(pair.dir,'status.json'));}
