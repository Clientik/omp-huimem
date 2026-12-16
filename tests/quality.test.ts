import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore, type Change } from '../src/memory/core';
import { proposalReport, qualityHealth, qualityReport, qualityReviewInput } from '../src/memory/quality';
import { wikiPublish } from '../src/memory/wiki';

function fixture(fn:(s:MemoryStore)=>void) {
  const dir=mkdtempSync(join(tmpdir(),'huimem-quality-')),s=new MemoryStore(dir);
  try {fn(s);} finally {s.close();rmSync(dir,{recursive:true,force:true});}
}
function add(s:MemoryStore,id:string,text:string,quote=text,extra:Partial<Change>={}) {
  const episode=s.capture(id,'user',quote);
  s.commit('source',[{id,kind:'fact',status:'active',text,expectedVersion:0,source:{episode,quote},...extra}],'Saved.');
  return episode;
}

test('health separates broken evidence, dependency drift and stale Wiki without counting retired records',()=>fixture(s=>{
  const episode=add(s,'base','Keep release builds signed.');
  const archived=add(s,'old','Retired note.',undefined,{status:'retired'});
  const text='Version one';
  writeFileSync(join(s.root,'policy.txt'),text);
  s.commit('file',[{id:'policy',kind:'fact',status:'active',text,expectedVersion:0,source:s.fileSource('policy.txt',text)}],'Policy.');
  add(s,'dependent','Read the current policy.',undefined,{dependsOn:[{id:'policy'}]});
  wikiPublish(s,{id:'release',title:'Release policy',body:'Ship signed builds.',records:[{id:'base',version:1}]});
  expect(qualityHealth(s)).toMatchObject({stale:0,missing:0,wiki:0});
  writeFileSync(join(s.root,'policy.txt'),'Version two');
  s.db.query('DELETE FROM episodes WHERE id IN (?,?)').run(episode,archived);
  expect(qualityHealth(s)).toMatchObject({stale:2,missing:2,wiki:1});
  expect(s.current('dependent')).toMatchObject({version:1,status:'active',freshness:'STALE'});
}));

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
    const health=qualityHealth(reader);
    expect(health.conflicts).toBeGreaterThan(0);
    expect(health.duplicates).toBeGreaterThan(0);
    expect(health.limited).toBe(false);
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

test('one user message groups different proposals but never corroborates itself or erases a condition',()=>fixture(s=>{
  const phrase='Use this scene for rendering tests',full=phrase+' only if the preview is enabled.';
  const quote=phrase+'.',episode=s.capture('user','user',`${quote} ${full}`);
  const draft=(id:string,text:string,q:string)=>({id,kind:'fact',status:'proposed',text,expectedVersion:0,source:{episode,quote:q}});
  s.commit('work',[
    {...draft('rule','Graphics test scene',quote),kind:'decision',status:'accepted',rationale:quote},
    draft('alias','Test map',phrase),draft('conditional','Test map',full),
  ],'One source.');
  const [alias,conditional]=proposalReport(s).items;
  expect(alias).toMatchObject({ref:'alias@1',origin:'user',group:['conditional@1']});
  expect(alias.candidates).toContainEqual(expect.objectContaining({ref:'rule@1',relation:'duplicate'}));
  expect(conditional.candidates).toContainEqual(expect.objectContaining({ref:'alias@1',relation:'conflicts',reason:expect.stringContaining('condition')}));
  expect(alias.candidates.some(c=>c.relation==='corroborates')).toBe(false);
  expect(qualityReport(s,'alias').mergeCandidates.some(pair=>pair.ids.includes('rule'))).toBe(true);
  expect(s.current('alias')?.source.quote).toBe(phrase);
}));

test('a date added to one summary does not hide a shared quotation, and matching summaries cannot hide an original veto',()=>fixture(s=>{
  const phrase='This map is for graphics tests',quote=phrase+'.';
  const episode=add(s,'rule','16.12.2026. A scene for graphics tests.',quote,{kind:'decision',status:'accepted',rationale:quote});
  const text='A scene for graphics tests.';
  add(s,'alias',text,quote,{status:'proposed',source:{episode,quote:phrase}});
  add(s,'different',text,'Do not use this map for graphics tests.');
  const {candidates}=proposalReport(s).items[0];
  expect(candidates.find(c=>c.ref==='rule@1')).toMatchObject({status:'accepted',sameQuote:true,reason:'numbers'});
  expect(candidates.find(c=>c.ref==='different@1')).toMatchObject({relation:'conflicts',reason:'negation'});
}));

test('independent evidence must be verified, fresh and later for dialogue; a refusal is never support',()=>fixture(s=>{
  const text='Keep backups offline.',file=join(s.root,'policy.txt');
  add(s,'prior',text);
  const episode=s.capture('chat','assistant',text);
  const draft={id:'idea',kind:'fact',text,status:'proposed',expectedVersion:0,source:{episode,quote:text}};
  s.commit('idea',[draft],'Candidate only.');
  writeFileSync(file,text);
  s.commit('file',[{...draft,id:'policy',status:'active',source:s.fileSource('policy.txt',text)}],'Checked file.');
  const source={episode:s.capture('later','user',text,{deduplicate:false}),quote:text};
  s.commit('later',[{...draft,id:'confirmed',status:'active',source}],'Later statement.');
  add(s,'veto',text,'Never keep backups offline.',{kind:'decision',status:'rejected',rationale:'Never keep backups offline.'});
  const inspect=()=>proposalReport(s).items[0];
  const item=inspect();
  expect(item.origin).toBe('assistant');
  expect(item.candidates.filter(c=>c.relation==='corroborates').map(c=>c.ref).sort()).toEqual(['confirmed@1','policy@1']);
  expect(item.candidates.find(c=>c.ref==='veto@1')?.relation).toBe('conflicts');
  writeFileSync(file,'Policy changed.');
  expect(inspect().candidates.some(c=>c.ref==='policy@1' && c.relation==='corroborates')).toBe(false);
  expect(s.current('idea')).toMatchObject({status:'proposed',version:1});
}));

test('a later user verdict can supersede a draft; stale files and page boundaries stay visible without writes',()=>fixture(s=>{
  const text='Use local storage.';
  add(s,'zz',text,text,{kind:'decision',status:'proposed',topic:'storage',rationale:text});
  const user=s.capture('later','user',text,{deduplicate:false});
  s.commit('later',[{id:'choice',kind:'decision',topic:'storage',status:'accepted',rationale:text,text,expectedVersion:0,
    source:{episode:user,quote:text}}],'User chose.');
  const file=join(s.root,'old.txt');
  writeFileSync(file,'First value.');
  s.commit('file',[{id:'file',kind:'fact',status:'proposed',expectedVersion:0,text:'First value.',source:s.fileSource('old.txt','First value.')}],'Candidate.');
  writeFileSync(file,'Changed.');
  for(let i=0;i<10;i++) add(s,'p'+i,`Isolated ${i}`,undefined,{status:'proposed'});
  const reader=new MemoryStore(s.root,{readOnly:true});
  try {
    const before=s.db.query('PRAGMA data_version').get();
    const first=proposalReport(reader),second=proposalReport(reader,2);
    expect(first.counts).toMatchObject({proposed:12,decisions:1,stale:1});
    expect(first.items[0]).toMatchObject({id:'zz',priority:true,candidates:[{ref:'choice@1',relation:'supersedes'}]});
    expect(first.items.find(i=>i.id==='file')).toMatchObject({origin:'file',stale:true});
    expect([...first.items,...second.items].map(i=>i.id)).toEqual(['zz','file',...Array.from({length:10},(_,i)=>'p'+i)]);
    expect(proposalReport(reader,3).items).toEqual([]);
    expect(s.db.query('PRAGMA data_version').get()).toEqual(before);
  }finally{reader.close();}
}));
