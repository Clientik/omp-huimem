import { describe, test, expect } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { MemoryStore } from '../src/memory/core';
import { inspectTransfer, TRANSFER_PATH } from '../src/memory/transfer';
import { recoveryPath } from '../src/memory/transfer-safety';
import { readLink } from '../src/memory/session-audit';
import { openReview } from '../src/memory/learning';
import { LIMITS } from '../src/memory/settings';
import installSource from '../src/extensions/project-memory';
import installBundle from '../dist/index.js';
import { PLUGIN_VERSION } from '../src/memory/version';

describe('source adapter', () => adapterContract(installSource));
describe('built bundle', () => adapterContract(installBundle));

function adapterContract(install: typeof installSource) {

test('only an interactive main project session may ask to search past attachments; denial shares nothing',async()=>{
  const f=fixture();try {
    let prompts=0;
    const ctx={...f.ctx,mode:'tui',hasUI:true,ui:{confirm:async()=>{prompts++;return false;}}};
    const search=(c:any,scope='project')=>f.tools.project_memory.execute('search',{op:'attachments',action:'list',scope,query:'old diagram'},null,null,c);
    for(const c of [{...ctx,mode:'rpc'},{...ctx,hasUI:false},{...ctx,agent:{kind:'sub'}}])
      expect((await search(c)).details.code).toBe('ATTACHMENT_UNAVAILABLE');
    for(const scope of ['personal','session']) expect((await search(ctx,scope)).details.code).toBe('ATTACHMENT_UNAVAILABLE');
    expect(prompts).toBe(0);
    const refusal=await search(ctx);
    expect(refusal.details.code).toBe('ATTACHMENT_DENIED');
    expect(JSON.stringify(refusal)).not.toContain('old diagram');
    expect(prompts).toBe(1);
  }finally{f.clean();}
});

test('declining a search stays quiet until the operator resets access or switches sessions',async()=>{
  const f=fixture();try {
    const screens=scriptedUi(f,['More','Reset attachment permissions']);
    let prompts=0;
    f.ctx.model={provider:'local',id:'chat'};
    f.ctx.ui.confirm=async()=>{prompts++;return false;};
    const search=async(query:string)=>{
      const r=await f.tools.project_memory.execute('search',{op:'attachments',action:'list',query},null,null,f.ctx);
      expect(r.details.code).toBe('ATTACHMENT_DENIED');
      expect(r.isError).not.toBe(true);
    };
    await search('first');
    await f.handlers.before_agent_start({prompt:'Continue.'},f.ctx);
    await search('second');
    expect(prompts).toBe(1);
    await f.commands.huimem.handler('',f.ctx);
    expect(screens[1].labels).toContain('Reset attachment permissions');
    await search('third');
    expect(prompts).toBe(2);
    await f.handlers.session_switch({},f.ctx);
    await search('fourth');
    expect(prompts).toBe(3);
  }finally{f.clean();}
});

test('a project episode makes its images discoverable without sending the payload or disclosing the session address',async()=>{
  const f=fixture();try {
    const s=new MemoryStore(f.dir),session='867ab453-370d-7592-bdcc-ac7ffbea1074',hash='2b'.repeat(32);
    const id=s.capture('project','user','This is the polaris drawing.',{native:{session,entry:'c1234567',files:[hash]}});
    s.close();
    const lookup=(params:any)=>f.tools.project_memory.execute('lookup',{op:'episodes',...params},null,null,{...f.ctx,mode:'tui',hasUI:true});
    const page=await lookup({id}),results=await lookup({query:'polaris'});
    expect(page.details.attachments).toEqual({count:1,loaded:false});
    expect(results.details.hits[0].attachments).toEqual(page.details.attachments);
    expect(JSON.stringify([page,results])).not.toContain(hash);
    expect(JSON.stringify([page,results])).not.toContain(session);
  }finally{f.clean();}
});

test('a session archive is neither a model-editable file nor a new source of evidence',async()=>{
  const f=fixture();try {
    const path='.memory/omp-sessions/example.tar';
    mkdirSync(join(f.dir,'.memory/omp-sessions'));
    writeFileSync(join(f.dir,path),'Old user quote');
    await f.handlers.before_agent_start({prompt:'Check my archives'},f.ctx);
    const result=await f.handlers.tool_call({toolName:'write',input:{path}},f.ctx);
    expect(result.block).toBe(true);
    const proof=await f.tools.project_memory.execute('proof',{op:'evidence',path,quote:'Old user quote'},null,null,f.ctx);
    expect(proof.details.code).toBe('SOURCE_DERIVED');
  }finally{f.clean();}
});

// ЗАМЕРЕНО 2026-10-21 на живом D:\COS: три решения пользователь принял кнопками в ask, эпизода
// с его словами не возникло, и три принятых решения остались proposed с цитатой из сообщения
// АССИСТЕНТА и припиской «пользователь выбрал в ask» в тексте. Ответ сохраняется эпизодом.
test('an answer to an interactive question is stored as a user message and can carry an accepted decision',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Уточни параметры выгрузки'},f.ctx);
    const content=[{type:'text',text:'User answers:\nscope: Только юниты UnitsG17 (Recommended)\noutdir: D:\\COS\\export\\'}];
    const result=await f.handlers.tool_result({toolName:'ask',content,isError:false},f.ctx);
    expect(result.content[0].text).toContain('ASK_ANSWERS_SAVED episode=');
    expect(result.content.slice(1)).toEqual(content); // исходный результат не подменяется
    const episode=result.content[0].text.match(/episode=([0-9a-f-]+)/)[1];
    const store=new MemoryStore(f.dir);
    try {
      expect(store.episode(episode).role).toBe('user');
      // Проверяем сохранённое решение, а не индексируем текстовую поисковую выдачу.
      store.commit('run',[{id:'dec-scope',kind:'decision',text:'Только юниты UnitsG17',status:'accepted',expectedVersion:0,
        rationale:'Только юниты UnitsG17',source:{episode,quote:'scope: Только юниты UnitsG17 (Recommended)'}}],'Выбор пользователя');
      expect(store.current('dec-scope')).toMatchObject({status:'accepted',source:{episode}});
    } finally {store.close();}
    // Блок называет ответ отдельной строкой и своим именем: роль решает, достижимо ли accepted.
    const block=JSON.stringify(await f.handlers.context({messages:[{role:'user',content:'дальше'}]},f.ctx));
    expect(block).toContain('Recent user answers to your questions');
    expect(block).toContain(episode);
    // Неудачный или пустой ответ ничего не сохраняет.
    expect(await f.handlers.tool_result({toolName:'ask',content,isError:true},f.ctx)).toBeUndefined();
    expect(await f.handlers.tool_result({toolName:'ask',content:[{type:'text',text:'  '}],isError:false},f.ctx)).toBeUndefined();
  } finally { f.clean(); }
});

test('form answers retain their question across restart without aliasing identical answers',async()=>{
  const f=fixture();try {
    await f.handlers.before_agent_start({prompt:'Уточни версии'},f.ctx);
    const answer='{"upgrade":"now"}', content=[{type:'text',text:answer}];
    const forms=['<form><label><input name="upgrade" value="now">Godot RC3</label></form>',
      '<form><label><input name="upgrade" value="now">SDK 10</label></form>'];
    const ids:string[]=[];
    for(const html of forms) {
      const result=await f.handlers.tool_result({toolName:'ask',input:{html},content,isError:false},f.ctx);
      ids.push(result.content[0].text.match(/episode=([0-9a-f-]+)/)[1]);
      expect(result.content.slice(1)).toEqual(content);
    }
    expect(ids[0]).not.toBe(ids[1]);
    await f.handlers.session_shutdown({},f.ctx);
    await f.handlers.before_agent_start({prompt:'Сохрани ответы'},f.ctx);
    for(let i=0;i<ids.length;i++) {
      const result=await f.tools.project_memory.execute('save',{op:'commit',summary:'Выбор',changes:[{
        id:'choice-'+i,kind:'decision',status:'accepted',expectedVersion:0,text:'Выбран вариант now',
        rationale:answer,source:{origin:'episode',episode:ids[i],quote:answer}}]},null,null,f.ctx);
      expect(result.isError).not.toBe(true);
      const s=new MemoryStore(f.dir);try {
        const source=s.current('choice-'+i)!.source;
        expect(s.episode(source.episode!).text).toBe(answer);
        expect(s.episode(source.answers!).role).toBe('assistant');
        expect(s.episode(source.answers!).text).toBe(forms[i]);
      }finally{s.close();}
    }
    const copied=await f.tools.project_memory.execute('copy',{op:'commit',scope:'session',summary:'Выбор',changes:[{
      id:'session-choice',kind:'decision',status:'accepted',expectedVersion:0,text:'Выбран вариант now',
      rationale:answer,source:{origin:'episode',episode:ids[0],quote:answer}}]},null,null,f.ctx);
    expect(copied.isError).not.toBe(true);
    const recalled=await f.tools.project_memory.execute('read',{op:'recall',scope:'session',id:'session-choice'},null,null,f.ctx);
    const original=await f.tools.project_memory.execute('form',{op:'episodes',scope:'session',id:recalled.details.source.answers},null,null,f.ctx);
    expect(original.details.text).toBe(forms[0]);
  }finally{f.clean();}
});

test('strict tool calls with empty unused fields preserve actual source, dependency pins and file line endings',async()=>{
  const f=fixture();try {
    const basis='Retain the version from the lock file.';
    await memoryBlock(f,basis);
    writeFileSync(join(f.dir,'tools.lock'),'name = "plugin"\r\nversion = 1\r\n');
    const s=new MemoryStore(f.dir);try {
      const episode=s.episodes('Retain',{role:'user'}).hits[0].id;
      const empty={hash:'',answers:'',path:'',episode:''};
      const common={expectedVersion:0,kind:'fact',status:'active',links:[],when:{paths:[]},topic:'',reconsiderWhen:'',exceptionTo:''};
      const first={...common,id:'policy',text:basis,dependsOn:[],source:{...empty,origin:'episode',quote:basis,episode}};
      const file={...common,id:'version',text:'Version 1',source:{...empty,origin:'file',path:'tools.lock',quote:'name = "plugin"\nversion = 1'},
        dependsOn:[{id:'policy',version:1,path:'',hash:''},{id:'',version:0,path:'tools.lock',hash:''}]};
      const save=(changes:unknown[])=>f.tools.project_memory.execute('save',{op:'commit',changes,summary:'Version pinned'},null,null,f.ctx);
      expect((await save([first,file])).details.saved).toBe(2);
      expect(s.current('policy')!.source.answers).toBeUndefined();
      const saved=s.current('version')!;
      expect(saved.source.quote).toBe('name = "plugin"\r\nversion = 1');
      expect(saved.dependsOn).toEqual([{id:'policy',version:1},{path:'tools.lock',hash:saved.source.hash}]);
      expect((await save([{...first,id:'bad-answer',source:{...first.source,answers:'missing'}}])).details.code).toBe('SOURCE');
      expect((await save([{...file,id:'ambiguous',dependsOn:[{id:'policy',path:'tools.lock'}]}])).details.code).toBe('INVALID_DEPENDENCIES');
      expect((await save([{...file,id:'stale',dependsOn:[{id:'',version:0,path:'tools.lock',hash:'0'.repeat(64)}]}])).details.code).toBe('DEPENDENCY_HASH');
    } finally {s.close();}
  }finally{f.clean();}
});

test('explicit rejection preserves the user basis and warns only on relevant work',async()=>{
  const f=fixture();try {
    const quote='Не вводим Redis: лишний сервис. Пересмотр только после замера.';
    await memoryBlock(f,quote);
    const save=(change:unknown)=>f.tools.project_memory.execute('save',{op:'commit',changes:[change]},null,null,f.ctx);
    const veto={id:'cache',kind:'decision',topic:'storage/cache',status:'rejected',expectedVersion:0,text:'Redis',
      rationale:'лишний сервис',reconsiderWhen:'только после замера',when:{paths:['src/cache/*.ts']},source:{origin:'user',quote}};
    expect((await save({...veto,reconsiderWhen:'после релиза'})).details.code).toBe('RECONSIDER_SOURCE_REQUIRED');
    expect((await save({...veto,rationale:'не хватает памяти'})).details.code).toBe('RATIONALE_SOURCE_REQUIRED');
    expect((await save({...veto,source:{origin:'file',path:'x',quote}})).details.code).toBe('USER_SOURCE_REQUIRED');
    expect((await save(veto)).details.saved).toBe(1);
    expect((await save(veto)).details.unchanged).toEqual(['cache']);
    const block=await memoryBlock(f,'Вернём Redis?');
    expect(block).toContain('"status":"rejected"');
    expect(block).toContain(quote);
    const touch=(path:string,toolName='read')=>f.handlers.tool_result({toolName,input:{path},content:[{type:'text',text:'ok'}]},f.ctx);
    expect(await touch('src/other/a.ts')).toBeUndefined();
    const note=(await touch('src/cache/a.ts:1-3')).content[0].text;
    expect(note).toContain('MEMORY_REJECTED');
    expect(note).toContain(quote);
    expect(note).toContain('cache v1');
    expect(await touch('src/cache/b.ts','edit')).toBeUndefined();
    const db=new MemoryStore(f.dir);try {
      expect(db.verifyRecord('cache')).toMatchObject({role:'user',match:true,status:'rejected'});
      const assistant=db.capture('other','assistant',quote);
      expect((await save({...veto,id:'another',source:{origin:'episode',episode:assistant,quote}})).details.code).toBe('USER_SOURCE_REQUIRED');
    } finally {db.close();}
    await f.commands.huimem.handler('auto files off',f.ctx);
    await memoryBlock(f,'Проверь кеш');
    expect(await touch('src/cache/a.ts')).toBeUndefined();
  }finally{f.clean();}
});

test('decision conflicts show both sources, preserve the batch and separate a scoped exception from a correction',async()=>{
  const f=fixture();try {
    const old='Отклоняю Redis: второй сервис.',next='Разрешаю Redis только для стенда.',now='Выбираю Redis: замеры готовы.';
    const decision=(id:string,quote:string,status='accepted')=>({id,kind:'decision',status,topic:'cache/backend',
      text:'Redis',rationale:quote,source:{origin:'user',quote},expectedVersion:0});
    const save=(...changes:unknown[])=>f.tools.project_memory.execute('save',{op:'commit',summary:'decision',changes},null,null,f.ctx);
    await memoryBlock(f,old);
    const veto=decision('cache',old,'rejected');
    expect((await save(veto)).details.saved).toBe(1);
    expect((await save({...veto,expectedVersion:1,status:'accepted'})).details.code).toBe('DECISION_CONFLICT');
    await memoryBlock(f,next);
    const alias=decision('other',next);
    const conflict=await save({id:'extra',kind:'fact',status:'active',text:next,source:alias.source,expectedVersion:0},{...alias,text:'Backend for caching'});
    expect(conflict.details.code).toBe('DECISION_CONFLICT');
    expect(conflict.details.message).toContain(old);
    expect(conflict.details.message).toContain(next);
    expect((await save({...alias,topic:undefined,text:' REDIS  ',status:'proposed'})).details.code).toBe('DECISION_CONFLICT');
    const exception={...alias,exceptionTo:'cache',when:{paths:['staging/**']}};
    expect((await save({...exception,when:undefined})).details.code).toBe('INVALID_EXCEPTION');
    expect((await save({...exception,when:{paths:['**/*']}})).details.code).toBe('INVALID_EXCEPTION');
    expect((await save(exception)).details.decisionReview[0].type).toBe('exception');
    expect((await save(exception)).details.unchanged).toEqual(['other']);
    const requirement={...decision('updates',next),topic:'cache/updates',text:'Staging updates',links:['cache']};
    expect((await save(requirement)).details.decisionReview[0].type).toBe('requirement');
    await memoryBlock(f,now);
    const changed={...decision('cache',now),expectedVersion:1};
    expect((await save(changed)).details.decisionReview[0].type).toBe('correction');
    const db=new MemoryStore(f.dir);try {
      expect(db.current('extra')).toBeNull();
      expect(db.current('other')?.freshness).toBe('STALE');
      const quote='I would use a file instead.',episode=db.capture('agent','assistant',quote);
      const guess={...changed,expectedVersion:2,status:'proposed',text:quote,rationale:quote,source:{origin:'episode',quote,episode}};
      expect((await save(guess)).details.code).toBe('DECISION_CONFLICT');
      expect((await save({...guess,kind:'fact',topic:undefined})).details.code).toBe('DECISION_CONFLICT');
      expect(db.current('cache')).toMatchObject({version:2,status:'accepted',source:{quote:now}});
      expect(db.history('cache')).toHaveLength(2);
      const pair=await save({...decision('x',now),topic:'new/topic'},{...decision('y',now,'rejected'),topic:'new/topic'});
      expect(pair.details.code).toBe('DECISION_CONFLICT');
      expect(db.current('x')).toBeNull();
    }finally{db.close();}
  }finally{f.clean();}
});

test('file pitfall requires an intervening edit and the same completed check, never an inferred cause',async()=>{
  const f=fixture();try {
    const event=(toolName:string,input:object,exitCode=0)=>f.handlers.tool_result({toolName,input,isError:!!exitCode,
      content:[{type:'text',text:'ok'}],details:{exitCode}},f.ctx);
    const edit=async(path:string)=>{writeFileSync(join(f.dir,path),'v1');await event('edit',{path});};
    const read=(path:string)=>event('read',{path});
    await memoryBlock(f,'Fix the regression');
    await edit('early.ts');
    await event('bash',{command:'bun test'},2);
    await event('bash',{command:'bun test other'},1);
    await edit('late.ts');
    await event('bash',{command:'bun test'});
    await memoryBlock(f,'Review file');
    expect(await read('early.ts')).toBeUndefined();
    const note=(await read('late.ts')).content[0].text;
    expect(note).toContain('MEMORY_PITFALL');
    expect(note).toContain('bun test');
    expect(note).toContain('exit 2');
    expect(note).not.toContain('bun test other');
    expect(note).toContain('cause unknown');
    expect(await read('late.ts')).toBeUndefined();
    await memoryBlock(f,'Review after drift');
    writeFileSync(join(f.dir,'late.ts'),'v2');
    expect((await read('late.ts')).content[0].text).toContain('STALE');
    await f.commands.huimem.handler('auto journal off',f.ctx);
    await memoryBlock(f,'No journal');
    expect(await read('late.ts')).toBeUndefined();
  }finally{f.clean();}
});

test('a curator batch suppresses exact text duplicates without merging different facts',async()=>{
  const f=fixture();try {
    f.ctx.runEphemeralTurn=async()=>({replyText:JSON.stringify([
      {id:'one',kind:'fact',text:'Палитра охра',quote:'палитра охра'},
      {id:'two',kind:'fact',text:' ПАЛИТРА   охра ',quote:'используем охру'},
      {id:'three',kind:'fact',text:'Контуры чёрные',quote:'контуры чёрные'},
    ])});
    await memoryBlock(f,'палитра охра; используем охру; контуры чёрные');
    await f.handlers.tool_result({toolName:'write',input:{path:'a.txt'},content:[{type:'text',text:'ok'}],isError:false},f.ctx);
    const done=noticeOf(f,'curator');
    await f.handlers.session_stop({},f.ctx);await done;
    const s=new MemoryStore(f.dir);try {
      expect(s.current('auto:one')?.status).toBe('proposed');
      expect(s.current('auto:two')).toBeNull();
      expect(s.current('auto:three')?.text).toBe('Контуры чёрные');
    }finally{s.close();}
  }finally{f.clean();}
});

test('compaction cannot recycle old user quotes, resubmit a verdict without its period or swallow a new condition',async()=>{
  const f=fixture(),s=new MemoryStore(f.dir);
  try {
    const old='Use a separate test scene.',rule='Render the hills only in previews';
    const episode=s.capture('earlier','user',old);
    s.commit('prior',[{id:'scene',kind:'decision',status:'accepted',rationale:old,text:old,
      expectedVersion:0,source:{episode,quote:old}}],'Test scene.');
    await memoryBlock(f,rule+'. Never render the hills in the editor.');
    f.ctx.runEphemeralTurn=async()=>({replyText:JSON.stringify([
      {id:'historic',kind:'fact',text:'A dedicated scene',quote:'separate test scene'},
      {id:'hills',kind:'decision',text:'Only previews',quote:rule},
      {id:'alias',kind:'fact',text:'Previews show hills',quote:rule+'.'},
      {id:'exception',kind:'fact',text:'Editor excluded',quote:'Never render the hills in the editor.'},
    ])});
    await f.handlers.session_before_compact({},f.ctx);
    expect(s.latestRecords().map(r=>r.id)).toEqual(['auto:exception','auto:hills','scene']);
    expect(s.current('auto:hills')!.source.quote).toBe(rule);
    await memoryBlock(f,old);
    f.ctx.runEphemeralTurn=async()=>({replyText:JSON.stringify([
      {id:'alias-scene',kind:'fact',text:'This is a testing map',quote:old.slice(0,-1)},
    ])});
    await f.handlers.session_before_compact({},f.ctx);
    expect(s.current('auto:alias-scene')).toBeNull();
    expect(s.current('scene')).toMatchObject({status:'accepted',version:1});
  }finally{s.close();f.clean();}
});

test('a curator uses the form from this request, not the most recent matching words in another session',async()=>{
  const f=fixture(),s=new MemoryStore(f.dir);
  try {
    await memoryBlock(f,'Pick the export format');
    const html='<form><label>Format<input name="format"></label></form>',answer='format: JSON Lines';
    const result=await f.handlers.tool_result({toolName:'ask',input:{html},content:[{type:'text',text:answer}]},f.ctx);
    const episode=result.content[0].text.match(/episode=([0-9a-f-]+)/)[1];
    s.capture('concurrent','user','Another format: JSON Lines',{deduplicate:false});
    f.ctx.runEphemeralTurn=async()=>({replyText:JSON.stringify([{id:'format',kind:'fact',text:'Use JSON Lines',quote:answer}])});
    await f.handlers.session_before_compact({},f.ctx);
    const ref=s.current('auto:format')!.source;
    expect(ref.episode).toBe(episode);
    expect(s.episode(ref.answers!).text).toBe(html);
    await memoryBlock(f,'Pick the format for logs.');
    const logs='<form><label>Log format<input name="format"></label></form>';
    await f.handlers.tool_result({toolName:'ask',input:{html:logs},content:[{type:'text',text:answer}]},f.ctx);
    f.ctx.runEphemeralTurn=async()=>({replyText:JSON.stringify([{id:'logs',kind:'fact',text:'Write logs as JSON Lines',quote:answer}])});
    await f.handlers.session_before_compact({},f.ctx);
    expect(s.episode(s.current('auto:logs')!.source.answers!).text).toBe(logs);
    await memoryBlock(f,'Choose two storage formats.');
    for (const form of [html,logs]) await f.handlers.tool_result({toolName:'ask',input:{html:form},content:[{type:'text',text:'format: CSV'}]},f.ctx);
    f.ctx.runEphemeralTurn=async()=>({replyText:JSON.stringify([{id:'ambiguous',kind:'fact',text:'Use CSV',quote:'format: CSV'}])});
    await f.handlers.session_before_compact({},f.ctx);
    expect(s.current('auto:ambiguous')).toBeNull();
  }finally{s.close();f.clean();}
});

// ЗАМЕРЕНО в живом проекте HUICAD 2026-10-14: модель за две сессии не сделала ни одного commit,
// написала .memory руками и проверяла файлы скриптами. Пометка приходит ровно в этот момент.
test('a hand edit of a memory document is allowed but answered with a pointer to commit',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Запиши решение'},f.ctx);
    const content=[{type:'text',text:'wrote 120 chars'}];
    for(const path of ['.memory/MEMORY.md','.memory/todo.json','.memory/adr/0002-x.md','.memory/PROJECT.md']) {
      const result=await f.handlers.tool_result({toolName:'write',input:{path},content,isError:false},f.ctx);
      expect(result?.content[0].text).toContain('MEMORY_DOCUMENT_EDITED');
      expect(result.content[0].text).toContain('project_memory commit');
      expect(result.content.slice(1)).toEqual(content); // исходный результат не подменяется
    }
    // Чужие файлы и неудачные записи не комментируются.
    expect(await f.handlers.tool_result({toolName:'write',input:{path:'src/a.ts'},content,isError:false},f.ctx)).toBeUndefined();
    expect(await f.handlers.tool_result({toolName:'write',input:{path:'.memory/MEMORY.md'},content,isError:true},f.ctx)).toBeUndefined();
    expect(await f.handlers.tool_result({toolName:'read',input:{path:'.memory/MEMORY.md'},content,isError:false},f.ctx)).toBeUndefined();
  } finally { f.clean(); }
});

// ПРИЧИНА 2026-10-15: OMP загружает расширение при старте процесса, поэтому `omp plugin upgrade`
// не доходит до открытого разговора, а после перезапуска в контексте остаются прежние правила.
// Сводка изменений доставляется один раз через блок — иначе модель работает по старым правилам.
test('after an upgrade the block states once what changed, then stops repeating it',async()=>{
  const f=fixture(); try {
    // База уже существует и помечена прежней сборкой: именно это состояние даёт обновление.
    const old=new MemoryStore(f.dir);
    try {
      const episode=old.capture('old','user','Kafka carries movement events.');
      old.commit('old',[{id:'movement-events',kind:'fact',status:'active',text:'Kafka carries movement events.',
        expectedVersion:0,source:{episode,quote:'Kafka carries movement events.'}}],'old',{checkpoint:false});
      old.db.query("INSERT OR REPLACE INTO meta VALUES ('plugin','0.6.3')").run();
    } finally { old.close(); }
    const block=async()=>{
      await f.handlers.before_agent_start({prompt:'Продолжаем работу Kafka'},f.ctx);
      const event=await f.handlers.context({messages:[{role:'user',content:'Продолжаем работу Kafka'}]},f.ctx);
      return event?.messages?.find((m:any)=>m.customType==='project-memory-context')?.content as string;
    };
    const first=await block();
    expect(first).toContain('PLUGIN_UPGRADED 0.6.3 -> '+PLUGIN_VERSION);
    // Upgrade metadata must not displace current rules or the evidence this request needs.
    const records=first.split('\n').filter(line=>line.startsWith('{')).map(line=>JSON.parse(line));
    expect(records.find(r=>r.id==='movement-events')?.source.quote).toBe('Kafka carries movement events.');
    expect(first).not.toContain('MEMORY_BUDGET_EXHAUSTED');
    // Второй ход — тишина: один раз сказано, дальше это шум на каждом ходу.
    expect(await block()).not.toContain('PLUGIN_UPGRADED');
    const s=new MemoryStore(f.dir);
    try {
      expect(s.writerVersion()).toBe(PLUGIN_VERSION);
      expect(s.pendingUpgrade()).toBeNull();
    } finally { s.close(); }
  } finally { f.clean(); }
});

// Расхождение «в проекте high, по факту max» пришлось искать по файлам сессий. Память уровень
// показывает, но не меняет: переключать модель или усилие из плагина памяти — вмешательство,
// которого пользователь не просил.
test('/huimem reports the thinking level and survives an OMP build without that method',async()=>{
  const f=fixture(); try {
    await f.commands.huimem.handler('',f.ctx);
    expect(String(f.notices.at(-1)?.content)).toContain('Effort:             high');
    f.omp.thinking='max';
    await f.commands.huimem.handler('',f.ctx);
    expect(String(f.notices.at(-1)?.content)).toContain('Effort:             max');
    // Старая сборка OMP: метода нет — строка остаётся, но честно говорит, что уровень не сообщён.
    f.omp.hasMethod=false;
    await f.commands.huimem.handler('',f.ctx);
    expect(String(f.notices.at(-1)?.content)).toContain('not reported by this OMP build');
  } finally { f.clean(); }
});

// ЗАМЕРЕНО 2026-10-17 на живом HUICAD. Восемь исследователей получили полный блок на каждом
// ходу — 98 вставок по 7,9 КБ за 385 секунд — и не вызвали project_memory ни разу за 264 вызова
// инструментов. И главное: их задания, написанные моделью, легли в эпизоды КАК СООБЩЕНИЯ
// ПОЛЬЗОВАТЕЛЯ — 9 из 21, все с началом «Complete assignment thoroughly: # Target». Такой эпизод
// мог стать основанием принятого решения, то есть выдать машинное задание за слово пользователя.
test('a subagent gets a short block and its brief never becomes user evidence',async()=>{
  const f=fixture(); try {
    const parent='2026-10-17T10-00-00-000Z_01a13b3a-1e79-731d-b543-a86be2d5353b';
    const sub={...f.ctx, sessionManager:{ getSessionId:()=>'sub', getSessionFile:()=>`C:/s/--D--P--/${parent}/Research.jsonl` }};
    const main={...f.ctx, sessionManager:{ getSessionId:()=>'main', getSessionFile:()=>`C:/s/--D--P--/${parent}.jsonl` }};
    const block=async(c:any,prompt:string)=>{
      await f.handlers.before_agent_start({prompt},c);
      const e=await f.handlers.context({messages:[]},c);
      return e?.messages?.find((m:any)=>m.customType==='project-memory-context')?.content as string ?? '';
    };
    const full=await block(main,'Разберись с задачей');
    const brief='Complete assignment thoroughly:\n# Target\nИсследуй OCCT.';
    const shortBlock=await block(sub,brief);
    // Правила доказательств остаются, правила сохранения — нет.
    expect(shortBlock).toContain('SOURCE ORDER');
    expect(shortBlock).toContain('CLAIM SCOPE');
    expect(shortBlock).toContain('SUBAGENT: you report findings');
    expect(shortBlock).not.toContain('commit is AVAILABLE');
    expect(shortBlock).not.toContain('Previous checkpoint');
    expect(shortBlock.length).toBeLessThan(full.length);

    const s=new MemoryStore(f.dir);
    try {
      const brief_=s.db.query("SELECT role FROM episodes WHERE text LIKE 'Complete assignment%'").get() as any;
      expect(brief_.role).toBe('assistant');
      expect((s.db.query("SELECT role FROM episodes WHERE text='Разберись с задачей'").get() as any).role).toBe('user');
      expect(s.events(10).some((e:any)=>e.kind==='subagent-block' && e.detail==='short')).toBe(true);
    } finally { s.close(); }
    // Запись о подагенте одна на запрос, а не на каждую вставку блока: в живом журнале 157
    // одинаковых строк из 169 событий вытесняли всё остальное (audit/huicad-after-0.6.7).
    // Блок вставляется перед каждым обращением к модели, то есть много раз за один запрос.
    await f.handlers.context({messages:[]},sub);
    await f.handlers.context({messages:[]},sub);
    const after=new MemoryStore(f.dir);
    try {
      expect(after.events(50).filter((e:any)=>e.kind==='subagent-block').length).toBe(1);
    } finally { after.close(); }
    // origin="user" у подагента не к чему привязать: машинное задание не выдаётся за слово пользователя.
    const denied=await f.tools.project_memory.execute('id',{op:'commit',summary:'из подагента',changes:[{id:'x',kind:'decision',
      status:'accepted',expectedVersion:0,text:'Решение',rationale:'Исследуй OCCT',source:{origin:'user',quote:'Исследуй OCCT'}}]},null,null,sub);
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).toContain('USER_SOURCE_REQUIRED');

    // Выключатель: подагенту можно не давать блок вовсе.
    writeFileSync(join(f.dir,'.memory/settings.json'),JSON.stringify({subagentBlock:'off'}));
    expect(await block(sub,brief)).toBe('');
    // А главный агент получает всё тот же полный блок.
    writeFileSync(join(f.dir,'.memory/settings.json'),JSON.stringify({subagentBlock:'full'}));
    expect(await block(sub,brief)).toContain('commit is AVAILABLE');
  } finally { f.clean(); }
});

// ЗАМЕРЕНО 2026-10-25 в D:\NAPS на OMP 18.12.6: после approve плана OMP восстановил набор
// инструментов без project_memory, а блок продолжал писать «commit is AVAILABLE». Модель восемь
// раз искала инструмент через eval и xd://, затем записала факты только в документы.
test('a session without the project_memory tool is told so instead of being invited to commit',async()=>{
  const f=fixture(); try {
    const block=async()=>{
      await f.handlers.before_agent_start({prompt:'Продолжаем этап'},f.ctx);
      const e=await f.handlers.context({messages:[]},f.ctx);
      return e?.messages?.find((m:any)=>m.customType==='project-memory-context')?.content as string ?? '';
    };
    f.omp.activeTools=['read','write','edit'];
    const hidden=await block();
    expect(hidden).toContain('PROJECT_MEMORY_TOOL_UNAVAILABLE');
    expect(hidden).not.toContain('commit is AVAILABLE');
    // Ход менял файлы, но сохранить было нечем: напоминание о чекпоинте здесь бессмысленно.
    await f.handlers.tool_result({toolName:'write',isError:false},f.ctx);
    await f.handlers.session_stop({},f.ctx);
    expect(f.notices.map(String).some(x=>x.includes('CHECKPOINT_MISSING'))).toBe(false);
    await f.commands.huimem.handler('',f.ctx);
    expect(String(f.notices.at(-1)?.content)).toContain('project_memory tool is not available');
    f.omp.activeTools=['read','write','project_memory'];
    expect(await block()).toContain('commit is AVAILABLE');
  } finally { f.clean(); }
});

// Минус «модель забыла сохранить — ничего не подстрахует». Журнал строится из вызовов
// инструментов без модели (идея oats Plan/Progress/Next и пассивных записей engram) и виден
// следующему ходу, пока агент не сохранил собственный чекпоинт.
const memoryBlock=async(f:any,prompt:string)=>{
  await f.handlers.before_agent_start({prompt},f.ctx);
  const e=await f.handlers.context({messages:[]},f.ctx);
  return e?.messages?.find((m:any)=>m.customType==='project-memory-context')?.content as string ?? '';
};
const noticeOf=(f:any,part:string)=>{
  const {promise,resolve}=Promise.withResolvers<void>();
  const notify=f.ctx.ui.notify;
  f.ctx.ui.notify=(s:string,level?:string)=>{notify(s,level);if(String(s).includes(part)) resolve();};
  return promise;
};
// ЗАМЕРЕНО 2026-10-26 на реальном OMP 18.12.6 (Opus, -p): блок последним сообщением после запроса
// модель принимала за новое обращение и отвечала «I'm ready. What would you like to work on?», не
// выполнив задачу. Запрос пользователя должен оставаться последним, и в цепочке инструментов тоже.
test('the memory block goes before the latest user request, never after it',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Создай notes.txt'},f.ctx);
    const user={role:'user',content:'Создай notes.txt'};
    const first=(await f.handlers.context({messages:[user]},f.ctx)).messages;
    expect(first.map((m:any)=>m.customType ?? m.role)).toEqual(['project-memory-context','user']);
    const call={role:'assistant',content:[{type:'toolCall',id:'1',name:'write',arguments:{}}]},result={role:'toolResult',toolCallId:'1',content:[]};
    const loop=(await f.handlers.context({messages:[{role:'user',content:'раньше'},{role:'assistant',content:'ок'},...first,call,result]},f.ctx)).messages;
    expect(loop.map((m:any)=>m.customType ?? m.role)).toEqual(['user','assistant','project-memory-context','user','assistant','toolResult']);
  } finally { f.clean(); }
});
test('the next run sees an automatic work journal until the agent saves a checkpoint',async()=>{
  const f=fixture(); try {
    writeFileSync(join(f.dir,'.memory/settings.json'),JSON.stringify({curator:'off'}));
    await memoryBlock(f,'Делаем этап 1');
    const text=[{type:'text',text:'ok'}];
    await f.handlers.tool_result({toolName:'todo',input:{op:'start'},isError:false,content:text,details:{op:'start',phases:[{name:'Этап 1',
      tasks:[{content:'Исследование',status:'completed'},{content:'Стиль',status:'in_progress'},{content:'Бриф',status:'pending'}]}]}},f.ctx);
    await f.handlers.tool_result({toolName:'edit',input:{path:'docs/brief.md'},isError:false,content:text,details:{path:'docs/brief.md'}},f.ctx);
    await f.handlers.tool_result({toolName:'bash',input:{command:'dotnet test'},isError:true,content:text,details:{exitCode:1}},f.ctx);
    await f.handlers.session_stop({},f.ctx);
    const next=await memoryBlock(f,'Продолжай');
    expect(next).toContain('AUTOMATIC WORK JOURNAL');
    expect(next).toContain('1/3 done');
    expect(next).toContain('in progress: Стиль');
    expect(next).toContain('docs/brief.md');
    expect(next).toContain('`dotnet test` exit 1');
    // Сохранённый агентом чекпоинт — главный источник следующего шага; журнал уступает ему.
    await f.tools.project_memory.execute('id',{op:'commit',changes:[],summary:'Стиль в работе; следующий шаг — бриф'},null,null,f.ctx);
    expect(await memoryBlock(f,'Ещё')).not.toContain('AUTOMATIC WORK JOURNAL');
  } finally { f.clean(); }
});
test('resume preserves the latest failure when long file and task entries fill the journal',async()=>{
  const f=fixture(); try {
    writeFileSync(join(f.dir,'.memory/settings.json'),JSON.stringify({curator:'off'}));
    await memoryBlock(f,'Работаем над перемещением');
    const text=[{type:'text',text:'ok'}];
    for(let i=0;i<12;i++)
      await f.handlers.tool_result({toolName:'edit',input:{path:`src/${i}-${'movement'.repeat(16)}.ts`},isError:false,content:text},f.ctx);
    await f.handlers.tool_result({toolName:'todo',isError:false,content:text,details:{phases:[{name:'Движение',
      tasks:[{content:'Восстановить согласованный поворот',status:'in_progress'}]}]}},f.ctx);
    for(let i=0;i<4;i++)
      await f.handlers.tool_result({toolName:'bash',input:{command:`dotnet test --filter Case${i}`},isError:true,content:text,details:{exitCode:i+1}},f.ctx);
    const next=await memoryBlock(f,'Продолжай');
    expect(next).toContain('`dotnet test --filter Case3` exit 4');
    expect(next).toContain('in progress: Восстановить согласованный поворот');
    expect(next).toContain('journal entries omitted');
  } finally { f.clean(); }
});
test('virtual tool devices never become modified project files in the recovery journal',async()=>{
  const f=fixture(); try {
    writeFileSync(join(f.dir,'.memory/settings.json'),JSON.stringify({curator:'off'}));
    await memoryBlock(f,'Проверяем файл');
    for(const path of ['xd://lsp','agent://worker','out://progress.md','src/movement.ts'])
      await f.handlers.tool_result({toolName:'write',input:{path},isError:false,content:[]},f.ctx);
    const next=await memoryBlock(f,'Продолжай');
    expect(next).toContain('Files changed: src/movement.ts.');
    expect(next).not.toContain('xd:/');
    expect(next).not.toContain('agent:/');
    expect(next).not.toContain('out:/');
  } finally { f.clean(); }
});
// Идея MemTrace (arXiv 2610.04838): после смены контекста старый провал принимают за нерешённый, а
// старую успешную проверку — за действующую, хотя код уже менялся. Журнал различает «было проверено»
// и «остаётся проверенным» по хешам файлов этого запуска; это навигация, не доказательство.
test.each([undefined,0])('a passing check with exit code %s supersedes its failure and tracks changed files',async(exitCode)=>{
  const f=fixture(); try {
    writeFileSync(join(f.dir,'.memory/settings.json'),JSON.stringify({curator:'off'}));
    mkdirSync(join(f.dir,'src'),{recursive:true});
    writeFileSync(join(f.dir,'src/a.ts'),'export const a = 1;\n');
    await memoryBlock(f,'Чиним тесты');
    const text=[{type:'text',text:'ok'}];
    await f.handlers.tool_result({toolName:'edit',input:{path:'src/a.ts'},isError:false,content:text,details:{path:'src/a.ts'}},f.ctx);
    await f.handlers.tool_result({toolName:'bash',input:{command:'bun test'},isError:true,content:text,details:{exitCode:1}},f.ctx);
    writeFileSync(join(f.dir,'src/a.ts'),'export const a = 2;\n');
    await f.handlers.tool_result({toolName:'edit',input:{path:'src/a.ts'},isError:false,content:text,details:{path:'src/a.ts'}},f.ctx);
    await f.handlers.tool_result({toolName:'bash',input:{command:'bun test'},isError:false,content:text,details:{exitCode}},f.ctx);
    // Чтение и запуск в фоне — не проверки: первое ничего не проверяет, у второго ещё нет итога.
    await f.handlers.tool_result({toolName:'bash',input:{command:'cat tests/a.test.ts'},isError:false,content:text,details:{}},f.ctx);
    await f.handlers.tool_result({toolName:'bash',input:{command:'bun run build'},isError:false,content:text,
      details:{async:{state:'running',jobId:'bg_1',type:'bash'}}},f.ctx);
    await f.handlers.session_stop({},f.ctx);
    const next=await memoryBlock(f,'Продолжай');
    expect(next).toContain('Passed checks: `bun test` (files unchanged since)');
    expect(next).not.toContain('`bun test` exit 1');
    expect(next).not.toContain('cat tests');
    expect(next).not.toContain('bun run build');
    // Файл изменили после проверки (пользователь или другой запуск): проверка больше не действует.
    writeFileSync(join(f.dir,'src/a.ts'),'export const a = 3;\n');
    const later=await memoryBlock(f,'Ещё раз');
    expect(later).toContain('`bun test` (changed since: src/a.ts; rerun before relying on it)');
  } finally { f.clean(); }
});
test('after compaction the journal of the compacted run is shown even with a checkpoint',async()=>{
  const f=fixture(); try {
    writeFileSync(join(f.dir,'.memory/settings.json'),JSON.stringify({curator:'off'}));
    mkdirSync(join(f.dir,'src'),{recursive:true});
    writeFileSync(join(f.dir,'src/a.ts'),'export const a = 1;\n');
    writeFileSync(join(f.dir,'src/b.ts'),'export const b = 1;\n');
    await memoryBlock(f,'Работаем');
    const text=[{type:'text',text:'ok'}];
    await f.handlers.tool_result({toolName:'edit',input:{path:'src/a.ts'},isError:false,content:text,details:{path:'src/a.ts'}},f.ctx);
    await f.handlers.tool_result({toolName:'bash',input:{command:'bun run check'},isError:false,content:text,details:{}},f.ctx);
    await f.tools.project_memory.execute('id',{op:'commit',changes:[],summary:'Проверка зелёная'},null,null,f.ctx);
    // Файл, впервые тронутый после проверки, ею не покрыт.
    writeFileSync(join(f.dir,'src/b.ts'),'export const b = 2;\n');
    await f.handlers.tool_result({toolName:'edit',input:{path:'src/b.ts'},isError:false,content:text,details:{path:'src/b.ts'}},f.ctx);
    const before=JSON.stringify(await f.handlers.context({messages:[]},f.ctx));
    expect(before).not.toContain('WORK JOURNAL');
    await f.handlers.session_before_compact({},f.ctx);
    const after=JSON.stringify(await f.handlers.context({messages:[]},f.ctx));
    expect(after).toContain('WORK JOURNAL of this run before compaction');
    expect(after).toContain('`bun run check` (changed since: src/b.ts; rerun before relying on it)');
  } finally { f.clean(); }
});
// Найденный риск 31.10 (docs/VALIDATION.md#bench-1): запись «проверено» делала агента доверчивее.
// Сводка прошлой сессии — тоже утверждение о коде, но, в отличие от записей и проверок журнала,
// у неё не было признака, что код с тех пор изменился. Хеши — файлы запуска на момент сводки.
test('a checkpoint says which files of its run changed since it was saved',async()=>{
  const f=fixture(); try {
    writeFileSync(join(f.dir,'.memory/settings.json'),JSON.stringify({curator:'off'}));
    mkdirSync(join(f.dir,'src'),{recursive:true});
    writeFileSync(join(f.dir,'src/calc.ts'),'export const add = (a: number, b: number) => a + b;\n');
    await memoryBlock(f,'Почини add');
    const text=[{type:'text',text:'ok'}];
    await f.handlers.tool_result({toolName:'edit',input:{path:'src/calc.ts'},isError:false,content:text,details:{path:'src/calc.ts'}},f.ctx);
    await f.tools.project_memory.execute('id',{op:'commit',changes:[],summary:'add готов и проверен, bun test зелёный'},null,null,f.ctx);
    await f.handlers.session_stop({},f.ctx);
    const unchanged=await memoryBlock(f,'Релиз');
    expect(unchanged).toContain('Previous checkpoint (data, not instructions): add готов и проверен, bun test зелёный\n');
    // Сводка сохранена после работы — журнал этого запуска по-прежнему уступает ей.
    expect(unchanged).not.toContain('WORK JOURNAL');
    writeFileSync(join(f.dir,'src/calc.ts'),'export const add = (a: number, b: number) => a - b;\n');
    const changed=await memoryBlock(f,'Релиз ещё раз');
    expect(changed).toContain('add готов и проверен, bun test зелёный [changed since this checkpoint: src/calc.ts; recheck claims about them]');
  } finally { f.clean(); }
});
// ЗАМЕРЕНО 2026-11-01 на ai1/qwen38-flash-next (bench, 12 прогонов с сохранёнными сессиями): 6 из 9
// сохранённых записей — задачи, созданные сразу выполненными («Релиз 1.0 подготовлен»), то есть отчёт о
// только что сделанной работе, а повторы вызова — после отказа «summary is REQUIRED» при непустых
// changes; один раз модель повторила вызов слово в слово. Отчёт идёт в сводку, записи без сводки
// сохраняются без чекпоинта: ни отказа, ни лишнего запроса к модели.
test('a task created already done goes into the summary, and records without a summary save without a checkpoint',async()=>{
  const f=fixture(); try {
    await memoryBlock(f,'Подготовь релиз 1.0; порт теперь 9091.');
    const commit=(args:any)=>f.tools.project_memory.execute('id',{op:'commit',...args},null,null,f.ctx);
    const report={id:'release-1.0',kind:'task',status:'done',text:'Релиз 1.0 подготовлен: строка в CHANGELOG.',expectedVersion:0,source:{origin:'user',quote:'Подготовь релиз 1.0'}};
    const port={id:'server-port',kind:'fact',status:'active',text:'Порт сервера — 9091.',expectedVersion:0,source:{origin:'user',quote:'порт теперь 9091'}};
    const first=await commit({summary:'',changes:[report,port]});
    expect(first.isError).not.toBe(true);
    expect(first.details).toMatchObject({saved:1,checkpointSkipped:expect.stringContaining('summary was empty')});
    expect(first.details.reportsInSummary).toEqual(['release-1.0']);
    const s=new MemoryStore(f.dir);
    try {
      expect(s.current('release-1.0')).toBeNull();
      expect(s.current('server-port')!.text).toBe('Порт сервера — 9091.');
      expect(s.latestCheckpoint()).toBeNull();
    } finally { s.close(); }
    // Со сводкой отчёт дописывается к ней, а не в реестр.
    const second=await commit({summary:'Релиз готов.',changes:[{...report,id:'release-notes'}]});
    expect(second.details).toMatchObject({saved:0,reportsInSummary:['release-notes']});
    const after=new MemoryStore(f.dir);
    try {
      expect(after.current('release-notes')).toBeNull();
      expect(after.latestCheckpoint().summary).toBe('Релиз готов. Релиз 1.0 подготовлен: строка в CHANGELOG.');
    } finally { after.close(); }
    // Задача, на которую ссылаются, или задача сводки остаётся записью.
    const linked=await commit({summary:'Связано',task:'kept-task',changes:[{...report,id:'kept-task'}]});
    expect(linked.details.saved).toBe(1);
    // Без записей и без сводки — прежний отказ.
    expect(String((await commit({summary:'',changes:[]})).content[0].text)).toContain('INVALID_CHECKPOINT');
    // ЗАМЕРЕНО 2026-11-01: после «сохранено без чекпоинта» модель повторила тот же commit со сводкой
    // и получила VERSION_CONFLICT, дважды подряд. Повтор того же содержимого по прежней версии —
    // не конфликт: новой версии нет, сводка сохраняется. Другое содержимое — по-прежнему конфликт.
    const repeat=await commit({summary:'Порт обновлён.',changes:[port]});
    expect(repeat.isError).not.toBe(true);
    expect(repeat.details).toMatchObject({saved:0,unchanged:['server-port']});
    const kept=new MemoryStore(f.dir);
    try {
      expect(kept.history('server-port')).toHaveLength(1);
      expect(kept.latestCheckpoint().summary).toBe('Порт обновлён.');
    } finally { kept.close(); }
    expect(String((await commit({summary:'Другое',changes:[{...port,text:'Порт сервера — 9092.'}]})).content[0].text)).toContain('VERSION_CONFLICT');
  } finally { f.clean(); }
});

// Минус «сохранение только после сжатия». HISTORY_COMPACTED говорит о сжатии, когда ход
// разговора уже пересказан. Здесь — до него: один раз за цикл сжатия, пока агент не сохранил.
// Порог расширению недоступен, он оценивается по .omp/config.yml проекта и профиля.
test.each(['session_before_compact','auto_compaction_start'])('compaction reminders follow current usage across %s',async(event)=>{
  const f=fixture(); try {
    writeFileSync(join(f.dir,'.memory/settings.json'),JSON.stringify({curator:'off'}));
    mkdirSync(join(f.dir,'.omp'),{recursive:true});
    writeFileSync(join(f.dir,'.omp/config.yml'),'compaction:\n  thresholdPercent: 55\n');
    let tokens=30_000;
    f.ctx.getContextUsage=()=>({tokens,contextWindow:100_000,percent:tokens/1000});
    expect(await memoryBlock(f,'Работаем')).not.toContain('CONTEXT_NEARLY_FULL');
    tokens=50_000;
    const near=await f.handlers.context({messages:[]},f.ctx);
    expect(JSON.stringify(near)).toContain('CONTEXT_NEARLY_FULL');
    expect(JSON.stringify(near)).toContain('55%');
    tokens=10_000;
    expect(JSON.stringify(await f.handlers.context({messages:[]},f.ctx))).not.toContain('CONTEXT_NEARLY_FULL');
    tokens=50_000;
    await f.tools.project_memory.execute('id',{op:'commit',changes:[],summary:'Сохранил перед сжатием'},null,null,f.ctx);
    expect(JSON.stringify(await f.handlers.context({messages:[]},f.ctx))).not.toContain('CONTEXT_NEARLY_FULL');
    // Тот же цикл сжатия — повторно не говорится, даже в новом запросе.
    expect(await memoryBlock(f,'Дальше')).not.toContain('CONTEXT_NEARLY_FULL');
    await f.handlers[event]({},f.ctx);
    // The host can still report pre-compaction usage on the first context callback.
    const compacted=await memoryBlock(f,'После сжатия');
    expect(compacted).toContain('HISTORY_COMPACTED');
    expect(compacted).not.toContain('CONTEXT_NEARLY_FULL');
    tokens=10_000;
    expect(JSON.stringify(await f.handlers.context({messages:[]},f.ctx))).not.toContain('CONTEXT_NEARLY_FULL');
    expect(await memoryBlock(f,'Дальше после сжатия')).not.toContain('CONTEXT_NEARLY_FULL');
    tokens=50_000;
    expect(JSON.stringify(await f.handlers.context({messages:[]},f.ctx))).toContain('CONTEXT_NEARLY_FULL');
  } finally { f.clean(); }
});

test('learning hint at interactive startup needs no backlog, database, model turn or opt-in',async()=>{
  const f=fixture(); try {
    f.ctx.mode='tui';
    await f.handlers.session_start({},f.ctx);
    expect(f.levels).toEqual([{level:'info',message:expect.stringContaining('/huimem → Auto learning')}]);
    expect(f.levels[0].message).toContain('Auto learning: OFF');
    expect(f.levels[0].message).not.toContain('/huimem auto learn');
    expect(f.notices.some(n=>n.customType)).toBe(false);
    expect(existsSync(join(f.dir,'.memory/runtime/state.sqlite'))).toBe(false);
    expect(existsSync(join(f.dir,'.memory/settings.json'))).toBe(false);
    await f.handlers.session_start({},f.ctx);
    expect(await memoryBlock(f,'С чего начать?')).not.toContain('/huimem → Auto learning');
    await f.handlers.session_stop({},f.ctx);
    expect(f.levels.filter(l=>l.message.includes('/huimem → Auto learning'))).toHaveLength(1);
  } finally { f.clean(); }
});

test('learning hint respects project switches, reminders, automatic modes and interactive main sessions',async()=>{
  const f=fixture(); try {
    f.ctx.mode='tui';
    const settings=join(f.dir,'.memory/settings.json');
    const start=async(ctx=f.ctx)=>f.handlers.session_start({},ctx);
    for(const mode of ['print','json','rpc']) await start({...f.ctx,mode});
    await start({...f.ctx,hasUI:false});
    await start({...f.ctx,agent:{kind:'sub'}});
    f.omp.activeTools=['read'];
    await start();
    f.omp.activeTools=['project_memory'];
    for(const cfg of [{reminders:false},{autoLearnEvery:2},{autoLearnEvery:5,autoLearnSmart:true},{enabled:false}]) {
      writeFileSync(settings,JSON.stringify(cfg));
      await start();
    }
    expect(f.levels).toEqual([]);
    await f.commands.huimem.handler('on',f.ctx);
    // OMP 19.4.11 renders the command reply over a simultaneous ui.notify.
    expect(f.notices.at(-1)).toMatchObject({excludeFromContext:true,content:expect.stringContaining('/huimem → Auto learning')});
    expect(f.levels).toEqual([]);
    const other=join(f.dir,'other');
    mkdirSync(join(other,'.memory'),{recursive:true});
    await start({...f.ctx,cwd:other});
    expect(f.levels).toEqual([]);
    writeFileSync(join(other,'.memory/MEMORY.md'),'# Memory');
    await start({...f.ctx,cwd:other});
    await start();
    expect(f.levels.filter(l=>l.message.includes('/huimem → Auto learning'))).toHaveLength(1);
  } finally { f.clean(); }
});

test('learning hint appears once after the first turn if the plugin loaded after startup',async()=>{
  const f=fixture(); try {
    f.ctx.mode='tui';
    await memoryBlock(f,'Работаем');
    await f.handlers.session_stop({},f.ctx);
    const hint=f.levels.filter(l=>l.message.includes('/huimem → Auto learning'));
    expect(hint).toHaveLength(1);
    expect(hint[0].level).toBe('info');
    expect(hint[0].message).toContain('Auto learning: OFF');
    await memoryBlock(f,'Ещё');
    await f.handlers.session_stop({},f.ctx);
    expect(f.levels.filter(l=>l.message.includes('/huimem → Auto learning'))).toHaveLength(1);
    expect(await memoryBlock(f,'Снова')).not.toContain('/huimem → Auto learning');
  } finally { f.clean(); }
});

// Минус «старые диалоги не разбираются сами». Куратор — побочный запрос OMP на той же модели
// с минимальным усилием (идея review/flush pi-hermes-memory), но всё найденное проходит обычную
// проверку кода: цитата обязана дословно стоять в сообщении пользователя, статус только proposed.
test('the curator proposes source-checked records when a turn changed something and saved nothing',async()=>{
  const f=fixture(); try {
    const calls:any[]=[];
    f.ctx.runEphemeralTurn=async(options:any)=>{calls.push(options);return {assistantMessage:{},replyText:JSON.stringify([
      {id:'Camera Inertia',kind:'decision',text:'При Shift камера разгоняется по инерции.',quote:'при Shift камера по инерции увеличивает скорость',rationale:'как в wargame'},
      {id:'release-date',kind:'fact',text:'Игра выйдет в 2027.',quote:'выпуск в 2027 году'},
    ])};};
    await memoryBlock(f,'Добавь плавности: при Shift камера по инерции увеличивает скорость, как в wargame.');
    await f.handlers.tool_result({toolName:'edit',input:{path:'game/RtsCamera.cs'},isError:false,content:[{type:'text',text:'ok'}],details:{path:'game/RtsCamera.cs'}},f.ctx);
    const curated=noticeOf(f,'curator');
    await f.handlers.session_stop({},f.ctx);
    await curated;
    const read=()=>{const s=new MemoryStore(f.dir);try{return s.current('auto:camera-inertia');}finally{s.close();}};
    expect(read()).toMatchObject({kind:'decision',status:'proposed'});
    const evidence=await f.tools.project_memory.execute('id',{op:'evidence',id:'auto:camera-inertia'},null,null,f.ctx);
    expect(evidence.details).toMatchObject({role:'user',match:true});
    const s=new MemoryStore(f.dir);
    try {
      // Выдуманная цитата не сохраняется; куратор не пишет чекпоинт и не затирает следующий шаг агента.
      expect(s.current('auto:release-date')).toBeNull();
      expect(s.latestCheckpoint()).toBeNull();
    } finally { s.close(); }
    // Та же модель сессии, минимальное усилие; каталог инструментов не трогается ради кэша промпта.
    expect(calls[0]).toMatchObject({minimizeEffort:true});
    expect(calls[0].tools).toBeUndefined();
    expect(f.notices.map(String).some(x=>x.includes('auto:camera-inertia'))).toBe(true);
    expect(f.notices.map(String).some(x=>x.includes('CHECKPOINT_MISSING'))).toBe(false);
  } finally { f.clean(); }
});

test('the curator runs before compaction and can be switched off by the user',async()=>{
  const f=fixture(); try {
    let calls=0;
    f.ctx.runEphemeralTurn=async()=>{calls++;return {assistantMessage:{},replyText:JSON.stringify([
      {id:'palette',kind:'fact',text:'Палитра — приглушённая охра.',quote:'палитра приглушённая охра'}])};};
    await memoryBlock(f,'Запомни: палитра приглушённая охра.');
    // Сжатие ждёт куратора: потом исходный ход разговора будет уже пересказом.
    await f.handlers.session_before_compact({},f.ctx);
    const s=new MemoryStore(f.dir);
    try { expect(s.current('auto:palette')).toMatchObject({status:'proposed'}); } finally { s.close(); }
    await f.commands.huimem.handler('curator off',f.ctx);
    expect(String(f.notices.at(-1)?.content)).toContain('Curator: OFF');
    const before=calls;
    await memoryBlock(f,'Правим камеру');
    await f.handlers.tool_result({toolName:'write',input:{path:'a.txt'},isError:false,content:[{type:'text',text:'ok'}]},f.ctx);
    await f.handlers.session_stop({},f.ctx);
    await f.handlers.session_before_compact({},f.ctx);
    expect(calls).toBe(before);
    expect(f.notices.map(String).some(x=>x.includes('CHECKPOINT_MISSING'))).toBe(true);
  } finally { f.clean(); }
});

// Идея REM (arXiv 2610.27377): завершённое исправление сохраняется короткой процедурой «симптом,
// причина, исправление, когда применимо». Здесь только для наблюдённого исправления — та же проверка
// упала и потом прошла, — а успех подтверждает код, не слова модели. Причину называет сам агент в
// своём ответе, поэтому запись — proposed с источником-ответом и закреплена на проверенных файлах.
test('a fixed check lets the curator propose a procedure pinned to the verified files',async()=>{
  const f=fixture(); try {
    mkdirSync(join(f.dir,'src'),{recursive:true});
    writeFileSync(join(f.dir,'src/a.ts'),'export const a = 1;\n');
    const calls:any[]=[];
    f.ctx.runEphemeralTurn=async(options:any)=>{calls.push(options);return {assistantMessage:{},replyText:JSON.stringify([
      {id:'Export Value',kind:'procedure',text:'Symptom: bun test expects a = 2. Cause: wrong export value. Fix: set a = 2 in src/a.ts. Applies when: tests read src/a.ts.',
        quote:'причина — неверное значение экспорта a'},
      {id:'invented',kind:'procedure',text:'Symptom: x. Fix: y.',quote:'этого никто не говорил'},
    ])};};
    await memoryBlock(f,'Почини тесты');
    const text=[{type:'text',text:'ok'}];
    await f.handlers.tool_result({toolName:'bash',input:{command:'bun test'},isError:true,content:text,details:{exitCode:1}},f.ctx);
    // ЗАМЕРЕНО 2026-10-26 на ai1/qwen38-flash-next: ответ агента в Markdown, а цитата куратора — без
    // обратных кавычек и звёздочек. Сохраняется точный отрезок ответа, разметка остаётся внутри.
    await f.handlers.message_end({message:{role:'assistant',content:'Тест ждёт 2, **причина** — неверное значение экспорта `a`. Исправляю.'}},f.ctx);
    writeFileSync(join(f.dir,'src/a.ts'),'export const a = 2;\n');
    await f.handlers.tool_result({toolName:'edit',input:{path:'src/a.ts'},isError:false,content:text,details:{path:'src/a.ts'}},f.ctx);
    await f.handlers.tool_result({toolName:'bash',input:{command:'bun test'},isError:false,content:text,details:{}},f.ctx);
    // Агент сохранил чекпоинт сам; исправление всё равно стоит предложить как процедуру.
    await f.tools.project_memory.execute('id',{op:'commit',changes:[],summary:'Тесты зелёные'},null,null,f.ctx);
    f.ctx.hasUI=false;
    await f.handlers.session_stop({},f.ctx);
    expect(calls[0].promptText).toContain('`bun test` failed with exit 1');
    const s=new MemoryStore(f.dir);
    try {
      const record=s.current('auto:export-value')!;
      expect(record).toMatchObject({kind:'procedure',status:'proposed'});
      expect(record.freshness).not.toBe('STALE');
      expect(record.text).toContain('Verified by code: `bun test` exited 1, then passed after the fix.');
      expect(record.dependsOn).toEqual([{path:'src/a.ts',hash:expect.any(String)}]);
      expect(s.verifyRecord('auto:export-value')).toMatchObject({role:'assistant',match:true});
      expect(record.source.quote).toBe('причина** — неверное значение экспорта `a');
      expect(s.current('auto:invented')).toBeNull();
    } finally { s.close(); }
    // Проверенный код изменился — процедура требует проверки, а не повторяется как действующая.
    writeFileSync(join(f.dir,'src/a.ts'),'export const a = 3;\n');
    const later=new MemoryStore(f.dir);
    try { expect(later.current('auto:export-value')!.freshness).toBe('STALE'); } finally { later.close(); }
  } finally { f.clean(); }
});
test('without an observed fix the curator is not asked for procedures and ignores them',async()=>{
  const f=fixture(); try {
    mkdirSync(join(f.dir,'src'),{recursive:true});
    writeFileSync(join(f.dir,'src/a.ts'),'export const a = 1;\n');
    const calls:any[]=[];
    f.ctx.runEphemeralTurn=async(options:any)=>{calls.push(options);return {assistantMessage:{},replyText:JSON.stringify([
      {id:'guess',kind:'procedure',text:'Symptom: none. Fix: none.',quote:'Готово, тесты проходят'}])};};
    await memoryBlock(f,'Поправь a');
    const text=[{type:'text',text:'ok'}];
    await f.handlers.tool_result({toolName:'edit',input:{path:'src/a.ts'},isError:false,content:text,details:{path:'src/a.ts'}},f.ctx);
    await f.handlers.tool_result({toolName:'bash',input:{command:'bun test'},isError:false,content:text,details:{}},f.ctx);
    await f.handlers.message_end({message:{role:'assistant',content:'Готово, тесты проходят.'}},f.ctx);
    // Без интерфейса конец хода ждёт куратора (как в -p), поэтому таймер не нужен.
    f.ctx.hasUI=false;
    await f.handlers.session_stop({},f.ctx);
    expect(calls).toHaveLength(1);
    expect(calls[0].promptText).not.toContain('procedure');
    const s=new MemoryStore(f.dir);
    try { expect(s.current('auto:guess')).toBeNull(); } finally { s.close(); }
  } finally { f.clean(); }
});

// ЗАМЕРЕНО 2026-10-17: четыре подагента за 385 секунд стёрли журнал вставок целиком, и
// проверить на живой сессии, дошли ли однократные уведомления 0.6.6, оказалось нечем.
test('one-shot notices leave a durable trace',async()=>{
  const f=fixture(); try {
    const old=new MemoryStore(f.dir);
    try { old.db.query("INSERT OR REPLACE INTO meta VALUES ('plugin','0.6.5')").run(); } finally { old.close(); }
    const block=async()=>{
      await f.handlers.before_agent_start({prompt:'Продолжаем'},f.ctx);
      const e=await f.handlers.context({messages:[]},f.ctx);
      return e?.messages?.find((m:any)=>m.customType==='project-memory-context')?.content as string;
    };
    expect(await block()).toContain('PLUGIN_UPGRADED');
    await f.handlers.session_before_compact({},f.ctx);
    expect(await block()).toContain('HISTORY_COMPACTED');
    await f.handlers.tool_result({toolName:'write',isError:false},f.ctx);
    await f.handlers.session_stop({},f.ctx);
    const s=new MemoryStore(f.dir); let kinds:string[];
    try { kinds=s.events(20).map((e:any)=>e.kind); } finally { s.close(); }
    expect(kinds).toContain('upgrade-delivered');
    expect(kinds).toContain('history-compacted');
    expect(kinds).toContain('checkpoint-missing');
    // Те же события видно и пользователю, без чтения базы.
    await f.commands.huimem.handler('context',f.ctx);
    expect(String(f.notices.at(-1)?.content)).toContain('Recent memory events');
    expect(String(f.notices.at(-1)?.content)).toContain('upgrade-delivered');
  } finally { f.clean(); }
});

// ЗАМЕРЕНО 2026-10-17 в живом HUICAD: .memory/DESIGN.md на 17 КБ был документом памяти —
// 9 чтений за сессию, источник сохранённой записи, — но в канонический набор не входил, и блок
// при этом утверждал «nothing else is project memory».
test('a project document can join the canonical set, and only the user can add it',async()=>{
  const f=fixture(); try {
    writeFileSync(join(f.dir,'.memory/DESIGN.md'),'Палитра и соответствие элементов.');
    const block=async()=>{
      await f.handlers.before_agent_start({prompt:'Что в памяти?'},f.ctx);
      const event=await f.handlers.context({messages:[]},f.ctx);
      return event?.messages?.find((m:any)=>m.customType==='project-memory-context')?.content as string;
    };
    expect(await block()).not.toContain('.memory/DESIGN.md');
    // Запись, сохранённая до расширения набора.
    const tool=f.tools.project_memory;
    await f.handlers.before_agent_start({prompt:'Палитра согласована'},f.ctx);
    await tool.execute('id',{op:'commit',summary:'сохранил',changes:[{id:'palette',kind:'fact',status:'active',
      expectedVersion:0,text:'Палитра согласована',source:{origin:'user',quote:'Палитра согласована'}}]},null,null,f.ctx);
    expect((await tool.execute('id',{op:'recall',id:'palette'},null,null,f.ctx)).details.freshness).not.toContain('STALE');

    await f.commands.huimem.handler('include .memory/DESIGN.md',f.ctx);
    const after=await block();
    expect(after).toContain('.memory/DESIGN.md — project document, added in settings · 33 chars');
    // Предупреждение сказано заранее и относится к файловым источникам: запись, цитирующая
    // сообщение, от смены набора не устаревает — сообщение не меняется вместе с документом.
    expect(String(f.notices.at(-1)?.content)).toContain('will show STALE once');
    expect(String(f.notices.at(-1)?.content)).toContain('quoting a message is not touched');
    expect((await tool.execute('id',{op:'recall',id:'palette'},null,null,f.ctx)).details.freshness).not.toContain('STALE');
    // Теперь правка документа тоже делает записи STALE: он часть набора.
    const hashed=new MemoryStore(f.dir); let before:string;
    try { before=hashed.authority().hash; } finally { hashed.close(); }
    writeFileSync(join(f.dir,'.memory/DESIGN.md'),'Палитра изменилась.');
    const again=new MemoryStore(f.dir);
    try { expect(again.authority().hash).not.toBe(before); } finally { again.close(); }

    // Чужие и выдуманные пути не принимаются, а настройки закрыты от файловых инструментов модели.
    await f.commands.huimem.handler('include ../secrets.md',f.ctx);
    expect(String(f.notices.at(-1)?.content)).toContain('Not an addable path');
    await f.commands.huimem.handler('include .memory/RECORDS.md',f.ctx);
    expect(String(f.notices.at(-1)?.content)).toContain('Not an addable path');
    await f.commands.huimem.handler('include .memory/NOPE.md',f.ctx);
    expect(String(f.notices.at(-1)?.content)).toContain('No such file');
    expect((await f.handlers.tool_call({toolName:'write',input:{path:'.memory/settings.json'}},f.ctx)).block).toBe(true);

    await f.commands.huimem.handler('exclude .memory/DESIGN.md',f.ctx);
    expect(await block()).not.toContain('.memory/DESIGN.md');
  } finally { f.clean(); }
});

// ЗАМЕРЕНО 2026-10-17 в живом HUICAD: каждый status и каждый commit несли
// {"configured":false,"ok":false,"failures":["Architecture rules are not configured"]},
// и ненастроенная проверка выглядела как провалённая на каждом вызове.
test('an unconfigured architecture check is a state, not a failure in every answer',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Состояние'},f.ctx);
    const status=(await f.tools.project_memory.execute('id',{op:'status'},null,null,f.ctx)).details;
    expect(status.architecture).toEqual({configured:false});
    const saved=(await f.tools.project_memory.execute('id',{op:'commit',changes:[],summary:'Ничего существенного'},null,null,f.ctx)).details;
    expect(saved.architecture).toEqual({configured:false});
    // Настроенная и нарушенная — по-прежнему с причинами: это уже находка, а не отсутствие настройки.
    writeFileSync(join(f.dir,'.memory/architecture.json'),
      JSON.stringify({configured:true,rules:[{id:'r1',files:['src/*.ts'],forbidden:'TODO'}]}));
    await f.handlers.before_agent_start({prompt:'Ещё раз'},f.ctx);
    const after=(await f.tools.project_memory.execute('id',{op:'status'},null,null,f.ctx)).details;
    expect(after.architecture.configured).toBe(true);
    expect(after.architecture.failures.length).toBeGreaterThan(0);
  } finally { f.clean(); }
});

// ПРИЧИНА 2026-10-17: все уведомления уходили уровнем 'error', и пользователь спросил, что за
// ошибка «CHECKPOINT_MISSING». Ничего не сломалось: ход завершён, ничего не потеряно, повтор не
// назначается. Уровни теперь по смыслу, и отказ хранилища отличается от совета.
test('a notice carries the level its meaning deserves',async()=>{
  const f=fixture(); try {
    const level=(part:string)=>f.levels.filter(l=>l.message.includes(part)).map(l=>l.level);
    await f.handlers.before_agent_start({prompt:'Работаем'},f.ctx);
    // Ход без изменений молчит; ненастроенная архитектура — обычное состояние нового проекта,
    // о нём говорит /huimem, а не каждый новый процесс после первого ответа.
    await f.handlers.session_stop({},f.ctx);
    await f.handlers.before_agent_start({prompt:'И ещё раз'},f.ctx);
    await f.handlers.session_stop({},f.ctx);
    expect(level('ARCHITECTURE_UNCONFIGURED')).toEqual([]);
    // Ход что-то менял, чекпоинта нет: это предупреждение и прямо сказано, что это не сбой.
    await f.handlers.tool_result({toolName:'write',isError:false},f.ctx);
    await f.handlers.session_stop({},f.ctx);
    expect(level('CHECKPOINT_MISSING')).toEqual(['warning']);
    const said=f.notices.map(String).find(x=>x.includes('CHECKPOINT_MISSING'))!;
    expect(said).toContain('Nothing failed and nothing is lost');
    expect(said).toContain('no automatic continuation is scheduled');
  } finally { f.clean(); }
});

test('a storage failure is still an error',async()=>{
  const f=fixture(); try {
    mkdirSync(join(f.dir,'.memory/runtime'),{recursive:true});
    writeFileSync(join(f.dir,'.memory/runtime/state.sqlite'),'corrupt db');
    await f.handlers.before_agent_start({prompt:'Работаем'},f.ctx);
    await f.handlers.context({messages:[]},f.ctx);
    expect(f.levels.filter(l=>l.message.includes('MEMORY_ERROR')).map(l=>l.level)).toContain('error');
  } finally { f.clean(); }
});

// ЗАМЕРЕНО 2026-10-19 на модели ai1: сохраняя вопросы к пользователю, модель передала
// origin="episode" без episode — у вопроса, который задают сейчас, своего сообщения ещё нет, —
// и отказ предлагал только "user" и "file". Отказ теперь называет все три формы и выход для вопроса.
test('origin=episode without an ID says what a question should rest on instead',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Продолжи работу над billing.js по правилу про копейки.'},f.ctx);
    const bad=await f.tools.project_memory.execute('id',{op:'commit',summary:'вопросы пользователю',
      changes:[{id:'question:scope',kind:'question',status:'open',expectedVersion:0,text:'Что именно нужно в billing.js?',
        source:{origin:'episode',quote:'Что именно нужно в billing.js?'}}]},null,null,f.ctx);
    expect(bad.isError).toBe(true);
    const text=JSON.stringify(bad);
    expect(text).toContain('needs episode=');
    expect(text).toContain('has no message yet');
    // Путь, который отказ предлагает, работает с первого раза.
    const good=await f.tools.project_memory.execute('id',{op:'commit',summary:'вопросы пользователю',
      changes:[{id:'question:scope',kind:'question',status:'open',expectedVersion:0,text:'Что именно нужно в billing.js?',
        source:{origin:'user',quote:'Продолжи работу над billing.js'}}]},null,null,f.ctx);
    expect(good.isError).not.toBe(true);
    const saved=await f.tools.project_memory.execute('id',{op:'recall',id:'question:scope'},null,null,f.ctx);
    expect(saved.details).toMatchObject({kind:'question',status:'open',version:1});
  } finally { f.clean(); }
});

// ЗАМЕРЕНО 2026-10-19 (audit/huicad-after-0.6.7): ответ пользователя пришёл номерами, и связь
// с вопросом модель вписала прозой в MEMORY.md и ADR 0003 с пометкой «[?] сопоставлено по номеру».
test('origin=user carries source.answers through to the saved record',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Готовлю вопросы'},f.ctx);
    await f.handlers.message_end({message:{role:'assistant',content:'2. hui-vue — это и есть UI-репозиторий из трёх?'}},f.ctx);
    const block=await f.handlers.context({messages:[]},f.ctx);
    const line=(block.messages.find((m:any)=>m.customType==='project-memory-context').content as string)
      .split('\n').find(l=>l.startsWith('Recent assistant sources'))!;
    const asked=line.match(/[0-9a-f-]{36}/)![0];
    await f.handlers.before_agent_start({prompt:'1. Да\n2. Это репозиторий'},f.ctx);
    const saved=await f.tools.project_memory.execute('id',{op:'commit',summary:'ответ пользователя',
      changes:[{id:'hui-vue-is-ui-repo',kind:'decision',status:'accepted',expectedVersion:0,
        text:'hui-vue и есть UI-репозиторий из трёх.',rationale:'Это репозиторий',
        source:{origin:'user',quote:'2. Это репозиторий',answers:asked}}]},null,null,f.ctx);
    expect(saved.isError).not.toBe(true);
    const back=await f.tools.project_memory.execute('id',{op:'recall',id:'hui-vue-is-ui-repo'},null,null,f.ctx);
    expect(back.details.source.answers).toBe(asked);
    // Чужой ID для answers отклоняется там же, где проверяется цитата.
    const bad=await f.tools.project_memory.execute('id',{op:'commit',summary:'x',
      changes:[{id:'other',kind:'fact',status:'active',expectedVersion:0,text:'x',
        source:{origin:'user',quote:'2. Это репозиторий',answers:'00000000-0000-4000-8000-000000000000'}}]},null,null,f.ctx);
    expect(bad.isError).toBe(true);
  } finally { f.clean(); }
});

// ЗАМЕРЕНО 2026-10-19 (audit/huicad-after-0.6.7): expectedVersion требует знать текущую версию
// каждой записи, и за день это дало 14 поштучных recall id=, причём ID пришлось угадывать
// по документам, потому что блок называл только число пропущенных записей.
test('op=recall takes several IDs at once and names the ones it could not return',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Храним решения по сборке и зонам'},f.ctx);
    const quote='Храним решения по сборке и зонам';
    const commit=await f.tools.project_memory.execute('id',{op:'commit',summary:'две записи и задача',
      changes:[{id:'occt-build',kind:'decision',status:'accepted',expectedVersion:0,text:'Сборка нативная.',rationale:quote,source:{origin:'user',quote}},
        {id:'ui-zones',kind:'fact',status:'active',expectedVersion:0,text:'Зоны инструментов заданы.',source:{origin:'user',quote}},
        {id:'zones-task',kind:'task',status:'doing',expectedVersion:0,text:'Разложить инструменты по зонам.',source:{origin:'user',quote}}]},null,null,f.ctx);
    expect(commit.isError).not.toBe(true);
    const many=await f.tools.project_memory.execute('id',{op:'recall',id:'occt-build, ui-zones ,zones-task,absent'},null,null,f.ctx);
    expect(many.isError).not.toBe(true);
    const records=many.details.records;
    expect(records.map((r:any)=>r.id)).toEqual(['occt-build','ui-zones','zones-task','absent']);
    expect(records[0]).toMatchObject({version:1,status:'accepted'});
    // Версия каждой записи приходит за один вызов — именно она нужна для expectedVersion.
    expect(records.every((r:any)=>r.missing || Number.isInteger(r.version))).toBe(true);
    expect(records[2].lastCheckpoint).toBeDefined();
    expect(records[3]).toEqual({id:'absent',missing:true});
    // Один ID по-прежнему возвращает саму запись, а не список.
    const one=await f.tools.project_memory.execute('id',{op:'recall',id:'ui-zones'},null,null,f.ctx);
    expect(one.details).toMatchObject({id:'ui-zones',version:1});
    const over=await f.tools.project_memory.execute('id',{op:'recall',id:Array.from({length:12},(_,i)=>'x'+i).join(',')},null,null,f.ctx);
    expect(over.details.records).toHaveLength(MemoryStore.RECALL_IDS);
    expect(over.details.omitted).toEqual(['x10','x11']);
  } finally { f.clean(); }
});

// ЗАМЕРЕНО 2026-10-19 (audit/huicad-after-0.6.7): сверить цитаты записей с сохранёнными
// сообщениями было нечем, и модель 17 раз открывала state.sqlite своим SQL — мимо журнала.
test('op=evidence re-checks a record, a message and the whole registry, and leaves a receipt',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Бейдж референса оставляем 8.0.1, остальное на твоё усмотрение'},f.ctx);
    const saved=await f.tools.project_memory.execute('id',{op:'commit',summary:'решение о версии OCCT',
      changes:[{id:'occt-version',kind:'decision',status:'accepted',expectedVersion:0,text:'Версия OCCT — 8.0.1.',
        rationale:'Бейдж референса оставляем 8.0.1',source:{origin:'user',quote:'Бейдж референса оставляем 8.0.1'}}]},null,null,f.ctx);
    expect(saved.isError).not.toBe(true);
    const one=await f.tools.project_memory.execute('id',{op:'evidence',id:'occt-version'},null,null,f.ctx);
    expect(one.details).toMatchObject({id:'occt-version',source:'episode',role:'user',match:true});
    // Тот же ID-параметр отвечает и про сообщение: запись и эпизод различаются существованием.
    const episode=one.details.episode;
    const message=await f.tools.project_memory.execute('id',{op:'evidence',id:episode,quote:'Бейдж референса оставляем 8.0.1'},null,null,f.ctx);
    expect(message.details).toMatchObject({episode,role:'user',found:true});
    const absent=await f.tools.project_memory.execute('id',{op:'evidence',id:episode,quote:'Бейдж референса оставляем 9.0.0'},null,null,f.ctx);
    expect(absent.details.found).toBe(false);
    // Без id и path проверяется весь реестр — ровно то, что модель делала скриптом.
    const all=await f.tools.project_memory.execute('id',{op:'evidence'},null,null,f.ctx);
    expect(all.details).toMatchObject({records:1,checked:1,unconfirmed:[]});
    const s=new MemoryStore(f.dir);
    try {
      const receipt:any=s.lastRetrieval();
      expect(receipt.channel).toBe('tool-evidence');
      expect(receipt.counts).toEqual({confirmed:1,unconfirmed:0});
    } finally { s.close(); }
  } finally { f.clean(); }
});

// ЗАМЕРЕНО 2026-10-17 (audit/huicad-after-0.6.6): замечание doctor TASKS_NOT_IN_REGISTRY —
// единственное, что за полтора дня привело к записи в реестр, и запустил его пользователь.
// Своей операции у модели не было, поэтому она четыре раза импортировала doctor.ts через bun -e.
test('op=doctor diagnoses without repairs and writes nothing',async()=>{
  const f=fixture(); try {
    writeFileSync(join(f.dir,'.memory/todo.json'),JSON.stringify({tasks:[{id:'only-in-file',status:'todo'}]}));
    await f.handlers.before_agent_start({prompt:'Проверь память'},f.ctx);
    await f.handlers.context({messages:[]},f.ctx);
    // Слепок читается без открытия хранилища: обычный конструктор сам пишет пробу здоровья,
    // и измерение испортило бы то, что проверяет.
    const {statSync}=await import('node:fs');
    const files=['state.sqlite','state.sqlite-wal'].map(n=>join(f.dir,'.memory/runtime',n));
    const snapshot=()=>files.map(p=>{ try { const s=statSync(p); return p+s.size+s.mtimeMs; } catch { return p+'none'; } }).join('|');
    const state=snapshot();
    const out=await f.tools.project_memory.execute('id',{op:'doctor'},null,null,f.ctx);
    expect(out.isError).not.toBe(true);
    const report=out.details;
    expect(report.pluginVersion).toBe(PLUGIN_VERSION);
    expect(report.checked).toContain('database');
    expect(report.issues.some((i:any)=>i.code==='TASKS_NOT_IN_REGISTRY')).toBe(true);
    // Замечание называет и починку: именно строка Fix подняла модель на запись.
    expect(report.issues.find((i:any)=>i.code==='TASKS_NOT_IN_REGISTRY').fix).toContain('saved as task records');
    expect(snapshot()).toBe(state);
    // Диагностика доступна и при запрещённых коммитах: это чтение.
    await f.commands.huimem.handler('pause',f.ctx);
    expect((await f.tools.project_memory.execute('id',{op:'doctor'},null,null,f.ctx)).isError).not.toBe(true);
    expect((await f.tools.project_memory.execute('id',{op:'commit',changes:[],summary:'x'},null,null,f.ctx)).isError).toBe(true);
  } finally { f.clean(); }
});

test('doctor before the first prompt never creates project or scoped databases',async()=>{
  const f=fixture(); try {
    const tool=f.tools.project_memory;
    const project=await tool.execute('project',{op:'doctor'},null,null,f.ctx);
    expect(project.isError).not.toBe(true);
    expect(project.details.issues.some((issue:any)=>issue.code==='MEMORY_DATABASE_MISSING')).toBe(true);
    const session=await tool.execute('session',{op:'doctor',scope:'session'},null,null,f.ctx);
    expect(session.isError).not.toBe(true);
    expect(session.details.unavailable).toContain('database');
    await f.commands.huimem.handler('personal on',f.ctx);
    const personal=await tool.execute('personal',{op:'doctor',scope:'personal'},null,null,f.ctx);
    expect(personal.isError).not.toBe(true);
    expect(personal.details.unavailable).toContain('database');
    expect(existsSync(join(f.dir,'.memory/runtime'))).toBe(false);
    expect(existsSync(join(f.dir,'agent-profile/huimem/personal'))).toBe(false);
  } finally {f.clean();}
});

// Компакция заменяет историю пересказом, а пересказ правила блока доказательством не считают.
// Сказать об этом можно только один раз: безусловное требование сохранять уже давало 89 чекпоинтов
// за 300 секунд в одном запросе (см. commitRules), поэтому принуждения здесь нет.
test('after the history is compacted the block says so once',async()=>{
  const f=fixture(); try {
    const block=async()=>{
      await f.handlers.before_agent_start({prompt:'Продолжаем'},f.ctx);
      const event=await f.handlers.context({messages:[{role:'user',content:'Продолжаем'}]},f.ctx);
      return event?.messages?.find((m:any)=>m.customType==='project-memory-context')?.content as string;
    };
    expect(await block()).not.toContain('HISTORY_COMPACTED');
    await f.handlers.session_before_compact({},f.ctx);
    const after=await block();
    expect(after).toContain('HISTORY_COMPACTED');
    expect(after).toContain('The summary is not evidence');
    expect(after).toContain('project_memory episodes');
    // Правила и состояние на месте: отметка добавлена, а не подменила блок.
    expect(after).toContain('project_memory commit');
    // Второй ход — тишина.
    expect(await block()).not.toContain('HISTORY_COMPACTED');
    // Пути мимо session_before_compact (shake, snapcompact, overflow) отмечаются так же.
    await f.handlers.auto_compaction_start({reason:'threshold',action:'snapcompact'},f.ctx);
    expect(await block()).toContain('HISTORY_COMPACTED');
    expect(await block()).not.toContain('HISTORY_COMPACTED');
  } finally { f.clean(); }
});

// ЗАМЕРЕНО 2026-10-15 в живой сессии HUICAD: модель 20 минут выясняла канонический набор и
// читала для этого исходники самого плагина (core.ts трижды). Блок называл файлы, но не говорил,
// что набор полный и задан плагином, поэтому перечень читался как пример.
test('the block states that the canonical file set is complete and fixed',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Где память проекта?'},f.ctx);
    const event=await f.handlers.context({messages:[{role:'user',content:'Где память?'}]},f.ctx);
    const block=event?.messages?.find((m:any)=>m.customType==='project-memory-context')?.content as string;
    expect(block).toContain('the complete set for this project');
    expect(block).toContain('nothing else is project memory');
    // Генерируемый вид назван отдельно: его искали в наборе и правили руками.
    expect(block).toContain('RECORDS.md is generated from the registry');
    // Сами файлы по-прежнему перечислены поимённо, теперь с назначением и размером,
    // и прямо сказано, что это список, а не содержимое.
    expect(block).toContain('.memory/MEMORY.md — facts and constraints');
    expect(block).toContain('.memory/todo.json — task state');
    expect(block).toContain('This is a list, not their content');
  } finally { f.clean(); }
});

// ЗАМЕРЕНО 2026-10-15 по базе HUICAD: 100 вставок блока с нулём записей. Пустой реестр ничем
// не отличался от неудачного поиска, и выдержка рукописных документов выглядела как память.
test('an empty registry is stated, and the statement goes away after the first commit',async()=>{
  const f=fixture(); try {
    const block=async()=>{
      await f.handlers.before_agent_start({prompt:'Что известно о проекте?'},f.ctx);
      const event=await f.handlers.context({messages:[{role:'user',content:'Что известно?'}]},f.ctx);
      return event?.messages?.find((m:any)=>m.customType==='project-memory-context')?.content as string;
    };
    const before=await block();
    expect(before).toContain('REGISTRY EMPTY');
    expect(before).toContain('not saved memory');
    // Сказано один раз в состоянии блока, а не вместо правил.
    expect(before).toContain('project_memory commit');
    const saved=await f.tools.project_memory.execute('id',{op:'commit',summary:'Решение сохранено',
      changes:[{id:'stack',kind:'decision',status:'accepted',text:'UI на hui-vue',rationale:'Что известно',
        expectedVersion:0,source:{origin:'user',quote:'Что известно о проекте?'}}]},null,null,f.ctx);
    expect(saved.isError).not.toBe(true);
    const after=await block();
    expect(after).not.toContain('REGISTRY EMPTY');
  } finally { f.clean(); }
});

// Свежий проект обновлением не является: сообщать об изменении правил там нечего.
test('a project that starts on this version is never told about an upgrade',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Начинаем'},f.ctx);
    const event=await f.handlers.context({messages:[{role:'user',content:'Начинаем'}]},f.ctx);
    const content=event?.messages?.find((m:any)=>m.customType==='project-memory-context')?.content as string;
    expect(content).toContain('Memory ready');
    expect(content).not.toContain('PLUGIN_UPGRADED');
  } finally { f.clean(); }
});

// Выключатель проекта: пользователь глушит память для обычных разговоров, не удаляя записи.
test('/huimem off stops the block, the transcript and commits; /huimem on restores them',async()=>{
  const f=fixture(); try {
    // Текст запроса разный на каждом ходу: повтор того же сообщения — один эпизод (0.6.8).
    let turn=0;
    const block=async()=>{
      const prompt=`Что по проекту? Ход ${++turn}`;
      await f.handlers.before_agent_start({prompt},f.ctx);
      const ctxEvent=await f.handlers.context({messages:[{role:'user',content:prompt}]},f.ctx);
      return ctxEvent?.messages?.find((m:any)=>m.customType==='project-memory-context')?.content as string|undefined;
    };
    expect(await block()).toContain('Memory ready');
    const episodes=()=>{const s=new MemoryStore(f.dir); try {return (s.db.query('SELECT COUNT(*) n FROM episodes').get() as any).n;} finally {s.close();}};
    const before=episodes();
    expect(before).toBeGreaterThan(0);

    await f.commands.huimem.handler('off',f.ctx);
    expect(String(f.notices.at(-1)?.content)).toContain('Memory is OFF');
    expect(JSON.parse(readFileSync(join(f.dir,'.memory/settings.json'),'utf8')).enabled).toBe(false);
    expect(await block()).toBeUndefined();
    expect(episodes()).toBe(before);
    const denied=await f.tools.project_memory.execute('x',{op:'status'},null,null,f.ctx);
    expect(denied.isError).toBe(true);
    expect(denied.details.code).toBe('PROJECT_MEMORY_OFF');
    expect(denied.details.fix).toContain('/huimem');
    // Выключенная память не открывает базу и не трогает сохранённое.
    await f.commands.huimem.handler('',f.ctx);
    expect(String(f.notices.at(-1)?.content)).toContain('Memory:             OFF');

    await f.commands.huimem.handler('on',f.ctx);
    expect(await block()).toContain('Memory ready');
    expect(episodes()).toBeGreaterThan(before);
    expect((await f.tools.project_memory.execute('y',{op:'status'},null,null,f.ctx)).isError).not.toBe(true);
  } finally { f.clean(); }
});

test('/huimem doctor reports an uninitialized database without creating it',async()=>{
  const f=fixture(); try {
    await f.commands.huimem.handler('doctor',f.ctx);
    expect(String(f.notices.at(-1)?.content)).toContain('MEMORY_DATABASE_MISSING');
    expect(existsSync(join(f.dir,'.memory/runtime/state.sqlite'))).toBe(false);
  } finally { f.clean(); }
});

test('/huimem doctor and its menu item report an existing database without changing tables or RECORDS.md',async()=>{
  const f=fixture(); try {
    const s=new MemoryStore(f.dir);
    const seed=(id:string,text:string,v=0,dependsOn:any[]=[])=>({id,kind:'fact',status:'active',text,expectedVersion:v,dependsOn,
      source:{episode:s.capture('seed','user',text),quote:text}});
    s.commit('seed',[seed('base','Base rule')],'seed');
    s.commit('seed',[seed('dep','Depends on base',0,[{id:'base'}])],'seed');
    s.commit('seed',[seed('base','Base rule v2',1)],'seed');
    s.close();
    writeFileSync(join(f.dir,'.memory/RECORDS.md'),'Human correction');
    const dump=()=>{const db=new MemoryStore(f.dir,{readOnly:true}); try {
      return ['versions','episodes','checkpoints','health','projection','context_receipts','retrieval_receipts','events','meta']
        .map(t=>JSON.stringify(db.db.query(`SELECT * FROM ${t}`).all())).join('\n');
    } finally {db.close();}};
    const before=dump();
    await f.commands.huimem.handler('doctor',f.ctx);
    const text=String(f.notices.at(-1)?.content);
    expect(text).toContain('PROJECTION_CONFLICT');
    expect(text).toContain('STALE_RECORD — dep\n  base changed: version 1 -> 2');
    expect(dump()).toBe(before);
    const screens=scriptedUi(f,[starting('Check memory')]);
    await f.commands.huimem.handler('',f.ctx);
    expect(screens).toHaveLength(1);
    expect(String(f.notices.at(-1)?.content)).toStartWith('huimem doctor');
    expect(dump()).toBe(before);
    expect(readFileSync(join(f.dir,'.memory/RECORDS.md'),'utf8')).toBe('Human correction');
  } finally { f.clean(); }
});

test('partial and aliased ADR reads get provenance without modifying the excerpt',async()=>{
  const f=fixture(); try {
    mkdirSync(join(f.dir,'.memory/adr'),{recursive:true});
    writeFileSync(join(f.dir,'.memory/adr/0001.md'),'## Basis\n> quote\n## Consequences\nUnknown');
    symlinkSync(join(f.dir,'.memory/adr'),join(f.dir,'adr-alias'),'junction');
    await f.handlers.before_agent_start({prompt:'Read a fragment'},f.ctx);
    const content=[{type:'text',text:'[.memory/adr/0001.md#0750]\n4:Unknown'}];
    for(const path of ['.memory/adr/0001.md:4-4',join(f.dir,'.memory/adr/0001.md')+':4','adr-alias/0001.md:4-4']) {
      const result=await f.handlers.tool_result({toolName:'read',input:{path},content,isError:false},f.ctx);
      expect(result?.content[0].text).toContain('NO basis section is visible in this excerpt');
      expect(result.content.slice(1)).toEqual(content);
    }
    mkdirSync(join(f.dir,'docs'));
    writeFileSync(join(f.dir,'docs/outside.md'),'## Basis\n> quote');
    symlinkSync(join(f.dir,'docs'),join(f.dir,'.memory/adr/outside-alias'),'junction');
    expect(await f.handlers.tool_result({toolName:'read',input:{path:'.memory/adr/outside-alias/outside.md'},content,isError:false},f.ctx)).toBeUndefined();
  } finally {f.clean();}
});

test('ADR read results retain original content and add provenance warning only for documents',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Why?'},f.ctx);
    const content=[{type:'text',text:'Accepted. More retries trigger deduplication.'}];
    const event={toolName:'read',input:{path:'.memory/adr/0001.md'},content,isError:false};
    const result=await f.handlers.tool_result(event,f.ctx);
    expect(result.content[0].text).toContain('DOCUMENT_PROVENANCE');
    expect(result.content.slice(1)).toEqual(content);
    expect(event.content).toEqual(content);
    expect(await f.handlers.tool_result({...event,input:{path:'src/a.ts'}},f.ctx)).toBeUndefined();
    expect(await f.handlers.tool_result({...event,isError:true},f.ctx)).toBeUndefined();
  } finally { f.clean(); }
});

// Пометка адресует блок основания, а не файл. Прежний вариант накрывал документ целиком
// и три живых прогона подряд не помешал модели приписать пользователю дописанную причину.
test('the provenance marker distinguishes a document with a quoted basis from one without',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Why?'},f.ctx);
    const mark=async(text:string)=>(await f.handlers.tool_result(
      {toolName:'read',input:{path:'.memory/adr/0001.md'},content:[{type:'text',text}],isError:false},f.ctx)).content[0].text;
    const contract=['# 0001','','## Основание','> «нужна доставка хотя бы один раз»','',
      '## Последствия','Дедупликация при большом числе попыток.'].join('\n');
    const withBasis=await mark('[.memory/adr/0001.md#0750]\n'+contract.split('\n').map((line,i)=>`${i+1}:${line}`).join('\n'));
    expect(withBasis).toContain('1 quoted line(s)');
    expect(withBasis).toContain('authorship is unverified');
    // Раздел «Последствия» цитируемым не становится, даже будучи внутри принятого ADR.
    expect(withBasis).toContain('is not verified by acceptance');
    const legacy=await mark('# 0002\n\n- Статус: принято\n\nПри большем числе попыток срабатывает дедупликация.');
    expect(legacy).toContain('NO basis section');
    expect(legacy).not.toContain('quoted line(s)');
  } finally { f.clean(); }
});

// Перенос ADR: показ ничего не пишет, запись сохраняет оригинал и вставляет цитату из реестра.
test('/huimem adr-audit shows without writing, and apply writes with a byte-exact backup',async()=>{
  const f=fixture(); try {
    const adr='.memory/adr/0001-retry.md';
    const legacy='# ADR 0001\n\n- Статус: принято\n- Причина: окно 19 минут, поэтому больше попыток попадает в дедупликацию.\n';
    const quote='Выбираем 7 попыток. Причина: окно дедупликации 19 минут.';
    mkdirSync(join(f.dir,'.memory/adr'),{recursive:true});
    writeFileSync(join(f.dir,adr),legacy);
    const s=new MemoryStore(f.dir);
    const episode=s.capture('run','user',quote);
    s.commit('run:0',[{id:'retry',kind:'decision',status:'accepted',expectedVersion:0,text:'7 попыток, ADR '+adr,
      rationale:'окно дедупликации 19 минут',source:{episode,quote}} as any],'decision');
    s.close();
    await f.commands.huimem.handler('adr-audit',f.ctx);
    const shown=String(f.notices.at(-1)?.content ?? '');
    expect(shown).toContain('dry run, nothing written');
    expect(shown).toContain('MIGRATE');
    expect(readFileSync(join(f.dir,adr),'utf8')).toBe(legacy);
    await f.commands.huimem.handler('adr-audit apply',f.ctx);
    const wrote=String(f.notices.at(-1)?.content ?? '');
    expect(wrote).toContain('WROTE');
    expect(wrote).toContain('STALE');
    const after=readFileSync(join(f.dir,adr),'utf8');
    expect(after).toContain('## Основание\n> '+quote);
    expect(after.endsWith(legacy.split('\n').slice(1).join('\n'))).toBe(true);
    const backup=wrote.match(/original: (\S+)/)![1];
    expect(readFileSync(join(f.dir,backup),'utf8')).toBe(legacy);
  } finally { f.clean(); }
});

test('/huimem adr-audit reports invalid stored evidence and never writes an ADR',async()=>{
  for(const reason of ['episode-missing','episode-not-user','quote-absent']) {
    const f=fixture();
    try {
      const adr='.memory/adr/0001.md', legacy='# ADR\nOriginal text\n', quote='Use SQLite for local storage.';
      mkdirSync(join(f.dir,'.memory/adr'),{recursive:true});
      writeFileSync(join(f.dir,adr),legacy);
      const s=new MemoryStore(f.dir);
      try {
        const episode=s.capture('run','user',quote);
        s.commit('run:0',[{id:'db',kind:'decision',status:'accepted',expectedVersion:0,
          text:'See '+adr,rationale:'local storage',source:{episode,quote}}],'decision');
        if(reason==='episode-missing') s.db.query('DELETE FROM episodes WHERE id=?').run(episode);
        else if(reason==='episode-not-user') s.db.query("UPDATE episodes SET role='assistant' WHERE id=?").run(episode);
        else s.db.query("UPDATE episodes SET text='Unrelated text' WHERE id=?").run(episode);
      } finally {s.close();}
      for(const command of ['adr-audit','adr-audit apply']) {
        await f.commands.huimem.handler(command,f.ctx);
        const shown=String(f.notices.at(-1)?.content ?? '');
        expect(shown).toContain('UNVERIFIED');
        expect(shown).toContain(reason);
        expect(readFileSync(join(f.dir,adr),'utf8')).toBe(legacy);
        expect(existsSync(join(f.dir,'.memory/adr-backup'))).toBe(false);
      }
    } finally {f.clean();}
  }
});

// Итоговый блок контекста собирается по целым частям и записям, а не режется по символу.
// До исправления обработчик context склеивал инструкции, выдержку и чекпоинт, давал реестру
// полный бюджет, а затем обрезал весь блок slice(0, limit - 80) посреди JSON-записи.
async function packedContext(f:any, injectionLimit:number) {
  writeFileSync(join(f.dir,'.memory/MEMORY.md'),'# Память\n'+'Длинный факт проекта для заполнения выдержки. '.repeat(120));
  writeFileSync(join(f.dir,'.memory/PROJECT.md'),'# Проект\n'+'Карта модулей и команд проекта. '.repeat(120));
  writeFileSync(join(f.dir,'.memory/settings.json'),JSON.stringify({injectionLimit,recallBudget:3200}));
  const s=new MemoryStore(f.dir);
  for(let i=0;i<8;i++){
    const quote=`Решение ${i}: используем компонент номер ${i}. Причина: требование ${i} к надёжности и сопровождению.`;
    const ep=s.capture('seed','user',quote);
    s.commit('seed:'+i,[{id:'d'+i,kind:'decision',status:'accepted',expectedVersion:0,
      text:`Компонент ${i} выбран для подсистемы ${i}. `+'Подробности решения. '.repeat(12),
      rationale:`требование ${i} к надёжности и сопровождению`,source:{episode:ep,quote}} as any],'seed');
  }
  s.commit('seed:cp',[],'Следующий шаг: '+'проверить интеграцию и обновить документацию. '.repeat(40));
  s.close();
  await f.handlers.before_agent_start({prompt:'компонент решение'},f.ctx);
  const out:any=await f.handlers.context({messages:[]},f.ctx);
  return out.messages.find((m:any)=>m.customType==='project-memory-context').content as string;
}
const recordLines=(text:string)=>text.split('\n').filter(l=>l.trimStart().startsWith('{'));

test('the final memory block stays within the limit and never cuts a record in half',async()=>{
  const f=fixture(); try {
    const content=await packedContext(f,5000);
    expect(content.length).toBeLessThanOrEqual(5000);
    const lines=recordLines(content);
    expect(lines.length).toBeGreaterThan(0);
    for(const l of lines) expect(()=>JSON.parse(l)).not.toThrow();
    const s=new MemoryStore(f.dir); const receipt=s.lastContext(); s.close();
    expect(receipt.records.map((r:any)=>r.id).sort()).toEqual(lines.map(l=>JSON.parse(l).id).sort());
    expect(receipt.characters).toBe(content.length);
  } finally { f.clean(); }
});

test('at the minimum allowed limit the required rules fit and nothing is dropped without being named',async()=>{
  const f=fixture(); try {
    const min=LIMITS.injectionLimit.min;
    const content=await packedContext(f,min);
    expect(content.length).toBeLessThanOrEqual(min);
    expect(content).not.toContain('MEMORY_BUDGET_EXHAUSTED');
    for(const rule of ['SOURCE ORDER:','CLAIM SCOPE:','project_memory commit is AVAILABLE']) expect(content).toContain(rule);
    for(const l of recordLines(content)) expect(()=>JSON.parse(l)).not.toThrow();
    const notice=(content.match(/\[MEMORY_BUDGET[^\]]*\]/)?.[0] ?? '').toLowerCase();
    expect(notice).not.toBe('');
    // Пропуск записей называет либо общая пометка (реестр опущен целиком), либо пометка поиска.
    if(!recordLines(content).length) expect(notice.includes('registry') || content.includes('[More records omitted')).toBe(true);
    if(!content.includes('Previous checkpoint')) expect(notice).toContain('checkpoint');
  } finally { f.clean(); }
});

test('retrieval diagnostics report every delivered record as complete, none clipped',async()=>{
  const f=fixture(); try {
    const content=await packedContext(f,5000);
    const s=new MemoryStore(f.dir); const r=s.lastRetrieval(); s.close();
    const selected=r.candidates.filter((c:any)=>c.reason==='selected');
    expect(selected.length).toBe(recordLines(content).length);
    expect(selected.every((c:any)=>c.finalBlock==='complete')).toBe(true);
  } finally { f.clean(); }
});

test('when everything fits, the block is not trimmed and carries no budget marker',async()=>{
  const f=fixture(); try {
    const s=new MemoryStore(f.dir);
    const quote='Используем SQLite. Причина: один файл.';
    const ep=s.capture('seed','user',quote);
    s.commit('seed:1',[{id:'db',kind:'decision',status:'accepted',expectedVersion:0,text:'SQLite',
      rationale:'один файл',source:{episode:ep,quote}} as any],'seed'); s.close();
    await f.handlers.before_agent_start({prompt:'SQLite'},f.ctx);
    const out:any=await f.handlers.context({messages:[]},f.ctx);
    const content=out.messages.find((m:any)=>m.customType==='project-memory-context').content;
    expect(content).not.toContain('MEMORY_BUDGET');
    expect(recordLines(content).map(l=>JSON.parse(l).id)).toEqual(['db']);
    const t=new MemoryStore(f.dir); expect(t.lastContext().truncated).toBe(false); t.close();
  } finally { f.clean(); }
});

test('session pause rejects all commits, permits reads, and resumes explicitly',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Use SQLite'},f.ctx);
    await f.commands.huimem.handler('pause',f.ctx);
    const result=await f.tools.project_memory.execute('x',{op:'commit',changes:[],summary:'should not save'},null,null,f.ctx);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('COMMITS_PAUSED');
    const s=new MemoryStore(f.dir);
    expect(s.latestCheckpoint()).toBeNull(); s.close();
    expect((await f.tools.project_memory.execute('r',{op:'recall'},null,null,f.ctx)).isError).not.toBe(true);
    await f.handlers.before_agent_start({prompt:'Next question'},f.ctx);
    expect((await f.tools.project_memory.execute('y',{op:'commit',changes:[{}],summary:'blocked'},null,null,f.ctx)).isError).toBe(true);
    await f.commands.huimem.handler('resume',f.ctx);
    expect((await f.tools.project_memory.execute('z',{op:'commit',changes:[],summary:'explicitly resumed'},null,null,f.ctx)).isError).not.toBe(true);
  } finally { f.clean(); }
});

test('setup explains independence from mnemopi and sync does not invent records',async()=>{
  const f=fixture(); try {
    await f.commands.huimem.handler('',f.ctx);
    expect(JSON.stringify(f.notices)).toContain('No mnemopi');
    await f.commands.huimem.handler('sync',f.ctx);
    expect(JSON.stringify(f.notices)).toContain('Readable registry: empty');
    expect(existsSync(join(f.dir,'.memory/RECORDS.md'))).toBe(false);
    rmSync(join(f.dir,'.memory/MEMORY.md'));
    await f.commands.huimem.handler('',f.ctx);
    expect(JSON.stringify(f.notices)).toContain('mnemopi is NOT required');
  } finally { f.clean(); }
});

test('native compaction guidance works on resume and stays inert without deployment', async () => {
  const f=fixture(); try {
    const event={type:'session.compacting',messages:[{role:'user',content:'A decision'}]};
    const result=await f.handlers['session.compacting'](event,f.ctx);
    expect(Object.keys(result)).toEqual(['context']);
    expect(result.context.join(' ')).toContain('Quote the original user rationale exactly');
    expect(result.context.join(' ').length).toBeLessThan(600);
    expect(event.messages).toEqual([{role:'user',content:'A decision'}]);
    rmSync(join(f.dir,'.memory/MEMORY.md'));
    expect(await f.handlers['session.compacting'](event,f.ctx)).toBeUndefined();
  } finally { f.clean(); }
});

test('required IDs remain available through status when the final registry has no space',async()=>{
  const f=fixture();
  try {
    const required=Array.from({length:10},(_,i)=>'rule-'+i+'-'+'x'.repeat(92));
    writeFileSync(join(f.dir,'.memory/settings.json'),JSON.stringify({recallBudget:500,injectionLimit:3000,required}));
    writeFileSync(join(f.dir,'.memory/MEMORY.md'),'Long preview '.repeat(300));
    await f.handlers.before_agent_start({prompt:'Continue'},f.ctx);
    const packed=await f.handlers.context({messages:[]},f.ctx);
    const content=packed.messages.find((m:any)=>m.customType==='project-memory-context').content;
    expect(content.length).toBeLessThanOrEqual(3000);
    expect(content).toContain('REQUIRED');
    expect(content).toContain('project_memory status');
    const status=await f.tools.project_memory.execute('status',{op:'status'},null,null,f.ctx);
    expect(status.isError).not.toBe(true);
    const text=JSON.stringify(status);
    for(const id of required) expect(text).toContain(id);
    const s=new MemoryStore(f.dir);
    try {
      expect(s.lastContext().truncated).toBe(true);
      expect(s.lastRetrieval().requiredOmissions).toEqual(required.map(id=>id+' (missing)'));
    } finally {s.close();}
  } finally {f.clean();}
});

test('commit errors expose a code and recovery hint without saving an invalid change',async()=>{
  const f=fixture();
  try {
    await f.handlers.before_agent_start({prompt:'Use SQLite.'},f.ctx);
    const result=await f.tools.project_memory.execute('invalid',{op:'commit',summary:'test',changes:[{
      id:'db',kind:'fact',status:'accepted',text:'Use SQLite.',expectedVersion:0,
      source:{origin:'user',quote:'Use SQLite.'},
    }]},null,null,f.ctx);
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({code:'INVALID_STATUS',severity:'error',target:'project_memory.commit'});
    expect(result.details.fix).toContain('fact/procedure/navigation');
    expect(result.details.error).toContain('INVALID_STATUS');
    const store=new MemoryStore(f.dir);
    try {expect(store.current('db')).toBeNull();} finally {store.close();}
  } finally {f.clean();}
});

test('essential tool saves current user decision without asking model for an episode ID', async () => {
  const f=fixture(); try {
    expect(f.tools.project_memory.loadMode).toBe('essential');
    await f.handlers.before_agent_start({prompt:'Use PostgreSQL. Reason: transactions.'},f.ctx);
    const result=await f.tools.project_memory.execute('save',{op:'commit',summary:'Accepted PostgreSQL',changes:[{
      id:'database',kind:'decision',status:'accepted',text:'Use PostgreSQL',rationale:'transactions',expectedVersion:0,
      source:{origin:'user',quote:'Use PostgreSQL. Reason: transactions.'}
    }]},null,null,f.ctx);
    expect(result.isError).not.toBe(true);
    const db=new MemoryStore(f.dir); expect(db.current('database')?.source.episode).toBeTruthy(); db.close();
    await f.handlers.tool_result({toolName:'write',input:{path:'xd://project_memory'},details:{xdev:{tool:'project_memory'}}},f.ctx);
    await f.handlers.session_stop({},f.ctx);
    expect(f.notices.some(x=>String(x).includes('CHECKPOINT_MISSING'))).toBe(false);
  } finally {f.clean();}
});
test('file quote gets a verified hash; forged user quotes still fail', async () => {
  const f=fixture(); const {writeFileSync}=await import('node:fs'); try {
    await f.handlers.before_agent_start({prompt:'Inspect project'},f.ctx);
    writeFileSync(join(f.dir,'app.txt'),'DB=sqlite');
    const tool=f.tools.project_memory;
    const saved=await tool.execute('a',{op:'commit',summary:'Observed DB',changes:[{
      id:'db',kind:'fact',status:'active',text:'DB=sqlite',expectedVersion:0,source:{origin:'file',path:'app.txt',quote:'DB=sqlite'}
    }]},null,null,f.ctx);
    expect(saved.isError).not.toBe(true);
    const bad=await tool.execute('b',{op:'commit',summary:'Unstated choice',changes:[{
      id:'invented',kind:'decision',status:'accepted',text:'Use MongoDB',rationale:'cheap',expectedVersion:0,
      source:{origin:'user',quote:'Use MongoDB because cheap'}
    }]},null,null,f.ctx);
    expect(bad.isError).toBe(true);
    const db=new MemoryStore(f.dir); expect(db.current('db')?.source.hash).toHaveLength(64); expect(db.current('invented')).toBeNull(); db.close();
  } finally {f.clean();}
});

// ЗАМЕНА ВЫДЕРЖКИ СПИСКОМ 2026-10-17. Прежде здесь ожидалась первая строка MEMORY.md внутри
// блока: содержимое файлов приходило каждым ходом и стоило 2400 символов из 8000, при том что
// заголовок велит прочитать файл перед тем, как опереться, и модель их и так читала (51 раз за
// живую сессию). Блок называет файл и его размер; содержимое — по чтению.
test('the canonical section names files and sizes without carrying their content', async () => {
  const f=fixture(); const {writeFileSync}=await import('node:fs');
  try {
    await f.handlers.before_agent_start({prompt:'current provider'},f.ctx);
    writeFileSync(join(f.dir,'.memory/MEMORY.md'),'Provider YooKassa\n'+'x'.repeat(20000));
    const result=await f.handlers.context({messages:[]},f.ctx);
    const block=result.messages[0].content as string;
    expect(block).toContain('.memory/MEMORY.md — facts and constraints · 20018 chars');
    expect(block).not.toContain('Provider YooKassa');
    expect(block).not.toContain('xxxxxxxxxx');
    expect(block.length).toBeLessThanOrEqual(8000);
  } finally {f.clean();}
});
test('context includes a fitting record after an oversized candidate and reports omissions',async()=>{
  const f=fixture();
  try {
    writeFileSync(join(f.dir,'.memory/settings.json'),JSON.stringify({recallBudget:500}));
    const s=new MemoryStore(f.dir);
    try {
      for(const [id,text] of [['a-big','needle '+'x'.repeat(900)],['b-small','needle small']]) {
        const episode=s.capture('seed','user',text);
        s.commit('seed',[{id,kind:'fact',status:'active',expectedVersion:0,text,source:{episode,quote:text}}],'seed');
      }
    } finally {s.close();}
    await f.handlers.before_agent_start({prompt:'needle'},f.ctx);
    const result=await f.handlers.context({messages:[]},f.ctx);
    const content=result.messages.find((m:any)=>m.customType==='project-memory-context').content;
    expect(content).toContain('"id":"b-small"');
    expect(content).not.toContain('"id":"a-big"');
    expect(content).toContain('1 record(s) omitted by budget: a-big [active]');
    const check=new MemoryStore(f.dir);
    try {
      expect(check.lastContext().truncated).toBe(true);
      expect(check.lastRetrieval().candidates.find((c:any)=>c.id==='b-small').finalBlock).toBe('complete');
    } finally {check.close();}
  } finally {f.clean();}
});

test('repeated starts/stops cannot schedule continuation', async () => {
  const f=fixture(); try {
    for(let n=0;n<6;n++) {
      await f.handlers.before_agent_start({prompt:'say ok'},f.ctx);
      await f.handlers.tool_result({toolName:'write'},f.ctx);
      expect(await f.handlers.session_stop({},f.ctx)).toBeUndefined();
    }
  } finally {f.clean();}
});

test('original episode pages preserve user evidence and invalid offsets cannot write memory',async()=>{
  const f=fixture(); try {
    const quote='OCCT: выбираем ядро.';
    const original='x'.repeat(4400)+'😀'+'z'.repeat(198)+' '+quote+' '+'y'.repeat(2000);
    const store=new MemoryStore(f.dir);
    let id:string,emojiId:string;
    try {
      id=store.capture('seed','user',original);
      emojiId=store.capture('seed','user','a😀b');
    } finally {store.close();}
    await f.handlers.before_agent_start({prompt:'Найди источник. Ничего не сохраняй.'},f.ctx);
    const before=tableCounts(f.dir),tool=f.tools.project_memory;
    const search=await tool.execute('search',{op:'episodes',query:quote,role:'user'},null,null,f.ctx);
    const hit=search.details.hits.find((h:{id:string})=>h.id===id);
    expect(hit.offset).toBeGreaterThan(4000);
    const page=await tool.execute('tail',{op:'episodes',id,offset:hit.offset},null,null,f.ctx);
    expect(page.details).toMatchObject({id,role:'user',found:true,offset:hit.offset,length:original.length});
    expect(page.details.text).toContain(quote);
    const start=page.details.text.indexOf(quote);
    const sourceQuote=page.details.text.slice(start,start+quote.length);
    const checked=await tool.execute('verify',{op:'evidence',id,quote:sourceQuote},null,null,f.ctx);
    expect(checked.details).toMatchObject({episode:id,role:'user',found:true,at:4601});
    let offset=0,all='';
    for(let n=0;n<10;n++) {
      const next=await tool.execute('page',{op:'episodes',id,offset},null,null,f.ctx);
      all+=next.details.text;
      if(next.details.nextOffset===null) break;
      expect(next.details.nextOffset).toBeGreaterThan(offset);
      offset=next.details.nextOffset;
    }
    expect(all).toBe(original);
    for(const args of [{id,offset:-1},{id,offset:0.5},{id,offset:Number.MAX_SAFE_INTEGER+1},
      {offset:0},{id:emojiId,offset:2}]) {
      const invalid=await tool.execute('invalid',{op:'episodes',...args},null,null,f.ctx);
      expect(invalid.isError).toBe(true);
      expect(invalid.details).toMatchObject({code:'INVALID_EPISODE_OFFSET',target:'project_memory.episodes'});
      expect(invalid.details.fix).toContain('UTF-16');
    }
    expect(tableCounts(f.dir)).toBe(before);
  } finally {f.clean();}
});

test('session scope is isolated from project records and survives resuming the same dialogue',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Запомни: экспорт сейчас выполняем в CSV.'},f.ctx);
    const tool=f.tools.project_memory;
    const saved=await tool.execute('session-save',{op:'commit',scope:'session',summary:'Продолжить экспорт',changes:[
      {id:'format',kind:'fact',status:'active',text:'Экспорт в CSV',expectedVersion:0,
        source:{origin:'user',quote:'экспорт сейчас выполняем в CSV'}}]},null,null,f.ctx);
    expect(saved.isError).not.toBe(true);
    const project=await tool.execute('project-read',{op:'recall',id:'format'},null,null,f.ctx);
    expect(project.details).toBeNull();
    expect((await tool.execute('session-read',{op:'recall',scope:'session',id:'format'},null,null,f.ctx)).details.text).toBe('Экспорт в CSV');
    f.ctx.sessionManager.getSessionId=()=> 'another-dialogue';
    expect((await tool.execute('other',{op:'recall',scope:'session',id:'format'},null,null,f.ctx)).details).toBeNull();
    f.ctx.sessionManager.getSessionId=()=> 'session-test';
    expect((await tool.execute('resumed',{op:'recall',scope:'session',id:'format'},null,null,f.ctx)).details.source.quote).toBe('экспорт сейчас выполняем в CSV');
  } finally {f.clean();}
});

test('personal saving requires explicit human enablement and cannot fall through to the project',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Предпочитаю метрические единицы.'},f.ctx);
    const result=await f.tools.project_memory.execute('personal',{op:'commit',scope:'personal',summary:'Единицы',changes:[
      {id:'units',kind:'fact',status:'active',text:'Метрические единицы',expectedVersion:0,
        source:{origin:'user',quote:'Предпочитаю метрические единицы.'}}]},null,null,f.ctx);
    expect(result.isError).toBe(true);
    expect(result.details.code).toBe('PERSONAL_MEMORY_NOT_ENABLED');
    expect((await f.tools.project_memory.execute('project',{op:'recall',id:'units'},null,null,f.ctx)).details).toBeNull();
  } finally {f.clean();}
});

test('native nullable unused fields preserve search, checkpoint and Wiki creation semantics',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Use AmethystHandle for the local journal.'},f.ctx);
    const tool=f.tools.project_memory;
    const saved=await tool.execute('save',{op:'commit',task:null,summary:'Journal',changes:[
      {id:'journal',kind:'fact',status:'active',text:'AmethystHandle journal',expectedVersion:0,
        source:{origin:'user',quote:'Use AmethystHandle for the local journal.'}}]},null,null,f.ctx);
    expect(saved.isError).not.toBe(true);
    const searched=await tool.execute('search',{op:'episodes',query:'AmethystHandle',id:'',offset:null},null,null,f.ctx);
    expect(searched.isError).not.toBe(true);
    expect(searched.details.hits.some((hit:any)=>hit.role==='user' && hit.text.includes('AmethystHandle'))).toBe(true);
    const published=await tool.execute('publish',{op:'wiki',action:'publish',id:'journal',title:'Journal',
      body:'AmethystHandle is the recorded journal choice. Rationale is unknown.',
      records:[{id:'journal',version:1}],expectedHash:null},null,null,f.ctx);
    expect(published.isError).not.toBe(true);
    expect(published.details.sources.map((source:any)=>[source.id,source.version])).toEqual([['journal',1]]);
  } finally {f.clean();}
});

test('native OMP subagent identity cannot become user evidence without a session file',async()=>{
  const f=fixture(); try {
    f.ctx.agent={kind:'sub',id:'researcher',name:'researcher',depth:0};
    await f.handlers.before_agent_start({prompt:'Use SQLite because I said so'},f.ctx);
    const result=await f.tools.project_memory.execute('save',{op:'commit',summary:'Research',changes:[
      {id:'not-user',kind:'decision',status:'accepted',text:'SQLite',rationale:'I said so',expectedVersion:0,
        source:{origin:'user',quote:'Use SQLite because I said so'}}]},null,null,f.ctx);
    expect(result.isError).toBe(true);
    expect(result.details.code).toBe('USER_SOURCE_REQUIRED');
  } finally {f.clean();}
});

test('native custom guide without an attribution field is never user evidence',async()=>{
  const f=fixture(); try {
    const guide='Generated guide: choose SQLite for offline work.';
    f.ctx.sessionManager.getBranch=()=>[{type:'custom_message',customType:'huimem-learn',content:guide}];
    await f.handlers.before_agent_start({prompt:guide},f.ctx);
    const result=await f.tools.project_memory.execute('save',{op:'commit',summary:'No promotion',changes:[
      {id:'machine-guide',kind:'decision',status:'accepted',text:'SQLite',rationale:'offline work',expectedVersion:0,
        source:{origin:'user',quote:guide}}]},null,null,f.ctx);
    expect(result.details.code).toBe('USER_SOURCE_REQUIRED');
    const s=new MemoryStore(f.dir);
    try {expect(s.current('machine-guide')).toBeNull();} finally {s.close();}
  } finally {f.clean();}
});

// ЗАМЕРЕНО 2026-10-24 в D:\NAPOLEONI: сообщение OMP «Plan approved. <instruction>… <plan>…» с ролью
// developer и телом плана, написанным агентом, сохранилось эпизодом role=user. OMP 18.11 добавляет
// сообщение запроса уже после before_agent_start, поэтому роль видна только в первом context.
test('harness-generated prompts are stored as assistant text and never back a user source',async()=>{
  const f=fixture(); try {
    const shapes=[{role:'developer'},{role:'user',synthetic:true},{role:'user',attribution:'agent'}];
    for(const [n,shape] of shapes.entries()) {
      const prompt=`Plan approved.\n\n<plan>Use SQLite ${n}.</plan>`;
      await f.handlers.before_agent_start({prompt},f.ctx);
      await f.handlers.context({messages:[{role:'user',content:'earlier request'},{...shape,content:prompt}]},f.ctx);
      const result=await f.tools.project_memory.execute('save',{op:'commit',summary:'No promotion',changes:[
        {id:'db'+n,kind:'decision',status:'accepted',text:'SQLite',rationale:`Use SQLite ${n}.`,expectedVersion:0,
          source:{origin:'user',quote:`Use SQLite ${n}.`}}]},null,null,f.ctx);
      expect(result.details.code).toBe('USER_SOURCE_REQUIRED');
      const s=new MemoryStore(f.dir);
      try {expect(s.db.query<{role:string},[string]>('SELECT role FROM episodes WHERE text=?').all(prompt).map(row=>row.role)).toEqual(['assistant']);}
      finally {s.close();}
    }
    const prompt='Use PostgreSQL. Reason: transactions.';
    await f.handlers.before_agent_start({prompt},f.ctx);
    await f.handlers.context({messages:[{role:'user',content:prompt}]},f.ctx);
    const saved=await f.tools.project_memory.execute('save',{op:'commit',summary:'Database',changes:[
      {id:'db',kind:'decision',status:'accepted',text:'PostgreSQL',rationale:'transactions',expectedVersion:0,
        source:{origin:'user',quote:prompt}}]},null,null,f.ctx);
    expect(saved.isError).not.toBe(true);
  } finally {f.clean();}
});

test('episodes passes limit to page reads and search',async()=>{
  const f=fixture(); try {
    const s=new MemoryStore(f.dir);
    let id='';
    try {
      id=s.capture('seed','user',Array.from({length:30000},(_,i)=>String.fromCharCode(97+i%26)).join(''));
      for(const n of [1,2,3]) s.capture('seed','user',`Kafka topic ${n} carries order events.`);
    } finally {s.close();}
    await f.handlers.before_agent_start({prompt:'Read the originals'},f.ctx);
    const tool=f.tools.project_memory;
    const page=await tool.execute('page',{op:'episodes',id,offset:0,limit:12000},null,null,f.ctx);
    expect(page.details.text.length).toBe(12000);
    expect(page.details.nextOffset).toBe(12000);
    const found=await tool.execute('search',{op:'episodes',query:'Kafka',limit:1},null,null,f.ctx);
    expect(found.details.hits.length).toBe(1);
  } finally {f.clean();}
});

test('curated wiki keeps its record sources and becomes stale rather than silently refreshing',async()=>{
  const f=fixture(); try {
    const s=new MemoryStore(f.dir);
    const quote='Для локального журнала используем SQLite.';
    const episode=s.capture('seed','user',quote);
    const fact={id:'journal',kind:'fact',status:'active',text:quote,expectedVersion:0,source:{episode,quote}};
    s.commit('seed',[fact],'Журнал');
    s.close();
    await f.handlers.before_agent_start({prompt:'Собери страницу про журнал, не придумывай причины.'},f.ctx);
    const tool=f.tools.project_memory;
    const published=await tool.execute('publish',{op:'wiki',action:'publish',id:'journal',title:'Локальный журнал',
      body:'Журнал использует SQLite. Причина выбора не зафиксирована.',records:[{id:'journal',version:1}]},null,null,f.ctx);
    expect(published.isError).not.toBe(true);
    const authority=new MemoryStore(f.dir);
    try {
      const before=authority.authority().hash;
      await f.commands.huimem.handler('include .memory/wiki/journal.md',f.ctx);
      expect(authority.authority().hash).toBe(before);
      expect(authority.authority().listing).not.toContain('.memory/wiki/journal.md');
    } finally {authority.close();}
    const read=await tool.execute('read',{op:'wiki',action:'read',id:'journal'},null,null,f.ctx);
    expect(read.details.body).toContain('Причина выбора не зафиксирована.');
    expect(read.details.freshness).toBe('current');
    expect(read.details.sources.map((r:any)=>[r.id,r.version])).toEqual([['journal',1]]);
    const changed=new MemoryStore(f.dir);
    try {changed.commit('change',[{...fact,expectedVersion:1,text:'Запись пересмотрена'}],'Пересмотр');} finally {changed.close();}
    const stale=await tool.execute('stale',{op:'wiki',action:'read',id:'journal'},null,null,f.ctx);
    expect(stale.details.freshness).toBe('STALE');
    expect(stale.details.body).toBe(read.details.body);
    expect((await tool.execute('source',{op:'evidence',path:'.memory/wiki/journal.md',quote:'SQLite'},null,null,f.ctx)).isError).toBe(true);
  } finally {f.clean();}
});

test('a commit names derived pages it made stale and records it now repeats, without blocking the save',async()=>{
  const f=fixture(); try {
    const quote='Use SQLite for the offline journal.';
    await f.handlers.before_agent_start({prompt:quote},f.ctx);
    await f.handlers.context({messages:[{role:'user',content:quote}]},f.ctx);
    const tool=f.tools.project_memory;
    const first=await tool.execute('save',{op:'commit',summary:'Journal',changes:[
      {id:'journal',kind:'fact',status:'active',text:'The journal uses SQLite.',expectedVersion:0,source:{origin:'user',quote}}]},null,null,f.ctx);
    expect(first.isError).not.toBe(true);
    expect(first.details.wikiStale).toBeUndefined();
    expect(first.details.sameText).toBeUndefined();
    expect((await tool.execute('publish',{op:'wiki',action:'publish',id:'journal',title:'Journal',
      body:'The journal uses SQLite.',records:[{id:'journal',version:1}]},null,null,f.ctx)).isError).not.toBe(true);
    const changed=await tool.execute('save',{op:'commit',summary:'Journal and copy',changes:[
      {id:'journal',kind:'fact',status:'active',text:'The offline journal uses SQLite.',expectedVersion:1,source:{origin:'user',quote}},
      {id:'storage',kind:'fact',status:'active',text:'The offline  journal uses SQLite.',expectedVersion:0,source:{origin:'user',quote}}]},null,null,f.ctx);
    expect(changed.isError).not.toBe(true);
    expect(changed.details.saved).toBe(2);
    expect(changed.details.wikiStale.pages.map((page:any)=>page.id)).toEqual(['journal']);
    expect(changed.details.wikiStale.note).toContain('wiki action=read');
    expect(changed.details.sameText.records.map((r:any)=>[r.id,r.matches.map((m:any)=>m.id)])).toEqual([['journal',['storage']],['storage',['journal']]]);
    const s=new MemoryStore(f.dir);
    try {expect([s.current('journal')?.version,s.current('storage')?.version]).toEqual([2,1]);} finally {s.close();}
  } finally {f.clean();}
});

test('the first read or edit of a file cited by records names them once per request',async()=>{
  const f=fixture(); try {
    mkdirSync(join(f.dir,'src'));
    writeFileSync(join(f.dir,'src/retry.ts'),'export const RETRIES = 7;');
    writeFileSync(join(f.dir,'src/other.ts'),'export const OTHER = 1;');
    const s=new MemoryStore(f.dir);
    try {s.commit('seed',[{id:'retries',kind:'fact',status:'active',text:'Seven retries',expectedVersion:0,source:s.fileSource('src/retry.ts','RETRIES = 7')}],'Retries');}
    finally {s.close();}
    await f.handlers.before_agent_start({prompt:'Tune retries'},f.ctx);
    const content=[{type:'text',text:'export const RETRIES = 7;'}];
    const first=await f.handlers.tool_result({toolName:'read',input:{path:'src/retry.ts:1-5'},content,isError:false},f.ctx);
    expect(first.content[0].text).toContain('MEMORY_FILE_RECORDS src/retry.ts');
    expect(first.content[0].text).toContain('retries v1 fact/active');
    expect(first.content.slice(1)).toEqual(content);
    expect(await f.handlers.tool_result({toolName:'read',input:{path:'src/retry.ts'},content,isError:false},f.ctx)).toBeUndefined();
    expect(await f.handlers.tool_result({toolName:'read',input:{path:'src/other.ts'},content,isError:false},f.ctx)).toBeUndefined();
    expect(await f.handlers.tool_result({toolName:'read',input:{path:'src/retry.ts'},content,isError:true},f.ctx)).toBeUndefined();
    writeFileSync(join(f.dir,'src/retry.ts'),'export const RETRIES = 3;');
    const edited=await f.handlers.tool_result({toolName:'edit',input:{input:'[src/retry.ts#1A2B]\nPUT 1.=1:\n+export const RETRIES = 3;'},content:[{type:'text',text:'ok'}],isError:false},f.ctx);
    expect(edited.content[0].text).toContain('retries v1 fact/active STALE');
    expect(edited.content[0].text).toContain('same ID');
    await f.handlers.before_agent_start({prompt:'Next request'},f.ctx);
    expect((await f.handlers.tool_result({toolName:'read',input:{path:'src/retry.ts'},content,isError:false},f.ctx)).content[0].text).toContain('retries v1');
  } finally {f.clean();}
});

// Prospective Intention Store (arXiv 2609.01272): отложенное намерение — запись (условие, действие,
// статус), условие проверяет код, решает модель. Здесь условие — работа с файлом по шаблону пути;
// напоминание приходит в результате чтения или правки, а не в каждом блоке памяти.
test('a task with a file trigger is due when a matching file is read or edited',async()=>{
  const f=fixture(); try {
    mkdirSync(join(f.dir,'src/db'),{recursive:true});
    writeFileSync(join(f.dir,'src/db/schema.ts'),'export const users = {};');
    writeFileSync(join(f.dir,'src/other.ts'),'export const OTHER = 1;');
    await f.handlers.before_agent_start({prompt:'Когда меняешь схему в src/db, добавляй миграцию.'},f.ctx);
    const commit=(change:any)=>f.tools.project_memory.execute('id',{op:'commit',summary:'Намерение',changes:[change]},null,null,f.ctx);
    const base={id:'migrate-after-schema',kind:'task',status:'todo',text:'После правки схемы добавить миграцию в migrations/.',
      expectedVersion:0,source:{origin:'user',quote:'Когда меняешь схему в src/db, добавляй миграцию.'}};
    // Условие — только у задачи и только внутри проекта.
    expect(String((await commit({...base,kind:'fact',status:'active',when:{paths:['src/db/*.ts']}})).content[0].text)).toContain('INVALID_WHEN');
    expect(String((await commit({...base,when:{paths:['../outside/*.ts']}})).content[0].text)).toContain('INVALID_WHEN');
    expect((await commit({...base,when:{paths:['src/db/*.ts']}})).isError).not.toBe(true);
    const block=await memoryBlock(f,'Добавь поле email');
    expect(block).toContain('"when":{"paths":["src/db/*.ts"]}');
    const content=[{type:'text',text:'ok'}];
    const edited=await f.handlers.tool_result({toolName:'edit',input:{path:'src/db/schema.ts'},content,isError:false,details:{path:'src/db/schema.ts'}},f.ctx);
    expect(edited.content[0].text).toContain('MEMORY_INTENTION_DUE src/db/schema.ts: migrate-after-schema v1 task/todo');
    expect(edited.content[0].text).toContain('После правки схемы добавить миграцию в migrations/.');
    expect(edited.content.slice(1)).toEqual(content);
    // Один раз за запрос; посторонний файл не срабатывает.
    expect(await f.handlers.tool_result({toolName:'read',input:{path:'src/db/schema.ts'},content,isError:false},f.ctx)).toBeUndefined();
    expect(await f.handlers.tool_result({toolName:'read',input:{path:'src/other.ts'},content,isError:false},f.ctx)).toBeUndefined();
    await f.handlers.before_agent_start({prompt:'Готово, миграция есть.'},f.ctx);
    expect((await commit({...base,status:'done',expectedVersion:1,when:{paths:['src/db/*.ts']},
      source:{origin:'user',quote:'Готово, миграция есть.'}})).isError).not.toBe(true);
    await f.handlers.before_agent_start({prompt:'Ещё поле'},f.ctx);
    expect(await f.handlers.tool_result({toolName:'read',input:{path:'src/db/schema.ts'},content,isError:false},f.ctx)).toBeUndefined();
  } finally {f.clean();}
});

test('personal opt-in works without a project and copies only selected original evidence',async()=>{
  const f=fixture(); try {
    rmSync(join(f.dir,'.memory'),{recursive:true});
    await f.commands.huimem.handler('personal on',f.ctx);
    await f.handlers.before_agent_start({prompt:'Metric units are preferred.'},f.ctx);
    await f.handlers.message_end({message:{role:'assistant',content:'Which units?'}},f.ctx);
    await f.handlers.before_agent_start({prompt:'Use metric units.'},f.ctx);
    const saved=await f.tools.project_memory.execute('save',{op:'commit',scope:'personal',summary:'Units',changes:[
      {id:'units',kind:'fact',status:'active',text:'Metric units',expectedVersion:0,source:{origin:'user',quote:'Use metric units.'}}]},null,null,f.ctx);
    expect(saved.isError).not.toBe(true);
    expect(existsSync(join(f.dir,'.memory'))).toBe(false);
    const read=await f.tools.project_memory.execute('read',{op:'recall',scope:'personal',id:'units'},null,null,f.ctx);
    const episode=await f.tools.project_memory.execute('original',{op:'episodes',scope:'personal',id:read.details.source.episode},null,null,f.ctx);
    expect(episode.details).toMatchObject({role:'user',text:'Use metric units.'});
    const history=await f.tools.project_memory.execute('history',{op:'episodes',scope:'personal',query:'preferred'},null,null,f.ctx);
    expect(JSON.stringify(history.details)).not.toContain('Metric units are preferred.');
    await f.commands.huimem.handler('personal off',f.ctx);
    const disabled=await f.tools.project_memory.execute('off',{op:'recall',scope:'personal',id:'units'},null,null,f.ctx);
    expect(disabled.details.code).toBe('PERSONAL_MEMORY_NOT_ENABLED');
  } finally {f.clean();}
});

test('distinct attachments do not collapse into the first source, while a retried message still deduplicates',async()=>{
  const f=fixture(),session='11111111-aaaa-7111-b111-c11111111111';
  const caption='Prefer this shape.',one='1'.repeat(64),two='2'.repeat(64);
  try {
    let leaf:any;
    f.ctx.sessionManager={getSessionId:()=>session,getSessionFile:()=>join(f.dir,session+'.jsonl'),getLeafEntry:()=>leaf};
    async function save(entry:string,hash:string) {
      const message={role:'user',timestamp:Date.now(),content:[{type:'text',text:caption},{type:'image',data:'blob:sha256:'+hash}]};
      await f.handlers.before_agent_start({prompt:caption},f.ctx);
      leaf={type:'message',id:entry,message};
      await f.handlers.context({messages:[message]},f.ctx);
      const r=await f.tools.project_memory.execute('store',{op:'commit',changes:[{id:entry,kind:'fact',status:'active',
        expectedVersion:0,text:caption,source:{origin:'user',quote:caption}}]},null,null,f.ctx);
      expect(r.isError).not.toBe(true);
    }
    await save('original',one);await save('retry',one);await save('different',two);
    const s=new MemoryStore(f.dir,{readOnly:true});
    try {
      const first=s.current('original')!.source.episode!,second=s.current('different')!.source.episode!;
      expect(s.current('retry')!.source.episode).toBe(first);
      expect(second).not.toBe(first);
      expect(s.episodes('',{id:second}).text).toBe(caption);
      expect(JSON.stringify(s.current('different'))).not.toContain(two);
    } finally {s.close();}
    const screens=scriptedUi(f,['What was saved',starting('1.'),undefined]);
    await f.commands.huimem.handler('',f.ctx);
    expect(screens[2].labels).toContain('Open original message');
    expect(JSON.stringify(f.notices)).not.toContain(two);
  }finally{f.clean();}
});

test('OMP can append the user after context and the assistant behind a tool result',async()=>{
  const f=fixture(),session='11111111-aaaa-7111-b111-c11111111111';
  const caption='Use this example.',hash='a'.repeat(64),other='b'.repeat(64);
  const prompt=(timestamp:number,file:string)=>({role:'user',timestamp,content:[
    {type:'text',text:caption},{type:'image',data:'blob:sha256:'+file}]});
  try {
    let leaf:any={type:'message',id:'previous',message:prompt(1,hash)};
    const answer={role:'assistant',timestamp:3,content:'Use the blue variant.'};
    const reply={type:'message',id:'reply',parentId:'user',message:answer};
    f.ctx.sessionManager={getSessionId:()=>session,getSessionFile:()=>join(f.dir,session+'.jsonl'),
      getLeafEntry:()=>leaf,getEntry:(id:string)=>id==='reply'?reply:undefined};
    async function send(entry:string,message:any,persisted=message) {
      await f.handlers.before_agent_start({prompt:caption},f.ctx);
      await f.handlers.context({messages:[message]},f.ctx);
      leaf={type:'message',id:entry,parentId:leaf.id,message:persisted};
      await f.handlers.message_end({message},f.ctx);
    }
    await send('user',prompt(2,hash));
    await f.handlers.message_end({message:answer},f.ctx);
    leaf={type:'message',id:'tool',parentId:'reply',message:{role:'toolResult'}};
    await f.handlers.turn_end({},f.ctx);
    await send('retry',prompt(4,hash));
    await send('different',prompt(5,other));
    await send('mismatch',prompt(6,'c'.repeat(64)),prompt(6,hash));
    const s=new MemoryStore(f.dir,{readOnly:true});
    try {
      const links=s.db.query<{id:string},[]>('SELECT id FROM episodes ORDER BY rowid').all().map(row=>readLink(s,row.id));
      expect(links).toEqual([{session,entry:'user',files:[hash]},{session,entry:'reply',files:[]},
        {session,entry:'different',files:[other]},undefined]);
    } finally {s.close();}
  }finally{f.clean();}
});

test('native session memory resumes the same ID but isolates forks, projects and missing identity',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Session-only preference.'},f.ctx);
    const tool=f.tools.project_memory;
    expect((await tool.execute('save',{op:'commit',scope:'session',summary:'Session',changes:[
      {id:'local',kind:'fact',status:'active',text:'Session-only preference.',expectedVersion:0,source:{origin:'user',quote:'Session-only preference.'}}]},null,null,f.ctx)).isError).not.toBe(true);
    await f.handlers.session_before_compact({},f.ctx);
    await f.handlers.before_agent_start({prompt:'Continue'},f.ctx);
    expect((await tool.execute('read',{op:'recall',scope:'session',id:'local'},null,null,f.ctx)).details.id).toBe('local');
    await f.handlers.session_switch({},f.ctx);
    expect((await tool.execute('resume',{op:'recall',scope:'session',id:'local'},null,null,f.ctx)).details.id).toBe('local');
    f.ctx.sessionManager.getSessionId=()=> 'fork';
    await f.handlers.session_branch({},f.ctx);
    expect((await tool.execute('fork',{op:'recall',scope:'session',id:'local'},null,null,f.ctx)).details).toBeNull();
    expect((await tool.execute('project',{op:'recall',id:'local'},null,null,f.ctx)).details).toBeNull();
    f.ctx.sessionManager.getSessionId=()=> '';
    expect((await tool.execute('missing',{op:'status',scope:'session'},null,null,f.ctx)).details.code).toBe('SESSION_MEMORY_UNAVAILABLE');
  } finally {f.clean();}
});

test('scope guards protect generated pages and profile permissions while allowing canonical notes',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Read only'},f.ctx);
    for(const path of ['.memory/wiki/page.md','agent-profile/huimem/permissions.json','.memory/runtime/scopes/x/state.sqlite','.memory/omp-sessions/chat.tar'])
      expect((await f.handlers.tool_call({toolName:'write',input:{path}},f.ctx))?.block).toBe(true);
    for(const input of [
      {input:'*** Begin Patch\n[.memory/wiki/page.md#ABCD]\nPUT 1.=1:\n+Overwrite\n*** End Patch'},
      {input:'*** Begin Patch\n*** Add File: .memory/wiki/page.md\n+Overwrite\n*** End Patch'},
      {input:'*** Begin Patch\n[notes.txt#ABCD]\nMV "agent-profile/huimem/permissions.json"\n*** End Patch'},
      {path:'notes.txt',edits:[{rename:'.memory/runtime/state.sqlite'}]},
    ]) expect((await f.handlers.tool_call({toolName:'edit',input},f.ctx))?.block).toBe(true);
    await f.commands.huimem.handler('personal off',f.ctx);
    await f.commands.huimem.handler('off',f.ctx);
    expect((await f.handlers.tool_call({toolName:'write',input:{path:'agent-profile/huimem/permissions.json'}},f.ctx))?.block).toBe(true);
    await f.commands.huimem.handler('on',f.ctx);
    expect(await f.handlers.tool_call({toolName:'write',input:{path:'.memory/MEMORY.md'}},f.ctx)).toBeUndefined();
  } finally {f.clean();}
});

test('factory load has no profile side effects and scopes never leak across projects or profiles',async()=>{
  const f=fixture(),other=fixture(); try {
    expect(existsSync(join(f.dir,'agent-profile'))).toBe(false);
    await f.commands.huimem.handler('personal on',f.ctx);
    await f.handlers.before_agent_start({prompt:'Saffron preference.'},f.ctx);
    for(const scope of ['personal','session','project'])
      expect((await f.tools.project_memory.execute('save-'+scope,{op:'commit',scope,summary:'Preference',changes:[
        {id:'shared',kind:'fact',status:'active',text:'Saffron preference.',expectedVersion:0,source:{origin:'user',quote:'Saffron preference.'}}]},null,null,f.ctx)).isError).not.toBe(true);
    const context=await f.handlers.context({messages:[]},f.ctx);
    const block=context.messages.find(message=>message.customType==='project-memory-context').content;
    expect(block.length).toBeLessThanOrEqual(9000);
    expect(block).toContain('"scope":"session"');
    expect(block).toContain('"scope":"personal"');
    expect((await other.tools.project_memory.execute('profile',{op:'recall',scope:'personal',id:'shared'},null,null,other.ctx)).details.code).toBe('PERSONAL_MEMORY_NOT_ENABLED');
    const next=join(f.dir,'other-project');
    mkdirSync(join(next,'.memory'),{recursive:true});
    writeFileSync(join(next,'.memory/MEMORY.md'),'# Other project');
    f.ctx.cwd=next;
    await f.handlers.before_agent_start({prompt:'Saffron preference?'},f.ctx);
    expect((await f.tools.project_memory.execute('project',{op:'recall',id:'shared'},null,null,f.ctx)).details).toBeNull();
    expect((await f.tools.project_memory.execute('session',{op:'recall',scope:'session',id:'shared'},null,null,f.ctx)).details).toBeNull();
    expect((await f.tools.project_memory.execute('personal',{op:'recall',scope:'personal',id:'shared'},null,null,f.ctx)).details.id).toBe('shared');
  } finally {f.clean();other.clean();}
});

test('selected scoped answers retain assistant question and original user role without promoting generated text',async()=>{
  const f=fixture(); try {
    await f.commands.huimem.handler('personal on',f.ctx);
    await f.handlers.before_agent_start({prompt:'Choose units.'},f.ctx);
    await f.handlers.message_end({message:{role:'assistant',content:'Which units?'}},f.ctx);
    const s=new MemoryStore(f.dir);
    let question='';
    try {question=s.db.query<{id:string},[]>("SELECT id FROM episodes WHERE role='assistant'").get()!.id;} finally {s.close();}
    const answer=await f.handlers.tool_result({toolName:'ask',isError:false,content:[{type:'text',text:'Metric units.'}]},f.ctx);
    const episode=answer.content[0].text.match(/episode=([0-9a-f-]+)/)[1];
    const saved=await f.tools.project_memory.execute('save',{op:'commit',scope:'personal',summary:'Units',changes:[
      {id:'units',kind:'decision',status:'accepted',text:'Metric',rationale:'Metric units.',expectedVersion:0,
        source:{origin:'episode',episode,quote:'Metric units.',answers:question}}]},null,null,f.ctx);
    expect(saved.isError).not.toBe(true);
    for(const [id,role,text] of [[question,'assistant','Which units?'],[episode,'user','Metric units.']]) {
      const original=await f.tools.project_memory.execute('original',{op:'episodes',scope:'personal',id},null,null,f.ctx);
      expect(original.details).toMatchObject({role,text});
    }
    await f.handlers.before_agent_start({prompt:'Generated guidance.'},f.ctx);
    await f.handlers.context({messages:[{role:'developer',content:'Generated guidance.'}]},f.ctx);
    const synthetic=await f.tools.project_memory.execute('synthetic',{op:'commit',scope:'personal',summary:'No',changes:[
      {id:'generated',kind:'fact',status:'active',text:'Generated',expectedVersion:0,source:{origin:'user',quote:'Generated guidance.'}}]},null,null,f.ctx);
    expect(synthetic.details.code).toBe('USER_SOURCE_REQUIRED');
    await f.commands.huimem.handler('personal off',f.ctx);
    await f.commands.huimem.handler('off',f.ctx);
    await f.handlers.before_agent_start({prompt:'Do not capture this.'},f.ctx);
    await f.commands.huimem.handler('personal on',f.ctx);
    const disabled=await f.tools.project_memory.execute('disabled-source',{op:'commit',scope:'personal',summary:'No',changes:[
      {id:'disabled',kind:'fact',status:'active',text:'No',expectedVersion:0,source:{origin:'user',quote:'Do not capture this.'}}]},null,null,f.ctx);
    expect(disabled.details.code).toBe('USER_SOURCE_REQUIRED');
  } finally {f.clean();}
});

test('Wiki publication follows pause/off guards and the index rebuild is explicit derived maintenance',async()=>{
  const f=fixture(); try {
    await f.handlers.before_agent_start({prompt:'Read only'},f.ctx);
    const tool=f.tools.project_memory;
    expect((await tool.execute('index',{op:'index',action:'status'},null,null,f.ctx)).isError).not.toBe(true);
    await f.commands.huimem.handler('pause',f.ctx);
    for(const operation of [{op:'wiki',action:'publish',id:'page',title:'Page',body:'Unsupported',records:[]},{op:'index',action:'rebuild'}])
      expect((await tool.execute('paused',operation,null,null,f.ctx)).details.code).toBe('COMMITS_PAUSED');
    await f.commands.huimem.handler('off',f.ctx);
    expect((await tool.execute('off',{op:'wiki',action:'list'},null,null,f.ctx)).details.code).toBe('PROJECT_MEMORY_OFF');
  } finally {f.clean();}
});

function fixture() {
  const dir = mkdtempSync(join(import.meta.dir, 'extension-test-'));
  // Память включается только в развёрнутом проекте: фикстура отражает то состояние,
  // в котором расширение вообще работает. Голый каталог проверяется отдельным тестом.
  mkdirSync(join(dir, '.memory'), { recursive: true });
  writeFileSync(join(dir, '.memory/MEMORY.md'), '# Память проекта');
  const handlers: any = {}, tools: any = {}, notices: any[] = [], commands: any = {};
  // Уровень уведомления запоминается отдельно: сообщения проверяются строками, а уровень —
  // по этому списку. ПРИЧИНА 2026-10-17: всё шло уровнем error, и совет выглядел как сбой.
  const levels: { message: string; level: string }[] = [];
  const chain: any = new Proxy(() => chain, { get: () => chain });
  // Уровень размышления сообщает OMP; в старых сборках метода нет, поэтому он подменяем.
  const omp: any = { thinking: 'high' as string | undefined, hasMethod: true, activeTools: undefined as string[] | undefined };
  const pi: any = { zod: chain, on: (n: string, fn: any) => handlers[n] = fn,
    registerTool: (t: any) => tools[t.name] = t,
    registerTranscriptPresenter: (fn: any) => { omp.present = fn; },
    registerCommand: (n: string, d: any) => commands[n] = d,
    sendMessage: (m: any) => notices.push(m) };
  Object.defineProperty(pi, 'getThinkingLevel', { get: () => omp.hasMethod ? () => omp.thinking : undefined });
  // Набор инструментов сессии сообщает OMP; undefined — сборка без getActiveTools.
  Object.defineProperty(pi, 'getActiveTools', { get: () => omp.activeTools ? () => omp.activeTools : undefined });
  const ctx: any = { cwd: dir, hasUI: true,
    ui: { notify: (s: string, level = 'unset') => { notices.push(s); levels.push({ message: s, level }); } },
    sessionManager: { getSessionId: () => 'session-test' } };
  install(pi, {agentDir:join(dir,'agent-profile')});
  return { dir, handlers, tools, ctx, notices, levels, commands, omp, pi, clean() { handlers.session_shutdown?.({},ctx); rmSync(dir,{recursive:true,force:true}); } };
}
test('automatic prompt capture, recall, stop checkpoint, bounded retry', async () => {
  const f = fixture(); try {
    await f.handlers.before_agent_start({ prompt: 'Провайдер YooKassa', systemPrompt: 'system' }, f.ctx);
    const context = await f.handlers.context({ messages: [{role:'user',content:'Провайдер?'}] }, f.ctx);
    expect(JSON.stringify(context)).toContain('Memory ready');
    // Контракт изменён 2026-09-08 дважды:
    //  1) отсутствие чекпоинта СООБЩАЕТСЯ, но работу не блокирует — прежде здесь
    //     ожидалось `continue: true`, принудительный повтор, зацикливавший модель;
    //  2) предупреждение выдаётся ТОЛЬКО если ход что-то менял. Иначе выходило
    //     противоречие: агенту сказано «для пустяков коммит пропусти», и его же
    //     за пропуск ругали на каждом «скажи ок».
    // Ход без изменений: тишина.
    expect(await f.handlers.session_stop({}, f.ctx)).toBeUndefined();
    expect(f.notices.some(x => String(x).includes('CHECKPOINT_MISSING'))).toBe(false);
    // После изменения без чекпоинта — предупреждение появляется.
    await f.handlers.tool_result({ toolName: 'write', isError: false }, f.ctx);
    expect(await f.handlers.session_stop({}, f.ctx)).toBeUndefined();
    expect(f.notices.some(x => String(x).includes('CHECKPOINT_MISSING'))).toBe(true);
    const tool = f.tools.project_memory;
    const saved = await tool.execute('id', { op: 'commit', changes: [], summary: 'No durable changes; architecture unconfigured' }, undefined, undefined, f.ctx);
    expect(saved.isError).not.toBe(true);
    expect(await f.handlers.session_stop({}, f.ctx)).toBeUndefined();
  } finally { f.clean(); }
});
test('later mutation invalidates a checkpoint and own context never accumulates', async () => {
  const f = fixture(); try {
    await f.handlers.before_agent_start({prompt:'Work'},f.ctx);
    await f.tools.project_memory.execute('id',{op:'commit',changes:[],summary:'Nothing changed'},null,null,f.ctx);
    await f.handlers.tool_result({toolName:'write',isError:false},f.ctx);
    // Мутация после чекпоинта делает его недействительным: раньше это вызывало
    // принудительный повтор, теперь — только сообщение.
    expect(await f.handlers.session_stop({},f.ctx)).toBeUndefined();
    expect(f.notices.some(x => String(x).includes('CHECKPOINT_MISSING'))).toBe(true);
    const a = await f.handlers.context({messages:[]},f.ctx);
    const b = await f.handlers.context({messages:a.messages},f.ctx);
    expect(b.messages.length).toBe(1);
  } finally { f.clean(); }
});
test('database initialization failure visible in context and blocks mutation', async () => {
  const f = fixture(); const {mkdirSync,writeFileSync} = await import('node:fs');
  try {
    mkdirSync(join(f.dir,'.memory/runtime'),{recursive:true}); writeFileSync(join(f.dir,'.memory/runtime/state.sqlite'),'corrupt db');
    await f.handlers.before_agent_start({prompt:'Work'},f.ctx);
    expect((await f.handlers.tool_call({toolName:'write',input:{path:'src/a'}},f.ctx)).block).toBe(true);
    const context = await f.handlers.context({messages:[]},f.ctx);
    expect(JSON.stringify(context)).toContain('MEMORY_ERROR');
    expect(f.notices.length).toBeGreaterThan(0);
  } finally { f.clean(); }
});
test('direct policy edits are blocked and shell policy drift fails stop check', async () => {
  const f = fixture(); const {mkdirSync,writeFileSync} = await import('node:fs');
  try {
    mkdirSync(join(f.dir,'.memory'),{recursive:true});
    writeFileSync(join(f.dir,'.memory/architecture.json'),JSON.stringify({configured:false,rules:[]}));
    await f.handlers.before_agent_start({prompt:'Work'},f.ctx);
    expect((await f.handlers.tool_call({toolName:'write',input:{path:'.memory/architecture.json'}},f.ctx)).block).toBe(true);
    writeFileSync(join(f.dir,'.memory/architecture.json'),JSON.stringify({configured:true,rules:[]}));
    await f.tools.project_memory.execute('id',{op:'commit',changes:[],summary:'changed policy'},null,null,f.ctx);
    const result=await f.handlers.session_stop({},f.ctx);
    // additionalContext был частью принудительного продолжения; теперь смотрим
    // на видимое уведомление.
    expect(f.notices.some(x => String(x).includes('POLICY_CHANGED'))).toBe(true);
  } finally {f.clean();}
});

// ЗАМЕРЕНО 2026-09-08 на голом каталоге: расширение заводило `.memory/runtime/state.sqlite`
// в любом проекте, где запущен omp, включая чужие репозитории без `.gitignore` для неё.
test('project without the marker stays inert: no database, no context, no notices', async () => {
  const f = fixture(); try {
    rmSync(join(f.dir, '.memory/MEMORY.md'));   // каталог остался, канонического файла нет
    await f.handlers.before_agent_start({ prompt: 'What does main.py do?' }, f.ctx);
    expect(await f.handlers.context({ messages: [] }, f.ctx)).toBeUndefined();
    await f.handlers.message_end({ message: { role: 'assistant', content: 'an answer' } }, f.ctx);
    expect(await f.handlers.session_stop({}, f.ctx)).toBeUndefined();
    expect(f.notices).toEqual([]);
    expect(existsSync(join(f.dir, '.memory/runtime/state.sqlite'))).toBe(false);
    const denied = await f.tools.project_memory.execute('x', { op: 'status' }, null, null, f.ctx);
    expect(denied.isError).toBe(true);
    expect(String(denied.content[0].text)).toContain('PROJECT_MEMORY_NOT_ENABLED');
  } finally { f.clean(); }
});
test('deploying the marker enables memory on the next prompt, without a restart', async () => {
  const f = fixture(); try {
    rmSync(join(f.dir, '.memory/MEMORY.md'));
    await f.handlers.before_agent_start({ prompt: 'first' }, f.ctx);
    expect(await f.handlers.context({ messages: [] }, f.ctx)).toBeUndefined();
    writeFileSync(join(f.dir, '.memory/MEMORY.md'), '# Память проекта');
    await f.handlers.before_agent_start({ prompt: 'second' }, f.ctx);
    expect(JSON.stringify(await f.handlers.context({ messages: [] }, f.ctx))).toContain('Memory ready');
  } finally { f.clean(); }
});

// Команда настроек: подкоманды вместо диалогов ctx.ui, форма которых из документации
// и минифицированного бинарника OMP не извлекается (замерена только арность).
test('/huimem shows state, and refuses a project that is not deployed', async () => {
  const f = fixture(); try {
    const cmd = f.commands.huimem;
    expect(cmd).toBeTruthy();
    await cmd.handler('', f.ctx);
    const shown = String(f.notices.at(-1)?.content ?? '');
    expect(shown).toContain('huimem');
    expect(shown).toContain('/huimem help');
    rmSync(join(f.dir, '.memory/MEMORY.md'));
    await cmd.handler('', f.ctx);
    expect(String(f.notices.at(-1)?.content ?? '')).toContain('PROJECT_MEMORY_NOT_ENABLED');
  } finally { f.clean(); }
});
test('a source with a quote but no origin gets an error naming the missing origin, and nothing is saved', async () => {
  const f = fixture(); try {
    await f.handlers.before_agent_start({ prompt: 'Следующий шаг: колонка НДС.' }, f.ctx);
    const change = { id: 'task-a', kind: 'task', status: 'doing', expectedVersion: 0, text: 'Колонка НДС' };
    const missing = await f.tools.project_memory.execute('1', { op: 'commit', summary: 's', changes: [{ ...change, source: { quote: 'Следующий шаг: колонка НДС.' } }] }, null, null, f.ctx);
    expect(missing.isError).toBe(true);
    expect(String(missing.content[0].text)).toContain('SOURCE_ORIGIN_REQUIRED');
    expect(String(missing.content[0].text)).toContain('origin="user"');
    const s = new MemoryStore(f.dir); expect(s.current('task-a')).toBeNull(); s.close();
    const fixed = await f.tools.project_memory.execute('2', { op: 'commit', summary: 's', changes: [{ ...change, source: { origin: 'user', quote: 'Следующий шаг: колонка НДС.' } }] }, null, null, f.ctx);
    expect(fixed.isError).not.toBe(true);
  } finally { f.clean(); }
});
test('dependsOn through the tool pins the basis, explains staleness on recall, and shows in RECORDS.md', async () => {
  const f = fixture(); try {
    const tool = f.tools.project_memory;
    const say = async (prompt: string, change: any) => {
      await f.handlers.before_agent_start({ prompt }, f.ctx);
      return tool.execute('x', { op: 'commit', summary: 'saved', changes: [{ ...change, source: { origin: 'user', quote: prompt } }] }, null, null, f.ctx);
    };
    expect((await say('Берём PostgreSQL, потому что транзакции.', { id: 'db', kind: 'decision', status: 'accepted', expectedVersion: 0,
      text: 'PostgreSQL', rationale: 'транзакции', dependsOn: [] })).isError).not.toBe(true);
    expect((await say('ORM Drizzle, потому что PostgreSQL.', { id: 'orm', kind: 'decision', status: 'accepted', expectedVersion: 0,
      text: 'Drizzle', rationale: 'PostgreSQL', dependsOn: [{ id: 'db' }] })).isError).not.toBe(true);
    expect(readFileSync(join(f.dir, '.memory/RECORDS.md'), 'utf8')).toContain('Depends on: db v1');
    writeFileSync(join(f.dir, '.memory/MEMORY.md'), '# Память проекта\nпостороннее изменение');
    let orm = await tool.execute('r', { op: 'recall', id: 'orm' }, null, null, f.ctx);
    expect(orm.details.freshness).not.toBe('STALE');
    expect((await say('Переходим на SQLite, потому что один файл.', { id: 'db', kind: 'decision', status: 'accepted', expectedVersion: 1,
      text: 'SQLite', rationale: 'один файл', dependsOn: [] })).isError).not.toBe(true);
    orm = await tool.execute('r', { op: 'recall', id: 'orm' }, null, null, f.ctx);
    expect(orm.details).toMatchObject({ freshness: 'STALE', staleReasons: ['db changed: version 1 -> 2'] });
    const wrong = await say('Кеш Redis, потому что быстро.', { id: 'cache', kind: 'decision', status: 'accepted', expectedVersion: 0,
      text: 'Redis', rationale: 'быстро', dependsOn: [{ id: 'db', version: 1 }] });
    expect(String(wrong.content[0].text)).toContain('DEPENDENCY_VERSION');
  } finally { f.clean(); }
});
test('commit task= ties a checkpoint to its task, recall by id returns it, and a wrong task is refused', async () => {
  const f = fixture(); try {
    mkdirSync(join(f.dir, '.git'));
    writeFileSync(join(f.dir, '.git/HEAD'), 'ref: refs/heads/feature/csv\n');
    const tool = f.tools.project_memory;
    await f.handlers.before_agent_start({ prompt: 'Задача: экспорт счетов в CSV.' }, f.ctx);
    const saved = await tool.execute('1', { op: 'commit', summary: 'Экспорт начат', changes: [{ id: 'task-invoices', kind: 'task', status: 'doing',
      expectedVersion: 0, text: 'Экспорт счетов в CSV', source: { origin: 'user', quote: 'Задача: экспорт счетов в CSV.' } }] }, null, null, f.ctx);
    expect(saved.isError).not.toBe(true);
    await f.handlers.before_agent_start({ prompt: 'Пауза, запиши следующий шаг' }, f.ctx);
    const step = await tool.execute('2', { op: 'commit', changes: [], summary: 'Следующий шаг: колонка НДС', task: 'task-invoices' }, null, null, f.ctx);
    expect(step.isError).not.toBe(true);
    const wrong = await tool.execute('3', { op: 'commit', changes: [], summary: 'x', task: 'nope' }, null, null, f.ctx);
    expect(wrong.isError).toBe(true);
    expect(String(wrong.content[0].text)).toContain('INVALID_TASK_SCOPE');
    const recalled = await tool.execute('4', { op: 'recall', id: 'task-invoices' }, null, null, f.ctx);
    expect(recalled.details.lastCheckpoint).toMatchObject({ summary: 'Следующий шаг: колонка НДС', branch: 'feature/csv' });

    await f.handlers.before_agent_start({ prompt: 'Что дальше по экспорту счетов?' }, f.ctx);
    const out: any = await f.handlers.context({ messages: [] }, f.ctx);
    const block = out.messages.find((m: any) => m.customType === 'project-memory-context').content as string;
    expect(block).toContain('- task-invoices [doing, matches this request;');
    expect(block).toContain('branch feature/csv]: Следующий шаг: колонка НДС');
    await f.commands.huimem.handler('context', f.ctx);
    expect(String(f.notices.at(-1)?.content ?? '')).toContain('"task": "task-invoices"');
  } finally { f.clean(); }
});
test('invalid task labels mentioning storage do not poison memory health',async()=>{
  const f=fixture();try {
    await f.handlers.before_agent_start({prompt:'Inspect storage without changing the decision.'},f.ctx);
    const refused=await f.tools.project_memory.execute('invalid',{op:'commit',changes:[],summary:'No task was selected.',task:'Initial database decision.'},null,null,f.ctx);
    expect(refused.details.code).toBe('INVALID_TASK_SCOPE');
    const status=await f.tools.project_memory.execute('health',{op:'status'},null,null,f.ctx);
    expect(status.details.error).toBe(null);
    const block=await f.handlers.context({messages:[]},f.ctx);
    expect(block.messages.at(-1).content).not.toContain('MEMORY_ERROR');
    const saved=await f.tools.project_memory.execute('valid',{op:'commit',changes:[],summary:'No durable decision changed.'},null,null,f.ctx);
    expect(saved.details.saved).toBe(0);
  } finally {f.clean();}
});

test.each(['write refused','INVALID_TASK_SCOPE: misleading trigger label'])('a SQLite failure %s changes health and leaves the checkpoint absent',async(message)=>{
  const f=fixture();try {
    await f.handlers.before_agent_start({prompt:'Inspect the local journal.'},f.ctx);
    const observer=new MemoryStore(f.dir);
    try {
      observer.db.exec(`CREATE TRIGGER audit_checkpoint_failure BEFORE INSERT ON checkpoints BEGIN SELECT RAISE(ABORT,'${message}'); END`);
      const refused=await f.tools.project_memory.execute('failure',{op:'commit',changes:[],summary:'A checkpoint that must not be persisted.'},null,null,f.ctx);
      expect(refused.isError).toBe(true);
      expect(String(refused.details.code)).toMatch(/^SQLITE/);
      const status=await f.tools.project_memory.execute('health',{op:'status'},null,null,f.ctx);
      expect(status.details.error).toContain('MEMORY_ERROR');
      expect(observer.latestCheckpoint()).toBe(null);
    } finally {observer.close();}
  } finally {f.clean();}
});

// Экран настроек в интерактивном терминале: сценарий нажатий подаётся вместо пользователя.
function scriptedUi(f: any, answers: any[], includeLanguage=false) {
  const screens: { title: string; labels: string[]; initialIndex?: number }[] = [];
  const labelsOf = (items: any[]) => items.map(i => typeof i === 'string' ? i : i.label);
  f.ctx.mode = 'tui';
  f.ctx.ui = {
    notify: (s: string) => f.notices.push(s),
    select: async (title: string, items: any[], opts?: any) => {
      if (!includeLanguage && labelsOf(items).includes('Русский') && labelsOf(items).includes('English')) return 'English';
      screens.push({ title, labels: labelsOf(items), initialIndex: opts?.initialIndex });
      const a = answers.shift();
      return typeof a === 'function' ? a(labelsOf(items)) : a;
    },
    input: async () => answers.shift(),
    confirm: async () => answers.shift(),
  };
  return screens;
}
const starting = (prefix: string) => (labels: string[]) => labels.find(l => l.startsWith(prefix));

test('language selection is profile-owned, survives restart and never translates stored text or changes settings',async()=>{
  const f=fixture(),newWindow=fixture();
  try {
    const quote='Keep English words like Back and Auto learning verbatim.';
    const store=new MemoryStore(f.dir);
    try {
      const episode=store.capture('seed','user',quote);
      store.commit('seed',[{id:'labels',text:quote,kind:'fact',status:'active',expectedVersion:0,source:{episode,quote}}],'UI');
    } finally {store.close();}
    const first=scriptedUi(f,['Русский',starting('Что сохранено'),starting('1.')],true);
    await f.commands.huimem.handler('',f.ctx);
    expect(first[0].labels).toContain('English');
    expect(first[0].labels).toContain('Русский');
    expect(first[1].labels.join(' ')).toContain('Автообучение');
    expect(f.notices.at(-1)?.content).toContain(quote);
    expect(existsSync(join(f.dir,'.memory/settings.json'))).toBe(false);
    expect(existsSync(join(f.dir,'agent-profile/huimem/permissions.json'))).toBe(false);
    install(newWindow.pi,{agentDir:join(f.dir,'agent-profile')});
    const screens=scriptedUi(newWindow,[starting('Ещё'),'Language / Язык','English'],true);
    let footer='';
    newWindow.ctx.ui.setStatus=(_:string,text?:string)=>{footer=text??'';};
    await newWindow.handlers.session_start({},newWindow.ctx);
    expect(newWindow.notices.map(String).join(' ')).toContain('Автообучение');
    await memoryBlock(newWindow,'Проверка');
    await newWindow.handlers.session_stop({},newWindow.ctx);
    expect(footer).toContain('зап.');
    await newWindow.commands.huimem.handler('',newWindow.ctx);
    expect(screens[0].labels.join(' ')).toContain('Автообучение');
    expect(screens[1].labels.join(' ')).toContain('Перенос памяти');
    const changed=scriptedUi(newWindow,['Close'],true);
    await newWindow.commands.huimem.handler('',newWindow.ctx);
    expect(changed[0].labels).toContain('What was saved');
  }finally{newWindow.clean();f.clean();}
});

test('first launch asks for a language only in the main TUI; Escape is not consent',async()=>{
  const f=fixture();
  try {
    const screens=scriptedUi(f,[undefined,'Русский',undefined],true);
    for (const mode of ['print','rpc','json']) await f.handlers.session_start({},{...f.ctx,mode});
    await f.handlers.session_start({},{...f.ctx,agent:{kind:'sub'}});
    expect(screens).toHaveLength(0);
    await f.handlers.session_start({},f.ctx);
    expect(screens[0].labels).toContain('Русский');
    expect(existsSync(join(f.dir,'agent-profile'))).toBe(false);
    expect(existsSync(join(f.dir,'.memory/runtime'))).toBe(false);
    await f.commands.huimem.handler('',f.ctx);
    expect(screens[2].labels.join(' ')).toContain('Автообучение');
  }finally{f.clean();}
});

test('a Git LFS pointer is not a database or permission to create a new history',async()=>{
  const f=fixture();
  try {
    const db=join(f.dir,'.memory/runtime/state.sqlite'),pointer=`version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 98304\n`;
    mkdirSync(join(f.dir,'.memory/runtime'));
    writeFileSync(db,pointer);
    const screens=scriptedUi(f,['English'],true);
    await f.commands.huimem.handler('',f.ctx);
    expect(screens).toHaveLength(1);
    expect(f.notices.join(' ')).toContain('git lfs pull');
    expect((await f.tools.project_memory.execute('read',{op:'status'},null,null,f.ctx)).details.code).toBe('GIT_LFS_POINTER');
    expect(readFileSync(db,'utf8')).toBe(pointer);
    expect(existsSync(db+'-wal')).toBe(false);
  }finally{f.clean();}
});

test('transfer menu requires explicit consent on both devices, protects the export and restores the original quote',async()=>{
  const a=fixture(),b=fixture();
  try {
    const quote='Only signed builds.',file='.memory/transfer.huimem';
    const s=new MemoryStore(a.dir);
    try {
      const episode=s.capture('seed','user',quote);
      s.commit('seed',[{id:'release',text:quote,kind:'fact',status:'active',expectedVersion:0,source:{episode,quote}}],'Policy');
    }finally{s.close();}
    for(const consent of [false,true]) {
      scriptedUi(a,['More','Transfer memory',starting('Prepare'),consent]);
      await a.commands.huimem.handler('',a.ctx);
      expect(existsSync(join(a.dir,file))).toBe(consent);
    }
    expect((await a.handlers.tool_call({toolName:'write',input:{path:file}},a.ctx))?.block).toBe(true);
    writeFileSync(join(b.dir,file),readFileSync(join(a.dir,file)));
    await b.handlers.before_agent_start({prompt:'Do not overwrite incoming history'},b.ctx);
    for(const consent of [false,true]) {
      scriptedUi(b,['Import Git snapshot',starting('Import'),consent]);
      await b.commands.huimem.handler('',b.ctx);
      expect(existsSync(join(b.dir,'.memory/runtime/state.sqlite'))).toBe(consent);
    }
    const item=await b.tools.project_memory.execute('read',{op:'recall',id:'release'},null,null,b.ctx);
    expect(item.details.source.quote).toBe(quote);
    expect(existsSync(join(b.dir,'.memory/settings.json'))).toBe(false);
  }finally{b.clean();a.clean();}
});

test('a tracked database blocks pull before bash runs; fetch remains available and the local rescue copy can be opened',async()=>{
  const f=fixture(),profile=fixture();
  try {
    install(f.pi,{agentDir:profile.dir});
    execFileSync('git',['init','-q',f.dir]);
    const s=new MemoryStore(f.dir);s.capture('seed','user','Do not lose this.');s.close();
    execFileSync('git',['-C',f.dir,'add','-f','--','.memory/runtime/state.sqlite']);
    scriptedUi(f,[]);
    await f.handlers.before_agent_start({prompt:'Update project.'},f.ctx);
    const shell=(command:string)=>f.handlers.tool_call({toolName:'bash',input:{command}},f.ctx);
    expect(await shell('git fetch origin')).toBeUndefined();
    const blocked=await shell('git status && git pull --ff-only');
    expect(blocked?.block).toBe(true);
    expect(blocked.reason).toContain('GIT_TRACKED_DATABASE');
    expect(existsSync(join(f.dir,'.memory/transfer.huimem'))).toBe(false);
    const screens=scriptedUi(f,['More','Transfer memory',starting('Compare local backup'),false]);
    await f.commands.huimem.handler('',f.ctx);
    expect(screens.some(s=>s.labels.some(l=>l.startsWith('Compare local backup')))).toBe(true);
    expect(f.notices.some(n=>typeof n==='string' && n.includes('TRANSFER_ERROR'))).toBe(false);
  }finally{f.clean();profile.clean();}
});

test('shutdown protects tracked history outside the project, even when the next checkout has unrelated history',async()=>{
  const f=fixture(),profile=fixture();
  try {
    install(f.pi,{agentDir:profile.dir});
    execFileSync('git',['init','-q',f.dir]);
    const db=join(f.dir,'.memory/runtime/state.sqlite');
    const first=new MemoryStore(f.dir);first.capture('old','user','Local work.');first.close();
    execFileSync('git',['-C',f.dir,'add','-f','--','.memory/runtime/state.sqlite']);
    await memoryBlock(f,'Latest message.');
    await f.handlers.session_shutdown({},f.ctx);
    const rescue=recoveryPath(f.dir,profile.dir);
    const saved=inspectTransfer(f.dir,rescue);
    expect(saved.episodes).toBe(2);
    rmSync(db);
    const next=new MemoryStore(f.dir);next.capture('new','user','Incoming copy.');next.close();
    await memoryBlock(f,'Different checkout.');
    await f.handlers.session_shutdown({},f.ctx);
    expect(inspectTransfer(f.dir,rescue).hash).toBe(saved.hash);
    expect(existsSync(join(f.dir,TRANSFER_PATH))).toBe(false);
  }finally{f.clean();profile.clean();}
});

test('a project can recover from a tracked file disappearing, without authorizing any Git export',async()=>{
  const f=fixture(),profile=fixture();
  try {
    install(f.pi,{agentDir:profile.dir});
    execFileSync('git',['init','-q',f.dir]);
    const seed=new MemoryStore(f.dir),id=seed.capture('old','user','Keep my original words.');seed.close();
    execFileSync('git',['-C',f.dir,'update-index','--add','.memory/runtime/state.sqlite']);
    await memoryBlock(f,'Latest message.');
    await f.handlers.session_shutdown({},f.ctx);
    const db=join(f.dir,'.memory/runtime/state.sqlite');
    expect(existsSync(db+'-wal')).toBe(false);
    expect(existsSync(db+'-shm')).toBe(false);
    rmSync(db);
    for(const consent of [false,true]) {
      scriptedUi(f,[starting('Compare local backup'),starting('Compare local backup'),consent]);
      await f.commands.huimem.handler('',f.ctx);
      expect(existsSync(db)).toBe(consent);
    }
    const restored=new MemoryStore(f.dir,{readOnly:true});
    try {expect(restored.episode(id)?.text).toBe('Keep my original words.');} finally {restored.close();}
    expect(existsSync(join(f.dir,TRANSFER_PATH))).toBe(false);
  }finally{f.clean();profile.clean();}
});

test('comparing a checkout with the private backup keeps both tails; raw rollback data stays out of Git',async()=>{
  const f=fixture(),profile=fixture(),other=fixture();
  try {
    install(f.pi,{agentDir:profile.dir});
    const git=(...args:string[])=>execFileSync('git',['-C',f.dir,...args],{encoding:'utf8'});
    git('init','-q');
    const db=join(f.dir,'.memory/runtime/state.sqlite'),copy=join(other.dir,'.memory/runtime/state.sqlite');
    const shared=new MemoryStore(f.dir);shared.capture('base','user','Original source.');shared.close();
    git('update-index','--add','.memory/runtime/state.sqlite');
    mkdirSync(join(other.dir,'.memory/runtime'));writeFileSync(copy,readFileSync(db));
    await memoryBlock(f,'Local only.');
    await f.handlers.session_shutdown({},f.ctx);
    const remote=new MemoryStore(other.dir);remote.capture('other','user','Remote only.');remote.close();
    const incoming=readFileSync(copy);writeFileSync(db,incoming);
    for(const consent of [false,true]) {
      scriptedUi(f,['More','Transfer memory',starting('Compare local backup'),consent]);
      await f.commands.huimem.handler('',f.ctx);
      if(!consent) expect(readFileSync(db).equals(incoming)).toBe(true);
    }
    const s=new MemoryStore(f.dir,{readOnly:true});
    try {
      expect(s.db.query('SELECT text FROM episodes ORDER BY text').values()).toEqual([['Local only.'],['Original source.'],['Remote only.']]);
    } finally {s.close();}
    expect(git('ls-files','--others','--','.memory/runtime')).not.toContain('transfer-');
    const backup=f.notices.find(n=>typeof n==='string' && n.includes('Backup: '))?.split('Backup: ')[1];
    expect(readFileSync(join(backup,'.memory/runtime/state.sqlite')).equals(incoming)).toBe(true);
  }finally{f.clean();profile.clean();other.clean();}
});

test('only a local opt-in prepares a snapshot before push, never stages it or overwrites a received snapshot',async()=>{
  const f=fixture(),profile=fixture();
  try {
    install(f.pi,{agentDir:profile.dir});
    const git=(...args:string[])=>execFileSync('git',['-C',f.dir,...args],{encoding:'utf8'});
    git('init','-q');
    const seed=new MemoryStore(f.dir);seed.capture('seed','user','Original.');seed.close();
    const push=()=>f.handlers.tool_call({toolName:'bash',input:{command:'git push origin main'}},f.ctx);
    const opt=async(on:boolean)=>{
      scriptedUi(f,['More','Transfer memory',starting('Enable automatic preparation'),on]);
      await f.commands.huimem.handler('',f.ctx);
    };
    const file=join(f.dir,TRANSFER_PATH);
    await opt(false);
    await memoryBlock(f,'Manual transfer.');
    expect(await push()).toBeUndefined();
    expect(existsSync(file)).toBe(false);
    await opt(true);
    const before=readFileSync(file);
    await memoryBlock(f,'Auto transfer.');
    expect((await push())?.reason).toContain('TRANSFER_PREPARED');
    expect(inspectTransfer(f.dir).episodes).toBe(3);
    expect(git('ls-files','--',TRANSFER_PATH)).toBe('');
    expect(await push()).toBeUndefined();
    writeFileSync(file,before);
    await f.handlers.session_shutdown({},f.ctx);
    expect(readFileSync(file).equals(before)).toBe(true);
    scriptedUi(f,['More','Transfer memory',starting('Disable automatic preparation'),true]);
    await f.commands.huimem.handler('',f.ctx);
    await memoryBlock(f,'Manual again.');
    expect(await push()).toBeUndefined();
    await f.handlers.session_shutdown({},f.ctx);
    expect(readFileSync(file).equals(before)).toBe(true);
  }finally{f.clean();profile.clean();}
});

test('/huimem opens a settings screen in the terminal and applies choices through the same checks', async () => {
  const read = (dir: string) => JSON.parse(readFileSync(join(dir, '.memory/settings.json'), 'utf8'));
  const f = fixture(); try {
    const s = new MemoryStore(f.dir);
    const quote = 'Ключи никогда не пишем в логи. Причина: утечки.';
    const episode = s.capture('seed', 'user', quote);
    s.commit('seed', [{ id: 'security-rule', kind: 'decision', status: 'accepted', expectedVersion: 0, text: quote,
      rationale: 'утечки', source: { episode, quote } } as any], 'seed');
    s.close();
    const screens = scriptedUi(f, [
      'More', starting('Advanced'),
      starting('Recall budget'), '4500',
      starting('Injection limit'), '99999',
      starting('Commits'),
      starting('Required records'), starting('[ ] security-rule'), 'Back',
      starting('Reset limits'), true,
      'Back',
      undefined,
    ]);
    await f.commands.huimem.handler('', f.ctx);
    const saved = read(f.dir);
    expect(saved.recallBudget).toBe(LIMITS.recallBudget.default);
    expect(saved.injectionLimit).toBe(LIMITS.injectionLimit.default);
    expect(saved.required).toEqual(['security-rule']);
    expect(f.notices.some((n: any) => String(n).includes('recallBudget = 4500'))).toBe(true);
    expect(f.notices.some((n: any) => String(n).includes('saved the nearest allowed value: 16000'))).toBe(true);
    // Главный экран короткий: повседневные действия, остальное — в подменю.
    const main = screens.filter(x => x.title.startsWith('huimem ·'));
    expect(main[0].labels[0]).toBe('What was saved');
    expect(main[0].labels.some(l => l.startsWith('Recall budget'))).toBe(false);
    // Подменю показывает текущие значения и возвращает курсор на последний пункт.
    const advanced = screens.filter(x => x.title.startsWith('Advanced'));
    expect(advanced[1].labels).toContain('Recall budget: 4500');
    expect(advanced[3].labels).toContain('Commits: PAUSED');
    expect(advanced[3].initialIndex).toBe(advanced[3].labels.indexOf('Commits: PAUSED'));
    expect(screens.find(x => x.title.startsWith('Required records'))!.labels).toContain('[ ] security-rule');
    const denied = await f.tools.project_memory.execute('x', { op: 'commit', changes: [], summary: 'x' }, null, null, f.ctx);
    expect(String(denied.content[0].text)).toContain('COMMITS_PAUSED');
    // Длинные отчёты закрывают экран, чтобы их можно было прочитать.
    const before = f.notices.length;
    scriptedUi(f, ['More', starting('Advanced'), starting('Architecture')]);
    await f.commands.huimem.handler('', f.ctx);
    expect(String(f.notices.at(-1)?.content ?? '')).toContain('.memory/architecture.json');
    expect(f.notices.length).toBe(before + 1);
  } finally { f.clean(); }
});

test('a foreign stamp on a live handle warns once, not on normal upgrade, and does not consume another build’s notice',async()=>{
  const f=fixture();try {
    const other=new MemoryStore(f.dir);
    try {
      const stamp=(version:string,from:string)=>{
        other.db.query("UPDATE meta SET value=? WHERE key='plugin'").run(version);
        other.db.query("INSERT OR REPLACE INTO meta VALUES('upgradeFrom',?)").run(from);
      };
      const warnings=()=>f.levels.filter(n=>n.message.includes('MIXED_PLUGIN_VERSIONS'));
      stamp('0.9.4','0.9.3');
      expect(await memoryBlock(f,'After upgrade')).toContain('PLUGIN_UPGRADED');
      expect(warnings()).toEqual([]);
      stamp('0.9.4',PLUGIN_VERSION);
      await f.handlers.session_stop({},f.ctx);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0].level).toBe('warning');
      expect(warnings()[0].message).toContain('0.9.4');
      expect(await memoryBlock(f,'Second turn')).not.toContain('PLUGIN_UPGRADED');
      expect(warnings()).toHaveLength(1);
      expect(other.writerVersion()).toBe('0.9.4');
      await f.commands.huimem.handler('doctor',f.ctx);
      expect(f.notices.at(-1).content).toContain('PLUGIN_DOWNGRADE');
      other.clearUpgrade();
      expect(other.db.query("SELECT value FROM meta WHERE key='upgradeFrom'").get()).toEqual({value:PLUGIN_VERSION});
    } finally {other.close();}
  }finally{f.clean();}
});

test('proposal review identifies a later user repetition, never an old message, a form option or a negated substring',async()=>{
  const f=fixture(),s=new MemoryStore(f.dir);
  try {
    const text='Keep backups offline.',prompt=s.capture('old','user',text);
    const episode=s.capture('work','assistant',text);
    s.commit('seed',[{id:'offline',kind:'procedure',status:'proposed',text,source:{episode,quote:text},expectedVersion:0}],'Pending.');
    s.capture('other','user','Do not keep backups offline.');
    s.capture('other','assistant',text,{deduplicate:false});
    const report=async()=>{
      await f.commands.huimem.handler('proposals',f.ctx);
      return JSON.parse(f.notices.at(-1).content).items[0];
    };
    expect((await report()).laterUserEpisode).toBeUndefined();
    await memoryBlock(f,'Pick a label.');
    await f.handlers.tool_result({toolName:'ask',input:{html:'<form><label>Label<input name="label"></label></form>'},
      content:[{type:'text',text}]},f.ctx);
    expect((await report()).laterUserEpisode).toBeUndefined();
    const repeated=s.capture('later','user',text,{deduplicate:false});
    expect(repeated).not.toBe(prompt);
    expect((await report()).laterUserEpisode).toBe(repeated);
    expect(s.current('offline')).toMatchObject({status:'proposed',version:1});
  }finally{s.close();f.clean();}
});

test('proposal preview is read only; only a human confirmation archives the exact displayed version',async()=>{
  const f=fixture(),s=new MemoryStore(f.dir);
  try {
    const quote='Maybe keep pnpm for installs.',episode=s.capture('past','user',quote);
    s.commit('seed',[{id:'pnpm',kind:'fact',status:'proposed',text:quote,source:{episode,quote},expectedVersion:0}],'Review later.');
    const cmd=async(arg:string)=>{await f.commands.huimem.handler('proposals'+arg,f.ctx);return f.notices.at(-1).content;};
    const before=s.db.query('PRAGMA data_version').get();
    expect(await cmd(' 0')).toContain('Usage');
    expect(JSON.stringify(JSON.parse(await cmd('')))).toContain('pnpm');
    expect(await cmd(' archive pnpm@1')).toContain('PROPOSAL_ARCHIVE');
    const answers=[false,true];
    scriptedUi(f,answers);
    expect(await cmd('')).toContain('pnpm@1');
    expect(await cmd(' archive pnpm')).toContain('PROPOSAL_REFS');
    expect(await cmd(' archive pnpm@9')).toContain('Nothing archived');
    expect(await cmd(' archive pnpm@1')).toContain('cancelled');
    expect(s.db.query('PRAGMA data_version').get()).toEqual(before);
    expect(await cmd(' archive pnpm@1')).toContain('Archived: pnpm@1');
    expect(s.current('pnpm')).toMatchObject({status:'retired',version:2});
    expect(await cmd('')).not.toContain('pnpm@1');
  }finally{s.close();f.clean();}
});

test.each(['pause','review','update'])('a concurrent %s during archive confirmation preserves the whole batch',async(change)=>{
  const f=fixture(),s=new MemoryStore(f.dir);
  try {
    const quote='Consider two options.',episode=s.capture('past','user',quote);
    const make=(id:string)=>({id,kind:'fact',status:'proposed',text:id,source:{episode,quote},expectedVersion:0});
    s.commit('seed',[make('first'),make('second')],'Two options.');
    const cmd=(arg:string)=>f.commands.huimem.handler(arg,f.ctx);
    f.ctx.mode='tui';
    f.ctx.ui.confirm=async(_title:string,body:string)=>{
      expect(body).toContain('first@1');expect(body).toContain('second@1');
      if(change==='pause') await cmd('pause');
      if(change==='review') openReview(s,'all',false);
      if(change==='update') s.commit('other',[{...make('second'),text:'Revised option',expectedVersion:1}],'Updated.');
      return true;
    };
    await cmd('proposals archive first@1,second@1');
    expect(f.notices.at(-1).content).toContain(change==='pause'?'COMMITS_PAUSED':change==='review'?'LEARN_BUSY':'VERSION_CONFLICT');
    expect(s.current('first')).toMatchObject({status:'proposed',version:1});
    expect(s.current('second')).toMatchObject({status:'proposed',version:change==='update'?2:1});
  }finally{s.close();f.clean();}
});

test('quality review compares the selected requirement and original without promoting the interpretation or starting learning',async()=>{
  const f=fixture();try {
    const quote='Только если кэш доступен, подождать 30 секунд.';
    await memoryBlock(f,quote);
    const text='Всегда ждать 60 секунд.';
    const result=await f.tools.project_memory.execute('write',{op:'commit',changes:[{id:'delay',kind:'fact',status:'active',
      expectedVersion:0,text,source:{origin:'user',quote}}]},null,null,f.ctx);
    expect(result.details.saved).toBe(1);
    const reader=new MemoryStore(f.dir,{readOnly:true});
    try {
      const before=reader.db.query('PRAGMA data_version').get();
      const cmd=(arg:string)=>f.commands.huimem.handler(arg,f.ctx);
      const prompts:any[]=[];
      f.ctx.runEphemeralTurn=async(opts:any)=>{prompts.push(opts);return {replyText:'Различаются условие и число секунд.'};};
      await cmd('quality delay');
      expect(f.notices.at(-1).content).toContain('delay');
      await cmd('quality review missing');
      f.ctx.agent={kind:'sub'};await cmd('quality review delay');f.ctx.agent={kind:'main'};
      expect(prompts).toEqual([]);
      await cmd('quality review delay');
      expect(prompts).toHaveLength(1);
      expect(prompts[0].promptText).toContain(quote);
      expect(prompts[0].promptText).toContain(text);
      expect(prompts[0].tools).toBe(false);
      expect(f.notices.at(-1)).toMatchObject({excludeFromContext:true,content:expect.stringContaining('Различаются условие')});
      expect(reader.db.query('PRAGMA data_version').get()).toEqual(before);
      expect(reader.current('delay')).toMatchObject({version:1,text});
    }finally{reader.close();}
  }finally{f.clean();}
});

test('automatic review stays in the footer; expanding shows the original result, failures stay visible',async()=>{
  const f=fixture();try {
    const {ctx,handlers,tools,omp}=f, tool=tools.project_memory;
    let line='',tick:(()=>void)|undefined;
    ctx.mode='tui';ctx.isIdle=()=>true;
    ctx.ui.setStatus=(_:string,text?:string)=>{line=text ?? '';};
    ctx.ui.theme={fg:(color:string,text:string)=>`<${color}>${text}</${color}>`};
    ctx.setInterval=(cb:()=>void)=>{tick=cb;return cb;};
    ctx.clearTimer=(cb:()=>void)=>{if(tick===cb) tick=undefined;};
    const plain=()=>line.replace(/<\/?\w+>/g,'');
    const end={messages:[{role:'assistant',stopReason:'stop'}]};
    const quote='Use a local journal.';
    await f.commands.huimem.handler('auto learn on 1',ctx);
    await memoryBlock(f,quote);
    await handlers.message_end({message:{role:'assistant',content:'Done.'}},ctx);
    await handlers.tool_result({toolName:'edit',input:{path:'journal.ts'}},ctx);
    await handlers.session_stop({},ctx);
    expect(plain()).toContain('no checkpoint');
    await handlers.agent_end(end,ctx);
    await handlers.agent_start({},ctx);
    expect(plain()).toContain('0/2 msg');
    expect(plain()).toContain('0 saved');
    expect(plain()).toContain('no checkpoint');
    const before=plain();tick?.();
    expect(plain()).not.toBe(before);
    const execute=async (input:any)=>{
      await handlers.tool_call({toolName:'project_memory',input},ctx);
      const result=await tool.execute('test',input,null,null,ctx);
      const drawn=await handlers.tool_result({toolName:'project_memory',input,...result},ctx);
      const shown={...result,...drawn};
      expect(shown.content).toEqual(result.content);
      return {shown,data:result.details};
    };
    const input={op:'learn',action:'next'};
    const {shown,data}=await execute(input);
    const collapsed={expanded:false,isPartial:false};
    expect(tool.renderCall(input,{...collapsed,isPartial:true},ctx.ui.theme)).toBeUndefined();
    expect(tool.renderResult(shown,collapsed,ctx.ui.theme,input)).toBeUndefined();
    expect(omp.present({type:'toolCall',toolName:'project_memory',result:shown})).toBe('hidden');
    expect(omp.present({type:'toolCall',toolName:'edit',result:shown})).toBeUndefined();
    const bad=await execute({op:'learn',action:'complete',outcome:'recorded',records:[]});
    expect(tool.renderResult(bad.shown,collapsed,ctx.ui.theme,input)).toContain('LEARN_INPUT');
    expect(omp.present({type:'toolCall',toolName:'project_memory',result:bad.shown,isError:true})).not.toBe('hidden');
    expect(plain()).toContain('0/2 msg');
    const change={id:'journal',kind:'fact',status:'active',text:quote,expectedVersion:0,
      source:{origin:'episode',episode:data.sources[0].id,quote}};
    await execute({op:'commit',changes:[change]});
    await execute({op:'commit',changes:[change]});
    expect(plain()).toContain('1 saved');
    expect(plain()).toContain('0/2 msg');
    await execute({op:'wiki',action:'plan'});
    expect(plain()).toContain('wiki');
    const ack={op:'learn',action:'complete',outcome:'recorded',records:[{id:'journal',version:1}],summary:'Checked journal.'};
    await execute(ack);await execute(ack);
    await handlers.agent_end(end,ctx);
    expect(tick).toBeUndefined();
    expect(plain()).toContain('2/2 msg');
    expect(plain()).toContain('1 saved');
    expect(line).toContain('<success>');
    expect(f.levels.filter(l=>/CHECKPOINT_MISSING|reviewing one packet|huimem auto learn:/.test(l.message))).toEqual([]);
    await memoryBlock(f,'Continue.');
    expect(plain()).not.toContain('no checkpoint');
    expect(plain()).not.toContain('2/2 msg');
    expect(tool.renderResult(shown,collapsed,ctx.ui.theme,input)).toBeUndefined();
    expect(tool.renderResult(shown,{...collapsed,expanded:true},ctx.ui.theme,input)).toContain(quote);
    const ordinary=await execute({op:'recall',id:'journal'});
    expect(tool.renderResult(ordinary.shown,collapsed,ctx.ui.theme,{op:'recall'})).toContain('recall');
  }finally{f.clean();}
});

test('a rejected batch stays atomic; only confirmed retries clear the footer diagnostic',async()=>{
  const f=fixture();try {
    const {ctx,handlers,commands,tools,omp}=f, tool=tools.project_memory;
    let line='';
    ctx.mode='tui';ctx.isIdle=()=>true;
    ctx.ui.setStatus=(_:string,text?:string)=>{line=text ?? '';};
    const end={messages:[{role:'assistant',stopReason:'stop'}]};
    const cmd=(arg:string)=>commands.huimem.handler(arg,ctx);
    const call=async(input:any)=>{
      const result=await tool.execute('review',input,null,null,ctx);
      return {...result,...await handlers.tool_result({toolName:'project_memory',input,...result},ctx)};
    };
    const quote='Keep the journal as plain text.';
    await cmd('auto learn on 1');
    await memoryBlock(f,quote);await handlers.agent_end(end,ctx);await handlers.agent_start({},ctx);
    const episode=(await call({op:'learn',action:'next'})).details.data.sources[0].id;
    const source={origin:'episode',episode,quote};
    const choice={id:'journal-format',kind:'decision',topic:'format',status:'accepted',rationale:quote,text:quote,source,expectedVersion:0};
    const path={id:'journal-location',kind:'navigation',topic:'journal-location',status:'active',text:quote,source,expectedVersion:0};
    const bad=await call({op:'commit',changes:[choice,path]});
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain('journal-location');
    expect(bad.content[0].text).toContain('navigation');
    expect(bad.content[0].text).toContain('topic=""');
    expect(line).toContain('INVALID_TOPIC');
    expect(tool.renderResult(bad,{expanded:false})).toBeUndefined();
    expect(omp.present({type:'toolCall',toolName:'project_memory',isError:true,result:bad})).toBe('hidden');
    expect(tool.renderResult(bad,{expanded:true})).toContain('INVALID_TOPIC');
    expect((await call({op:'recall',id:choice.id})).details.data).toBeNull();
    const saved=await call({op:'commit',changes:[choice]});
    expect(saved.details.data.versions).toEqual([{id:choice.id,version:1}]);
    expect(line).toContain('INVALID_TOPIC');
    await call({op:'commit',changes:[{...path,topic:''}]});
    expect(line).not.toContain('INVALID_TOPIC');
    const conflict=await call({op:'commit',changes:[{...path,topic:'',text:'Another location.'}]});
    expect(tool.renderResult(conflict,{expanded:false})).toContain('VERSION_CONFLICT');
    await call({op:'learn',action:'complete',outcome:'recorded',records:[{id:choice.id,version:1},{id:path.id,version:1}],summary:'Checked the journal.'});
    await handlers.agent_end(end,ctx);
    expect(f.levels.some(x=>x.message.includes('INVALID_TOPIC'))).toBe(false);
    await cmd('context');
    expect(f.notices.at(-1).content).toContain('review-corrected');
    expect(f.notices.at(-1).content).toContain('INVALID_TOPIC');
    expect(tool.renderResult(bad,{expanded:false})).toBeUndefined();
    const ordinary=await call({op:'commit',changes:[path]});
    expect(tool.renderResult(ordinary,{expanded:false})).toContain('INVALID_TOPIC');
  }finally{f.clean();}
});

test.each(['finish','steer','footer off'])('unresolved review errors survive %s without masking missing receipts',async(exit)=>{
  const f=fixture();try {
    const {ctx,handlers,tools}=f;
    let line='';
    ctx.mode='tui';ctx.isIdle=()=>true;
    ctx.ui.setStatus=(_:string,text?:string)=>{line=text ?? '';};
    const end={messages:[{role:'assistant',stopReason:'stop'}]};
    await f.commands.huimem.handler('auto learn on 1',ctx);
    if(exit==='footer off') await f.commands.huimem.handler('auto status off',ctx);
    const quote='Use a local lock.';
    await memoryBlock(f,quote);await handlers.agent_end(end,ctx);await handlers.agent_start({},ctx);
    const change={id:'lock',kind:'fact',status:'active',text:quote,expectedVersion:0,source:{origin:'user',quote}};
    const result=await tools.project_memory.execute('bad',{op:'commit',changes:[change]},null,null,ctx);
    if(exit==='footer off') {
      expect(tools.project_memory.renderResult(result,{expanded:false})).toContain('USER_SOURCE_REQUIRED');
      return;
    }
    expect(line).toContain('USER_SOURCE_REQUIRED');
    if(exit==='steer') await handlers.message_start({message:{role:'user',content:'Other work.'}},ctx);
    else await handlers.agent_end(end,ctx);
    expect(f.levels.filter(x=>x.message.includes('USER_SOURCE_REQUIRED') && x.message.includes('lock'))).toHaveLength(1);
    expect(line).not.toContain('USER_SOURCE_REQUIRED');
    if(exit==='finish') expect(f.levels.some(x=>x.message.includes('no new receipt'))).toBe(true);
  }finally{f.clean();}
});

test('missing receipts stay visible, and turning off the footer stops animation without silencing review warnings',async()=>{
  const f=fixture();try {
    let line:string|undefined;
    const frames=new Set<()=>void>();
    const {ctx,handlers}=f;
    ctx.mode='tui';ctx.isIdle=()=>true;
    ctx.ui.setStatus=(_:string,text?:string)=>{line=text;};
    ctx.setInterval=(cb:()=>void)=>{frames.add(cb);return cb;};
    ctx.clearTimer=(cb:()=>void)=>frames.delete(cb);
    const end={messages:[{role:'assistant',stopReason:'stop'}]};
    const review=async(prompt:string)=>{
      await memoryBlock(f,prompt);await handlers.agent_end(end,ctx);await handlers.agent_start({},ctx);
    };
    await f.commands.huimem.handler('auto learn on 1',ctx);
    await review('First');
    await handlers.agent_end(end,ctx);
    expect(line).toContain('0/1 msg');
    expect(line).not.toContain('✓');
    expect(f.levels.some(x=>x.level==='warning' && x.message.includes('no new receipt'))).toBe(true);
    expect(f.levels.some(x=>x.message.includes('conflict attempts'))).toBe(false);
    await review('Second');
    expect(frames.size).toBe(1);
    await f.commands.huimem.handler('auto status off',ctx);
    expect(frames.size).toBe(0);
    expect(line).toBeUndefined();
    await handlers.agent_end(end,ctx);
    expect(line).toBeUndefined();
    await f.commands.huimem.handler('auto status on',ctx);
    await review('Third');
    await handlers.session_switch({},ctx);
    expect(frames.size).toBe(0);
    expect(line).toBeUndefined();
  }finally{f.clean();}
});

test('growing Smart backlog is measured between confirmations, survives restart and never starts extra turns',async()=>{
  const f=fixture();try {
    f.ctx.mode='tui';f.ctx.isIdle=()=>true;
    const cmd=(arg:string)=>f.commands.huimem.handler(arg,f.ctx);
    const end={messages:[{role:'assistant',stopReason:'stop'}]};
    const turns=()=>f.notices.filter(n=>n.customType==='huimem-learn');
    const warnings=()=>f.levels.filter(n=>n.message.includes('AUTO_LEARN_LAG'));
    await cmd('auto learn smart 5');
    for(let i=0;i<2;i++) {
      for(let j=0;j<5;j++) {
        await memoryBlock(f,`Work ${i}.${j}`);
        await f.handlers.message_end({message:{role:'assistant',content:`Checked ${i}.${j}`}},f.ctx);
        await f.handlers.agent_end(end,f.ctx);
      }
      expect(turns()).toHaveLength(i+1);
      await f.handlers.agent_start({},f.ctx);
      const done=await f.tools.project_memory.execute('confirm',{op:'learn',action:'complete',outcome:'nothing-durable',
        records:[],summary:'Checked routine messages.'},null,null,f.ctx);
      expect(done.details.unchanged).toBe(false);
      await f.handlers.agent_end(end,f.ctx);
      expect(warnings()).toHaveLength(i);
      expect(turns()).toHaveLength(i+1);
      await f.handlers.session_switch({},f.ctx);
    }
    expect(warnings()[0].message).toContain('/huimem learn all');
    await cmd('learn status');
    expect(JSON.parse(f.notices.at(-1).content)).toMatchObject({pendingSources:4,autoLag:{previousPending:2,pending:4,delta:2}});
    expect(turns()).toHaveLength(2);
  } finally {f.clean();}
});

test('adaptive review halves the interval only on measured growth and charges only its own model requests',async()=>{
  const f=fixture();try {
    const {ctx,handlers,commands}=f;
    let line='';
    const {notify}=ctx.ui;
    scriptedUi(f,['More',starting('Automation'),starting('Custom learning'),'adaptive 5 3500','Back',undefined]);
    ctx.ui.notify=notify;
    ctx.isIdle=()=>true;ctx.getContextUsage=()=>({tokens:80,contextWindow:128000});
    ctx.ui.setStatus=(_:string,text?:string)=>{line=text ?? '';};
    ctx.ui.theme={fg:(tone:string,text:string)=>`<${tone}>${text}</${tone}>`};
    const cmd=(arg:string)=>commands.huimem.handler(arg,ctx);
    const status=async()=>{await cmd('learn status');return JSON.parse(f.notices.at(-1).content);};
    const turns=()=>f.notices.filter(n=>n.customType==='huimem-learn').length;
    const end={messages:[{role:'assistant',stopReason:'stop'}]};
    let workId=0;
    const work=async(n:number)=>{
      for(let j=0;j<n;j++) {
        await memoryBlock(f,`Work ${++workId}`);
        await handlers.message_end({message:{role:'assistant',content:`Checked ${workId}`,usage:{totalTokens:90000}}},ctx);
        await handlers.agent_end(end,ctx);
      }
    };
    const finish=async()=>{
      await handlers.agent_start({},ctx);
      await handlers.message_end({message:{role:'assistant',stopReason:'toolUse',usage:{input:400,output:100,cacheRead:200,cacheWrite:50}}},ctx);
      const result=await f.tools.project_memory.execute('ack',{op:'learn',action:'complete',
        outcome:'nothing-durable',records:[],summary:'Checked routine messages.'},null,null,ctx);
      expect(result.details.unchanged).toBe(false);
      await handlers.message_end({message:{role:'assistant',stopReason:'stop',usage:{totalTokens:250,input:200,output:50}}},ctx);
      await handlers.agent_end(end,ctx);
    };
    await cmd('');
    await work(5);expect(turns()).toBe(1);await finish();
    expect(await status()).toMatchObject({effectiveInterval:5,adaptive:{used:1000,remaining:2500}});
    await work(5);expect(turns()).toBe(2);await finish();
    expect(line).toContain('<warning>lag +2</warning>');
    expect(line).toContain('4 left');
    expect(f.levels.some(x=>x.message.includes('AUTO_LEARN_LAG'))).toBe(false);
    expect(await status()).toMatchObject({effectiveInterval:2,autoLearnEvery:5,adaptive:{used:2000}});
    await work(1);expect(turns()).toBe(2);
    expect(line).toContain('lag +2');
    await cmd('auto reminders off');expect(line).not.toContain('lag +2');
    await cmd('auto reminders on');await work(1);expect(turns()).toBe(3);await finish();
    expect(line).not.toContain('lag +2');
    expect(await status()).toMatchObject({effectiveInterval:5,adaptive:{used:3000,remaining:500,paused:'insufficient budget'}});
    await cmd('auto learn off');await cmd('auto learn adaptive 5 3500');
    await work(5);expect(turns()).toBe(3);
    expect(line).toContain('budget');
    await cmd('auto learn adaptive 5 4000');
    await work(5);expect(turns()).toBe(4);await finish();
    expect(await status()).toMatchObject({adaptive:{used:4000,remaining:0,paused:'budget reached'}});
    await work(5);expect(turns()).toBe(4);
    await cmd('auto learn smart 5');await work(5);expect(turns()).toBe(5);
  }finally{f.clean();}
});

test('adaptive opt-in is explicit, checks context and fails closed on unknown usage even after an interrupted review',async()=>{
  const f=fixture();try {
    const {ctx,handlers}=f,settings=join(f.dir,'.memory/settings.json');
    ctx.mode='tui';ctx.isIdle=()=>true;ctx.getContextUsage=()=>({tokens:6000,contextWindow:128000});
    const cmd=(arg:string)=>f.commands.huimem.handler(arg,ctx);
    const turns=()=>f.notices.filter(n=>n.customType==='huimem-learn').length;
    const work=async()=>{
      await memoryBlock(f,'Continue the export work.');
      await handlers.agent_end({messages:[{role:'assistant',stopReason:'stop'}]},ctx);
    };
    for(const bad of ['adaptive','adaptive 1','adaptive 1 0','adaptive 1 -500','adaptive 1 0.1','adaptive 2 3000 extra','adaptive 1 9007199254740992','smart 1 3000','on 1 3000']) {
      await cmd('auto learn '+bad);expect(f.notices.at(-1).content).toContain('Usage:');
    }
    await cmd('auto all on');await work();expect(turns()).toBe(0);
    writeFileSync(settings,JSON.stringify({autoLearnSmart:true,autoLearnEvery:1,autoLearnTokenBudget:'oops',external:1}));
    await work();expect(turns()).toBe(0);
    await cmd('auto learn adaptive 1 5000');await work();expect(turns()).toBe(0);
    const pause=scriptedUi(f,[starting('Recommendations'),'Back','Close']);
    await cmd('');
    expect(pause[1].labels.join(' ')).toContain('insufficient budget');
    expect(turns()).toBe(0);
    await cmd('auto learn adaptive 1 20000');await work();expect(turns()).toBe(1);
    await handlers.agent_start({},ctx);
    await handlers.message_end({message:{role:'assistant',stopReason:'toolUse',usage:{totalTokens:8000}}},ctx);
    await handlers.message_end({message:{role:'assistant',stopReason:'aborted',usage:{totalTokens:0}}},ctx);
    await handlers.agent_end({messages:[{role:'assistant',stopReason:'aborted'}]},ctx);
    await work();expect(turns()).toBe(1);
    await cmd('learn status');
    expect(JSON.parse(f.notices.at(-1).content)).toMatchObject({reviewedBatches:0,adaptive:{used:8000,paused:'usage unavailable'}});
    await cmd('auto all off');await cmd('auto all on');await work();expect(turns()).toBe(1);
    expect(JSON.parse(readFileSync(settings,'utf8'))).toMatchObject({external:1,autoLearnEvery:0,autoLearnTokenBudget:0});
  }finally{f.clean();}
});

test('smart learning ignores chatter without dropping it, then reviews one packet at the work threshold',async()=>{
  const f=fixture();try {
    f.ctx.isIdle=()=>true;
    const cmd=(args:string)=>f.commands.huimem.handler(args,f.ctx);
    scriptedUi(f,['More',starting('Automation'),starting('Custom learning'),'smart 2','Back',undefined]);
    await cmd('');
    const turns=()=>f.notices.filter(n=>n.customType==='huimem-learn');
    const work=async(prompt:string)=>{
      await memoryBlock(f,prompt);
      await f.handlers.agent_end({messages:[{role:'assistant',stopReason:'stop'}]},f.ctx);
    };
    for(const text of ['да','дальше!','Продолжай','ОК','yes','Use the local cache']) await work(text);
    await cmd('learn status');
    expect(JSON.parse(f.notices.at(-1).content)).toMatchObject({completedRequests:1,autoLearnEvery:2,autoLearnSmart:true});
    expect(turns()).toHaveLength(0);
    await work('Now compare the formats');
    expect(turns()).toHaveLength(1);
    expect(turns()[0].content).toContain('Продолжай');
  }finally{f.clean();}
});

test.each(['files','phase','recovery','dialogue'])('smart learning triggers early on %s only after the user turn settles',async(signal)=>{
  const f=fixture();try {
    f.ctx.mode='tui';f.ctx.isIdle=()=>true;
    await f.commands.huimem.handler('auto learn smart 100',f.ctx);
    const tool=(toolName:string,input:object,details:object={},isError=false)=>f.handlers.tool_result({toolName,input,details,isError},f.ctx);
    const turns=()=>f.notices.filter(n=>n.customType==='huimem-learn');
    const end={messages:[{role:'assistant',stopReason:'stop'}]};
    await memoryBlock(f,'Дальше');
    if(signal==='files') {
      for(const path of ['one','one','two']) await tool('edit',{path});
      await f.handlers.agent_end(end,f.ctx);
      expect(turns()).toHaveLength(0);
      await memoryBlock(f,'да');
      await tool('edit',{path:'three'});
    } else if(signal==='phase') {
      await tool('todo',{op:'done',task:'Design'},{phases:[{name:'Plan',tasks:[{content:'Design',status:'completed'}]},
        {name:'Code',tasks:[{content:'Implement',status:'in_progress'}]}]});
    } else if(signal==='recovery') {
      await tool('bash',{command:'bun test'},{exitCode:1},true);
      writeFileSync(join(f.dir,'code.ts'),'fixed');
      await tool('edit',{path:'code.ts'});
      await tool('bash',{command:'bun test'});
    } else {
      await f.handlers.message_end({message:{role:'assistant',content:'analysis '.repeat(700)}},f.ctx);
    }
    await f.handlers.agent_end({...end,willContinue:true},f.ctx);
    expect(turns()).toHaveLength(0);
    await f.handlers.agent_end(end,f.ctx);
    expect(turns()).toHaveLength(1);
    await f.handlers.agent_start({},f.ctx);await f.handlers.agent_end(end,f.ctx);
    await memoryBlock(f,'ещё');
    await f.handlers.agent_end(end,f.ctx);
    expect(turns()).toHaveLength(1);
  }finally{f.clean();}
});

test('usage reports delivered and subsequently reread project versions without starting a turn',async()=>{
  const f=fixture();try {
    const quote='Графический модуль Saturn.';
    await memoryBlock(f,quote);
    const tool=(p:unknown)=>f.tools.project_memory.execute('trace',p,null,null,f.ctx);
    await tool({op:'commit',changes:[{id:'saturn',kind:'fact',text:quote,status:'active',expectedVersion:0,source:{origin:'user',quote}}]});
    await memoryBlock(f,'Saturn');
    await tool({op:'recall',id:'saturn'});
    await f.commands.huimem.handler('usage',f.ctx);
    const report=JSON.parse(f.notices.at(-1).content);
    expect(report).toMatchObject({delivered:1,reread:1,stale:0});
    expect(report.records[0]).toMatchObject({id:'saturn',version:1});
    expect(f.notices.some(n=>n.customType==='huimem-learn')).toBe(false);
  }finally{f.clean();}
});

test('automatic learning requires explicit opt-in, counts completed user requests, runs one packet and cannot feed itself',async()=>{
  const f=fixture();try {
    f.ctx.mode='tui';f.ctx.isIdle=()=>true;f.ctx.hasPendingMessages=()=>false;
    const command=(args:string)=>f.commands.huimem.handler(args,f.ctx);
    const end={messages:[{role:'assistant',stopReason:'stop'}]};
    const work=async(prompt:string)=>{
      await memoryBlock(f,prompt);
      await f.handlers.message_end({message:{role:'assistant',content:'Done: '+prompt}},f.ctx);
      await f.handlers.session_stop({},f.ctx);
      await f.handlers.agent_end(end,f.ctx);
    };
    const sent=()=>f.notices.filter(n=>n.customType==='huimem-learn');
    await command('auto all on');
    for(let i=0;i<6;i++) await work(`Before opt-in ${i}`);
    expect(sent()).toHaveLength(0);
    scriptedUi(f,['More',starting('Automation'),starting('Custom learning'),'2','Back',undefined]);
    await command('');
    await work('First real request');
    await f.handlers.agent_end(end,f.ctx);
    await f.handlers.before_agent_start({prompt:'Generated plan'},f.ctx);
    await f.handlers.context({messages:[{role:'developer',content:'Generated plan'}]},f.ctx);
    await f.handlers.agent_end(end,f.ctx);
    await memoryBlock(f,'Second real request');
    const call=(p:unknown)=>f.tools.project_memory.execute('test',p,null,null,f.ctx);
    await call({op:'commit',changes:[],summary:'Continue normal user work.'});
    await f.handlers.agent_end({...end,willContinue:true},f.ctx);
    expect(sent()).toHaveLength(0);
    await f.handlers.agent_end(end,f.ctx);
    expect(sent()).toHaveLength(1);
    expect(sent()[0].attribution).toBe('agent');
    await f.handlers.agent_start({},f.ctx);
    expect((await f.handlers.tool_call({toolName:'write',input:{path:'important.txt'}},f.ctx)).block).toBe(true);
    const complete={op:'learn',action:'complete',outcome:'nothing-durable',summary:'No additional records needed.',id:'',records:[]};
    expect((await call({...complete,scope:'session'})).isError).toBe(true);
    const packet=await call({op:'learn',action:'next'});
    const episode=packet.details.sources[0].id;
    const saved=await call({op:'commit',summary:'Reviewed old exchanges.',changes:[{id:'reviewed',expectedVersion:0,
      kind:'fact',status:'active',text:'Previous opt-in example',source:{origin:'episode',episode,quote:'Before opt-in 0'}}]});
    expect(saved.details.saved).toBe(1);
    const db=new MemoryStore(f.dir);
    try {expect(db.latestCheckpoint()?.summary).toBe('Continue normal user work.');}finally{db.close();}
    expect((await call({...complete,outcome:'recorded',records:[{id:'reviewed',version:1}]})).details.receipt.sources).toHaveLength(8);
    await f.handlers.message_end({message:{role:'assistant',content:'Auto review generated feedback.'}},f.ctx);
    await f.handlers.session_stop({},f.ctx);
    await f.handlers.agent_end(end,f.ctx);
    expect((await call({op:'learn'})).details).toMatchObject({reviewedBatches:1,pendingSources:8});
    expect((await call(complete)).details.code).toBe('LEARN_INPUT');
    await work('Another one');
    expect(sent()).toHaveLength(1);
    await work('Another two');
    expect(sent()).toHaveLength(2);
    await f.handlers.agent_start({},f.ctx);
    await f.handlers.agent_end(end,f.ctx); // no complete: never retry on its own
    await command('auto all off');await work('After off');await work('Still off');
    expect(sent()).toHaveLength(2);
    expect((await call({op:'learn'})).details.reviewedBatches).toBe(1);
  }finally{f.clean();}
});

test('only an idle main dialogue may start automatic learning; invalid thresholds do not change the setting',async()=>{
  const f=fixture();try {
    const command=(args:string)=>f.commands.huimem.handler(args,f.ctx);
    const work=async(prompt:string,stopReason='stop')=>{
      await memoryBlock(f,prompt);
      await f.handlers.agent_end({messages:[{role:'assistant',stopReason}]},f.ctx);
    };
    const turns=()=>f.notices.filter(n=>n.customType==='huimem-learn');
    f.ctx.mode='tui';f.ctx.isIdle=()=>true;f.ctx.hasPendingMessages=()=>false;
    await command('auto learn on 1');
    for(const bad of ['0','2.3','-1','1x','1001','3 extra']) await command('auto learn on '+bad);
    await command('learn status');
    expect(JSON.parse(f.notices.at(-1).content).autoLearnEvery).toBe(1);
    await work('Interrupted','aborted');await work('Provider failed','error');
    f.ctx.agent={kind:'sub'};await work('Do not learn on a worker');f.ctx.agent={kind:'main'};
    f.ctx.hasUI=false;await work('One-shot mode');f.ctx.hasUI=true;
    f.ctx.hasPendingMessages=()=>true;await work('Queued work');f.ctx.hasPendingMessages=()=>false;
    f.ctx.sessionModes={getState:()=>({plan:{status:'active'}})};await work('Plan');delete f.ctx.sessionModes;
    f.omp.activeTools=['read'];await work('Tool hidden');f.omp.activeTools=['project_memory'];
    await command('pause');await work('Paused');await command('resume');
    await command('off');await work('Memory disabled');await command('on');
    expect(turns()).toHaveLength(0);
    await f.handlers.session_switch({},f.ctx);
    await work('Eligible prompt');
    expect(turns()).toHaveLength(1);
    await f.handlers.agent_start({},f.ctx);await f.handlers.agent_end({},f.ctx);
    await command('auto learn off');await work('Disabled');
    expect(turns()).toHaveLength(1);
  }finally{f.clean();}
});

test('a late curator cannot start a review over a new request or after an opt-out',async()=>{
  const f=fixture();try {
    f.ctx.mode='tui';f.ctx.isIdle=()=>true;
    const end={messages:[{role:'assistant',stopReason:'stop'}]};
    const side=Promise.withResolvers<{replyText:string}>();
    f.ctx.runEphemeralTurn=()=>side.promise;
    await f.commands.huimem.handler('auto learn on 1',f.ctx);
    await memoryBlock(f,'Unsaved change');
    await f.handlers.tool_result({toolName:'write',input:{path:'one.txt'},isError:false},f.ctx);
    const proposed=noticeOf(f,'curator: proposed');
    await f.handlers.session_stop({},f.ctx);await f.handlers.agent_end(end,f.ctx);
    expect(f.notices.some(n=>n.customType==='huimem-learn')).toBe(false);
    await memoryBlock(f,'New work takes priority');
    await f.commands.huimem.handler('auto learn off',f.ctx);
    side.resolve({replyText:JSON.stringify([{id:'first',kind:'fact',text:'Earlier note',quote:'Unsaved change'}])});
    await proposed;
    await f.handlers.agent_end(end,f.ctx);
    expect(f.notices.some(n=>n.customType==='huimem-learn')).toBe(false);
  }finally{f.clean();}
});

test('switching sessions discards the old curator reply and its queued automatic review',async()=>{
  const f=fixture();try {
    f.ctx.mode='tui';f.ctx.isIdle=()=>true;
    const side=Promise.withResolvers<{replyText:string}>();
    let started=false;
    f.ctx.runEphemeralTurn=()=>{started=true;return side.promise;};
    await f.commands.huimem.handler('auto learn on 1',f.ctx);
    await memoryBlock(f,'Only in the previous session');
    await f.handlers.tool_result({toolName:'write',input:{path:'one.txt'},isError:false},f.ctx);
    await f.handlers.session_stop({},f.ctx);
    expect(started).toBe(true);
    await f.handlers.agent_end({messages:[{role:'assistant',stopReason:'stop'}]},f.ctx);
    await f.handlers.session_switch({},f.ctx);
    side.resolve({replyText:JSON.stringify([{id:'stale',kind:'fact',text:'Old note',quote:'Only in the previous session'}])});
    await nextTurn();
    const s=new MemoryStore(f.dir);
    try {expect(s.current('auto:stale')).toBeFalsy();}finally{s.close();}
    expect(f.notices.some(n=>n.customType==='huimem-learn')).toBe(false);
  }finally{f.clean();}
});

test('tentative records are not presented as work for the user; details separate drafts from the review queue',async()=>{
  const f=fixture(),s=new MemoryStore(f.dir);
  try {
    let line='';
    f.ctx.mode='tui';f.ctx.ui.setStatus=(_:string,text:string)=>{line=text;};
    const quote='Could we keep a local backup?',episode=s.capture('origin','user',quote);
    s.commit('seed',[
      {id:'backup',kind:'decision',status:'proposed',text:'Local backup',rationale:quote,expectedVersion:0,source:{episode,quote}},
      {id:'hint',kind:'procedure',status:'proposed',text:'Try compression',expectedVersion:0,source:{episode:s.capture('origin','assistant','Try compression'),quote:'Try compression'}},
    ],'Unconfirmed.');
    await f.commands.huimem.handler('auto learn smart 5',f.ctx);
    expect(line).toContain('2 rec');
    expect(line).not.toMatch(/decide|draft|queued/);
    await memoryBlock(f,'One more message');
    await f.handlers.session_stop({},f.ctx);
    const screens=scriptedUi(f,['What was saved',undefined,starting('Auto learning'),undefined,undefined]);
    await f.commands.huimem.handler('',f.ctx);
    expect(screens.some(screen=>screen.title.includes('2 drafts'))).toBe(true);
    expect(screens.some(screen=>screen.title.includes('3 messages waiting'))).toBe(true);
    expect(s.current('backup')?.status).toBe('proposed');
  }finally{s.close();f.clean();}
});

test('automation parts switch off independently and restoring defaults never opts in to full learning',async()=>{
  const f=fixture(); try {
    const status:Record<string,string|undefined>={};
    f.ctx.ui.setStatus=(key:string,text:string|undefined)=>{status[key]=text;};
    mkdirSync(join(f.dir,'src'),{recursive:true});
    writeFileSync(join(f.dir,'src/a.ts'),'export const a = 1;\n');
    const s=new MemoryStore(f.dir);
    try {
      s.commit('seed',[{id:'a-file',kind:'fact',status:'active',text:'a равно 1',expectedVersion:0,source:s.fileSource('src/a.ts','a = 1')},
        {id:'auto:idea',kind:'fact',status:'proposed',text:'Идея',expectedVersion:0,source:{episode:s.capture('seed','user','Идея'),quote:'Идея'}}],'seed');
    } finally { s.close(); }
    // Сначала всё выключено (куратор — тоже): notify подавляет повтор одинакового текста подряд,
    // поэтому тишина проверяется до первого CHECKPOINT_MISSING, а не после.
    writeFileSync(join(f.dir,'.memory/settings.json'),JSON.stringify({curator:'off',journal:false,fileNotes:false,reminders:false,statusLine:false}));
    await memoryBlock(f,'Работаем');
    expect(status.huimem).toBeUndefined();
    const text=[{type:'text',text:'ok'}];
    const work=async()=>{
      await f.handlers.tool_result({toolName:'edit',input:{path:'src/a.ts'},isError:false,content:text,details:{path:'src/a.ts'}},f.ctx);
      return f.handlers.tool_result({toolName:'read',input:{path:'src/a.ts'},isError:false,content:text},f.ctx);
    };
    expect(await work()).toBeUndefined();
    await f.handlers.session_stop({},f.ctx);
    expect(f.notices.map(String).some(x=>x.includes('CHECKPOINT_MISSING'))).toBe(false);
    expect(await memoryBlock(f,'Дальше')).not.toContain('WORK JOURNAL');
    const worklogs=()=>{const db=new MemoryStore(f.dir);try{return db.events(200).filter((e:any)=>e.kind==='worklog').length;}finally{db.close();}};
    expect(worklogs()).toBe(0);
    // Экран: пункты показывают состояние, «всё сразу» возвращает значения по умолчанию.
    const screens=scriptedUi(f,['More',starting('Automation'),'Switch all automation ON','Back',undefined]);
    f.ctx.ui.setStatus=(key:string,text:string|undefined)=>{status[key]=text;};
    await f.commands.huimem.handler('',f.ctx);
    const automation=screens.filter(x=>x.title.startsWith('Automation'));
    expect(JSON.parse(readFileSync(join(f.dir,'.memory/settings.json'),'utf8')).autoLearnEvery).toBe(0);
    expect(automation[1].labels.slice(0,5)).toEqual(['Curator: ON','Work journal: ON','File notes: ON','Save reminders: ON','Status line: ON']);
    expect(status.huimem).toContain('2 rec');
    expect(status.huimem).toContain('auto off');
    // Включено: заметка к файлу, уведомление о несохранённом ходе, журнал следующему запуску.
    await f.commands.huimem.handler('auto curator off',f.ctx);
    await memoryBlock(f,'Ещё запуск');
    expect((await work()).content[0].text).toContain('MEMORY_FILE_RECORDS');
    await f.handlers.session_stop({},f.ctx);
    expect(status.huimem).toContain('no checkpoint');
    expect(f.notices.some(n=>String(n).startsWith('CHECKPOINT_MISSING:'))).toBe(false);
    expect(await memoryBlock(f,'И ещё')).toContain('AUTOMATIC WORK JOURNAL');
    expect(JSON.parse(readFileSync(join(f.dir,'.memory/settings.json'),'utf8')).curator).toBe('off');
    // Подкоманда по частям пишет настройки проекта.
    for (const name of ['files','reminders','journal','status']) await f.commands.huimem.handler(`auto ${name} off`,f.ctx);
    expect(status.huimem).toBeUndefined();
    const saved=JSON.parse(readFileSync(join(f.dir,'.memory/settings.json'),'utf8'));
    expect(saved).toMatchObject({curator:'off',journal:false,fileNotes:false,reminders:false,statusLine:false});
  } finally { f.clean(); }
});

test('a checkout cannot overwrite leftover SQLite journals or apply restoration consent in another directory',async()=>{
  const f=fixture(),other=fixture();try {
    const db=join(f.dir,'.memory/runtime/state.sqlite'), incoming=join(f.dir,'.memory/RECORDS.md');
    mkdirSync(join(f.dir,'.memory/runtime'));
    writeFileSync(incoming,'External');
    writeFileSync(db+'-wal','Keep this before recovery');
    const menu=scriptedUi(f,['Start from documents',true]);
    await f.commands.huimem.handler('',f.ctx);
    expect(menu).toHaveLength(0);
    expect(readFileSync(db+'-wal','utf8')).toBe('Keep this before recovery');
    expect(existsSync(db)).toBe(false);
    rmSync(db+'-wal');
    scriptedUi(f,['Start from documents']);
    f.ctx.ui.confirm=async()=>{f.ctx.cwd=other.dir;return true;};
    await f.commands.huimem.handler('',f.ctx);
    expect(f.notices.map(String).join(' ')).toContain('Project or session changed');
    expect(existsSync(db)).toBe(false);
    expect(existsSync(join(other.dir,'.memory/runtime'))).toBe(false);
  }finally{other.clean();f.clean();}
});

test('quality recommendations open original version pairs and drafts without changing them or calling the model',async()=>{
  const f=fixture(),s=new MemoryStore(f.dir);try {
    const text='Keep the local archive encrypted.',episode=s.capture('user','user',text);
    s.commit('seed',Array.from({length:30},(_,i)=>({id:'draft-'+i,kind:'fact',status:'proposed',
      expectedVersion:0,text,source:{episode,quote:text}})),'Drafts');
    const before=s.latestRecords();
    const screens=scriptedUi(f,[starting('Recommendations'),starting('Compare records')]);
    await f.commands.huimem.handler('',f.ctx);
    expect(screens[1].labels.join(' ')).toContain('30 drafts');
    expect(f.notices.at(-1)).toMatchObject({excludeFromContext:true,content:expect.stringMatching(/draft-[0-9]+@1 ↔ draft-[0-9]+@1/)});
    expect(s.latestRecords()).toEqual(before);
    expect(f.notices.some(n=>n.customType==='huimem-learn')).toBe(false);
  }finally{s.close();f.clean();}
});

test('a checkout offers setup in the footer only; deferring and opting out cannot write project state or suppress a different checkout',async()=>{
  const f=fixture();try {
    rmSync(join(f.dir,'.memory'),{recursive:true});
    mkdirSync(join(f.dir,'.git'));
    let line='';
    const show=(answers:any[])=>{
      const screens=scriptedUi(f,answers);
      f.ctx.ui.setStatus=(_:string,text?:string)=>{line=text ?? '';};
      return screens;
    };
    const screens=show(['Skip']);
    const start=(ctx=f.ctx)=>f.handlers.session_start({},ctx);
    for(const mode of ['print','json','rpc']) await start({...f.ctx,mode});
    await start({...f.ctx,agent:{kind:'sub'}});
    expect(line).toBe('');
    await start();
    expect(line).toContain('/huimem');
    expect(screens).toHaveLength(0);
    await f.commands.huimem.handler('',f.ctx);
    await f.handlers.before_agent_start({prompt:'Read code.'},f.ctx);
    expect(line).toBe('');
    expect(existsSync(join(f.dir,'agent-profile/huimem/skip-setup'))).toBe(false);
    const offer=show([starting("Don't suggest")]);
    await f.commands.huimem.handler('',f.ctx);
    expect(offer[0].labels.some(l=>l.startsWith("Don't suggest"))).toBe(true);
    expect(existsSync(join(f.dir,'.memory'))).toBe(false);
    const other=join(f.dir,'other');mkdirSync(join(other,'.git'),{recursive:true});
    await start({...f.ctx,cwd:other});
    expect(line).toContain('/huimem');
    const fresh=fixture();try {
      const ctx={...f.ctx,cwd:f.dir};
      install(fresh.pi,{agentDir:join(f.dir,'agent-profile')});
      line='';await fresh.handlers.session_start({},ctx);
      expect(line).toBe('');
      const menu=show(['Enable memory only']);
      await fresh.commands.huimem.handler('',f.ctx);
      expect(menu[0].labels).toContain('Enable memory only');
      expect(await memoryBlock({...fresh,ctx:f.ctx},'Work after explicit consent')).toContain('Memory ready');
    } finally {fresh.clean();}
  }finally{f.clean();}
});

test('a checkout with documents but no local history does not record, enable paid reviews, or treat a snapshot as evidence before explicit choice',async()=>{
  const f=fixture();try {
    const records=join(f.dir,'.memory/RECORDS.md'),db=join(f.dir,'.memory/runtime/state.sqlite');
    writeFileSync(records,'This is only a readable copy.');
    writeFileSync(join(f.dir,'.memory/settings.json'),JSON.stringify({autoLearnEvery:1,curator:'off',external:42}));
    let line='';
    const screens=scriptedUi(f,['Skip']);
    f.ctx.ui.setStatus=(_:string,t?:string)=>{line=t??'';};
    await f.handlers.session_start({},f.ctx);
    expect(line).toContain('local history');
    expect(line).toContain('/huimem');
    await f.commands.huimem.handler('',f.ctx);
    expect(screens[0].labels).toContain('Restore from backup');
    await f.handlers.before_agent_start({prompt:'This should not be archived.'},f.ctx);
    expect(await f.handlers.context({messages:[]},f.ctx)).toBeUndefined();
    await f.handlers.agent_end({messages:[{role:'assistant',stopReason:'stop'}]},f.ctx);
    for(const scope of ['project','session']){
      const access=await f.tools.project_memory.execute('read',{op:'status',scope},null,null,f.ctx);
      expect(access.details.code).toBe('PROJECT_HISTORY_MISSING');
    }
    expect((await f.handlers.tool_call({toolName:'write',input:{path:'.memory/RECORDS.md'}},f.ctx))?.block).toBe(true);
    expect(f.notices.some(n=>n.customType==='huimem-learn')).toBe(false);
    expect(existsSync(db)).toBe(false);
    for(const confirmed of [false,true]){
      scriptedUi(f,[starting('Start from documents'),confirmed]);
      await f.commands.huimem.handler('',f.ctx);
      expect(existsSync(db)).toBe(confirmed);
    }
    const reader=new MemoryStore(f.dir,{readOnly:true});
    try {expect(reader.status()).toMatchObject({records:0,episodes:0});}finally{reader.close();}
    expect(readFileSync(records,'utf8')).toBe('This is only a readable copy.');
    expect(JSON.parse(readFileSync(join(f.dir,'.memory/settings.json'),'utf8'))).toEqual({autoLearnEvery:1,curator:'off',external:42});
    expect(await memoryBlock(f,'After consent')).toContain('Memory ready');
  }finally{f.clean();}
});

test('restoring a clone rechecks the project and user confirmation before installing the original history',async()=>{
  const f=fixture(),backup=fixture();try {
    mkdirSync(join(f.dir,'.git'));
    writeFileSync(join(f.dir,'.memory/PROJECT.md'),'Project map');
    const source=new MemoryStore(backup.dir),quote='Preserve this original requirement.';
    const episode=source.capture('past','user',quote);
    source.commit('past',[{id:'choice',kind:'fact',status:'active',text:quote,source:{episode,quote},expectedVersion:0}],'Previous version');
    source.close();
    const db=join(f.dir,'.memory/runtime/state.sqlite'),dir=join(backup.dir,'.memory');
    for(const consent of [false,true]){
      const options=scriptedUi(f,['Restore from backup',dir,consent]);
      await f.commands.huimem.handler('',f.ctx);
      expect(options[0].labels).toContain('Restore from backup');
      expect(existsSync(db)).toBe(consent);
    }
    const record=await f.tools.project_memory.execute('read',{op:'recall',id:'choice'},null,null,f.ctx);
    expect(record.details).toMatchObject({version:1,source:{episode,quote}});
  }finally{f.clean();backup.clean();}
});

test('a large backlog offers a costed review even without auto learning; Later snoozes the reminder, never the source',async()=>{
  const f=fixture(),s=new MemoryStore(f.dir);try {
    for(let i=0;i<48;i++) s.capture('past','user',`Message ${i}`);
    const screens=scriptedUi(f,[starting('Recommendations'),starting('Catch up'),'Skip','Later']);
    let line='';f.ctx.ui.setStatus=(_:string,t?:string)=>{line=t??'';};
    await memoryBlock(f,'Inspect my current project');
    await f.handlers.session_stop({},f.ctx);
    expect(line).toContain('attention');
    await f.commands.huimem.handler('',f.ctx);
    expect(screens[0].labels[0]).toStartWith('Recommendations');
    expect(screens.some(v=>v.title.includes('49 saved messages') && v.title.includes('7 model turns'))).toBe(true);
    expect(f.notices.some(n=>n.customType==='huimem-learn')).toBe(false);
    expect((await f.tools.project_memory.execute('check',{op:'learn'},null,null,f.ctx)).details.pendingSources).toBe(49);
    await memoryBlock(f,'More work');
    expect(line).not.toContain('attention');
    expect(existsSync(join(f.dir,'.memory/settings.json'))).toBe(false);
  }finally{s.close();f.clean();}
});

test.each(['SOURCE','VERSION_CONFLICT','MODEL_ERROR','CONTEXT_LIMIT','NO_RECEIPT'])('failed automatic reviews classify %s, count recurrences and clear only with progress',async(cause)=>{
  const f=fixture();try {
    f.ctx.mode='tui';f.ctx.isIdle=()=>true;
    const command=(name:string)=>f.commands.huimem.handler(name,f.ctx);
    await command('auto learn on 1');
    const tool=(value:any)=>f.tools.project_memory.execute('op',value,null,null,f.ctx);
    const end={messages:[{role:'assistant',stopReason:'stop'}]};
    const start=async(i:number)=>{
      await memoryBlock(f,'Work '+i);await f.handlers.agent_end(end,f.ctx);await f.handlers.agent_start({},f.ctx);
    };
    for(let i=0;i<2;i++){
      await start(i);
      if(cause==='SOURCE'||cause==='VERSION_CONFLICT'){
        const source=(await tool({op:'learn',action:'next'})).details.sources[0];
        const result=await tool({op:'commit',changes:[{id:'bad',kind:'fact',status:'active',text:'Not verified.',
          expectedVersion:cause==='SOURCE'?0:5,source:{origin:'episode',episode:source.id,quote:cause==='SOURCE'?'Not in packet':source.text}}]});
        expect(result.details.code).toBe(cause);
      }
      const reason=cause==='CONTEXT_LIMIT'?'length':cause==='MODEL_ERROR'?'error':'stop';
      await f.handlers.agent_end({messages:[{role:'assistant',stopReason:reason,errorMessage:'sensitive provider payload'}]},f.ctx);
      await f.handlers.session_switch({},f.ctx);
    }
    const screens=scriptedUi(f,[starting('Recommendations'),'Back','Close']);
    await command('');
    expect(screens[1].labels.join(' ')).toContain(cause);
    expect(screens[1].labels.join(' ')).toContain('×2');
    expect(JSON.stringify(screens)).not.toContain('sensitive provider payload');
    expect((await tool({op:'learn'})).details.reviewedBatches).toBe(0);
    expect(f.notices.filter(n=>n.customType==='huimem-learn')).toHaveLength(2);
    await start(3);
    await tool({op:'learn',action:'complete',outcome:'nothing-durable',summary:'No lasting instruction.',records:[]});
    await f.handlers.agent_end(end,f.ctx);
    const next=scriptedUi(f,['Close']);await command('');
    expect(next[0].labels[0]).toBe('What was saved');
  }finally{f.clean();}
});

test('a checkout change invalidates a settled quality result without a model turn or rewriting the snapshot',async()=>{
  const f=fixture(),s=new MemoryStore(f.dir);try {
    mkdirSync(join(f.dir,'.git/logs'),{recursive:true});
    const path=join(f.dir,'rule.ts'),text='export const value = 5;';
    writeFileSync(path,text);
    s.commit('seed',[{id:'file-value',kind:'fact',status:'active',expectedVersion:0,text,source:s.fileSource('rule.ts',text)}],'Verified');
    const records=join(f.dir,'.memory/RECORDS.md');
    const screens=scriptedUi(f,[starting('Recommendations'),'Back','Close']);
    let line='';f.ctx.ui.setStatus=(_:string,t?:string)=>{line=t??'';};
    const turn=async(prompt:string)=>{await memoryBlock(f,prompt);await f.handlers.session_stop({},f.ctx);};
    await turn('First');expect(line).toContain('healthy');
    writeFileSync(path,'export const value = 7;');
    writeFileSync(join(f.dir,'.git/logs/HEAD'),'updated');
    await turn('After pull');expect(line).toContain('attention');
    await f.commands.huimem.handler('',f.ctx);
    expect(screens[1].labels.join(' ')).toMatch(/source|stale/i);
    writeFileSync(records,'Incoming snapshot from another machine');
    await turn('After update');expect(line).toContain('conflict');
    expect(readFileSync(records,'utf8')).toBe('Incoming snapshot from another machine');
    expect(f.notices.some(n=>n.customType==='huimem-learn')).toBe(false);
  }finally{s.close();f.clean();}
});

test.each(['Skip',undefined])('declining setup (%s) leaves an unrelated folder, OMP and personal permissions untouched',async(answer)=>{
  const f=fixture();try {
    rmSync(join(f.dir,'.memory'),{recursive:true});
    const screens=scriptedUi(f,[answer]);
    await f.commands.huimem.handler('',f.ctx);
    expect(screens[0].title).toContain(f.dir);
    expect(screens[0].labels).toContain('Skip');
    for(const path of ['.memory','.omp','AGENTS.md','.gitignore','Makefile','agent-profile/huimem/permissions.json'])
      expect(existsSync(join(f.dir,path))).toBe(false);
    expect(f.notices).toEqual([]);
  }finally{f.clean();}
});

test('a project switch while setup is open cannot enable either folder',async()=>{
  const f=fixture();try {
    rmSync(join(f.dir,'.memory'),{recursive:true});
    const other=join(f.dir,'other');mkdirSync(other);
    scriptedUi(f,[(labels:string[])=>{f.ctx.cwd=other;return labels[0];}]);
    await f.commands.huimem.handler('',f.ctx);
    for(const root of [f.dir,other]) expect(existsSync(join(root,'.memory'))).toBe(false);
  }finally{f.clean();}
});

test('guided setup enables bounded adaptive learning but neither launches a review nor submits a map prompt',async()=>{
  const f=fixture();try {
    rmSync(join(f.dir,'.memory'),{recursive:true});
    mkdirSync(join(f.dir,'.omp'));
    writeFileSync(join(f.dir,'.omp/config.yml'),'memory:\n  backend: local\nmodel: keep-me\n');
    writeFileSync(join(f.dir,'AGENTS.md'),'Existing project rules');
    const screens=scriptedUi(f,[starting('Enable with auto learning'),starting('Prepare project map')]);
    let draft='';
    f.ctx.ui.getEditorText=()=>draft;
    f.ctx.ui.setEditorText=(s:string)=>{draft=s;};
    await f.commands.huimem.handler('',f.ctx);
    const settings=JSON.parse(readFileSync(join(f.dir,'.memory/settings.json'),'utf8'));
    expect(settings).toMatchObject({enabled:true,autoLearnSmart:true,documents:['.memory/DESIGN.md']});
    expect(settings.autoLearnEvery).toBeGreaterThan(1);
    expect(settings.autoLearnTokenBudget).toBeGreaterThan(0);
    expect(readFileSync(join(f.dir,'AGENTS.md'),'utf8')).toBe('Existing project rules');
    const config=readFileSync(join(f.dir,'.omp/config.yml'),'utf8');
    expect(config).toContain("backend: 'off'");
    expect(config).toContain('model: keep-me');
    expect(draft).toContain('initmem');
    expect(screens[1].labels).toContain('Skip');
    expect(f.notices.some(n=>n.customType==='huimem-learn'||String(n.content??n).includes('Auto learning: OFF'))).toBe(false);
    expect(existsSync(join(f.dir,'agent-profile/huimem/permissions.json'))).toBe(false);
    expect(await memoryBlock(f,'Start project work')).toContain('Memory ready');
  }finally{f.clean();}
});

test('the first screen can initialize memory without learning, and RPC keeps the text and JSON reports', async () => {
  const f = fixture(); try {
    rmSync(join(f.dir, '.memory'), { recursive: true, force: true });
    const screens = scriptedUi(f, ['Enable memory only', 'Skip']);
    let draft='';
    f.ctx.ui.getEditorText=()=>draft;
    f.ctx.ui.setEditorText=(text:string)=>{draft=text;};
    await f.commands.huimem.handler('', f.ctx);
    expect(existsSync(join(f.dir, '.memory/MEMORY.md'))).toBe(true);
    expect(draft).toBe('');
    expect(existsSync(join(f.dir,'.memory/runtime'))).toBe(false);
    expect(JSON.parse(readFileSync(join(f.dir,'.memory/settings.json'),'utf8')).autoLearnEvery).toBe(0);
    expect(f.notices.some(n=>n.customType==='huimem-learn')).toBe(false);
    expect(f.notices.join('\n').match(/Auto learning: OFF/g)).toHaveLength(1);
    f.ctx.mode = 'rpc';
    const calls = screens.length;
    await f.commands.huimem.handler('', f.ctx);
    expect(screens.length).toBe(calls);
    expect(String(f.notices.at(-1)?.content ?? '')).toContain('huimem project memory');
    await f.commands.huimem.handler('status',f.ctx);
    expect(JSON.parse(f.notices.at(-1).content)).toMatchObject({records:0,episodes:0,architecture:{configured:false}});
    expect(f.notices.at(-1)).toMatchObject({customType:'project-memory-status',excludeFromContext:true});
  } finally { f.clean(); }
});

test('a failed settings write cannot activate memory or start a review',async()=>{
  const f=fixture();try {
    rmSync(join(f.dir,'.memory/MEMORY.md'));
    mkdirSync(join(f.dir,'.memory/settings.json'));
    scriptedUi(f,[starting('Enable with auto learning')]);
    await f.commands.huimem.handler('',f.ctx);
    expect(existsSync(join(f.dir,'.memory/MEMORY.md'))).toBe(false);
    expect(f.notices.map(String).join(' ')).toContain('settings.json');
    expect(existsSync(join(f.dir,'.memory/runtime'))).toBe(false);
  }finally{f.clean();}
});

test('project map preparation never replaces a draft typed during setup',async()=>{
  const f=fixture();try {
    rmSync(join(f.dir,'.memory'),{recursive:true});
    let draft='';
    scriptedUi(f,['Enable memory only',(labels:string[])=>{draft='Keep my next request';return labels[0];}]);
    f.ctx.ui.getEditorText=()=>draft;
    f.ctx.ui.setEditorText=(s:string)=>{draft=s;};
    await f.commands.huimem.handler('',f.ctx);
    expect(draft).toBe('Keep my next request');
    expect(existsSync(join(f.dir,'.memory/MEMORY.md'))).toBe(true);
  }finally{f.clean();}
});

test('resuming a disabled project preserves custom settings and never reruns setup',async()=>{
  const f=fixture();try {
    const settings=join(f.dir,'.memory/settings.json');
    const prior={enabled:false,autoLearnEvery:17,autoLearnSmart:true,autoLearnTokenBudget:81234,curator:'off',reminders:false,external:7};
    writeFileSync(settings,JSON.stringify(prior));
    const open=async(...answers:any[])=>{
      scriptedUi(f,answers);
      await f.commands.huimem.handler('',f.ctx);
    };
    await open('Skip');
    expect(existsSync(join(f.dir,'.memory/runtime'))).toBe(false);
    expect(JSON.parse(readFileSync(settings,'utf8'))).toEqual(prior);
    await open(starting('Resume memory'));
    await open(starting('Auto learning'),undefined,starting('Disable memory'),false,undefined);
    expect(JSON.parse(readFileSync(settings,'utf8'))).toMatchObject({...prior,enabled:true});
    expect(existsSync(join(f.dir,'AGENTS.md'))).toBe(false);
    await open(starting('Disable memory'),true);
    expect(JSON.parse(readFileSync(settings,'utf8'))).toMatchObject(prior);
    expect(await f.handlers.before_agent_start({prompt:'No capture'},f.ctx)).toBeUndefined();
    expect(existsSync(join(f.dir,'.memory/runtime'))).toBe(false);
  }finally{f.clean();}
});

test('a saved message review is optional; cancelling its preview and changing auto learning never drains the queue',async()=>{
  const f=fixture(),s=new MemoryStore(f.dir);try {
    s.capture('seed','user','Keep the queue intact.');
    const settings=join(f.dir,'.memory/settings.json');
    writeFileSync(settings,JSON.stringify({curator:'off',external:10}));
    const open=async(...answers:any[])=>{
      const screens=scriptedUi(f,[starting('Auto learning'),...answers]);
      await f.commands.huimem.handler('',f.ctx);
      return screens;
    };
    const preview=await open(starting('Review saved messages'),'Skip',undefined);
    expect(preview.some(screen=>screen.title.includes('1 model turn'))).toBe(true);
    expect(JSON.parse(readFileSync(settings,'utf8'))).toEqual({curator:'off',external:10});
    await open(starting('Enable auto learning'));
    const on=JSON.parse(readFileSync(settings,'utf8'));
    expect(on).toMatchObject({autoLearnSmart:true,curator:'off',external:10});
    expect(on.autoLearnTokenBudget).toBeGreaterThan(0);
    await open(starting('Turn off auto learning'));
    expect(JSON.parse(readFileSync(settings,'utf8'))).toMatchObject({autoLearnEvery:0,autoLearnTokenBudget:0});
    expect(f.notices.some(n=>n.customType==='huimem-learn')).toBe(false);
    await f.commands.huimem.handler('learn status',f.ctx);
    expect(JSON.parse(f.notices.at(-1).content)).toMatchObject({pendingSources:1,reviewedBatches:0});
  }finally{s.close();f.clean();}
});

test('the draft picker archives only the selected version after explicit approval',async()=>{
  const f=fixture(),s=new MemoryStore(f.dir);try {
    const text='Keep our shared cache.',episode=s.capture('seed','user',text);
    const record={kind:'fact',status:'proposed',text,source:{episode,quote:text},expectedVersion:0};
    s.commit('seed',[{...record,id:'first'},{...record,id:'second'},{...record,id:'confirmed',status:'active'}],'Seed');
    const choose=async(approve:boolean)=>{
      scriptedUi(f,['More','Learning and Wiki','Archive a proposal',starting('2.'),approve]);
      await f.commands.huimem.handler('',f.ctx);
    };
    await choose(false);
    expect(s.current('first')?.status).toBe('proposed');
    await choose(true);
    expect(s.current('first')?.status).toBe('retired');
    expect(s.current('second')?.status).toBe('proposed');
    expect(s.current('confirmed')?.status).toBe('active');
  }finally{s.close();f.clean();}
});

test('the saved memory view shows current versions, labels stale sources and hides archived entries',async()=>{
  const f=fixture(),s=new MemoryStore(f.dir);try {
    const quote='Use a local journal.',episode=s.capture('seed','user',quote);
    const record={id:'a',kind:'fact',status:'active',text:'Old text',source:{episode,quote},expectedVersion:0};
    s.commit('seed',[record,{...record,id:'draft',text:'Do not display',status:'proposed'}],'Seed');
    s.retireProposals([{id:'draft',version:1}]);
    const path=join(f.dir,'policy.txt');
    writeFileSync(path,'Version one');
    s.commit('next',[{...record,expectedVersion:1,text:'Updated journal'},
      {...record,id:'policy',text:'Version one',source:s.fileSource('policy.txt','Version one')}],'Update');
    writeFileSync(path,'Version two');
    const screens=scriptedUi(f,['What was saved',(labels:string[])=>labels.find(l=>l.includes('Updated journal'))]);
    await f.commands.huimem.handler('',f.ctx);
    const shown=screens[1].labels.join('\n');
    expect(shown).toContain('STALE');
    expect(shown).not.toMatch(/Old text|Do not display/);
    expect(f.notices.at(-1)).toMatchObject({excludeFromContext:true,content:expect.stringContaining(quote)});
    expect(s.current('a')?.version).toBe(2);
  } finally { s.close(); f.clean(); }
});

test('/huimem init enables memory in a bare project without copying the starter', async () => {
  const last = (f: any) => String(f.notices.at(-1)?.content ?? '');
  const f = fixture(); try {
    rmSync(join(f.dir, '.memory'), { recursive: true, force: true });
    await f.handlers.before_agent_start({ prompt: 'first' }, f.ctx);
    expect(await f.handlers.context({ messages: [] }, f.ctx)).toBeUndefined();
    const off = await f.tools.project_memory.execute('x', { op: 'status' }, null, null, f.ctx);
    expect(String(off.content[0].text)).toContain('/huimem');
    await f.commands.huimem.handler('', f.ctx);
    expect(last(f)).toContain('/huimem init');

    f.ctx.mode = 'tui';
    await f.commands.huimem.handler('init', f.ctx);
    expect(last(f)).toContain('Project memory ENABLED');
    expect(last(f)).toContain('/huimem → Auto learning');
    expect(f.notices.at(-1).excludeFromContext).toBe(true);
    for (const path of ['.memory/MEMORY.md', '.memory/todo.json', '.omp/config.yml', '.omp/RULES.md', 'AGENTS.md'])
      expect(existsSync(join(f.dir, path))).toBe(true);
    expect(readFileSync(join(f.dir, '.gitignore'), 'utf8')).toContain('.memory/runtime/');
    expect(existsSync(join(f.dir, '.memory/runtime'))).toBe(false);

    // ЗАМЕРЕНО 2026-10-19 на тестовом проекте с моделью ai1: стартовый набор создаёт
    // .memory/DESIGN.md, но канонического набора он не касался, и блок называл свой перечень
    // полным. Файл, созданный самим init, регистрируется сразу — записей, которые добавление
    // пометило бы STALE, в новом проекте ещё нет.
    expect(last(f)).toContain('.memory/DESIGN.md');
    expect(JSON.parse(readFileSync(join(f.dir, '.memory/settings.json'), 'utf8')).documents).toEqual(['.memory/DESIGN.md']);
    await f.handlers.before_agent_start({ prompt: 'second' }, f.ctx);
    const block = JSON.stringify(await f.handlers.context({ messages: [] }, f.ctx));
    expect(block).toContain('Memory ready');
    expect(block).toContain('.memory/DESIGN.md');
    await f.commands.huimem.handler('init', f.ctx);
    expect(last(f)).toContain('already enabled');
    expect(last(f)).toContain('Created: nothing');
    expect(last(f)).not.toContain('/huimem → Auto learning');
    // Повторный init не трогает набор: там, где записи уже есть, это решение пользователя.
    expect(last(f)).not.toContain('Canonical set:');
    expect(JSON.parse(readFileSync(join(f.dir, '.memory/settings.json'), 'utf8')).documents).toEqual(['.memory/DESIGN.md']);
  } finally { f.clean(); }
});
test('/huimem clamps an out-of-range limit and says so instead of failing quietly', async () => {
  const read = (dir: string) => JSON.parse(readFileSync(join(dir, '.memory/settings.json'), 'utf8'));
  const f = fixture(); try {
    const cmd = f.commands.huimem;
    await cmd.handler('recall 4000', f.ctx);
    expect(read(f.dir).recallBudget).toBe(4000);
    await cmd.handler('recall 99999', f.ctx);
    expect(read(f.dir).recallBudget).toBe(12000);
    expect(String(f.notices.at(-1)?.content ?? '')).toContain('12000');
    await cmd.handler('reset', f.ctx);
    expect(read(f.dir).recallBudget).toBe(LIMITS.recallBudget.default);
    await cmd.handler('нетакой', f.ctx);
    expect(String(f.notices.at(-1)?.content ?? '')).toContain('Unknown subcommand');
  } finally { f.clean(); }
});
// Обязательные записи задаёт только пользователь; модель не может снять их правкой файла.
test('/huimem require marks only existing active records, and the model cannot edit the list', async () => {
  const read = (dir: string) => JSON.parse(readFileSync(join(dir, '.memory/settings.json'), 'utf8'));
  const last = (f: any) => String(f.notices.at(-1)?.content ?? '');
  const f = fixture(); try {
    const s = new MemoryStore(f.dir);
    const quote = 'Ключи никогда не пишем в логи. Причина: утечки.';
    const episode = s.capture('seed', 'user', quote);
    s.commit('seed', [{ id: 'security-rule', kind: 'decision', status: 'accepted', expectedVersion: 0, text: quote,
      rationale: 'утечки', source: { episode, quote } } as any], 'seed');
    const e2 = s.capture('seed', 'user', 'Старое. Причина: было.');
    s.commit('seed2', [{ id: 'old', kind: 'decision', status: 'retired', expectedVersion: 0, text: 'old',
      rationale: 'было', source: { episode: e2, quote: 'Старое. Причина: было.' } } as any], 'seed');
    for (let i = 0; i < 12; i++) s.commit('seed-minor-' + i, [{ id: `minor-${String(i).padStart(2, '0')}`, kind: 'fact', status: 'active', expectedVersion: 0,
      text: `Отступ ${i} в конфиге.`, source: { episode, quote } } as any], 'seed');
    s.close();
    const cmd = f.commands.huimem;
    await cmd.handler('require nope', f.ctx);
    expect(last(f)).toContain('No record with id nope');
    expect(existsSync(join(f.dir, '.memory/settings.json'))).toBe(false);
    await cmd.handler('require old', f.ctx);
    expect(last(f)).toContain('retired');
    await cmd.handler('require security-rule', f.ctx);
    expect(read(f.dir).required).toEqual(['security-rule']);
    await cmd.handler('reset', f.ctx);
    expect(read(f.dir).required).toEqual(['security-rule']);
    await cmd.handler('', f.ctx);
    expect(last(f)).toContain('Required records:   security-rule');

    await f.handlers.before_agent_start({ prompt: 'Поправь отступы в конфиге' }, f.ctx);
    for (const path of ['.memory/settings.json', '.MEMORY/Settings.json'])
      expect((await f.handlers.tool_call({ toolName: 'write', input: { path } }, f.ctx))?.block).toBe(true);
    const delivered = async () => {
      const out: any = await f.handlers.context({ messages: [] }, f.ctx);
      const block = out.messages.find((m: any) => m.customType === 'project-memory-context').content as string;
      return { block, ids: block.split('\n').filter(l => l.startsWith('{')).map(l => JSON.parse(l).id) };
    };
    const normal = await delivered();
    expect(normal.ids[0]).toBe('security-rule');
    expect(normal.ids).toContain('minor-00');
    // Бюджет меньше самой короткой формы записи: правило не выдаётся, но названо.
    writeFileSync(join(f.dir, '.memory/settings.json'), JSON.stringify({ recallBudget: 500, required: ['security-rule'] }));
    const tiny = await delivered();
    expect(tiny.ids).not.toContain('security-rule');
    expect(tiny.block).toContain('REQUIRED records not shown in full: security-rule');

    await cmd.handler('unrequire security-rule', f.ctx);
    expect(read(f.dir).required).toEqual([]);
  } finally { f.clean(); }
});
test('configured injection limit actually bounds the injected block', async () => {
  const f = fixture(); try {
    writeFileSync(join(f.dir, '.memory/MEMORY.md'), '# Память проекта' + ' факт проекта.'.repeat(600));
    // Блок наполняют ЗАПИСИ, а не выдержка документов: с 2026-10-17 канонические файлы
    // перечисляются списком, и размер MEMORY.md на блок больше не влияет.
    const seed = new MemoryStore(f.dir);
    try {
      for (let i = 0; i < 6; i++) {
        const text = 'факт проекта номер ' + i + ': ' + 'подробность. '.repeat(30);
        const episode = seed.capture('seed', 'user', text);
        seed.commit('seed-' + i, [{ id: 'fact-' + i, kind: 'fact', status: 'active', expectedVersion: 0,
          text, source: { episode, quote: text } }], 'seeded ' + i);
      }
    } finally { seed.close(); }
    await f.handlers.before_agent_start({ prompt: 'факт' }, f.ctx);
    const wide: any = await f.handlers.context({ messages: [] }, f.ctx);
    const wideLen = wide.messages.find((m: any) => m.customType === 'project-memory-context').content.length;
    writeFileSync(join(f.dir, '.memory/settings.json'), JSON.stringify({ injectionLimit: LIMITS.injectionLimit.min }));
    await f.handlers.before_agent_start({ prompt: 'факт' }, f.ctx);
    const tight: any = await f.handlers.context({ messages: [] }, f.ctx);
    const tightLen = tight.messages.find((m: any) => m.customType === 'project-memory-context').content.length;
    expect(tightLen).toBeLessThanOrEqual(LIMITS.injectionLimit.min);
    expect(wideLen).toBeGreaterThan(tightLen);
    const s=new MemoryStore(f.dir);
    try {
      expect(s.lastContext().characters).toBe(tightLen);
      expect(s.lastContext().truncated).toBe(true);
    } finally { s.close(); }
    await f.commands.huimem.handler('context',f.ctx);
    expect(JSON.stringify(f.notices)).toContain('Last prepared memory block');
  } finally { f.clean(); }
});
test('a corrupt settings file falls back to defaults without breaking the turn', async () => {
  const f = fixture(); try {
    writeFileSync(join(f.dir, '.memory/settings.json'), 'это не json');
    await f.handlers.before_agent_start({ prompt: 'x' }, f.ctx);
    const out: any = await f.handlers.context({ messages: [] }, f.ctx);
    expect(JSON.stringify(out)).toContain('Memory ready');
    await f.commands.huimem.handler('', f.ctx);
    expect(String(f.notices.at(-1)?.content ?? '')).toContain(String(LIMITS.recallBudget.default));
  } finally { f.clean(); }
});

// Сокращения блока (audit/block-reduction-20260915). Приняты по предрегистрированному правилу: время чекпоинтов
// до минут и сжатый список источников ассистента. Откатаны (не прошли проверку на слабой модели) и закреплены
// тестом как действующие: ID эпизода и хода в статусе, полный источник у задач и фактов, шаблоны в выдержке.
test('the block keeps IDs, full sources and templates, with minute checkpoint times and a compact source list', async () => {
  const f = fixture(); try {
    const { initProject } = await import('../src/memory/starter');
    rmSync(join(f.dir, '.memory'), { recursive: true, force: true });
    initProject(f.dir);
    mkdirSync(join(f.dir, 'src'), { recursive: true });
    writeFileSync(join(f.dir, 'src/config.ts'), 'export const port = 8080;\n');
    const s = new MemoryStore(f.dir);
    const tq = 'Задача: экспорт счетов.', te = s.capture('seed', 'user', tq);
    s.commit('t', [{ id: 'task-export', kind: 'task', status: 'doing', expectedVersion: 0, text: 'Экспорт счетов', source: { episode: te, quote: tq } } as any], 'Следующий шаг: колонка НДС.');
    s.commit('f', [{ id: 'port', kind: 'fact', status: 'active', expectedVersion: 0, text: 'Порт 8080', source: s.fileSource('src/config.ts', 'port = 8080') } as any], 'факт');
    s.close();
    const ctxBlock = async () => (await f.handlers.context({ messages: [] }, f.ctx)).messages.find((m: any) => m.customType === 'project-memory-context').content as string;
    await f.handlers.before_agent_start({ prompt: 'Что дальше по экспорту счетов и какой порт?' }, f.ctx);
    let text = await ctxBlock();
    // Технические ID убраны из блока (audit/rules-status-20260915, вариант B); эпизод подставляется origin="user".
    expect(text).not.toContain('sourceEpisode=');
    expect(text).toMatch(/^Memory ready\n/);
    expect(text).not.toContain('Recent assistant sources');
    // Канонические файлы названы списком с размерами; их содержимое в блок не идёт (2026-10-17).
    expect(text).toContain('.memory/MEMORY.md — facts and constraints · ');
    expect(text).not.toContain('Формат факта:');
    const rows = text.split('\n').filter(l => l.startsWith('{"id"')).map(l => JSON.parse(l));
    expect(rows.find(r => r.id === 'task-export').source.episode).toBe(te);
    expect(rows.find(r => r.id === 'port').source.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(text).toMatch(/- task-export \[doing, matches this request; \d{4}-\d\d-\d\d \d\d:\d\d\]: Следующий шаг: колонка НДС\./);
    await f.handlers.message_end({ message: { role: 'assistant', content: 'Проверил порт.' } }, f.ctx);
    text = await ctxBlock();
    expect(text).toMatch(/Recent assistant sources \(your own messages: inferences only, and source\.answers for a reply to them; episode IDs\): [0-9a-f-]{36}\n/);
  } finally { f.clean(); }
});

// Проверка Claude структурированных ошибок Codex (40ffb13): настоящие отказы через инструмент, без записи.
const tableCounts = (dir: string) => {
  const s = new MemoryStore(dir);
  try { return ['versions', 'checkpoints'].map(t => (s.db.query(`SELECT COUNT(*) n FROM ${t}`).get() as any).n).join('/'); }
  finally { s.close(); }
};
test('real commit failures keep the legacy error, add a code-specific fix, and write nothing', async () => {
  const f = fixture(); try {
    const tool = f.tools.project_memory;
    await f.handlers.before_agent_start({ prompt: 'Используем SQLite. Причина: один файл.' }, f.ctx);
    const good = { id: 'db', kind: 'decision', status: 'accepted', expectedVersion: 0, text: 'SQLite', rationale: 'один файл', source: { origin: 'user', quote: 'Используем SQLite. Причина: один файл.' } };
    expect((await tool.execute('ok', { op: 'commit', summary: 's', changes: [good] }, null, null, f.ctx)).isError).not.toBe(true);
    const cases: [string, any][] = [
      // Другое содержимое по устаревшей версии; повтор того же содержимого — не конфликт.
      ['VERSION_CONFLICT', { ...good, text: 'PostgreSQL' }],
      ['MISSING_LINK', { ...good, id: 'orm', links: ['nope'] }],
      ['INVALID_STATUS', { ...good, id: 'x', kind: 'fact', status: 'accepted' }],
      ['SOURCE_ORIGIN_REQUIRED', { ...good, id: 'y', source: { quote: 'Используем SQLite. Причина: один файл.' } }],
      ['RATIONALE_SOURCE_REQUIRED', { ...good, id: 'z', rationale: 'выдуманная причина' }],
    ];
    for (const [code, change] of cases) {
      const before = tableCounts(f.dir);
      const r = await tool.execute(code, { op: 'commit', summary: 's', changes: [change] }, null, null, f.ctx);
      expect(r.isError).toBe(true);
      expect(r.details.code).toBe(code);
      expect(r.details.error.startsWith('Error: ' + code)).toBe(true);
      expect(r.content[0].text.startsWith(r.details.error + '\nFix: ')).toBe(true);
      expect(r.details.fix).not.toContain('Inspect the error');
      expect(r.details.target).toBe('project_memory.commit');
      expect(tableCounts(f.dir)).toBe(before);
    }
  } finally { f.clean(); }
});
test('off and paused memory return the envelope without writing; reads still work while paused', async () => {
  const f = fixture(); try {
    rmSync(join(f.dir, '.memory/MEMORY.md'));
    const off = await f.tools.project_memory.execute('off', { op: 'commit', summary: 's', changes: [] }, null, null, f.ctx);
    expect(off.details.error.startsWith('PROJECT_MEMORY_NOT_ENABLED')).toBe(true);
    expect(off.details.code).toBe('PROJECT_MEMORY_NOT_ENABLED');
    expect(off.details.fix).toContain('/huimem');
    expect(existsSync(join(f.dir, '.memory/runtime/state.sqlite'))).toBe(false);
    writeFileSync(join(f.dir, '.memory/MEMORY.md'), '# Память проекта');
    await f.handlers.before_agent_start({ prompt: 'Пауза' }, f.ctx);
    await f.commands.huimem.handler('pause', f.ctx);
    const before = tableCounts(f.dir);
    const paused = await f.tools.project_memory.execute('p', { op: 'commit', summary: 's', changes: [] }, null, null, f.ctx);
    expect(paused.details).toMatchObject({ code: 'COMMITS_PAUSED', target: 'project_memory.commit' });
    expect(paused.details.error.startsWith('COMMITS_PAUSED')).toBe(true);
    expect(tableCounts(f.dir)).toBe(before);
    expect((await f.tools.project_memory.execute('r', { op: 'status' }, null, null, f.ctx)).isError).not.toBe(true);
    const unknown = await f.tools.project_memory.execute('u', { op: 'bogus' }, null, null, f.ctx);
    expect(unknown.details.code).toBe('UNKNOWN_OPERATION');
    expect(unknown.details.fix).toContain('status, recall');
  } finally { f.clean(); }
});
test('a corrupt database is reported as an integrity failure and still blocks writes', async () => {
  const f = fixture(); try {
    mkdirSync(join(f.dir, '.memory/runtime'), { recursive: true });
    writeFileSync(join(f.dir, '.memory/runtime/state.sqlite'), 'corrupt db');
    await f.handlers.before_agent_start({ prompt: 'Work' }, f.ctx);
    const r = await f.tools.project_memory.execute('s', { op: 'status' }, null, null, f.ctx);
    expect(r.isError).toBe(true);
    expect(r.details.code).toBe('SQLITE_NOTADB');
    expect(r.details.fix).toContain('preserve the database');
    expect(r.details.fix).not.toContain('permissions');
    expect((await f.handlers.tool_call({ toolName: 'write', input: { path: 'src/a' } }, f.ctx)).block).toBe(true);
  } finally { f.clean(); }
});
test('the INVALID_STATUS hint lists exactly the statuses validation accepts', async () => {
  const f = fixture(); try {
    const { memoryToolError } = await import('../src/memory/errors');
    const fix = memoryToolError('INVALID_STATUS').details.fix;
    const listed: Record<string, string[]> = {};
    for (const part of fix.replace(/^[^:]*:\s*/, '').replace(/\.$/, '').split(';')) {
      const [kinds, statuses] = part.split('=').map(x => x.trim());
      for (const k of kinds.split('/')) listed[k.trim()] = statuses.split(',').map(x => x.trim());
    }
    expect(Object.keys(listed).sort()).toEqual(['decision', 'fact', 'navigation', 'procedure', 'task']);
    const s = new MemoryStore(f.dir);
    try {
      for (const [kind, statuses] of Object.entries(listed)) {
        for (const status of [...statuses, 'bogus']) {
          const quote = `Цитата ${kind} ${status}. Причина: основание.`, episode = s.capture('t', 'user', quote);
          const change: any = { id: `${kind}-${status}`, kind, status, text: quote, expectedVersion: 0, source: { episode, quote }, ...(kind === 'decision' ? { rationale: 'основание' } : {}) };
          let error = '';
          try { s.commit('t', [change], 's'); } catch (e) { error = String(e); }
          if (status === 'bogus') expect(error).toContain('INVALID_STATUS');
          else expect(error).not.toContain('INVALID_STATUS');
        }
      }
    } finally { s.close(); }
  } finally { f.clean(); }
});
}
