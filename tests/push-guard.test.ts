import { expect,test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pushGuard, setPushGuard } from '../src/memory/push-guard';

function checkout(fn:(root:string,path:string)=>void) {
  const root=mkdtempSync(join(tmpdir(),'huimem-push-'));
  try {
    execFileSync('git',['init','-q',root]);
    fn(root,join(root,'.git','hooks','pre-push'));
  }finally{rmSync(root,{recursive:true,force:true});}
}
test('a session database or a tracked WAL alone also prevents mixing live memory and snapshots',()=>checkout(root=>{
  for(const name of ['state.sqlite-wal',`scopes/${'a'.repeat(64)}/.memory/runtime/state.sqlite`]) {
    const path='.memory/runtime/'+name;
    mkdirSync(join(root,path,'..'),{recursive:true});
    writeFileSync(join(root,path),'tracked');
    execFileSync('git',['-C',root,'update-index','--add',path]);
    expect(pushGuard(root).tracked).toBe(true);
    execFileSync('git',['-C',root,'update-index','--force-remove',path]);
    expect(pushGuard(root).tracked).toBe(false);
  }
}));
test('removing push confirmation restores the original Git LFS hook byte for byte',()=>checkout((root,path)=>{
  const original='#!/bin/sh\ncommand -v git-lfs >/dev/null 2>&1 || { printf >&2 "missing"; exit 2; }\ngit lfs pre-push "$@"\n';
  writeFileSync(path,original,{mode:0o755});
  const status=pushGuard(root);
  expect(status.state).toBe('off');
  setPushGuard(root,status,true);
  const on=pushGuard(root);expect(on.state).toBe('on');
  setPushGuard(root,on,true);
  expect(readFileSync(path,'utf8')).toBe(original);
}));
test('a consented v1 hook upgrade still removes cleanly without modifying the LFS hook',()=>checkout((root,path)=>{
  const original='#!/bin/sh\ncommand -v git-lfs >/dev/null 2>&1 || { printf >&2 "missing"; exit 2; }\ngit lfs pre-push "$@"\n';
  writeFileSync(path,original,{mode:0o755});
  setPushGuard(root,pushGuard(root),false);
  const v1=readFileSync(path,'utf8').replace('confirmation v2','confirmation v1').replace(' .memory/omp-sessions','');
  writeFileSync(path,v1);
  const old=pushGuard(root);
  expect(old.state).toBe('legacy');
  expect(readFileSync(path,'utf8')).toBe(v1);
  setPushGuard(root,old,true);
  const active=pushGuard(root);
  expect(active.state).toBe('on');
  setPushGuard(root,active,true);
  expect(readFileSync(path,'utf8')).toBe(original);
}));
test('custom hooks, changed consent targets and external hook directories stay untouched',()=>checkout((root,path)=>{
  const before=pushGuard(root),custom='#!/bin/sh\nexit 22\n';
  writeFileSync(path,custom,{mode:0o755});
  expect(()=>setPushGuard(root,before,false)).toThrow('PUSH_GUARD');
  expect(pushGuard(root).state).toBe('custom');
  expect(readFileSync(path,'utf8')).toBe(custom);
  rmSync(path);
  execFileSync('git',['-C',root,'config','core.hooksPath','custom']);
  expect(pushGuard(root).state).toBe('custom');
  expect(existsSync(join(root,'custom','pre-push'))).toBe(false);
}));
