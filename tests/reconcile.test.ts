import { expect,test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/memory/core';
import { learningComplete, learningNext, learningRead, learningReport, learningStatus } from '../src/memory/learning';
import { exportTransfer, prepareImport, TRANSFER_PATH } from '../src/memory/transfer';

const path=(root:string)=>join(root,'.memory/runtime/state.sqlite');
function fork(write:(a:MemoryStore,b:MemoryStore,ids:string[])=>void,verify?:(s:MemoryStore)=>void,failure='TRANSFER_CONFLICT') {
  const dir=mkdtempSync(join(tmpdir(),'memory-fork-')),local=join(dir,'local'),remote=join(dir,'remote');
  try {
    for(const root of [local,remote]) {
      mkdirSync(join(root,'.memory/runtime'),{recursive:true});
      writeFileSync(join(root,'.memory/MEMORY.md'),'# Notes');
    }
    const base=new MemoryStore(local);
    const ids=Array.from({length:8},(_,i)=>base.capture('common','user','Original message '+i));
    ids.push(base.capture('common','user','x'.repeat(14000)));base.close();
    copyFileSync(path(local),path(remote));
    const a=new MemoryStore(local),b=new MemoryStore(remote);
    try {write(a,b,ids);} finally {a.close();b.close();}
    const hash=exportTransfer(remote).hash!;
    copyFileSync(join(remote,TRANSFER_PATH),join(local,TRANSFER_PATH));
    const before=readFileSync(path(local));
    if(!verify) {
      expect(()=>prepareImport(local,hash)).toThrow(failure);
      expect(readFileSync(path(local)).equals(before)).toBe(true);
      return;
    }
    const plan=prepareImport(local,hash);
    expect(plan.merge?.alternatives.some(x=>x.includes('learn'))).toBe(true);
    plan.apply({acceptAlternatives:true});
    const s=new MemoryStore(local,{readOnly:true});
    try {verify(s);} finally {s.close();}
    expect(prepareImport(local,hash).changed).toBe(false);
    expect(exportTransfer(local,hash).episodes).toBe(11);
  } finally {rmSync(dir,{recursive:true,force:true});}
}
const review=(s:MemoryStore,summary:string)=>{
  const packet=learningNext(s);
  learningComplete(s,{id:packet.id!,summary,outcome:'nothing-durable',records:[]});
  return packet.id!;
};

test('equivalent coverage across checkouts keeps one original receipt, the longer cursor and both unreviewed tails',()=>{
  let first='',last='';
  fork((a,b)=>{
    review(a,'Local review.');first=review(b,'Other review.');last=review(a,'Long message, first part.');
    a.capture('local','user','From local.');b.capture('remote','user','From remote.');
    a.commit('a',[],'Local checkpoint.');b.commit('b',[],'Other checkpoint.');
  },s=>{
    expect(learningReport(s).reviewedBatches).toBe(2);
    expect(learningRead(s,first)).toMatchObject({found:true,summary:'Other review.'});
    expect(learningStatus(s).lastPacket).toBe(last);
    expect(learningNext(s).sources.map(x=>[x.offset,x.text])).toEqual([[12000,'x'.repeat(2000)],[0,'From remote.'],[0,'From local.']]);
    expect(s.checkpoint('a')?.summary).toBe('Local checkpoint.');expect(s.checkpoint('b')?.summary).toBe('Other checkpoint.');
  });
});

test('no cursor can skip a different post-fork episode at the same rowid',()=>fork((a,b)=>{
  a.capture('local','user','Reviewed here.');b.capture('remote','user','Not reviewed there.');
  review(a,'First.');review(a,'Second.');review(a,'Last.');
}));

test('two independently accepted decisions for one topic cannot be combined under different IDs',()=>fork((a,b,ids)=>{
  for(const [i,s] of [a,b].entries()) {
    const quote='Original message '+i;
    s.commit('run'+i,[{id:'choice'+i,kind:'decision',status:'accepted',text:'Choice '+i,rationale:quote,topic:'store',expectedVersion:0,source:{episode:ids[i],quote}}],'Choice.');
  }
}));

test.each(['rejected','proposed'])('refuse incompatible %s rows even when the version numbers match',status=>fork((a,b,ids)=>{
  for(const [i,s] of [a,b].entries()) {
    const n=status==='rejected'?0:i,quote='Original message '+n;
    s.commit('run'+i,[{id:'choice',kind:'decision',status,text:'Choice '+i,rationale:quote,expectedVersion:0,source:{episode:ids[n],quote}}],'Choice.');
  }
}));

test('a reused episode ID with different original bytes is not a common ancestor',()=>fork((a,b,ids)=>{
  a.db.query('UPDATE episodes SET text=? WHERE id=?').run('Changed source.',ids[3]);
}));
test('an incomplete version chain cannot be spliced into another one',()=>fork((a,b,ids)=>{
  for(let n=0;n<2;n++) a.commit('item',[{id:'rule',kind:'fact',status:'active',text:'Revision '+n,expectedVersion:n,source:{episode:ids[1],quote:'Original message 1'}}],'Saved.');
  a.db.exec('DELETE FROM versions WHERE version=1');
}));
test('competing checkpoints under a single run do not overwrite each other',()=>fork((a,b)=>{
  a.commit('same',[],'Local milestone.');b.commit('same',[],'Different milestone.');
}));
test('an older damaged source invalidates coverage even when the final cursor still matches',()=>fork((a,b,ids)=>{
  review(a,'First.');review(b,'First.');
  a.db.query('UPDATE episodes SET text=? WHERE id=?').run('Different message.',ids[0]);
},undefined,'LEARN_STATE'));
