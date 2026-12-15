import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/memory/core';
import { learningComplete, learningNext, learningPreview, learningReport, learningStatus } from '../src/memory/learning';

function fixture(fn:(s:MemoryStore)=>void) {
  const dir=mkdtempSync(join(tmpdir(),'huimem-metrics-'));
  const s=new MemoryStore(dir);
  try {fn(s);} finally {s.close();rmSync(dir,{recursive:true,force:true});}
}
const skip={outcome:'nothing-durable' as const,summary:'No durable changes.',records:[]};

test('preview agrees with real packet cuts for Unicode, overlap, partial sources, empty text and source limits',()=>fixture(s=>{
  expect(learningPreview(s)).toMatchObject({pendingSources:0,packets:0,characters:0,overlapCharacters:0,partialSource:false});
  const samples=['x'.repeat(11599)+'𐀀'+'y'.repeat(398)+'𐀀'+'z'.repeat(24000),'a'.repeat(11999),'1','',...Array.from({length:15},(_,i)=>'message '+i)];
  for(const text of samples) s.capture('past','user',text);
  const preview=learningPreview(s), total=samples.reduce((n,t)=>n+t.length,0);
  expect(preview).toMatchObject({pendingSources:samples.length,partialSource:false,characters:total});
  let packets=0,characters=0,overlapCharacters=0;
  for(;;) {
    const packet=learningNext(s);
    if(!packet.id) break;
    for(const src of packet.sources) {characters+=src.text.length;overlapCharacters+=src.contextBefore.length;}
    learningComplete(s,{id:packet.id,...skip},undefined,[]);
    if(++packets===1) {
      const before=learningStatus(s);
      expect(learningPreview(s)).toMatchObject({partialSource:true,characters:total-characters,packets:preview.packets-1});
      expect(learningStatus(s)).toEqual(before);
    }
  }
  expect(preview).toMatchObject({packets,characters,overlapCharacters});
  expect(learningPreview(s).packets).toBe(0);
  s.db.query('UPDATE episodes SET text=? WHERE id=(SELECT id FROM episodes ORDER BY rowid DESC LIMIT 1)').run('drift');
  expect(()=>learningPreview(s)).toThrow('LEARN_STATE');
}));

test('only the runtime attributes writes, replay never reclassifies a receipt, missing historical attribution stays unknown',()=>fixture(s=>{
  const id='policy';
  const save=(text:string,expectedVersion:number)=>{
    const episode=s.capture('user','user',text);
    s.commit('work',[{id,kind:'fact',status:'active',text,expectedVersion,source:{episode,quote:text}}],'Saved.');
    return {id,version:expectedVersion+1};
  };
  const complete=(ref:{id:string;version:number},written?:{id:string;version:number}[])=>{
    const input={id:learningNext(s).id!,outcome:'recorded' as const,records:[ref],summary:'Checked.'};
    const saved=learningComplete(s,input,undefined,written);
    expect(learningComplete(s,input,undefined,[]).receipt).toEqual(saved.receipt);
  };
  const first=save('One.',0);complete(first,[first]);
  const next=save('Two.',1);complete(next,[next]);
  s.capture('past','user','Still two.');complete(next,[]);
  s.capture('past','user','Legacy review.');complete(next);
  s.capture('past','assistant','Goodbye.');learningComplete(s,{id:learningNext(s).id!,...skip},undefined,[]);
  const reader=new MemoryStore(s.root,{readOnly:true});
  try {
    expect(learningReport(reader)).toMatchObject({reviewedBatches:5,recordedBatches:4,nothingDurableBatches:1,created:1,updated:1,reused:1,unmeasuredBatches:1,
      unmeasuredConflictBatches:5,pendingSources:0});
    expect(learningPreview(reader).pendingSources).toBe(0);
  } finally {reader.close();}
  s.db.query("UPDATE meta SET value='{}' WHERE key LIKE 'learning.v1.receipt:%'").run();
  expect(()=>learningReport(s)).toThrow('LEARN_STATE');
}));

test('a partial message is not a growing queue, a replay cannot shift the baseline, and a manual drain resets it',()=>fixture(s=>{
  s.capture('past','user','x'.repeat(31000));
  const auto={mode:'auto' as const,conflictAttempts:0};
  const first={id:learningNext(s).id!,...skip};
  learningComplete(s,first,undefined,[],auto);
  expect(learningStatus(s)).toMatchObject({partialSource:true,autoLag:{previousPending:null,pending:1,delta:null}});
  learningComplete(s,first,undefined,[],auto);
  expect(learningStatus(s).autoLag?.delta).toBeNull();
  learningComplete(s,{id:learningNext(s).id!,...skip},undefined,[],auto);
  expect(learningStatus(s)).toMatchObject({partialSource:true,autoLag:{previousPending:1,pending:1,delta:0}});
  learningComplete(s,{id:learningNext(s).id!,...skip},undefined,[],{mode:'all',conflictAttempts:1});
  expect(learningStatus(s).autoLag).toBeUndefined();
  expect(learningReport(s)).toMatchObject({conflictAttempts:1,pendingSources:0,unmeasuredConflictBatches:0});
}));
