import {existsSync,lstatSync,readFileSync,statSync} from 'node:fs';
import {resolve} from 'node:path';
import {MemoryStore,safePath,architectureCheck} from './core';
import {memoryToolError} from './errors';
import {listAdrs} from './adr-audit';
import {readBasis} from './provenance';
import {projectionStatus} from './projection';
import {readSettings,LIMITS} from './settings';
import {PLUGIN_VERSION,compareVersions} from './version';
import {learningNext} from './learning';
import { historyGap } from './project-entry';

const settingValue=(value:unknown) => typeof value==='number' && !Number.isFinite(value) ? String(value) : JSON.stringify(value);

export type DoctorIssue={severity:'error'|'warning'|'info';code:string;target:string;message:string;fix:string};
// partial: the section ran, but some of its inputs could not be read or were deliberately not followed.
export type DoctorReport={issues:DoctorIssue[];checked:string[];partial:string[];unavailable:string[]};

// This is an explicit diagnostic command, never a prompt hook. It opens the existing
// database read-only: no migrations, health writes, sync, capture or automatic repairs.
export function diagnoseMemory(root:string):DoctorReport {
  const report:DoctorReport={issues:[],checked:[],partial:[],unavailable:[]};
  const add=(severity:DoctorIssue['severity'],code:string,target:string,message:string,fix:string)=>
    report.issues.push({severity,code,target,message,fix});
  // read may call gap(note) when it completed without some of its inputs; the section is then reported as partial.
  // target names the file behind a file-backed section, so a failure points at what to open.
  const attempt=<T>(section:string,read:(gap:(note:string)=>void)=>T,target=section):T|undefined=>{
    try {
      const gaps:string[]=[];
      const value=read(note=>gaps.push(note));
      if(gaps.length) report.partial.push(`${section} (${gaps.join(', ')})`); else report.checked.push(section);
      return value;
    }
    catch(error) {
      const d=memoryToolError(error).details;
      report.unavailable.push(section);
      add('error',d.code,target,d.message,d.fix);
      return undefined;
    }
  };
  const text=(path:string)=>{
    const full=safePath(root,path);
    if(statSync(full).size>1024*1024) throw new Error('DOCTOR_FILE_TOO_LARGE: '+path);
    return readFileSync(full,'utf8');
  };
  const json=(path:string,code:string)=>{
    const raw=text(path);
    try {return JSON.parse(raw);} catch(error) {throw new Error(`${code}: ${path} is not valid JSON (${error instanceof Error ? error.message : String(error)})`);}
  };
  if(!existsSync(resolve(root,'.memory/MEMORY.md'))) {
    add('info','PROJECT_MEMORY_NOT_ENABLED','.memory/MEMORY.md','Project memory is not enabled.','Open /huimem in the intended project root to enable memory.');
    return report;
  }
  let records:ReturnType<MemoryStore['inspectRecords']>|undefined;
  if(existsSync(resolve(root,'.memory/runtime/state.sqlite'))) {
    let store:MemoryStore|undefined;
    try {
      store=attempt('database',()=>new MemoryStore(root,{readOnly:true}),'.memory/runtime/state.sqlite');
      if(store) {
        // Какая сборка писала в базу последней. Расхождение с запущенной — это ещё не поломка:
        // так выглядит момент после `omp plugin upgrade`, пока в проекте не прошёл обычный ход.
        attempt('plugin version',()=>{
          const writer=store!.writerVersion();
          const transition=store!.pendingUpgrade();
          if(transition && compareVersions(transition.from,transition.to)>0)
            add('warning','PLUGIN_DOWNGRADE','.memory/runtime/state.sqlite',
              `The plugin stamp went backwards from ${transition.from} to ${transition.to}. This can indicate mixed OMP builds, not necessarily a running process.`,
              'Check /huimem in all project windows and restart them with the same plugin version.');
          if(!writer) add('info','PLUGIN_VERSION_UNSTAMPED','.memory/runtime/state.sqlite',
            `This database carries no plugin version mark; running ${PLUGIN_VERSION}.`,
            'A version mark appears on the first normal OMP conversation after this upgrade. Nothing to repair.');
          else if(compareVersions(writer,PLUGIN_VERSION)<0) add('info','PLUGIN_UPGRADE_PENDING','.memory/runtime/state.sqlite',
            `This database was last stamped by ${writer}; running ${PLUGIN_VERSION}.`,
            'Send one message in this project: the mark updates and the model is told once what changed in the memory rules.');
          else if(compareVersions(writer,PLUGIN_VERSION)>0) add('info','PLUGIN_OLDER_THAN_DATABASE','.memory/runtime/state.sqlite',
            `This database was last stamped by ${writer}, which is newer than the running ${PLUGIN_VERSION}.`,
            'Data stays compatible while the schema matches; upgrade the plugin to get the behaviour that wrote it.');
        },'.memory/runtime/state.sqlite');
        records=attempt('records',()=>store!.inspectRecords());
        attempt('learning ledger',()=>{
          learningNext(store!); // Validate the immutable cursor anchor without reserving or writing work.
        },'.memory/runtime/state.sqlite');
        if(records) attempt('episode evidence',()=>{
          for(const row of records!) {
            if(row.data.status==='retired' || !row.data.source.episode) continue;
            const source=store!.episode(row.data.source.episode);
            const problem=!source ? 'Source episode is missing.'
              : typeof source.text!=='string' || !source.text.includes(row.data.source.quote) ? 'Saved quote is absent from its source episode.'
              : row.data.kind==='decision' && ['accepted','rejected'].includes(row.data.status) && source.role!=='user'
                ? `${row.data.status==='accepted'?'Accepted':'Rejected'} decision no longer has a user source.` : undefined;
            if(problem) add('warning','EPISODE_EVIDENCE_INVALID',row.id,problem,
              'Inspect the original message and record history. Restore verified evidence or explicitly revise the record; do not invent a replacement quote.');
          }
        });
        const projection=attempt('readable registry',()=>projectionStatus(store!.db,root));
        if(projection && (projection.state==='conflict' || projection.state==='pending'))
          add('warning','PROJECTION_'+projection.state.toUpperCase(),projection.path,projection.error ?? 'Readable registry is not synchronized.',
            'Preserve and reconcile any manual edits, then run /huimem sync. Doctor does not publish files.');
        if(projection?.state==='empty' && existsSync(resolve(root,'.memory/RECORDS.md')))
          add('warning','EXTERNAL_SNAPSHOT','.memory/RECORDS.md','The snapshot has no matching local registry.',
            'Keep the file separately. Check original documents or a verified database backup; do not import snapshots as evidence.');
      }
    } finally {store?.close();}
  } else {
    report.unavailable.push('database');
    add('warning','MEMORY_DATABASE_MISSING','.memory/runtime/state.sqlite','No memory database exists yet.',
      historyGap(root) ? 'Open /huimem to restore a trusted local backup or start from documents. Markdown is not a history backup.'
        : 'Start a normal OMP conversation in this project to initialize memory; doctor does not create a database.');
  }
  if(records) for(const r of records) {
    if(r.data.status!=='retired' && r.staleReasons.length)
      add('warning','STALE_RECORD',r.id,r.staleReasons.join('; '),'Recall this record and recheck its original sources before saving a corrected version.');
  }
  const settings=attempt('settings',()=>{
    if(existsSync(resolve(root,'.memory/settings.json'))) {
      const raw=json('.memory/settings.json','INVALID_SETTINGS');
      if(!raw || typeof raw!=='object' || Array.isArray(raw)) throw new Error('INVALID_SETTINGS: expected a JSON object');
      if(raw.required!==undefined && (!Array.isArray(raw.required) || raw.required.length>10 || raw.required.some((x:unknown)=>typeof x!=='string' || !/^[a-zA-Z0-9_.:/-]{1,100}$/.test(x))))
        throw new Error('INVALID_SETTINGS: required must contain at most 10 valid record IDs');
      // readSettings silently falls back to limits; say which value is actually in effect.
      const used=readSettings(root);
      for(const key of ['recallBudget','injectionLimit'] as const) {
        const l=LIMITS[key];
        if(raw[key]!==undefined && raw[key]!==used[key])
          add('warning','SETTING_ADJUSTED','.memory/settings.json',
            `${key} ${settingValue(raw[key])} is not an integer within ${l.min}–${l.max}; ${used[key]} is used.`,
            `Set ${key} with /huimem ${key==='recallBudget' ? 'recall' : 'limit'} or the settings screen, which apply the same limits.`);
      }
    }
    return readSettings(root);
  },'.memory/settings.json');
  if(settings && !settings.enabled)
    add('info','PROJECT_MEMORY_OFF','.memory/settings.json','Memory is switched off in this project; nothing is injected, recorded or saved.',
      'Open /huimem and select Resume memory. Saved records and files are untouched while it is off.');
  // Добавленный документ, которого нет на диске, меняет хеш набора и делает записи STALE
  // без видимой причины: пусть это будет названо.
  if(settings) for(const path of settings.documents) {
    if(!existsSync(resolve(root,path)))
      add('warning','DOCUMENT_MISSING',path,'A document added to the canonical set does not exist.',
        'Create the file or drop it with /huimem exclude <path>. While it is missing it counts as empty in the set hash.');
  }
  if(records && settings) for(const id of settings.required) {
    const row=records.find(r=>r.id===id);
    if(!row || row.data.status==='retired') add('warning','REQUIRED_UNAVAILABLE',id,row ? 'Required record is retired.' : 'Required record is missing.',
      'Review the required list with /huimem require. Restore the intended record or explicitly unrequire it.');
  }
  // Each ADR is read on its own: one oversized or unreadable document must not hide findings for the others.
  attempt('ADR basis',gap=>{
    // listAdrs skips links on purpose (a write through them would leave the project); name them instead of hiding them.
    const dir=resolve(root,'.memory/adr');
    const links=!existsSync(dir) ? [] : lstatSync(dir).isSymbolicLink() ? ['.memory/adr']
      : [...new Bun.Glob('.memory/adr/**').scanSync({cwd:root,onlyFiles:false,followSymlinks:false})]
        .map(p=>p.split('\\').join('/')).filter(p=>lstatSync(resolve(root,p)).isSymbolicLink()).sort();
    for(const link of links)
      add('warning','ADR_NOT_CHECKED',link,'Link in the ADR directory is not followed; documents behind it are not checked.',
        'Keep project ADRs as regular files inside .memory/adr, or move the link out of that directory.');
    if(links.length) gap(`${links.length} link(s) not followed`);
    const paths=listAdrs(root);
    let unreadable=0;
    for(const path of paths) {
      try {
        if(!readBasis(text(path)).section)
          add('warning','ADR_WITHOUT_BASIS',path,'No basis section is present.',
            'Run /huimem adr-audit to inspect possible migration. Existing basis sections are not authenticated by doctor.');
      } catch(error) {
        unreadable++;
        const d=memoryToolError(error).details;
        add('error',d.code,path,d.message,d.fix);
      }
    }
    if(unreadable) gap(`${unreadable} of ${paths.length} unreadable`);
  },'.memory/adr');
  if(existsSync(resolve(root,'.memory/architecture.json'))) attempt('architecture',()=>{
    const result=architectureCheck(root,json('.memory/architecture.json','INVALID_POLICY'));
    if(result.configured && !result.ok) for(const failure of result.failures)
      add('warning','ARCHITECTURE_FAILED','.memory/architecture.json',failure,'Inspect /huimem arch and reconcile the code with the project policy.');
  },'.memory/architecture.json');
  if(existsSync(resolve(root,'.memory/todo.json'))) attempt('task file',()=>{
    const todo=json('.memory/todo.json','INVALID_TODO');
    if(!Array.isArray(todo?.tasks)) throw new Error('INVALID_TODO: expected a tasks array');
    const seen=new Set<string>(),fileOnly:string[]=[];
    for(const task of todo.tasks) {
      if(typeof task?.id!=='string' || !task.id || !['todo','doing','done','blocked','retired'].includes(task.status))
        throw new Error('INVALID_TODO: each task needs an id and a valid task status');
      if(seen.has(task.id)) throw new Error('INVALID_TODO: duplicate task ID '+task.id);
      seen.add(task.id);
      if(!records) continue;
      const row=records.find(r=>r.id===task.id);
      if(row && row.data.kind!=='task')
        add('warning','TASK_ID_KIND_DIFFERS',task.id,`todo.json lists a task, but the registry record with this ID is a ${row.data.kind}.`,
          'Check which item the ID should name; rename one of them intentionally. Neither copy is changed automatically.');
      else if(!row) fileOnly.push(task.id);
      else if(row.data.status!==task.status)
        add('warning','TASK_STATE_DIFFERS',task.id,`todo.json: ${task.status}; registry: ${row.data.status}.`,
          'Compare todo.json with the task record and its source; reconcile intentionally. Neither copy is overwritten automatically.');
    }
    if(!records) return;
    // Membership gaps are aggregated: the plugin does not sync the two task lists, so per-ID findings would
    // crowd status conflicts out of the 50-finding output in any project that only uses one of them.
    const listed=(ids:string[])=>ids.slice(0,10).join(', ')+(ids.length>10 ? ` and ${ids.length-10} more` : '');
    if(fileOnly.length)
      add('warning','TASKS_NOT_IN_REGISTRY','.memory/todo.json',`${fileOnly.length} todo.json task(s) have no registry record: ${listed(fileOnly)}.`,
        'Decide whether these tasks should be saved as task records; doctor does not synchronize the two representations.');
    const registryOnly=records.filter(r=>r.data.kind==='task' && r.data.status!=='retired' && !seen.has(r.id)).map(r=>r.id);
    if(registryOnly.length)
      add(seen.size ? 'warning' : 'info','TASKS_NOT_IN_TODO','.memory/todo.json',
        `${registryOnly.length} registry task(s) are absent from ${seen.size ? '' : 'the empty '}todo.json: ${listed(registryOnly)}.`,
        'Decide whether these tasks belong in the task file; doctor does not synchronize the two representations.');
  },'.memory/todo.json');
  else if(records?.some(r=>r.data.kind==='task' && r.data.status!=='retired'))
    add('warning','TODO_FILE_MISSING','.memory/todo.json','Registry tasks exist but the task file is absent.','Review the project task-file convention before recreating it.');
  // Вопросы без ответа — состояние работы, а не замечание: их называют, чтобы «ждём пользователя»
  // было видно в диагностике так же, как в блоке, а не только в прозе документов.
  const open=records?.filter(r=>r.data.kind==='question' && r.data.status==='open').map(r=>r.id) ?? [];
  if(open.length)
    add('info','QUESTIONS_OPEN','registry',`${open.length} question(s) are waiting for the user: ${open.slice(0,10).join(', ')}${open.length>10 ? ` and ${open.length-10} more` : ''}.`,
      'Ask them, then save each question again as answered with links to the records the answer produced, or as dropped.');
  const answered=records?.filter(r=>r.data.kind==='question' && r.data.status==='answered' && !r.data.links?.length).map(r=>r.id) ?? [];
  if(answered.length)
    add('warning','ANSWER_WITHOUT_RECORD','registry',`${answered.length} answered question(s) link to no record: ${answered.slice(0,10).join(', ')}.`,
      'An answer that changed nothing in the registry is lost on the next session: save what it decided, or say in the question text that it changed nothing.');
  return report;
}

export function formatDoctor(report:DoctorReport):string {
  const issues=report.issues.slice(0,50);
  return [
    // ЗАМЕРЕНО 2026-10-19 на живом HUICAD (audit/huicad-after-0.6.7): op=doctor вышел в 0.6.7 и
    // не был вызван ни разу — за день пять запусков через `bun -e` с импортом doctor.ts, потому
    // что этот способ модель 15 октября записала в MEMORY.md как факт. Рукописная память держится
    // дольше однократной сводки, поэтому операция называется там, где человек и модель видят отчёт.
    'huimem doctor — diagnostic only; no repairs applied. The model runs the same report with project_memory op=doctor; importing doctor.ts through bun -e is never needed.',
    report.issues.length ? `${report.issues.length} finding(s).` : 'No findings in the completed checks; this is not a guarantee of semantic correctness.',
    `Checked: ${report.checked.join(', ') || 'none'}.`,
    ...(report.partial.length ? ['Partial: '+report.partial.join(', ')+'.'] : []),
    ...(report.unavailable.length ? ['Unavailable: '+report.unavailable.join(', ')+'.'] : []),
    ...issues.map(i=>`${i.severity.toUpperCase()} ${i.code} — ${i.target}\n  ${i.message}\n  Fix: ${i.fix}`),
    ...(report.issues.length>issues.length ? [`${report.issues.length-issues.length} additional findings omitted; address the listed issues and rerun.`] : []),
  ].join('\n');
}
