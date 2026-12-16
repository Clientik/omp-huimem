import { learningComplete, learningNext } from '../src/memory/learning';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import install from '../src/extensions/project-memory';
import { MemoryStore } from '../src/memory/core';
import { personalRoot, sessionRoot } from '../src/memory/scopes';

function fixture() {
  const root=mkdtempSync(join(tmpdir(),'huimem-learning-'));
  mkdirSync(join(root,'.memory'));
  writeFileSync(join(root,'.memory/MEMORY.md'),'# Project memory\n');
  const store=new MemoryStore(root), handlers:any={}, tools:any={}, commands:any={};
  const chain:any=new Proxy(()=>chain,{get:()=>chain}), turn=Promise.withResolvers<any>(), messages:any[]=[];
  let delivery=Promise.withResolvers<{customType:string;content:string}>();
  let idle=Promise.withResolvers<void>();idle.resolve();
  const ctx:any={cwd:root,hasUI:false,agent:{kind:'main'},sessionManager:{getSessionId:()=>'native-dialogue'},waitForIdle:()=>idle.promise};
  install({zod:chain,on:(name:string,fn:any)=>handlers[name]=fn,registerTool:(tool:any)=>tools[tool.name]=tool,
    registerCommand:(name:string,command:any)=>commands[name]=command,sendMessage:(message:any,options:any)=>{
      messages.push(message);
      if(options?.triggerTurn) {idle=Promise.withResolvers();turn.resolve(message);delivery.resolve(message);delivery=Promise.withResolvers();}
    }} as any,{agentDir:join(root,'profile')});
  const end=handlers.agent_end;
  handlers.agent_end=(event:{willContinue?:boolean;awaitingAsyncWork?:boolean},host:typeof ctx)=>{
    if(!event.willContinue && !event.awaitingAsyncWork) idle.resolve();
    return end(event,host);
  };
  const call=(params:any,signal?:AbortSignal)=>tools.project_memory.execute('learning',params,signal,undefined,ctx);
  const ok=async(params:any)=>{
    const result=await call(params);
    if(result.isError) throw new Error(result.details.error);
    return result.details;
  };
  return {root,store,ctx,handlers,commands,call,ok,turn,messages,nextTurn:()=>delivery.promise,settle:()=>idle.resolve(),
    async clean(){await handlers.session_shutdown({},ctx);store.close();rmSync(root,{recursive:true,force:true});}};
}
function fact(store:MemoryStore,id:string,quote:string,expectedVersion=0) {
  const episode=store.capture('old-dialogue','user',quote);
  store.commit('seed',[{id,kind:'fact',status:'active',text:quote,expectedVersion,source:{episode,quote},dependsOn:[]}],'Source-backed fact');
  return episode;
}
const revision=(store:MemoryStore)=>{
  // The fixed PRAGMA always returns its schema-defined numeric data_version.
  const row=store.db.query('PRAGMA data_version').get() as {data_version:number};
  return row.data_version;
};

describe('one source-to-knowledge learning lifecycle',()=>{
  test('old dialogues are offered oldest-first without writes or inventing facts; partial Unicode sources resume after restart',async()=>{
    const f=fixture();try {
      const original='a'.repeat(11999)+'😀'+' хвост';
      const first=f.store.capture('legacy-0.6.10','user',original);
      const second=f.store.capture('legacy-0.7.0','assistant','Proposed procedure, not a verified fact.');
      await f.ok({op:'status'});
      const before=revision(f.store);
      const packet=await f.ok({op:'learn',action:'next'});
      expect(packet.sources.map((source:any)=>source.id)).toEqual([first]);
      expect(packet.sources[0]).toMatchObject({role:'user',offset:0,endOffset:11999,length:12007,text:'a'.repeat(11999)});
      expect((await f.ok({op:'learn',action:'next'})).id).toBe(packet.id);
      expect(revision(f.store)).toBe(before);
      const complete={op:'learn',action:'complete',id:packet.id,outcome:'nothing-durable',summary:'Reviewed the incomplete source; no durable claim in this slice.',records:[]};
      await f.ok(complete);
      await f.handlers.session_switch({},f.ctx);
      const tail=await f.ok({op:'learn',action:'next'});
      expect(tail.sources.map((source:any)=>[source.id,source.role,source.offset])).toEqual([[first,'user',11999],[second,'assistant',0]]);
      expect(tail.sources[0].text).toBe('😀 хвост');
      expect(tail.sources[0].contextBefore).toBe('a'.repeat(400));
      await f.ok({...complete,id:tail.id,summary:'Remaining source reviewed; the assistant procedure is still unverified.'});
      expect((await f.ok({op:'learn',action:'next'})).sources).toEqual([]);
      expect((await f.ok({op:'learn',action:'status'})).pendingSources).toBe(0);
      expect(f.store.latestRecords()).toEqual([]);
      expect(f.store.episode(first).text).toBe(original);
    } finally {await f.clean();}
  });

  test('new messages do not invalidate an offered packet; identical acknowledgements do not write and conflicting replays cannot replace them',async()=>{
    const f=fixture();try {
      const first=f.store.capture('old','user','Only a short exchange, nothing to retain.');
      const packet=await f.ok({op:'learn',action:'next'});
      const other=new MemoryStore(f.root);
      let later:string;
      try {later=other.capture('external-writer','user','A later message must remain pending.');} finally {other.close();}
      const params={op:'learn',action:'complete',id:packet.id,outcome:'nothing-durable',summary:'No durable knowledge in the reviewed exchange.',records:[]};
      const saved=await f.ok(params);
      expect(saved.unchanged).toBe(false);
      expect(saved.receipt.sources.map((source:any)=>source.id)).toEqual([first]);
      const before=revision(f.store);
      expect((await f.ok(params)).unchanged).toBe(true);
      expect(revision(f.store)).toBe(before);
      expect((await f.call({...params,summary:'Different review result.'})).details.code).toBe('LEARN_CONFLICT');
      expect((await f.ok({op:'learn',action:'next'})).sources.map((source:any)=>source.id)).toEqual([later!]);
      expect((await f.ok({op:'learn',action:'read',id:packet.id})).summary).toBe(params.summary);
    } finally {await f.clean();}
  });

  test('failed validation, cancellation and source changes never advance coverage',async()=>{
    const f=fixture();try {
      const episode=f.store.capture('old','user','Keep decisions source-backed.');
      const packet=await f.ok({op:'learn',action:'next'});
      const params={op:'learn',action:'complete',id:packet.id,outcome:'nothing-durable',summary:'Reviewed this source without a durable addition.',records:[]};
      expect((await f.call({...params,summary:''})).details.code).toBe('LEARN_INPUT');
      expect((await f.call({...params,outcome:'recorded',records:[{id:'invented',version:1}]})).details.code).toBe('LEARN_RECORD');
      const abort=new AbortController();abort.abort();
      expect((await f.call(params,abort.signal)).details.code).toBe('LEARN_ABORTED');
      expect((await f.ok({op:'learn',action:'next'})).id).toBe(packet.id);
      f.store.db.query('UPDATE episodes SET text=? WHERE id=?').run('A source edited outside the plugin.',episode);
      expect((await f.call(params)).details.code).toBe('LEARN_CONFLICT');
      expect((await f.ok({op:'learn',action:'status'})).pendingSources).toBe(1);
    } finally {await f.clean();}
  });

  test('review results pin checked versions without promoting assistant observations, and survive an older writer',async()=>{
    const f=fixture();try {
      const assistant=f.store.capture('old','assistant','A cache might reduce repeated disk reads.');
      const packet=await f.ok({op:'learn',action:'next'});
      const change={id:'cache-proposal',kind:'procedure',status:'proposed',text:'Investigate a cache for repeated disk reads.',expectedVersion:0,
        source:{origin:'episode',episode:assistant,quote:'A cache might reduce repeated disk reads.'},dependsOn:[]};
      await f.ok({op:'commit',summary:'Unverified cache proposal.',changes:[change]});
      const result=await f.ok({op:'learn',action:'complete',id:packet.id,outcome:'recorded',summary:'Retained only as an unverified proposal.',records:[{id:'cache-proposal',version:1}]});
      expect(result.receipt.records).toEqual([{id:'cache-proposal',version:1}]);
      expect(result.coverageIsNotEvidence).toBe(true);
      expect(f.store.current('cache-proposal')).toMatchObject({status:'proposed',version:1,source:{episode:assistant}});
      expect((await f.call({op:'wiki',action:'publish',id:'cache',title:'Cache',body:'Cache is beneficial.',records:[{id:'cache-proposal',version:1}]})).details.code).toBe('WIKI_SOURCE');
      f.store.db.query("INSERT OR REPLACE INTO meta VALUES ('plugin','0.6.10')").run();
      const later=f.store.capture('older-writer','user','We have not measured this cache.');
      await f.handlers.session_switch({},f.ctx);
      expect((await f.ok({op:'learn',action:'next'})).sources.map((source:any)=>source.id)).toEqual([later]);
      // These fixed schema-owned SELECTs return the named TEXT and COUNT columns.
      const schema=f.store.db.query("SELECT value FROM meta WHERE key='schema'").get() as {value:string};
      const tables=f.store.db.query("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get() as {n:number};
      expect(schema.value).toBe('2');
      expect(tables.n).toBe(11);
    } finally {await f.clean();}
  });

  test('stale result versions cannot close a review; pause, off and native session scopes retain their boundaries',async()=>{
    const f=fixture();try {
      fact(f.store,'database','Use SQLite for this project.');
      const packet=await f.ok({op:'learn',action:'next'});
      fact(f.store,'database','Use SQLite WAL for this project.',1);
      const params={op:'learn',action:'complete',id:packet.id,outcome:'recorded',summary:'Reviewed storage.',records:[{id:'database',version:1}]};
      expect((await f.call(params)).details.code).toBe('LEARN_RECORD');
      expect((await f.ok({op:'learn',action:'next'})).sources[0].id).toBe(packet.sources[0].id);
      await f.commands.huimem.handler('pause',f.ctx);
      expect((await f.call({...params,records:[{id:'database',version:2}]})).details.code).toBe('COMMITS_PAUSED');
      expect((await f.ok({op:'learn',action:'next'})).sources[0].id).toBe(packet.sources[0].id);
      await f.commands.huimem.handler('resume',f.ctx);
      expect((await f.ok({op:'learn',scope:'session',action:'next'})).sources).toEqual([]);
      expect((await f.call({op:'learn',scope:'session',action:'complete',id:packet.id,outcome:'nothing-durable',summary:'Wrong scope.',records:[]})).details.code).toBe('LEARN_CONFLICT');
      expect((await f.call({op:'learn',scope:'personal',action:'next'})).details.code).toBe('PERSONAL_MEMORY_NOT_ENABLED');
      await f.commands.huimem.handler('off',f.ctx);
      expect((await f.call({op:'learn',action:'next'})).details.code).toBe('PROJECT_MEMORY_OFF');
    } finally {await f.clean();}
  });
  test('damaged coverage metadata is diagnosed read-only rather than reset or treated as reviewed',async()=>{
    const f=fixture();try {
      f.store.capture('old','user','Original evidence remains available.');
      f.store.db.query('INSERT INTO meta VALUES(?,?)').run('learning.v1','{"schema":1,"cursor":{"position":1}}');
      const before=revision(f.store);
      const diagnostic=await f.ok({op:'doctor'});
      expect(diagnostic.issues.some((issue:any)=>issue.code==='LEARN_STATE')).toBe(true);
      expect(revision(f.store)).toBe(before);
      expect((await f.call({op:'learn',action:'next'})).details.code).toBe('LEARN_STATE');
      expect(f.store.episodes('Original evidence').hits.map((hit:any)=>hit.role)).toEqual(['user']);
    } finally {await f.clean();}
  });

  test.each(['session','personal'] as const)('scoped doctor reports a damaged %s review ledger without modifying it',async(scope)=>{
    const f=fixture();try {
      if(scope==='personal') await f.commands.huimem.handler('personal on',f.ctx);
      await f.ok({op:'learn',scope,action:'next'});
      const storage=scope==='personal' ? personalRoot(join(f.root,'profile')) : sessionRoot(f.root,'native-dialogue');
      const source=scope==='personal' ? storage : f.root;
      const damaged=new MemoryStore(source,{storageRoot:storage});
      try {damaged.db.query('INSERT INTO meta VALUES(?,?)').run('learning.v1','{"schema":1,"cursor":{"position":1}}');}
      finally {damaged.close();}
      const reader=new MemoryStore(source,{storageRoot:storage,readOnly:true});
      try {
        const before=revision(reader), diagnostic=await f.ok({op:'doctor',scope});
        expect(diagnostic.issues.some((issue:any)=>issue.code==='LEARN_STATE')).toBe(true);
        expect(revision(reader)).toBe(before);
      } finally {reader.close();}
    } finally {await f.clean();}
  });

  test.each(['invalid-metadata','changed-reviewed-source'] as const)('curation refuses %s before requesting a model turn',async(damage)=>{
    const f=fixture();try {
      const original=f.store.capture('old','user','Use SQLite for the local journal.');
      if(damage==='invalid-metadata') f.store.db.query('INSERT INTO meta VALUES(?,?)').run('learning.v1','{broken');
      else {
        const packet=await f.ok({op:'learn',action:'next'});
        await f.ok({op:'learn',action:'complete',id:packet.id,outcome:'nothing-durable',summary:'Reviewed without retaining a new claim.',records:[]});
        f.store.db.query('UPDATE episodes SET text=? WHERE id=?').run('Source changed outside huimem.',original);
      }
      const metadata=f.store.db.query("SELECT value FROM meta WHERE key='learning.v1'").get();
      const result=await Promise.race([
        f.commands.huimem.handler('learn',f.ctx).then(()=>'command-returned'),
        f.turn.promise.then(()=>'model-turn-requested'),
      ]);
      expect(result).toBe('command-returned');
      expect(f.store.db.query("SELECT value FROM meta WHERE key='learning.v1'").get()).toEqual(metadata);
      expect(f.store.episode(original).text).toBe(damage==='invalid-metadata' ? 'Use SQLite for the local journal.' : 'Source changed outside huimem.');
    } finally {await f.clean();}
  });

  test('implicit completion is bound to the offered project packet, not later appends or another scope',async()=>{
    const f=fixture();try {
      const quote='Use SQLite for the local journal.',original=f.store.capture('old','user',quote);
      const running=f.commands.huimem.handler('learn',f.ctx);await f.turn.promise;
      await f.handlers.agent_start({},f.ctx);
      const completion={op:'learn',action:'complete',outcome:'recorded',summary:'Retained the source-backed storage fact.',records:[{id:'storage',version:1}]};
      expect((await f.call({...completion,scope:'session'})).details.code).toBe('LEARN_INPUT');
      expect((await f.call({...completion,id:'learn1:1:1:'+'0'.repeat(64)})).details.code).toBe('LEARN_CONFLICT');
      const later=f.store.capture('other-writer','user','A later source must stay pending.');
      const offered=await f.ok({op:'learn',action:'next'});
      expect(offered.sources.map((s:{id:string})=>s.id)).toEqual([original]);
      await f.ok({op:'commit',summary:'Saved storage.',changes:[{id:'storage',kind:'fact',status:'active',expectedVersion:0,text:quote,source:{origin:'episode',episode:original,quote}}]});
      const saved=await f.ok(completion);
      expect(saved.receipt.sources.map((source:any)=>source.id)).toEqual([original]);
      // Qwen can ask for more work before native settlement. It cannot consume the tail.
      expect((await f.ok({op:'learn',action:'next'})).sources).toEqual([]);
      expect((await f.ok({op:'learn',action:'status'}))).toMatchObject({reviewedBatches:1,pendingSources:1});
      const before=revision(f.store);
      expect((await f.ok(completion)).unchanged).toBe(true);
      expect(revision(f.store)).toBe(before);
      await f.handlers.agent_end({},f.ctx);await running;
      expect((await f.call(completion)).details.code).toBe('LEARN_INPUT');
      expect((await f.ok({op:'learn',action:'next'})).sources.map((source:any)=>source.id)).toEqual([later]);
    } finally {await f.clean();}
  });

  test('a repeated learn returns while busy without waiting or replacing the offered packet',async()=>{
    const f=fixture();let running:Promise<void>|undefined;
    try {
      f.store.capture('old','user','Keep the storage choice.');
      running=f.commands.huimem.handler('learn',f.ctx);await f.turn.promise;
      await f.handlers.agent_start({},f.ctx);
      await f.commands.huimem.handler('learn',{...f.ctx,waitForIdle:()=>{throw new Error('busy command must not wait');}});
      expect(f.messages.filter(m=>m.customType==='huimem-learn')).toHaveLength(1);
      expect(JSON.stringify(f.messages)).not.toContain('CURATION_BUSY');
      expect(JSON.stringify(f.messages)).not.toContain('Error:');
      const saved=await f.ok({op:'learn',action:'complete',outcome:'nothing-durable',summary:'Reviewed without durable additions.',records:[]});
      expect(saved.receipt.sources).toHaveLength(1);
      await f.handlers.agent_end({},f.ctx);await running;
    }finally{await f.clean();await running;}
  });

  // ЗАМЕРЕНО 2026-10-25 на ai1/qwen38-flash-next (0.8.3, раунд 3): в намеренном разборе модель
  // вызвала op=learn без action, получила status и сообщила «complete … succeeded»; пакет остался
  // неподтверждённым. Status внутри разбора говорит это прямо и не подтверждает ничего сам.
  test('status inside intentional curation says the supplied packet is still unacknowledged',async()=>{
    const f=fixture();try {
      const quote='Use SQLite for the local journal.',original=f.store.capture('old','user',quote);
      const running=f.commands.huimem.handler('learn',f.ctx);await f.turn.promise;
      await f.handlers.agent_start({},f.ctx);
      const before=revision(f.store);
      const status=await f.ok({op:'learn'});
      expect(status).toMatchObject({reviewedBatches:0,lastPacket:null,suppliedPacket:{acknowledged:false}});
      expect(status.suppliedPacket.next).toContain('action=complete');
      expect(revision(f.store)).toBe(before);
      await f.ok({op:'commit',summary:'Saved storage.',changes:[{id:'storage',kind:'fact',status:'active',expectedVersion:0,text:quote,source:{origin:'episode',episode:original,quote}}]});
      await f.ok({op:'learn',action:'complete',outcome:'recorded',summary:'Retained the source-backed storage fact.',records:[{id:'storage',version:1}]});
      expect((await f.ok({op:'learn',action:'status'})).suppliedPacket).toBeUndefined();
      await f.handlers.agent_end({},f.ctx);await running;
      expect((await f.ok({op:'learn',action:'status'})).suppliedPacket).toBeUndefined();
    } finally {await f.clean();}
  });

  test('an empty intentional packet cannot invent an implicit acknowledgement',async()=>{
    const f=fixture();try {
      const running=f.commands.huimem.handler('learn',f.ctx);await f.turn.promise;
      await f.handlers.agent_start({},f.ctx);
      const result=await f.call({op:'learn',action:'complete',outcome:'nothing-durable',summary:'No pending source.',records:[]});
      expect(result.details.code).toBe('LEARN_INPUT');
      expect((await f.ok({op:'learn',action:'status'}))).toMatchObject({reviewedBatches:0,pendingSources:0,lastPacket:null});
      await f.handlers.agent_end({},f.ctx);await running;
    } finally {await f.clean();}
  });

  test('native recovery keeps the offered packet bound until the session settles',async()=>{
    const f=fixture(),settled=Promise.withResolvers<void>();
    let waits=0;
    f.ctx.waitForIdle=()=>++waits===1 ? Promise.resolve() : settled.promise;
    let running:Promise<void>|undefined;
    try {
      const original=f.store.capture('old','user','Keep the exact storage decision.');
      running=f.commands.huimem.handler('learn',f.ctx);
      await f.turn.promise;
      await f.handlers.agent_start({},f.ctx);
      await f.handlers.agent_end({messages:[]},f.ctx);
      // OMP may schedule recovery after this non-terminal agent_end. Its
      // continuation must still acknowledge the originally supplied packet.
      const completion=await f.call({op:'learn',action:'complete',outcome:'nothing-durable',summary:'Reviewed the source during native recovery.',records:[]});
      expect(completion.details.receipt?.sources.map((source:any)=>source.id)).toEqual([original]);
      await f.handlers.message_end({message:{role:'assistant',content:'Generated recovery prose is not a new source.'}},f.ctx);
      expect((await f.ok({op:'learn',action:'next'})).sources).toEqual([]);
      settled.resolve();await running;
      expect((await f.call({op:'learn',action:'complete',outcome:'nothing-durable',summary:'Outside the completed turn.',records:[]})).details.code).toBe('LEARN_INPUT');
    } finally {settled.resolve();await running;await f.clean();}
  });

  test('a user interruption releases curation even while native settlement is pending',async()=>{
    const f=fixture(),settled=Promise.withResolvers<void>(),draining=Promise.withResolvers<void>();
    let waits=0;
    f.ctx.waitForIdle=()=>{
      if(++waits===1) return Promise.resolve();
      draining.resolve();return settled.promise;
    };
    let running:Promise<void>|undefined;
    try {
      f.store.capture('old','user','A source not yet reviewed.');
      running=f.commands.huimem.handler('learn',f.ctx);
      await f.turn.promise;await f.handlers.agent_start({},f.ctx);
      await f.handlers.agent_end({},f.ctx);
      await Promise.race([draining.promise,running]);
      await f.handlers.before_agent_start({prompt:'Stop learning. Inspect the CLI instead.'},f.ctx);
      await f.handlers.context({messages:[]},f.ctx);
      await running;
      expect((await f.ok({op:'learn',action:'status'})).reviewedBatches).toBe(0);
      expect((await f.ok({op:'learn',action:'next'})).sources.map((source:any)=>source.text)).toEqual([
        'A source not yet reviewed.','Stop learning. Inspect the CLI instead.',
      ]);
    } finally {settled.resolve();await running;await f.clean();}
  });
  test.each([false,true])('explicit curation cannot feed generated text back into learning (before_agent_start=%s)',async(emitBeforeStart)=>{
    const f=fixture();try {
      const original=f.store.capture('old','user','Use SQLite for the local journal.');
      const running=f.commands.huimem.handler('learn',f.ctx), guide=await f.turn.promise;
      f.ctx.sessionManager.getBranch=()=>[{type:'custom_message',customType:'huimem-learn',content:guide.content,attribution:'agent'}];
      if(emitBeforeStart) await f.handlers.before_agent_start({prompt:guide.content,attribution:'agent'},f.ctx);
      await f.handlers.agent_start({},f.ctx);
      await f.handlers.message_end({message:{role:'assistant',content:[{type:'text',text:'Generated interpretation: SQLite was selected because it is faster.'}]}},f.ctx);
      const packet=await f.ok({op:'learn',action:'next'});
      expect(packet.sources.map((source:any)=>[source.id,source.role])).toEqual([[original,'user']]);
      await f.ok({op:'learn',action:'complete',id:packet.id,outcome:'nothing-durable',summary:'Source reviewed without additional claims.',records:[]});
      await f.handlers.agent_end({},f.ctx);await running;
      expect((await f.ok({op:'learn',action:'next'})).sources).toEqual([]);
      expect(f.store.episodes('because it is faster').hits).toEqual([]);
      expect(f.store.episode(original).text).toBe('Use SQLite for the local journal.');
    } finally {await f.clean();}
  });

  test('a user role inside a review packet still needs its exact episode address',async()=>{
    const f=fixture();let running:Promise<void>|undefined;
    try {
      const quote='Keep the archive in JSON Lines.';
      const episode=f.store.capture('original','user',quote);
      running=f.commands.huimem.handler('learn',f.ctx);
      await f.turn.promise;await f.handlers.agent_start({},f.ctx);
      const change={id:'archive-format',kind:'decision',status:'accepted',rationale:quote,text:quote,expectedVersion:0};
      const save=(source:object)=>f.call({op:'commit',changes:[{...change,source}]});
      const refused=await save({origin:'user',quote});
      expect(refused.details.code).toBe('USER_SOURCE_REQUIRED');
      expect(refused.content[0].text).toContain('sources[].id');
      expect(f.store.current(change.id)).toBeNull();
      const source={origin:'episode',episode,quote};
      await save(source);
      const retry=await save(source);
      expect(retry.details).toMatchObject({saved:0,unchanged:[change.id],versions:[{id:change.id,version:1}]});
      expect(f.store.current(change.id)?.source).toMatchObject({episode,quote});
      const ack=await f.ok({op:'learn',action:'complete',outcome:'recorded',records:retry.details.versions,summary:'Preserved the chosen format.'});
      expect(ack.receipt.writes).toMatchObject({created:1,updated:0});
      await f.handlers.agent_end({},f.ctx);await running;
    }finally{await f.clean();await running;}
  });

  test('a genuine user interruption resumes ordinary capture without advancing unfinished curation',async()=>{
    const f=fixture();try {
      const original=f.store.capture('old','user','Old source awaiting review.');
      const running=f.commands.huimem.handler('learn',f.ctx);
      await f.turn.promise;
      await f.handlers.before_agent_start({prompt:'Stop curation. Use Go for the CLI.'},f.ctx);
      await running;
      await f.handlers.message_end({message:{role:'assistant',content:'I will inspect the current CLI before changing it.'}},f.ctx);
      const packet=await f.ok({op:'learn',action:'next'});
      expect(packet.sources.map((source:any)=>[source.role,source.text])).toEqual([
        ['user','Old source awaiting review.'],['user','Stop curation. Use Go for the CLI.'],['assistant','I will inspect the current CLI before changing it.'],
      ]);
      expect(packet.sources[0].id).toBe(original);
      expect((await f.ok({op:'learn',action:'status'})).reviewedBatches).toBe(0);
    } finally {await f.clean();}
  });
  test.each(['before idle','after idle'])('history review does not demand work checkpoints (%s); real changes still do',async(order)=>{
    const f=fixture();let running:Promise<void>|undefined;
    try {
      const warnings:string[]=[];
      f.ctx.hasUI=true;f.ctx.ui={notify:(msg:string)=>warnings.push(msg)};
      f.store.capture('past','user','Thanks for today.');
      running=f.commands.huimem.handler('learn all',f.ctx);await f.turn.promise;
      await f.handlers.agent_start({},f.ctx);
      await f.handlers.tool_result({toolName:'todo',input:{op:'done',task:'Review'}},f.ctx);
      await f.handlers.tool_result({toolName:'eval',input:{code:'console.log(1)'}},f.ctx);
      await f.ok({op:'learn',action:'complete',outcome:'nothing-durable',summary:'No new information.',records:[]});
      if(order==='before idle') await f.handlers.session_stop({},f.ctx);
      await f.handlers.agent_end({messages:[{role:'assistant',stopReason:'stop'}]},f.ctx);
      await running;
      if(order==='after idle') await f.handlers.session_stop({},f.ctx);
      expect(warnings.join(' ')).not.toContain('CHECKPOINT_MISSING');
      expect(f.store.latestCheckpoint()).toBeFalsy();
      await f.handlers.before_agent_start({prompt:'Edit the code.'},f.ctx);
      await f.handlers.tool_result({toolName:'write',input:{path:'app.ts'}},f.ctx);
      await f.handlers.session_stop({},f.ctx);
      expect(warnings.join(' ')).toContain('CHECKPOINT_MISSING');
    }finally{await f.clean();await running;}
  });

  test('only the current original packet survives context replacement and compaction; explicit Wiki limits still work',async()=>{
    const f=fixture();let running:Promise<void>|undefined;
    try {
      for(let i=0;i<10;i++) fact(f.store,'topic-'+i,`Topic ${i}: user evidence.`);
      const user={role:'user',content:'Human text, not the guide.'};
      const previous={role:'custom',customType:'huimem-learn',content:'Older review data'};
      const other={role:'custom',customType:'other',content:'Keep a different extension.'};
      running=f.commands.huimem.handler('learn all 1',f.ctx);
      const current={...await f.turn.promise,role:'custom'};
      await f.handlers.agent_start({},f.ctx);
      const context=async(messages:any[]) => (await f.handlers.context({messages},f.ctx)).messages;
      const seen=await context([user,previous,other,current,current]);
      expect(seen.filter((m:any)=>m.customType==='huimem-learn').map((m:any)=>m.content)).toEqual([current.content]);
      expect(seen).toContainEqual(user);expect(seen).toContainEqual(other);
      await f.handlers.auto_compaction_start({},f.ctx);
      const restored=await context([{role:'custom',customType:'summary',content:'Summary only'}]);
      expect(restored.find((m:any)=>m.customType==='huimem-learn')?.content).toBe(current.content);
      const plan=await f.ok({op:'wiki',action:'plan'});
      expect(plan).toMatchObject({counts:{uncovered:10},truncated:true});
      expect(plan.uncovered.length).toBeGreaterThan(0);
      expect(plan.uncovered.length).toBeLessThan(10);
      expect((await f.ok({op:'wiki',action:'plan',limit:10})).uncovered).toHaveLength(10);
      await f.handlers.agent_end({},f.ctx);await running;
      await f.handlers.before_agent_start({prompt:user.content},f.ctx);
      expect((await context([previous,current,user])).map((m:any)=>m.content)).not.toContain(current.content);
      expect((await f.ok({op:'wiki',action:'plan'})).uncovered).toHaveLength(10);
    }finally{await f.clean();await running;}
  });

  test('review finds a curator proposal beyond the search prefix without boosting it in ordinary context',async()=>{
    const f=fixture();let running:Promise<void>|undefined;
    try {
      const quote='Keep backups offline.',preamble='First let us discuss the migration checklist. ';
      const episode=f.store.capture('past','user',preamble.repeat(4)+quote);
      f.store.commit('side',[{id:'cold-storage',kind:'fact',status:'proposed',text:quote,expectedVersion:0,source:{episode,quote}}],'curator',{checkpoint:false});
      expect(f.store.recallDetailed(preamble,4000,[],undefined,{automatic:true}).text).not.toContain('cold-storage');
      running=f.commands.huimem.handler('learn',f.ctx);
      const guide={...await f.turn.promise,role:'custom'};
      await f.handlers.agent_start({},f.ctx);
      const block=(await f.handlers.context({messages:[guide]},f.ctx)).messages.find((m:any)=>m.customType==='project-memory-context').content;
      expect(block).toContain('"id":"cold-storage"');
      expect(block).toContain('"status":"proposed"');
      await f.handlers.agent_end({},f.ctx);await running;
    } finally {await f.clean();await running;}
  });

  test('review shows relevant records up front and shortens overlaps without masking new versions, staleness or compaction',async()=>{
    const f=fixture();let running:Promise<void>|undefined;
    try {
      const original='Use quartz for the dashboard filter.';
      fact(f.store,'filter',original);
      writeFileSync(join(f.root,'design.txt'),'Light quartz background.');
      f.store.commit('seed',[{id:'color',kind:'fact',status:'active',text:'Light quartz background.',expectedVersion:0,
        source:f.store.fileSource('design.txt','Light quartz background.')}],'Source file');
      running=f.commands.huimem.handler('learn',f.ctx);
      const guide={...await f.turn.promise,role:'custom'};
      await f.handlers.agent_start({},f.ctx);
      const block=async()=> (await f.handlers.context({messages:[guide]},f.ctx)).messages.find((m:any)=>m.customType==='project-memory-context').content;
      expect(await block()).toContain(original);
      const search=(query:string)=>f.ok({op:'recall',query});
      const rows=(s:string)=>s.split('\n').filter(l=>l.startsWith('{')).map(l=>JSON.parse(l));
      const before=await search('quartz filter');
      expect(before).toContain(original);
      const overlap=await search('dashboard quartz');
      expect(overlap.length).toBeLessThan(before.length);
      expect(rows(overlap).find(r=>r.id==='filter')).toMatchObject({version:1,alreadyShown:true});
      const batch=async()=> (await f.ok({op:'recall',id:'filter,color,unknown'})).records;
      expect((await batch())[0].source.quote).toBe(original);
      expect(await batch()).toMatchObject([{id:'filter',alreadyShown:true},{id:'color',alreadyShown:true},{id:'unknown',missing:true}]);
      expect((await f.ok({op:'recall',id:'filter'})).source.quote).toBe(original);
      const newer='Remove quartz from the filter.';
      fact(f.store,'filter',newer,1);
      writeFileSync(join(f.root,'design.txt'),'Dark background.');
      const fresh=await batch();
      expect(fresh[0]).toMatchObject({version:2,text:newer});
      expect(fresh[1]).toMatchObject({freshness:'STALE',text:'Light quartz background.'});
      const changed=await search('quartz');
      expect(changed).toContain(newer);
      expect(changed).toContain('STALE:');
      await f.handlers.auto_compaction_start({},f.ctx);
      await block();
      expect(await search('quartz')).toContain(newer);
      expect((await batch())[0].source.quote).toBe(newer);
      await f.handlers.agent_end({},f.ctx);await running;
      expect(await search('quartz')).toContain(newer);
      expect((await batch())[0].source.quote).toBe(newer);
    }finally{await f.clean();await running;}
  });

  test('preview counts the real queue; all N bounds new receipts; report attributes only this review’s writes',async()=>{
    const f=fixture();let running:Promise<void>|undefined;
    const command=(arg:string)=>f.commands.huimem.handler('learn '+arg,f.ctx);
    const output=()=>JSON.parse(f.messages.at(-1).content);
    try {
      const episode=fact(f.store,'existing','Use versioned records.');
      for(let i=0;i<8;i++) f.store.capture('past','user',`Note ${i}`);
      for(const n of ['0','-1','1.1','1 extra','abc','9007199254740992']) {
        await command('all '+n);
        expect(f.messages.at(-1).content).toContain('Usage:');
      }
      await command('preview');
      expect(output()).toMatchObject({packets:2,pendingSources:9,characters:'Use versioned records.'.length+8*6});
      expect(f.messages.some(m=>m.customType==='huimem-learn')).toBe(false);
      running=command('all 1');
      expect((await Promise.race([running,f.turn.promise]))?.customType).toBe('huimem-learn');
      await f.handlers.agent_start({},f.ctx);
      const change={id:'new',kind:'fact',status:'active',text:'Versioned.',expectedVersion:0,source:{origin:'episode',episode,quote:'versioned records'}};
      await f.ok({op:'commit',changes:[change]});
      await f.ok({op:'commit',changes:[change]});
      const complete={op:'learn',action:'complete',outcome:'recorded',summary:'Reviewed versioning.',
        records:[{id:'new',version:1},{id:'existing',version:1}]};
      await f.ok(complete);await f.ok(complete);
      await f.handlers.message_end({message:{role:'assistant',stopReason:'stop'}},f.ctx);
      const extra=f.nextTurn();f.settle();
      expect(await Promise.race([running,extra])).toBeUndefined();
      expect(f.messages.filter(m=>m.customType==='huimem-settings' && !m.excludeFromContext)).toEqual([]);
      expect(f.messages.at(-1).content).toContain('Created 1 · updated 0 · reused 1');
      expect(f.messages.at(-1).content).toContain('1 source(s) pending');
      await command('report');
      expect(output()).toMatchObject({reviewedBatches:1,created:1,updated:0,reused:1,nothingDurableBatches:0});
      await command('preview');
      expect(output()).toMatchObject({packets:1,pendingSources:1,characters:6});
      await command('status');
      expect(output()).toMatchObject({pendingSources:1,reviewedBatches:1});
    }finally{await f.clean();await running;}
  });

  test('learn all 10 leaves the eleventh packet untouched and resumes there on demand',async()=>{
    const f=fixture();let running:Promise<void>|undefined;
    try {
      for(let i=0;i<81;i++) f.store.capture('past','user',`Greeting ${i}`);
      running=f.commands.huimem.handler('learn all 10',f.ctx);
      let next=f.turn.promise;
      for(let i=0;i<10;i++) {
        expect((await Promise.race([next,running]))?.customType).toBe('huimem-learn');
        await f.handlers.agent_start({},f.ctx);
        await f.ok({op:'learn',action:'complete',outcome:'nothing-durable',records:[],summary:'Greetings only.'});
        await f.handlers.message_end({message:{role:'assistant',stopReason:'stop'}},f.ctx);
        next=f.nextTurn();f.settle();
      }
      expect(await Promise.race([next,running])).toBeUndefined();
      expect((await f.ok({op:'learn',action:'next'})).sources).toMatchObject([{text:'Greeting 80'}]);
      await f.commands.huimem.handler('learn report',f.ctx);
      expect(JSON.parse(f.messages.at(-1).content)).toMatchObject({reviewedBatches:10,nothingDurableBatches:10,created:0,updated:0,reused:0});
    } finally {await f.clean();await running;}
  });

  test('the run report identifies a corrected version and distinguishes filtered work reports from empty packets',async()=>{
    const f=fixture();let running:Promise<void>|undefined;
    try {
      fact(f.store,'deadline','Deadline: 10 days.');
      const quote='Deadline: 20 days.',episode=f.store.capture('later','user',quote);
      running=f.commands.huimem.handler('learn all',f.ctx);await f.turn.promise;
      await f.handlers.agent_start({},f.ctx);
      const source={origin:'episode',episode,quote};
      await f.ok({op:'commit',changes:[
        {id:'deadline',expectedVersion:1,kind:'fact',status:'active',text:quote,source},
        {id:'read-deadline',expectedVersion:0,kind:'task',status:'done',text:'Checked the deadline.',source},
      ]});
      await f.ok({op:'learn',action:'complete',outcome:'recorded',records:[{id:'deadline',version:2}],summary:'Corrected the deadline.'});
      await f.handlers.agent_end({messages:[{role:'assistant',stopReason:'stop'}]},f.ctx);await running;
      const summary=f.messages.at(-1).content;
      expect(summary).toContain('updated 1');
      expect(summary).toContain('deadline@2');
      expect(summary).toContain('skipped work reports 1');
      expect(summary).toContain('nothing durable 0');
      await f.commands.huimem.handler('learn report',f.ctx);
      expect(JSON.parse(f.messages.at(-1).content)).toMatchObject({updated:1,created:0,skippedReports:1,nothingDurableBatches:0,pendingSources:0});
    } finally {await f.clean();await running;}
  });

  test('review leaves one-off assistant reports in the transcript, keeps checked procedures and never cites skipped IDs',async()=>{
    const f=fixture();let running:Promise<void>|undefined;
    try {
      const report='Intermediate export is in work/cache.',rule='Keep exports portable.';
      const note=f.store.capture('past','assistant',report),user=f.store.capture('past','user',rule);
      writeFileSync(join(f.root,'export.ts'),'export const encoding = "utf8";');
      running=f.commands.huimem.handler('learn all',f.ctx);await f.turn.promise;await f.handlers.agent_start({},f.ctx);
      const draft={kind:'navigation',id:'temp',expectedVersion:0,status:'proposed',text:report,source:{origin:'episode',episode:note,quote:report}};
      const ruleDraft={...draft,id:'portable',kind:'decision',rationale:rule,text:rule,source:{origin:'episode',episode:user,quote:rule}};
      expect((await f.call({op:'commit',changes:[{...draft,source:{...draft.source,quote:'Fabricated'}}]})).details.code).toBe('SOURCE');
      expect((await f.call({op:'commit',changes:[ruleDraft,{...draft,id:'pinned',kind:'procedure',dependsOn:[{path:'export.ts',hash:'old'}]}]})).details.code).toBe('DEPENDENCY_HASH');
      expect((await f.call({op:'commit',changes:[{...ruleDraft,links:['temp']},draft]})).details.code).toBe('MISSING_LINK');
      expect((await f.call({op:'commit',changes:[draft,{...ruleDraft,dependsOn:[{id:'temp'}]}]})).details.code).toBe('MISSING_DEPENDENCY');
      expect(f.store.current('portable')).toBeNull();
      const clean=await f.ok({op:'commit',changes:[draft,{...draft,id:'temp-plan',kind:'procedure'}]});
      expect(clean).toMatchObject({saved:0,skippedProposals:['temp','temp-plan'],versions:[]});
      expect(f.store.current('temp')).toBeNull();
      expect(f.store.episode(note).text).toBe(report);
      expect((await f.call({op:'learn',action:'complete',outcome:'recorded',records:[{id:'temp',version:1}],summary:'Not saved.'})).details.code).toBe('LEARN_RECORD');
      const mixed=await f.ok({op:'commit',changes:[
        {...draft,id:'step',kind:'procedure',dependsOn:[{path:'export.ts'}]},
        ruleDraft,
        {...draft,id:'guess',kind:'fact'},
      ]});
      expect(mixed.versions).toEqual([{id:'step',version:1},{id:'portable',version:1}]);
      expect(f.store.current('step')).toMatchObject({status:'proposed',dependsOn:[{path:'export.ts',hash:expect.any(String)}]});
      expect((await f.call({op:'commit',changes:[{...ruleDraft,expectedVersion:1,status:'retired'}]})).isError).toBe(true);
      expect(f.store.current('portable')?.status).toBe('proposed');
      const ack=await f.ok({op:'learn',action:'complete',outcome:'recorded',records:mixed.versions,summary:'Kept only the backed notes.'});
      expect(ack.receipt).toMatchObject({writes:{created:2,updated:0},skippedProposals:3});
      expect(f.store.latestCheckpoint()).toBeNull();
      await f.handlers.agent_end({messages:[{role:'assistant',stopReason:'stop'}]},f.ctx);await running;
      await f.commands.huimem.handler('learn report',f.ctx);
      expect(JSON.parse(f.messages.at(-1).content)).toMatchObject({skippedProposals:3,pendingSources:0});
    } finally {await f.clean();await running;}
  });

  test('a review cannot reopen a retired suggestion with the same old source',async()=>{
    const f=fixture();let running:Promise<void>|undefined;
    try {
      const quote='Could we keep the export in text?',episode=f.store.capture('old','user',quote);
      const original={id:'output',kind:'fact',status:'proposed',expectedVersion:0,text:'Text export is an option.',source:{episode,quote}};
      f.store.commit('work',[original],'Possible format.');
      f.store.commit('archive',[{...original,status:'retired',expectedVersion:1}],'Dropped after review.');
      running=f.commands.huimem.handler('learn',f.ctx);await f.turn.promise;await f.handlers.agent_start({},f.ctx);
      const replay=await f.call({op:'commit',changes:[{...original,expectedVersion:2,source:{origin:'episode',episode,quote}}]});
      expect(replay.isError).toBe(true);
      expect(f.store.current('output')).toMatchObject({status:'retired',version:2});
      await f.handlers.agent_end({},f.ctx);await running;
    } finally {await f.clean();await running;}
  });

  test('two sessions cannot start the same review, ordinary work continues and cancellation releases the prefix',async()=>{
    const first=fixture(),other=fixture();
    let run:Promise<void>|undefined,second:Promise<void>|undefined;
    try {
      const id=first.store.capture('old','user','Check the export format.');
      other.ctx.cwd=first.root;
      run=first.commands.huimem.handler('learn all',first.ctx);
      await first.turn.promise;await first.handlers.agent_start({},first.ctx);
      second=other.commands.huimem.handler('learn',other.ctx);
      const result=await Promise.race([second,other.turn.promise]);
      expect(result).toBeUndefined();
      expect(other.messages.at(-1).content).toContain('LEARN_BUSY');
      expect(await other.ok({op:'learn',action:'status'})).toMatchObject({pendingSources:1,reviewInProgress:true});
      expect((await other.call({op:'learn',action:'next'})).details.code).toBe('LEARN_BUSY');
      expect((await other.call({op:'learn',action:'complete',id:learningNext(first.store).id,
        outcome:'nothing-durable',summary:'Another session.',records:[]})).details.code).toBe('LEARN_BUSY');
      await other.handlers.before_agent_start({prompt:'Continue editing the project.'},other.ctx);
      await other.handlers.context({messages:[]},other.ctx);
      expect((await first.ok({op:'learn',action:'status'})).pendingSources).toBe(2);
      await first.handlers.session_switch({},first.ctx);await run;
      second=other.commands.huimem.handler('learn',other.ctx);
      const offer=await Promise.race([second,other.turn.promise]);
      expect(offer && offer.content).toContain(id);
      await other.handlers.agent_start({},other.ctx);
      await other.handlers.agent_end({},other.ctx);await second;
    } finally {await other.clean();await first.clean();await Promise.all([run,second]);}
  });

  test('an automatic trigger leaves another session’s packet alone and can run on the next request',async()=>{
    const first=fixture(),other=fixture();
    let running:Promise<void>|undefined;
    try {
      const id=first.store.capture('old','user','Keep the export format stable.');
      Object.assign(other.ctx,{cwd:first.root,mode:'tui',hasUI:true,isIdle:()=>true,ui:{notify(){}}});
      const work=async(prompt:string)=>{
        await other.handlers.before_agent_start({prompt},other.ctx);
        await other.handlers.context({messages:[]},other.ctx);
        await other.handlers.agent_end({messages:[{role:'assistant',stopReason:'stop'}]},other.ctx);
      };
      await other.commands.huimem.handler('auto learn on 1',other.ctx);
      running=first.commands.huimem.handler('learn',first.ctx);
      await first.turn.promise;await first.handlers.agent_start({},first.ctx);
      await work('Inspect the export format.');
      expect(other.messages.some(m=>m.customType==='huimem-learn')).toBe(false);
      await first.handlers.agent_end({},first.ctx);await running;
      await work('Inspect the importer.');
      expect(other.messages.filter(m=>m.customType==='huimem-learn').map(m=>m.content)).toEqual([expect.stringContaining(id)]);
      await other.handlers.agent_start({},other.ctx);
      await other.handlers.agent_end({},other.ctx);
      expect((await first.ok({op:'learn',action:'status'})).reviewInProgress).toBe(false);
      expect((await first.ok({op:'learn',action:'next'})).sources[0].id).toBe(id);
    } finally {await other.clean();await first.clean();await running;}
  });

  test('a concurrent prefix change stops all with a conflict report, without taking credit for another reviewer',async()=>{
    const f=fixture();let running:Promise<void>|undefined;
    try {
      for(let i=0;i<18;i++) f.store.capture('past','user','Thanks '+i);
      running=f.commands.huimem.handler('learn all',f.ctx);await f.turn.promise;
      await f.handlers.agent_start({},f.ctx);
      await f.ok({op:'learn',action:'complete',outcome:'nothing-durable',summary:'Acknowledgements.',records:[]});
      learningComplete(f.store,{id:learningNext(f.store).id!,outcome:'nothing-durable',summary:'Second reviewer.',records:[]});
      await f.handlers.agent_end({messages:[{role:'assistant',stopReason:'stop'}]},f.ctx);await running;
      const summary=f.messages.at(-1).content;
      expect(summary).toContain('LEARN_CONFLICT');
      expect(summary).toContain('1 packet(s) reviewed');
      expect(summary).toContain('2 source(s) pending');
      expect(summary).toContain('conflict attempts 1');
      expect((await f.ok({op:'learn'})).reviewedBatches).toBe(2);
    } finally {await f.clean();await running;}
  });

  test('a stopped review separates writes without a receipt from confirmed totals and preserves work warnings',async()=>{
    const f=fixture();let running:Promise<void>|undefined;
    try {
      const notices:string[]=[];
      f.ctx.hasUI=true;f.ctx.ui={notify:(msg:string)=>notices.push(msg)};
      const quote='Only plain text.',episode=f.store.capture('past','user',quote);
      running=f.commands.huimem.handler('learn all',f.ctx);await f.turn.promise;
      await f.handlers.agent_start({},f.ctx);
      await f.ok({op:'commit',changes:[{id:'format',kind:'fact',status:'active',expectedVersion:0,text:quote,source:{origin:'episode',episode,quote}}]});
      await f.handlers.tool_result({toolName:'edit',input:{path:'app.ts'}},f.ctx);
      await f.handlers.agent_end({messages:[{role:'assistant',stopReason:'aborted'}]},f.ctx);await running;
      await f.handlers.session_stop({},f.ctx);
      expect(notices.join(' ')).toContain('CHECKPOINT_MISSING');
      expect(f.messages.at(-1).content).toContain('writes without a receipt 1');
      expect(f.messages.at(-1).content).toContain('1 source(s) pending');
      expect(f.store.current('format')?.version).toBe(1);
      await f.commands.huimem.handler('learn report',f.ctx);
      expect(JSON.parse(f.messages.at(-1).content)).toMatchObject({created:0,reviewedBatches:0,pendingSources:1});
    } finally {await f.clean();await running;}
  });

  test('reviewing the backlog cannot roll a newer user decision back to an older source',async()=>{
    const f=fixture();let running:Promise<void>|undefined;
    try {
      const old='Use service A.',recent='Switch to service B.';
      const episode=f.store.capture('old','user',old);
      f.store.commit('new',[{id:'service',kind:'decision',status:'accepted',text:recent,expectedVersion:0,rationale:recent,
        source:{episode:f.store.capture('new','user',recent),quote:recent}}],'B chosen');
      running=f.commands.huimem.handler('learn all',f.ctx);
      await f.turn.promise;await f.handlers.agent_start({},f.ctx);
      const result=await f.call({op:'commit',changes:[{id:'service',kind:'decision',status:'accepted',text:old,expectedVersion:1,rationale:old,
        source:{origin:'episode',episode,quote:old}}]});
      expect(result.details.code).toBe('DECISION_CONFLICT');
      expect(f.store.current('service')).toMatchObject({version:1,text:recent});
      await f.ok({op:'learn',action:'complete',outcome:'nothing-durable',records:[],summary:'The later decision already supersedes this one.'});
      await f.handlers.agent_end({messages:[{role:'assistant',stopReason:'stop'}]},f.ctx);await running;
      const summary=f.messages.at(-1);
      expect(summary.excludeFromContext).toBe(true);
      expect(summary.content).toContain('conflict attempts 1');
      expect(summary.content).toContain('nothing durable 1');
      await f.commands.huimem.handler('learn report',f.ctx);
      expect(JSON.parse(f.messages.at(-1).content)).toMatchObject({reviewedBatches:1,conflictAttempts:1,unmeasuredConflictBatches:0,pendingSources:0});
    }finally{await f.clean();await running;}
  });

  // OMP 19.4.11 holds terminal agent_end until the slash command itself returns.
  test.each([true,false])('native idle releases the command before agent_end (clean answer: %s)',async(clean)=>{
    const f=fixture();let running:Promise<void>|undefined;
    try {
      for(let i=0;i<9;i++) f.store.capture('past','user',`Greeting ${i}`);
      running=f.commands.huimem.handler('learn all',f.ctx);
      await f.turn.promise;
      const complete={op:'learn',action:'complete',outcome:'nothing-durable',summary:'Transient greetings only.',records:[]};
      for(let i=0;i<(clean?2:1);i++) {
        await f.handlers.agent_start({},f.ctx);
        await f.handlers.message_end({message:{role:'assistant',stopReason:'toolUse'}},f.ctx);
        await f.ok(complete);
        if(clean) await f.handlers.message_end({message:{role:'assistant',stopReason:'stop',content:'Reviewed.'}},f.ctx);
        const next=f.nextTurn();
        f.settle();
        if(clean && !i) expect((await Promise.race([next,running]))?.customType).toBe('huimem-learn');
        else expect(await Promise.race([next,running])).toBeUndefined();
      }
      await f.handlers.agent_end({messages:[]},f.ctx);
      expect((await f.ok({op:'learn'})).pendingSources).toBe(clean?0:1);
    } finally {await f.clean();await running;}
  });

  test.each([true,false])('the last allowed review drains the queue without a false limit warning (footer: %s)',async(tui)=>{
    const f=fixture();let running:Promise<void>|undefined;
    try {
      let footer='';
      if(tui){
        f.ctx.hasUI=true;f.ctx.mode='tui';
        f.ctx.ui={notify(){},setStatus:(_:string,text:string)=>{footer=text;}};
      }
      f.store.capture('past','user','Thanks!');
      running=f.commands.huimem.handler('learn all 1',f.ctx);await f.turn.promise;
      await f.handlers.agent_start({},f.ctx);
      await f.ok({op:'learn',action:'complete',outcome:'nothing-durable',summary:'Acknowledgement.',records:[]});
      await f.handlers.agent_end({messages:[{role:'assistant',stopReason:'stop'}]},f.ctx);await running;
      if(tui){
        expect(footer).toContain('1/1 msg');
        expect(footer).toContain('0 left');
        expect(f.messages.some(m=>m.content.includes('huimem learn all:'))).toBe(false);
      } else expect(f.messages.at(-1).content).toContain('Initial queue complete.');
    } finally {await f.clean();await running;}
  });

  test('learn all drains the initial prefix, including partial sources, only after each native settle',async()=>{
    const f=fixture(), idle=Promise.withResolvers<void>(), draining=Promise.withResolvers<void>();
    let waits=0;
    const nativeIdle=f.ctx.waitForIdle;
    f.ctx.waitForIdle=()=>{if(++waits===2){draining.resolve();return idle.promise;}return nativeIdle();};
    let running:Promise<void>|undefined;
    try {
      let footer='';
      f.ctx.hasUI=true;f.ctx.mode='tui';
      f.ctx.ui={notify(){},setStatus:(_:string,text:string)=>{footer=text;}};
      const original=f.store.capture('old','user','a'.repeat(12000)+' оставшаяся часть');
      const ids=Array.from({length:8},(_,n)=>f.store.capture('old','assistant',`Transient reply ${n}`));
      running=f.commands.huimem.handler('learn all',f.ctx);
      const sent=()=>f.messages.filter(m=>m.customType==='huimem-learn');
      const first=await Promise.race([f.turn.promise,running]);
      expect(first?.customType).toBe('huimem-learn');
      const later=f.store.capture('another-session','user','Do not chase this moving tail.');
      const complete={op:'learn',action:'complete',outcome:'nothing-durable',id:'',summary:'No additional durable claims.',records:[]};
      await f.handlers.agent_start({},f.ctx);
      const receipt=(await f.ok(complete)).receipt;
      expect(receipt.sources).toMatchObject([{id:original,offset:0,endOffset:12000}]);
      expect(footer).toContain('0/9 msg');
      expect(footer).toContain('partial');
      await f.handlers.agent_end({willContinue:true},f.ctx);
      await f.handlers.message_end({message:{role:'assistant',stopReason:'stop',content:'Recovery prose'}},f.ctx);
      await f.handlers.agent_end({},f.ctx);
      await Promise.race([draining.promise,running]);
      await f.commands.huimem.handler('learn all',f.ctx);
      expect(sent()).toHaveLength(1);
      const second=f.nextTurn();idle.resolve();
      const resumed=await Promise.race([second,running]);
      expect(resumed && resumed.content).toContain('оставшаяся часть');
      await f.handlers.agent_start({},f.ctx);
      expect((await f.call({...complete,id:receipt.id})).details.code).toBe('LEARN_CONFLICT');
      const next=(await f.ok(complete)).receipt;
      expect(next.sources[0]).toMatchObject({id:original,offset:12000});
      expect(next.sources.slice(1).map((x:{id:string})=>x.id)).toEqual(ids.slice(0,7));
      expect(footer).toContain('8/9 msg');
      const third=f.nextTurn();await f.handlers.agent_end({messages:[{role:'assistant',stopReason:'stop'}]},f.ctx);
      const last=await Promise.race([third,running]);
      expect(last && last.content).toContain(ids[7]);
      expect(last && last.content).not.toContain('moving tail');
      await f.handlers.agent_start({},f.ctx);
      expect((await f.ok(complete)).receipt.sources.map((x:{id:string})=>x.id)).toEqual(ids.slice(7));
      await f.handlers.agent_end({messages:[{role:'assistant',stopReason:'stop'}]},f.ctx);
      await Promise.race([running,f.nextTurn()]);
      expect(sent()).toHaveLength(3);
      expect(footer).toContain('9/9 msg');
      expect(footer).toContain('1 left');
      expect(footer).toContain('0 saved');
      expect(f.messages.at(-1).content).toContain('Initial queue complete');
      expect(f.messages.at(-1).content).toContain('1 source(s) pending');
      expect(f.messages.at(-1).content).toContain('nothing durable 3');
      expect(f.messages.at(-1).content).toContain('conflict attempts 1');
      expect((await f.ok({op:'learn',action:'next'})).sources.map((x:{id:string})=>x.id)).toEqual([later]);
      expect((await f.call(complete)).details.code).toBe('LEARN_INPUT');
    } finally {idle.resolve();await f.clean();await running;}
  });

  test.each(['no receipt','failed validation','new prompt','switch','stop','pause','aborted','error'])('learn all stops on %s and a later command resumes at the first unread source',async(reason)=>{
    const f=fixture();let running:Promise<void>|undefined;
    try {
      const ids=Array.from({length:9},(_,n)=>f.store.capture('past','user',`Source ${n}`));
      const command=(args:string)=>f.commands.huimem.handler(args,f.ctx);
      running=command('learn all');
      expect((await Promise.race([f.turn.promise,running]))?.customType).toBe('huimem-learn');
      await f.handlers.agent_start({},f.ctx);
      const complete={op:'learn',action:'complete',outcome:'nothing-durable',summary:'No new information.',records:[]};
      const acknowledged=['stop','pause','aborted','error'].includes(reason);
      if(acknowledged) await f.ok(complete);
      if(reason==='failed validation') expect((await f.call({...complete,summary:''})).details.code).toBe('LEARN_INPUT');
      if(reason==='new prompt') await f.handlers.before_agent_start({prompt:'Return to work.'},f.ctx);
      if(reason==='switch') await f.handlers.session_switch({},f.ctx);
      if(reason==='stop') await command('learn stop');
      if(reason==='pause') await command('pause');
      const extra=f.nextTurn();
      await f.handlers.agent_end({messages:[{role:'assistant',stopReason:reason==='aborted'||reason==='error'?reason:'stop'}]},f.ctx);
      await Promise.race([running,extra]);
      expect(f.messages.filter(m=>m.customType==='huimem-learn')).toHaveLength(1);
      if(reason==='pause') await command('resume');
      const resumed=f.nextTurn();
      running=command('learn');
      const offer=await Promise.race([resumed,running]);
      expect(offer && offer.content).toContain(ids[acknowledged ? 8 : 0]);
      await f.handlers.agent_start({},f.ctx);await f.handlers.agent_end({},f.ctx);await running;
    } finally {await f.clean();await running;}
  });

  test('an empty learn all spends no turn and a session change cancels a command waiting for idle',async()=>{
    const f=fixture(), idle=Promise.withResolvers<void>();
    try {
      await Promise.race([f.commands.huimem.handler('learn all',f.ctx),f.turn.promise]);
      expect(f.messages.some(m=>m.customType==='huimem-learn')).toBe(false);
      f.store.capture('past','user','Keep this source in the original session.');
      f.ctx.waitForIdle=()=>idle.promise;
      const running=f.commands.huimem.handler('learn all',f.ctx);
      await f.handlers.session_clear({},f.ctx);idle.resolve();
      await Promise.race([running,f.turn.promise]);
      expect(f.messages.some(m=>m.customType==='huimem-learn')).toBe(false);
      expect((await f.ok({op:'learn'})).pendingSources).toBe(1);
    } finally {idle.resolve();await f.clean();}
  });

  test('bounded packets drain every source exactly once and empty work cannot create false coverage',async()=>{
    const f=fixture();try {
      const ids=Array.from({length:19},(_,index)=>f.store.capture('old','user',`Transient exchange ${index}.`));
      const reviewed:string[]=[];
      for(let count=0;count<10;count++) {
        const packet=await f.ok({op:'learn',action:'next'});
        if(!packet.id) break;
        reviewed.push(...packet.sources.map((source:any)=>source.id));
        await f.ok({op:'learn',action:'complete',id:packet.id,outcome:'nothing-durable',summary:'Reviewed transient exchanges; no durable additions.',records:[]});
      }
      expect(reviewed).toEqual(ids);
      expect((await f.ok({op:'learn',action:'status'})).pendingSources).toBe(0);
      expect(f.store.latestRecords()).toEqual([]);
      expect((await f.call({op:'learn',action:'complete',id:'learn1:999:0:'+'0'.repeat(64),outcome:'nothing-durable',summary:'There is no offered packet.',records:[]})).details.code).toBe('LEARN_CONFLICT');
    } finally {await f.clean();}
  });
});

describe('source-backed wiki workbench',()=>{
  test('plans only supported uncovered knowledge and separates stale pages, proposals and duplicate candidates without rewriting them',async()=>{
    const f=fixture();try {
      fact(f.store,'storage','Use SQLite for the local journal.');
      fact(f.store,'deploy','Deploy only after a backup.');
      fact(f.store,'deploy-copy','Deploy only after a backup.');
      const assistant=f.store.capture('old','assistant','Maybe deploy to a new region.');
      f.store.commit('proposal',[{id:'region',kind:'decision',status:'proposed',text:'Use another region.',rationale:'Not accepted.',expectedVersion:0,
        source:{episode:assistant,quote:'Maybe deploy to a new region.'}}],'Region remains proposed.');
      await f.ok({op:'wiki',action:'publish',id:'storage',title:'Storage',body:'SQLite stores the local journal. Reasons not recorded.',records:[{id:'storage',version:1}]});
      const pagePath=join(f.root,'.memory/wiki/storage.md'), bytes=readFileSync(pagePath,'utf8');
      fact(f.store,'storage','Use SQLite WAL for the local journal.',1);
      const plan=await f.ok({op:'wiki',action:'plan'});
      expect(plan.uncovered.map((record:any)=>record.id).sort()).toEqual(['deploy','deploy-copy','storage']);
      expect(plan.updates.map((page:any)=>page.id)).toEqual(['storage']);
      expect(plan.review.map((record:any)=>[record.id,record.status])).toEqual([['region','proposed']]);
      expect(plan.duplicates.map((group:any)=>group.records)).toEqual([[{id:'deploy',version:1},{id:'deploy-copy',version:1}]]);
      expect(readFileSync(pagePath,'utf8')).toBe(bytes);
      expect(f.store.current('region')?.status).toBe('proposed');
      const old=await f.ok({op:'wiki',action:'read',id:'storage'});
      await f.ok({op:'wiki',action:'publish',id:'storage',title:'Storage',body:'SQLite WAL stores the local journal.',records:[{id:'storage',version:2}],expectedHash:old.hash});
      expect((await f.ok({op:'wiki',action:'plan'})).uncovered.map((record:any)=>record.id).sort()).toEqual(['deploy','deploy-copy']);
    } finally {await f.clean();}
  });

  test('discovers outbound dependencies, backlinks and shared sources from the existing record graph, not from generated prose',async()=>{
    const f=fixture();try {
      const episode=fact(f.store,'database','SQLite is local. Back up the database before deployment.');
      f.store.commit('links',[{id:'backup',kind:'procedure',status:'active',text:'Back up the database before deployment.',expectedVersion:0,
        source:{episode,quote:'Back up the database before deployment.'},dependsOn:[{id:'database'}]}],'Checked user procedure.');
      for(const page of [
        {id:'database',title:'Database',body:'SQLite. [[invented-page]] is merely prose.',records:[{id:'database',version:1}]},
        {id:'backup',title:'Backup',body:'Back up the database.',records:[{id:'backup',version:1}]},
        {id:'database-notes',title:'Database notes',body:'Additional interpretation.',records:[{id:'database',version:1}]},
      ]) await f.ok({op:'wiki',action:'publish',...page});
      const backlinks=await f.ok({op:'wiki',action:'discover',id:'database'});
      expect(backlinks.related.find((page:any)=>page.id==='backup').via).toContainEqual({kind:'dependsOn',direction:'incoming',from:'backup',to:'database'});
      expect(backlinks.related.find((page:any)=>page.id==='database-notes').via).toContainEqual({kind:'shared-source',direction:'shared',from:'database',to:'database'});
      expect(backlinks.related.some((page:any)=>page.id==='invented-page')).toBe(false);
      const outgoing=await f.ok({op:'wiki',action:'discover',id:'backup'});
      expect(outgoing.related.find((page:any)=>page.id==='database').via).toContainEqual({kind:'dependsOn',direction:'outgoing',from:'backup',to:'database'});
      expect((await f.ok({op:'wiki',action:'discover',id:'absent'})).found).toBe(false);
    } finally {await f.clean();}
  });

  test('an unreadable human-edited page makes coverage explicitly incomplete and is never repaired by planning',async()=>{
    const f=fixture();try {
      fact(f.store,'storage','Keep local storage in SQLite.');
      await f.ok({op:'wiki',action:'publish',id:'storage',title:'Storage',body:'Local SQLite.',records:[{id:'storage',version:1}]});
      const path=join(f.root,'.memory/wiki/storage.md'), human='# Human-edited interpretation\\nPreserve this text.';
      writeFileSync(path,human);
      const plan=await f.ok({op:'wiki',action:'plan'});
      expect(plan.sourceCoverageComplete).toBe(false);
      expect(plan.issues.map((issue:any)=>[issue.id,issue.code])).toEqual([['storage','WIKI_CORRUPT']]);
      expect(plan.uncovered.map((record:any)=>record.id)).toEqual(['storage']);
      expect(readFileSync(path,'utf8')).toBe(human);
    } finally {await f.clean();}
  });
});
