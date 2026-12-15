import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore, type Change } from '../src/memory/core';
import { qualityReport, qualityReviewInput } from '../src/memory/quality';

function fixture(fn:(s:MemoryStore)=>void) {
  const dir=mkdtempSync(join(tmpdir(),'huimem-quality-')),s=new MemoryStore(dir);
  try {fn(s);} finally {s.close();rmSync(dir,{recursive:true,force:true});}
}
function add(s:MemoryStore,id:string,text:string,quote=text,extra:Partial<Change>={}) {
  const episode=s.capture(id,'user',quote);
  s.commit('source',[{id,kind:'fact',status:'active',text,expectedVersion:0,source:{episode,quote},...extra}],'Saved.');
  return episode;
}

test('near duplicates, numeric conflicts, negation and conditional changes are independent review signals, not mutations',()=>fixture(s=>{
  const quote='Только если кэш доступен, ждать 30 секунд.';
  add(s,'wait','Всегда ждать 60 секунд.',quote);
  add(s,'base','Keep the local archive encrypted.');
  add(s,'copy','The local archive stays encrypted.',undefined,{status:'proposed'});
  add(s,'negative','Do not keep the local archive encrypted.');
  add(s,'gone','Keep the local archive encrypted.',undefined,{status:'retired'});
  add(s,'size','Archive size limit: 500 MB.');
  add(s,'larger','Archive size limit: 800 MB.');
  const reader=new MemoryStore(s.root,{readOnly:true});
  try {
    const before=s.db.query('PRAGMA data_version').get();
    const report=qualityReport(reader);
    expect(report.proposals.count).toBe(1);
    expect(report.sourceChecks.find(x=>x.id==='wait')?.reasons).toEqual(expect.arrayContaining(['numbers','condition']));
    expect(report.mergeCandidates.some(pair=>pair.ids.includes('base') && pair.ids.includes('copy'))).toBe(true);
    expect(report.conflicts.some(pair=>pair.ids.includes('negative') && pair.reasons.includes('negation'))).toBe(true);
    expect(report.conflicts.some(pair=>pair.ids.includes('size') && pair.ids.includes('larger'))).toBe(true);
    expect(report.mergeCandidates.some(pair=>pair.ids.includes('negative') || pair.ids.includes('larger') || pair.ids.includes('gone'))).toBe(false);
    expect(qualityReport(reader,'size').mergeCandidates).toEqual([]);
    expect(s.db.query('PRAGMA data_version').get()).toEqual(before);
    expect(reader.current('copy')).toMatchObject({status:'proposed',version:1});
  } finally {reader.close();}
}));

test('a selected check shows original roles, previous requirement and changed source context, never unrelated conversation',()=>fixture(s=>{
  const first=add(s,'deadline','Back up every 10 minutes.');
  const second=add(s,'deadline','Back up every 15 minutes.','Back up every 20 minutes.',{expectedVersion:1});
  s.capture('elsewhere','user','Unrelated private sentence');
  const input=qualityReviewInput(s,'deadline');
  expect(input.selected).toMatchObject({id:'deadline',version:2,source:{episode:second,quote:'Back up every 20 minutes.',role:'user'},text:'Back up every 15 minutes.'});
  expect(input.previous).toMatchObject({id:'deadline',version:1,source:{episode:first,role:'user'}});
  expect(JSON.stringify(input)).not.toContain('Unrelated private sentence');
  expect(qualityReport(s,'deadline').changes[0]).toMatchObject({id:'deadline',version:2,previousVersion:1});
  expect(()=>qualityReviewInput(s,'missing')).toThrow('QUALITY_RECORD');
}));

test('usage distinguishes explicit lookup, context delivery and no observation by current project version',()=>fixture(s=>{
  for(const id of ['looked','delivered','old','quiet']) add(s,id,'Reference '+id,undefined,{status:'proposed'});
  const run='work:0',current=s.current('looked')!;
  s.recordIdRetrieval(run,'looked',current);
  s.recordIdRetrieval(run,'old',s.current('old'));
  s.recordEvidence(run,'looked',{},[{id:'looked',version:1,match:true}]);
  add(s,'old','Updated wording.',undefined,{status:'proposed',expectedVersion:1});
  const packet=s.recallDetailed('delivered',5200,[],s.authority(),{automatic:true});
  s.recordRetrieval(run,'context',packet,packet.text);
  expect(qualityReport(s).proposals).toMatchObject({count:4,explicitlyRead:1,deliveredOnly:1,unobserved:2});
  expect(qualityReport(s,'looked').selected?.usage).toMatchObject({explicitReads:1,evidenceChecks:1});
  expect(qualityReport(s,'old').selected?.usage.explicitReads).toBe(0);
}));

test('an explicit user exception is not reported as a duplicate or a reversing verdict',()=>fixture(s=>{
  const text='Use the remote cache.';
  add(s,'base',text,'Do not use the remote cache.',{kind:'decision',status:'rejected',rationale:'Do not use the remote cache.'});
  add(s,'exception',text,'For src/test.ts: '+text,{kind:'decision',status:'accepted',rationale:text,exceptionTo:'base',when:{paths:['src/test.ts']}});
  const report=qualityReport(s);
  expect(report.conflicts).toEqual([]);expect(report.mergeCandidates).toEqual([]);
  expect(qualityReviewInput(s,'exception').selected.exceptionTo).toBe('base');
}));
