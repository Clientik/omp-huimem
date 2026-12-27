import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {MemoryStore} from '../src/memory/core';
import {diagnoseMemory,formatDoctor} from '../src/memory/doctor';
import {LIMITS} from '../src/memory/settings';

function fixture(fn:(dir:string)=>void) {
  const dir=mkdtempSync(join(import.meta.dir,'doctor-test-'));
  try {fn(dir);} finally {rmSync(dir,{recursive:true,force:true});}
}
function enable(dir:string) {
  mkdirSync(join(dir,'.memory'),{recursive:true});
  writeFileSync(join(dir,'.memory/MEMORY.md'),'# Project memory');
}
// Текст сообщения разный у каждой записи: одинаковые сообщения одной роли, записанные подряд,
// с 0.6.8 считаются одним эпизодом (повтор хода в OMP), и правка одного меняла бы все.
function seed(s:MemoryStore,id='fact',kind='fact',status='active') {
  return {id,kind,status,text:'Keep the current design',expectedVersion:0,dependsOn:[],
    source:{episode:s.capture('r','user',`Keep the current design (${id})`),quote:'Keep the current design'}};
}
const codes=(dir:string)=>diagnoseMemory(dir).issues.map(i=>i.code);

test('doctor does not create memory or initialize an enabled project',()=>fixture(dir=>{
  expect(codes(dir)).toEqual(['PROJECT_MEMORY_NOT_ENABLED']);
  expect(existsSync(join(dir,'.memory'))).toBe(false);
  enable(dir);
  expect(codes(dir)).toContain('MEMORY_DATABASE_MISSING');
  expect(existsSync(join(dir,'.memory/runtime'))).toBe(false);
}));

test('a checkout with an LFS pointer and local WAL needs offline reconciliation, not a blind pull',()=>fixture(dir=>{
  enable(dir);
  const runtime=join(dir,'.memory/runtime'),db=join(runtime,'state.sqlite');
  mkdirSync(runtime);
  const pointer=`version https://git-lfs.github.com/spec/v1\noid sha256:${'b'.repeat(64)}\nsize 98304\n`;
  writeFileSync(db,pointer);
  expect(codes(dir)).toContain('GIT_LFS_POINTER');
  writeFileSync(db+'-wal','local changes');
  const report=diagnoseMemory(dir,true),message=formatDoctor(report,true);
  expect(report.unavailable).toContain('database');
  expect(message).toContain('журнал');
  expect(message).not.toContain('git lfs pull');
  expect(readFileSync(db,'utf8')).toBe(pointer);
  expect(readFileSync(db+'-wal','utf8')).toBe('local changes');
  expect(existsSync(db+'-shm')).toBe(false);
}));

test('doctor warns about Git replacing live memory, but not for a transfer snapshot alone',()=>fixture(dir=>{
  enable(dir);
  const git=(...args:string[])=>execFileSync('git',['-C',dir,...args]);
  git('init','-q');
  const s=new MemoryStore(dir);
  try {s.commit('r',[seed(s)],'saved');} finally {s.close();}
  const db='.memory/runtime/state.sqlite',snapshot='.memory/transfer.huimem';
  writeFileSync(join(dir,snapshot),'snapshot');
  git('update-index','--add',snapshot);
  expect(codes(dir)).not.toContain('GIT_TRACKED_DATABASE');
  git('update-index','--add',db);
  const before=readFileSync(join(dir,'.git/index'));
  const issue=diagnoseMemory(dir).issues.find(i=>i.code==='GIT_TRACKED_DATABASE');
  expect(issue?.target).toBe(db);
  expect(issue?.fix).toContain('WAL');
  writeFileSync(join(dir,'.memory/RECORDS.md'),'Partially checked-out copy');
  const conflict=diagnoseMemory(dir).issues.find(i=>i.code==='PROJECTION_CONFLICT');
  expect(conflict?.fix).not.toContain('/huimem sync');
  expect(readFileSync(join(dir,'.memory/RECORDS.md'),'utf8')).toBe('Partially checked-out copy');
  expect(readFileSync(join(dir,'.git/index'))).toEqual(before);
  expect(formatDoctor(diagnoseMemory(dir,true),true)).toContain('GIT_TRACKED_DATABASE');
}));

test.each(['pending','conflict'])('doctor reports %s publication without publishing or touching stored state',state=>fixture(dir=>{
  enable(dir);
  const s=new MemoryStore(dir);
  try {s.commit('r',[seed(s)],'saved');} finally {s.close();}
  const file=join(dir,'.memory/RECORDS.md'),db=join(dir,'.memory/runtime/state.sqlite');
  if(state==='pending') rmSync(file); else writeFileSync(file,'Human correction');
  const before=readFileSync(db);
  expect(codes(dir)).toContain('PROJECTION_'+state.toUpperCase());
  expect(readFileSync(db).equals(before)).toBe(true);
  if(state==='pending') expect(existsSync(file)).toBe(false);
  else expect(readFileSync(file,'utf8')).toBe('Human correction');
}));

test('doctor combines missing sources and dependencies, required, ADR and task drift',()=>fixture(dir=>{
  enable(dir);
  writeFileSync(join(dir,'source.txt'),'Use the current adapter');
  const s=new MemoryStore(dir);
  try {
    s.commit('r',[
      {...seed(s,'file'),source:s.fileSource('source.txt','Use the current adapter')},
      seed(s,'basis'),
      {...seed(s,'dependent'),dependsOn:[{id:'basis'}]},
      seed(s,'task','task','todo'),seed(s,'registry-only','task','doing'),
    ],'saved');
    // Simulate incomplete restore; doctor must report it, never repair it.
    s.db.exec("DELETE FROM versions WHERE id='basis'; DELETE FROM episodes");
  } finally {s.close();}
  rmSync(join(dir,'source.txt'));
  mkdirSync(join(dir,'.memory/adr'));
  writeFileSync(join(dir,'.memory/adr/0001.md'),'# Legacy decision\nNo quoted basis');
  writeFileSync(join(dir,'.memory/settings.json'),JSON.stringify({required:['missing']}));
  writeFileSync(join(dir,'.memory/todo.json'),JSON.stringify({tasks:[{id:'task',status:'done'}]}));
  const report=diagnoseMemory(dir);
  expect(report.issues.find(i=>i.code==='STALE_RECORD' && i.target==='file')?.message).toContain('missing');
  expect(report.issues.find(i=>i.code==='STALE_RECORD' && i.target==='dependent')?.message).toContain('basis is missing');
  for(const code of ['EPISODE_EVIDENCE_INVALID','REQUIRED_UNAVAILABLE','ADR_WITHOUT_BASIS','TASK_STATE_DIFFERS','TASKS_NOT_IN_TODO'])
    expect(report.issues.map(i=>i.code)).toContain(code);
}));

test('invalid settings and task file do not hide independent ADR findings',()=>fixture(dir=>{
  enable(dir);
  writeFileSync(join(dir,'.memory/settings.json'),JSON.stringify({required:['кириллица']}));
  writeFileSync(join(dir,'.memory/todo.json'),JSON.stringify({tasks:[{id:'x',status:'active'}]}));
  mkdirSync(join(dir,'.memory/adr'));
  writeFileSync(join(dir,'.memory/adr/old.md'),'# Decision');
  const report=diagnoseMemory(dir);
  expect(report.unavailable).toContain('settings');
  expect(report.unavailable).toContain('task file');
  expect(report.issues.map(i=>i.code)).toContain('ADR_WITHOUT_BASIS');
}));

test('doctor and the normal store refuse a foreign non-empty SQLite schema',()=>fixture(dir=>{
  enable(dir);
  mkdirSync(join(dir,'.memory/runtime'),{recursive:true});
  const path=join(dir,'.memory/runtime/state.sqlite');
  const foreign=new Database(path);
  foreign.exec('CREATE TABLE foreign_data(value TEXT)');
  foreign.query('INSERT INTO foreign_data VALUES (?)').run('keep me');
  foreign.close();
  const before=readFileSync(path);
  const report=diagnoseMemory(dir);
  expect(report.issues.find(i=>i.target===path.replaceAll('\\','/'))?.code ?? report.issues.find(i=>i.code==='FOREIGN_SCHEMA')?.code).toBe('FOREIGN_SCHEMA');
  expect(()=>new MemoryStore(dir)).toThrow('FOREIGN_SCHEMA');
  expect(readFileSync(path).equals(before)).toBe(true);
}));

test('a meta table without a huimem schema marker is not initialized in place',()=>fixture(dir=>{
  enable(dir);
  mkdirSync(join(dir,'.memory/runtime'),{recursive:true});
  const path=join(dir,'.memory/runtime/state.sqlite');
  const foreign=new Database(path);
  foreign.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT)');
  foreign.query('INSERT INTO meta VALUES (?,?)').run('owner','other-app');
  foreign.close();
  const before=readFileSync(path);
  expect(diagnoseMemory(dir).issues.map(i=>i.code)).toContain('FOREIGN_SCHEMA');
  expect(()=>new MemoryStore(dir)).toThrow('FOREIGN_SCHEMA');
  expect(readFileSync(path).equals(before)).toBe(true);
}));

test('doctor names non-finite setting values without serializing Infinity as null',()=>fixture(dir=>{
  enable(dir);
  writeFileSync(join(dir,'.memory/settings.json'),' {"recallBudget":1e999} ');
  const issue=diagnoseMemory(dir).issues.find(i=>i.code==='SETTING_ADJUSTED');
  expect(issue?.message).toContain('Infinity');
  expect(issue?.message).not.toContain('null is not an integer');
}));

test('doctor reports a pending schema-one migration without migrating, and the normal store then migrates it',()=>fixture(dir=>{
  enable(dir);
  const s=new MemoryStore(dir);
  s.db.exec("DROP TABLE projection; UPDATE meta SET value='1' WHERE key='schema'");
  s.close();
  const path=join(dir,'.memory/runtime/state.sqlite'),before=readFileSync(path);
  const issue=diagnoseMemory(dir).issues.find(i=>i.target==='.memory/runtime/state.sqlite')!;
  expect(issue.code).toBe('SCHEMA_MIGRATION_PENDING');
  expect(issue.fix).toContain('normal OMP conversation');
  expect(issue.fix).not.toContain('compatible');
  expect(readFileSync(path).equals(before)).toBe(true);
  const db=new Database(path,{readonly:true});
  try {
    expect(db.query("SELECT value FROM meta WHERE key='schema'").get()).toEqual({value:'1'});
    expect(db.query("SELECT name FROM sqlite_master WHERE name='projection'").get()).toBeNull();
  } finally {db.close();}
  new MemoryStore(dir).close();
  expect(diagnoseMemory(dir).unavailable).not.toContain('database');
}));

test('doctor separates an uninitialized database file from an unknown schema',()=>fixture(dir=>{
  enable(dir);
  mkdirSync(join(dir,'.memory/runtime'));
  const path=join(dir,'.memory/runtime/state.sqlite');
  writeFileSync(path,'');
  expect(codes(dir)).toContain('SCHEMA_MIGRATION_PENDING');
  expect(readFileSync(path).length).toBe(0);
  rmSync(path);
  const s=new MemoryStore(dir);
  s.db.exec("UPDATE meta SET value='3' WHERE key='schema'");
  s.close();
  expect(codes(dir)).toContain('UNSUPPORTED_SCHEMA');
}));

test('read-only store rejects writes and doctor reports corrupt storage without replacing it',()=>fixture(dir=>{
  enable(dir);
  const writer=new MemoryStore(dir);writer.close();
  const reader=new MemoryStore(dir,{readOnly:true});
  try {expect(()=>reader.capture('r','user','Unexpected write')).toThrow();} finally {reader.close();}
  const path=join(dir,'.memory/runtime/state.sqlite');
  writeFileSync(path,'broken sqlite');
  const report=diagnoseMemory(dir);
  expect(report.unavailable).toContain('database');
  expect(report.issues.find(i=>i.target==='.memory/runtime/state.sqlite')?.fix).toContain('preserve the database');
  expect(readFileSync(path,'utf8')).toBe('broken sqlite');
}));

test('doctor reads committed data of an open writer without changing tables, and the writer continues',()=>fixture(dir=>{
  enable(dir);
  const writer=new MemoryStore(dir);
  try {
    writer.commit('r',[seed(writer,'first')],'saved');
    const tables=()=>(writer.db.query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as {name:string}[])
      .map(t=>JSON.stringify(writer.db.query(`SELECT * FROM "${t.name}"`).all())).join('\n');
    const before=tables();
    const report=diagnoseMemory(dir);
    expect(report.unavailable).toEqual([]);
    expect(report.issues.map(i=>i.code)).toEqual([]);
    expect(tables()).toBe(before);
    writer.commit('r2',[seed(writer,'second')],'after doctor');
  } finally {writer.close();}
  const reader=new MemoryStore(dir,{readOnly:true});
  try {expect(reader.inspectRecords().map(r=>r.id).sort()).toEqual(['first','second']);} finally {reader.close();}
}));

test('doctor explains transitive, retired and changed dependencies and invalid episode evidence',()=>fixture(dir=>{
  enable(dir);
  const s=new MemoryStore(dir);
  try {
    const veto='Reject polling: excessive network use.';
    s.commit('r',[seed(s,'c'),seed(s,'ret'),seed(s,'quoted'),
      {id:'veto',kind:'decision',status:'rejected',text:'Polling',rationale:'excessive network use',expectedVersion:0,
        source:{episode:s.capture('r','user',veto),quote:veto}},
      {...seed(s,'dec','decision','accepted'),rationale:'Keep the current design'}],'base');
    s.commit('r',[{...seed(s,'b'),dependsOn:[{id:'c'}]},{...seed(s,'x'),dependsOn:[{id:'ret'}]}],'mid');
    s.commit('r',[{...seed(s,'a'),dependsOn:[{id:'b'}]}],'top');
    s.commit('r',[{...seed(s,'c'),text:'Changed design',expectedVersion:1},{...seed(s,'ret','fact','retired'),expectedVersion:1}],'change');
    const episode=(id:string)=>s.current(id)!.source.episode!;
    s.db.query("UPDATE episodes SET text='Different wording' WHERE id=?").run(episode('quoted'));
    s.db.query("UPDATE episodes SET role='assistant' WHERE id=?").run(episode('dec'));
    s.db.query("UPDATE episodes SET role='assistant' WHERE id=?").run(episode('veto'));
  } finally {s.close();}
  const found=Object.fromEntries(diagnoseMemory(dir).issues.map(i=>[`${i.code}@${i.target}`,i.message]));
  expect(found['STALE_RECORD@a']).toBe('b is STALE (c changed: version 1 -> 2)');
  expect(found['STALE_RECORD@b']).toBe('c changed: version 1 -> 2');
  expect(found['STALE_RECORD@x']).toBe('ret was retired in version 2');
  expect(found['EPISODE_EVIDENCE_INVALID@quoted']).toBe('Saved quote is absent from its source episode.');
  expect(found['EPISODE_EVIDENCE_INVALID@dec']).toBe('Accepted decision no longer has a user source.');
  expect(found['EPISODE_EVIDENCE_INVALID@veto']).toBe('Rejected decision no longer has a user source.');
  expect(found['STALE_RECORD@ret']).toBeUndefined();
}));

test('failures of file-backed sections name the file and get a hint for that file',()=>fixture(dir=>{
  enable(dir);
  const errorFor=(path:string)=>diagnoseMemory(dir).issues.find(i=>i.severity==='error' && i.target===path);
  for(const [path,code] of [['.memory/settings.json','INVALID_SETTINGS'],['.memory/architecture.json','INVALID_POLICY'],['.memory/todo.json','INVALID_TODO']]) {
    writeFileSync(join(dir,path),'{broken');
    const issue=errorFor(path)!;
    expect(issue.code).toBe(code);
    expect(issue.message).toContain(path+' is not valid JSON');
    expect(issue.fix).toContain(path);
    rmSync(join(dir,path));
  }
  writeFileSync(join(dir,'.memory/architecture.json'),JSON.stringify({configured:true,rules:[{id:'no-files'}]}));
  expect(errorFor('.memory/architecture.json')?.fix).toContain('non-empty files array');
  rmSync(join(dir,'.memory/architecture.json'));
  mkdirSync(join(dir,'.memory/settings.json'));
  const folder=errorFor('.memory/settings.json')!;
  expect(folder.code).toBe('EISDIR');
  expect(folder.fix).toContain('directory stands where a file is expected');
}));

test('task drift keeps status conflicts per task and aggregates membership gaps',()=>fixture(dir=>{
  enable(dir);
  const s=new MemoryStore(dir);
  try {
    s.commit('r',[seed(s,'shared','task','doing'),seed(s,'fact-id'),
      ...Array.from({length:12},(_,i)=>seed(s,'reg-'+i,'task','todo')),seed(s,'old','task','retired')],'saved');
  } finally {s.close();}
  const todo=(tasks:{id:string;status:string}[])=>writeFileSync(join(dir,'.memory/todo.json'),JSON.stringify({tasks}));
  todo([{id:'shared',status:'done'},{id:'fact-id',status:'todo'},{id:'file-a',status:'todo'},{id:'file-b',status:'blocked'}]);
  const report=diagnoseMemory(dir);
  const by=(code:string)=>report.issues.filter(i=>i.code===code);
  expect(by('TASK_STATE_DIFFERS').map(i=>[i.target,i.message])).toEqual([['shared','todo.json: done; registry: doing.']]);
  expect(by('TASK_ID_KIND_DIFFERS').map(i=>i.message)).toEqual(['todo.json lists a task, but the registry record with this ID is a fact.']);
  expect(by('TASKS_NOT_IN_REGISTRY').map(i=>i.message)).toEqual(['2 todo.json task(s) have no registry record: file-a, file-b.']);
  const absent=by('TASKS_NOT_IN_TODO');
  expect(absent).toHaveLength(1);
  expect(absent[0].severity).toBe('warning');
  expect(absent[0].message).toBe('12 registry task(s) are absent from todo.json: reg-0, reg-1, reg-10, reg-11, reg-2, reg-3, reg-4, reg-5, reg-6, reg-7 and 2 more.');
  // The untouched starter file is informational, not a warning per registry task.
  todo([]);
  const starter=diagnoseMemory(dir).issues.filter(i=>i.code.startsWith('TASK'));
  expect(starter.map(i=>[i.severity,i.code])).toEqual([['info','TASKS_NOT_IN_TODO']]);
  expect(starter[0].message).toStartWith('13 registry task(s) are absent from the empty todo.json');
}));

test('out-of-range settings values are reported with the value in effect',()=>fixture(dir=>{
  enable(dir);
  writeFileSync(join(dir,'.memory/settings.json'),JSON.stringify({recallBudget:999999,injectionLimit:'big'}));
  const adjusted=diagnoseMemory(dir).issues.filter(i=>i.code==='SETTING_ADJUSTED').map(i=>i.message);
  expect(adjusted).toEqual(['recallBudget 999999 is not an integer within 500–12000; 12000 is used.',
    `injectionLimit "big" is not an integer within 3000–16000; ${LIMITS.injectionLimit.default} is used.`]);
  writeFileSync(join(dir,'.memory/settings.json'),JSON.stringify({recallBudget:4500,injectionLimit:8000}));
  expect(diagnoseMemory(dir).issues.some(i=>i.code==='SETTING_ADJUSTED')).toBe(false);
}));

test('architecture findings use forward-slash project paths',()=>fixture(dir=>{
  enable(dir);
  mkdirSync(join(dir,'src/ui'),{recursive:true});
  writeFileSync(join(dir,'src/ui/view.ts'),'import db from "server/db"');
  writeFileSync(join(dir,'.memory/architecture.json'),JSON.stringify({configured:true,rules:[{id:'ui-no-db',files:['src/**/*.ts'],forbidden:'server/db',reason:'UI uses API'}]}));
  expect(diagnoseMemory(dir).issues.find(i=>i.code==='ARCHITECTURE_FAILED')?.message).toBe('ui-no-db: src/ui/view.ts: UI uses API');
}));

test('one oversized ADR does not hide findings for the other ADRs',()=>fixture(dir=>{
  enable(dir);
  mkdirSync(join(dir,'.memory/adr'));
  for(let i=1;i<=3;i++) writeFileSync(join(dir,`.memory/adr/000${i}.md`),'# Decision');
  writeFileSync(join(dir,'.memory/adr/0000.md'),'# Large\n'+'x'.repeat(1024*1024+1));
  const report=diagnoseMemory(dir);
  expect(report.issues.filter(i=>i.code==='ADR_WITHOUT_BASIS')).toHaveLength(3);
  const large=report.issues.find(i=>i.code==='DOCTOR_FILE_TOO_LARGE')!;
  expect(large.target).toBe('.memory/adr/0000.md');
  expect(report.partial).toEqual(['ADR basis (1 of 4 unreadable)']);
  expect(report.checked).not.toContain('ADR basis');
}));

test('links in the ADR directory are named as not checked instead of being skipped silently',()=>fixture(dir=>{
  enable(dir);
  const outside=mkdtempSync(join(import.meta.dir,'doctor-outside-'));
  try {
    writeFileSync(join(outside,'external.md'),'# External');
    mkdirSync(join(dir,'.memory/adr'));
    writeFileSync(join(dir,'.memory/adr/inside.md'),'# Inside');
    symlinkSync(outside,join(dir,'.memory/adr/linked'),'junction');
    let fileLink=true;
    try {symlinkSync(join(outside,'external.md'),join(dir,'.memory/adr/external.md'),'file');} catch {fileLink=false;} // Windows without developer mode
    const report=diagnoseMemory(dir);
    const skipped=report.issues.filter(i=>i.code==='ADR_NOT_CHECKED').map(i=>i.target);
    expect(skipped).toEqual(fileLink ? ['.memory/adr/external.md','.memory/adr/linked'] : ['.memory/adr/linked']);
    expect(report.issues.filter(i=>i.code==='ADR_WITHOUT_BASIS').map(i=>i.target)).toEqual(['.memory/adr/inside.md']);
    expect(report.partial).toEqual([`ADR basis (${skipped.length} link(s) not followed)`]);
    expect(readFileSync(join(outside,'external.md'),'utf8')).toBe('# External');
    rmSync(join(dir,'.memory/adr'),{recursive:true,force:true});
    symlinkSync(outside,join(dir,'.memory/adr'),'junction');
    expect(diagnoseMemory(dir).issues.find(i=>i.code==='ADR_NOT_CHECKED')?.target).toBe('.memory/adr');
  } finally {rmSync(join(dir,'.memory/adr'),{recursive:true,force:true});rmSync(outside,{recursive:true,force:true});}
}));

test('formatter caps findings and explicitly reports incomplete sections',()=>{
  const report={checked:['settings'],partial:['ADR basis (1 of 2 unreadable)'],unavailable:['database'],issues:Array.from({length:51},(_,i)=>({
    severity:'warning' as const,code:'STALE_RECORD',target:'record-'+i,message:'Changed source',fix:'Recheck source',
  }))};
  const text=formatDoctor(report);
  expect(text).toContain('Partial: ADR basis (1 of 2 unreadable).');
  expect(text).toContain('Unavailable: database');
  expect(text).toContain('1 additional findings omitted');
  expect(text).not.toContain('record-50');
});
