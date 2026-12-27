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
import { historyGap, LFS_POINTER } from './project-entry';
import { tracksDatabase } from './push-guard';

const settingValue=(value:unknown) => typeof value==='number' && !Number.isFinite(value) ? String(value) : JSON.stringify(value);

export type DoctorIssue={severity:'error'|'warning'|'info';code:string;target:string;message:string;fix:string};
// partial: the section ran, but some of its inputs could not be read or were deliberately not followed.
export type DoctorReport={issues:DoctorIssue[];checked:string[];partial:string[];unavailable:string[]};

// This is an explicit diagnostic command, never a prompt hook. It opens the existing
// database read-only: no migrations, health writes, sync, capture or automatic repairs.
export function diagnoseMemory(root:string,ru=false):DoctorReport {
  const t=(en:string,translated:string)=>ru?translated:en;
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
      add('error',d.code,target,t(d.message,'Не удалось завершить проверку: '+d.message),t(d.fix,'Проверьте доступ и формат данных. Не заменяйте оригиналы без резервной копии.'));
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
    add('info','PROJECT_MEMORY_NOT_ENABLED','.memory/MEMORY.md',t('Project memory is not enabled.','Память проекта не подключена.'),
      t('Open /huimem in the intended project root to enable memory.','Откройте /huimem в корне нужного проекта.'));
    return report;
  }
  // A clean checkout says nothing about SQLite's open handles or its WAL.
  // Keep this ahead of per-record findings, which may fill the report limit.
  const tracked=existsSync(resolve(root,'.git')) && tracksDatabase(root);
  if(tracked===undefined) report.unavailable.push('Git');
  if(tracked) add('warning','GIT_TRACKED_DATABASE','.memory/runtime/state.sqlite',
    t('Git tracks the live database. Even a fast-forward pull can partially update this checkout while OMP is running.',
      'Git отслеживает рабочую базу. Даже pull --ff-only может обновить только часть файлов.'),
    t('Fetch only. Close all OMP writers, preserve runtime with WAL on both devices, then compare copies in /huimem → More → Transfer memory.',
      'Допустим только fetch. Закройте все окна проекта, сохраните runtime с WAL на обеих машинах. Сверка копий: /huimem → Ещё → Перенос памяти.'));
  let records:ReturnType<MemoryStore['inspectRecords']>|undefined;
  const gap=historyGap(root);
  if(gap==='sidecars') {
    report.unavailable.push('database');
    add('error','SQLITE_SIDECARS','.memory/runtime',t('Found SQLite journals without their database.','Найдены журналы SQLite без исходной базы.'),
      t('Close all writers. Preserve the entire runtime and compare offline copies before downloading or restoring a database.',
        'Закройте пишущие сессии. Сохраните весь runtime и сравните копии до загрузки или восстановления базы.'));
  } else if(gap==='lfs') {
    report.unavailable.push('database');
    add('error','GIT_LFS_POINTER','.memory/runtime/state.sqlite',t(LFS_POINTER,'Вместо базы найден указатель Git LFS.'),
      t('Preserve local journals, close OMP and fetch the actual database with git lfs pull.','Сохраните локальные журналы, закройте OMP и загрузите базу через git lfs pull.'));
  } else if(existsSync(resolve(root,'.memory/runtime/state.sqlite'))) {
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
              t(`The plugin stamp went backwards from ${transition.from} to ${transition.to}. This can indicate mixed OMP builds, not necessarily a running process.`,
                `Метка версии понизилась с ${transition.from} до ${transition.to}. Возможны разные сборки.`),
              t('Check /huimem in all project windows and restart them with the same plugin version.','Сверьте версии через /huimem и перезапустите все окна с одной версией.'));
          if(!writer) add('info','PLUGIN_VERSION_UNSTAMPED','.memory/runtime/state.sqlite',
            t(`This database carries no plugin version mark; running ${PLUGIN_VERSION}.`,`База без метки версии. Запущена ${PLUGIN_VERSION}.`),
            t('A version mark appears on the first normal OMP conversation after this upgrade. Nothing to repair.','Метка появится после обычного сообщения. Исправления не нужны.'));
          else if(compareVersions(writer,PLUGIN_VERSION)<0) add('info','PLUGIN_UPGRADE_PENDING','.memory/runtime/state.sqlite',
            t(`This database was last stamped by ${writer}; running ${PLUGIN_VERSION}.`,`Последняя запись в базу: ${writer}. Запущена ${PLUGIN_VERSION}.`),
            t('Send one message in this project: the mark updates and the model is told once what changed in the memory rules.','Отправьте сообщение в проекте. Метка обновится, модель один раз получит изменения правил.'));
          else if(compareVersions(writer,PLUGIN_VERSION)>0) add('info','PLUGIN_OLDER_THAN_DATABASE','.memory/runtime/state.sqlite',
            t(`This database was last stamped by ${writer}, which is newer than the running ${PLUGIN_VERSION}.`,`База записана более новой версией ${writer}. Запущена ${PLUGIN_VERSION}.`),
            t('Data stays compatible while the schema matches; upgrade the plugin to get the behaviour that wrote it.','При совпадении схемы данные совместимы. Обновите плагин до той же версии.'));
        },'.memory/runtime/state.sqlite');
        records=attempt('records',()=>store!.inspectRecords());
        attempt('learning ledger',()=>{
          learningNext(store!); // Validate the immutable cursor anchor without reserving or writing work.
        },'.memory/runtime/state.sqlite');
        if(records) attempt('episode evidence',()=>{
          for(const row of records!) {
            if(row.data.status==='retired' || !row.data.source.episode) continue;
            const source=store!.episode(row.data.source.episode);
            const problem=!source ? t('Source episode is missing.','Нет исходного сообщения.')
              : typeof source.text!=='string' || !source.text.includes(row.data.source.quote) ? t('Saved quote is absent from its source episode.','Цитата не найдена в исходном сообщении.')
              : row.data.kind==='decision' && ['accepted','rejected'].includes(row.data.status) && source.role!=='user'
                ? t(`${row.data.status==='accepted'?'Accepted':'Rejected'} decision no longer has a user source.`,'Решение больше не подтверждено сообщением пользователя.') : undefined;
            if(problem) add('warning','EPISODE_EVIDENCE_INVALID',row.id,problem,
              t('Inspect the original message and record history. Restore verified evidence or explicitly revise the record; do not invent a replacement quote.','Сверьте оригинал и историю записи. Восстановите подтверждение или исправьте запись, не придумывая цитату.'));
          }
        });
        const projection=attempt('readable registry',()=>projectionStatus(store!.db,root));
        if(tracked && projection?.state==='conflict')
          add('warning','PROJECTION_CONFLICT',projection.path,
            t('The readable registry differs from the Git-tracked database.','Текстовый реестр расходится с рабочей базой в Git.'),
            t('Preserve both versions. Check for an interrupted checkout and compare the local backup in /huimem → More → Transfer memory before any sync.',
              'Сохраните обе версии. Проверьте, не прервалось ли обновление Git. До синхронизации сравните локальную копию в /huimem → Ещё → Перенос памяти.'));
        else if(projection && (projection.state==='conflict' || projection.state==='pending'))
          add('warning','PROJECTION_'+projection.state.toUpperCase(),projection.path,t(projection.error ?? 'Readable registry is not synchronized.','Текстовая копия реестра не синхронизирована.'),
            t('Preserve and reconcile any manual edits, then run /huimem sync. Doctor does not publish files.','Сохраните и согласуйте ручные правки, затем выполните /huimem sync. Диагностика не публикует файлы.'));
        if(projection?.state==='empty' && existsSync(resolve(root,'.memory/RECORDS.md')))
          add('warning','EXTERNAL_SNAPSHOT','.memory/RECORDS.md',t('The snapshot has no matching local registry.','Для этого файла нет соответствующего локального реестра.'),
            t('Keep the file separately. Check original documents or a verified database backup; do not import snapshots as evidence.','Сохраните файл отдельно. Сверьте оригиналы или проверенную копию базы. Не используйте пересказ как источник.'));
      }
    } finally {store?.close();}
  } else {
    report.unavailable.push('database');
    add('warning','MEMORY_DATABASE_MISSING','.memory/runtime/state.sqlite',t('No memory database exists yet.','Локальной базы памяти ещё нет.'),
      gap ? t('Open /huimem to restore a trusted local backup or start from documents. Markdown is not a history backup.','Откройте /huimem и восстановите доверенную копию или начните с документов. Markdown не заменяет историю.')
        : t('Start a normal OMP conversation in this project to initialize memory; doctor does not create a database.','Для создания базы отправьте обычное сообщение в OMP. Диагностика базу не создаёт.'));
  }
  if(records) for(const r of records) {
    if(r.data.status!=='retired' && r.staleReasons.length)
      add('warning','STALE_RECORD',r.id,t(r.staleReasons.join('; '),'Запись устарела. Изменились источники или зависимости.'),
        t('Recall this record and recheck its original sources before saving a corrected version.','Откройте запись и сверьте оригиналы перед сохранением новой версии.'));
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
            t(`${key} ${settingValue(raw[key])} is not an integer within ${l.min}–${l.max}; ${used[key]} is used.`,`${key}: вместо ${settingValue(raw[key])} используется ${used[key]}. Нужное целое число: ${l.min}–${l.max}.`),
            t(`Set ${key} with /huimem ${key==='recallBudget' ? 'recall' : 'limit'} or the settings screen, which apply the same limits.`,`Настройте ${key} через /huimem.`));
      }
    }
    return readSettings(root);
  },'.memory/settings.json');
  if(settings && !settings.enabled)
    add('info','PROJECT_MEMORY_OFF','.memory/settings.json',t('Memory is switched off in this project; nothing is injected, recorded or saved.','Память выключена. Контекст не подставляется, запись остановлена.'),
      t('Open /huimem and select Resume memory. Saved records and files are untouched while it is off.','Возобновите память через /huimem. При отключении данные не удаляются.'));
  // Добавленный документ, которого нет на диске, меняет хеш набора и делает записи STALE
  // без видимой причины: пусть это будет названо.
  if(settings) for(const path of settings.documents) {
    if(!existsSync(resolve(root,path)))
      add('warning','DOCUMENT_MISSING',path,t('A document added to the canonical set does not exist.','Документ из обязательного набора не найден.'),
        t('Create the file or drop it with /huimem exclude <path>. While it is missing it counts as empty in the set hash.','Создайте файл или исключите его через /huimem exclude <путь>. Пока он не найден, учитывается как пустой.'));
  }
  if(records && settings) for(const id of settings.required) {
    const row=records.find(r=>r.id===id);
    if(!row || row.data.status==='retired') add('warning','REQUIRED_UNAVAILABLE',id,row ? t('Required record is retired.','Обязательная запись выведена из обращения.') : t('Required record is missing.','Обязательная запись не найдена.'),
      t('Review the required list with /huimem require. Restore the intended record or explicitly unrequire it.','Сверьте список через /huimem. Восстановите запись или уберите её из обязательных.'));
  }
  // Each ADR is read on its own: one oversized or unreadable document must not hide findings for the others.
  attempt('ADR basis',gap=>{
    // listAdrs skips links on purpose (a write through them would leave the project); name them instead of hiding them.
    const dir=resolve(root,'.memory/adr');
    const links=!existsSync(dir) ? [] : lstatSync(dir).isSymbolicLink() ? ['.memory/adr']
      : [...new Bun.Glob('.memory/adr/**').scanSync({cwd:root,onlyFiles:false,followSymlinks:false})]
        .map(p=>p.split('\\').join('/')).filter(p=>lstatSync(resolve(root,p)).isSymbolicLink()).sort();
    for(const link of links)
      add('warning','ADR_NOT_CHECKED',link,t('Link in the ADR directory is not followed; documents behind it are not checked.','Документы за ссылкой в каталоге ADR не проверены.'),
        t('Keep project ADRs as regular files inside .memory/adr, or move the link out of that directory.','Храните ADR как обычные файлы в .memory/adr или вынесите ссылку из каталога.'));
    if(links.length) gap(t(`${links.length} link(s) not followed`,`пропущено ссылок: ${links.length}`));
    const paths=listAdrs(root);
    let unreadable=0;
    for(const path of paths) {
      try {
        if(!readBasis(text(path)).section)
          add('warning','ADR_WITHOUT_BASIS',path,t('No basis section is present.','Нет раздела с основаниями решения.'),
            t('Run /huimem adr-audit to inspect possible migration. Existing basis sections are not authenticated by doctor.','Проверьте варианты переноса через /huimem adr-audit. Подлинность существующих оснований не проверяется.'));
      } catch(error) {
        unreadable++;
        const d=memoryToolError(error).details;
        add('error',d.code,path,t(d.message,'Не удалось прочитать ADR.'),t(d.fix,'Проверьте размер, формат и доступность файла.'));
      }
    }
    if(unreadable) gap(t(`${unreadable} of ${paths.length} unreadable`,`не читаются: ${unreadable} из ${paths.length}`));
  },'.memory/adr');
  if(existsSync(resolve(root,'.memory/architecture.json'))) attempt('architecture',()=>{
    const result=architectureCheck(root,json('.memory/architecture.json','INVALID_POLICY'));
    if(result.configured && !result.ok) for(const failure of result.failures)
      add('warning','ARCHITECTURE_FAILED','.memory/architecture.json',failure,t('Inspect /huimem arch and reconcile the code with the project policy.','Сверьте код с правилами проекта через /huimem arch.'));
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
        add('warning','TASK_ID_KIND_DIFFERS',task.id,t(`todo.json lists a task, but the registry record with this ID is a ${row.data.kind}.`,`В todo.json это задача, в реестре тип записи — ${row.data.kind}.`),
          t('Check which item the ID should name; rename one of them intentionally. Neither copy is changed automatically.','Сверьте ID и при необходимости переименуйте одну из записей. Автозамены нет.'));
      else if(!row) fileOnly.push(task.id);
      else if(row.data.status!==task.status)
        add('warning','TASK_STATE_DIFFERS',task.id,`todo.json: ${task.status}; ${t('registry','реестр')}: ${row.data.status}.`,
          t('Compare todo.json with the task record and its source; reconcile intentionally. Neither copy is overwritten automatically.','Сверьте todo.json с задачей и её источником, согласуйте состояние вручную.'));
    }
    if(!records) return;
    // Membership gaps are aggregated: the plugin does not sync the two task lists, so per-ID findings would
    // crowd status conflicts out of the 50-finding output in any project that only uses one of them.
    const listed=(ids:string[])=>ids.slice(0,10).join(', ')+(ids.length>10 ? t(` and ${ids.length-10} more`,` и ещё ${ids.length-10}`) : '');
    if(fileOnly.length)
      add('warning','TASKS_NOT_IN_REGISTRY','.memory/todo.json',t(`${fileOnly.length} todo.json task(s) have no registry record: `,`Задачи только в todo.json (${fileOnly.length}): `)+listed(fileOnly)+'.',
        t('Decide whether these tasks should be saved as task records; doctor does not synchronize the two representations.','Решите, нужны ли эти задачи в реестре. Автосинхронизации нет.'));
    const registryOnly=records.filter(r=>r.data.kind==='task' && r.data.status!=='retired' && !seen.has(r.id)).map(r=>r.id);
    if(registryOnly.length)
      add(seen.size ? 'warning' : 'info','TASKS_NOT_IN_TODO','.memory/todo.json',
        t(`${registryOnly.length} registry task(s) are absent from ${seen.size ? '' : 'the empty '}todo.json: `,`Задачи только в реестре (${registryOnly.length}): `)+listed(registryOnly)+'.',
        t('Decide whether these tasks belong in the task file; doctor does not synchronize the two representations.','Решите, нужны ли эти задачи в todo.json. Автосинхронизации нет.'));
  },'.memory/todo.json');
  else if(records?.some(r=>r.data.kind==='task' && r.data.status!=='retired'))
    add('warning','TODO_FILE_MISSING','.memory/todo.json',t('Registry tasks exist but the task file is absent.','В реестре есть задачи, но нет файла задач.'),t('Review the project task-file convention before recreating it.','Сверьте правила проекта перед восстановлением файла.'));
  // Вопросы без ответа — состояние работы, а не замечание: их называют, чтобы «ждём пользователя»
  // было видно в диагностике так же, как в блоке, а не только в прозе документов.
  const open=records?.filter(r=>r.data.kind==='question' && r.data.status==='open').map(r=>r.id) ?? [];
  if(open.length)
    add('info','QUESTIONS_OPEN',t('registry','реестр'),t(`${open.length} question(s) are waiting for the user: `,`Ожидают ответа пользователя (${open.length}): `)+open.slice(0,10).join(', ')+(open.length>10 ? t(` and ${open.length-10} more`,` и ещё ${open.length-10}`) : '')+'.',
      t('Ask them, then save each question again as answered with links to the records the answer produced, or as dropped.','Задайте вопросы. Сохраните ответы со ссылками на записи или отметьте вопросы как снятые.'));
  const answered=records?.filter(r=>r.data.kind==='question' && r.data.status==='answered' && !r.data.links?.length).map(r=>r.id) ?? [];
  if(answered.length)
    add('warning','ANSWER_WITHOUT_RECORD',t('registry','реестр'),t(`${answered.length} answered question(s) link to no record: `,`Ответы без ссылки на запись (${answered.length}): `)+answered.slice(0,10).join(', ')+'.',
      t('An answer that changed nothing in the registry is lost on the next session: save what it decided, or say in the question text that it changed nothing.','Сохраните принятое решение или укажите в вопросе, что ответ ничего не изменил.'));
  return report;
}

export function formatDoctor(report:DoctorReport,ru=false):string {
  const issues=report.issues.slice(0,50);
  if(ru) {
    const names:Record<string,string>={database:'база',records:'записи',settings:'настройки',architecture:'архитектура','plugin version':'версия плагина',
      'learning ledger':'журнал обучения','episode evidence':'цитаты из сообщений','readable registry':'копия реестра','ADR basis':'основания ADR','task file':'файл задач'};
    const list=(items:string[])=>items.map(s=>s.replace(/^[^(]*\w/,k=>names[k]??k)).join(', ');
    const severity={error:'ОШИБКА',warning:'ВНИМАНИЕ',info:'СПРАВКА'};
    return [
      'Диагностика huimem — без изменений. Для модели доступна та же проверка: project_memory op=doctor.',
      report.issues.length ? `Замечаний: ${report.issues.length}.` : 'В выполненных проверках замечаний нет. Смысл записей не проверялся.',
      `Проверено: ${list(report.checked)||'нет'}.`,
      ...(report.partial.length ? ['Частично: '+list(report.partial)+'.'] : []),
      ...(report.unavailable.length ? ['Недоступно: '+list(report.unavailable)+'.'] : []),
      ...issues.map(i=>`${severity[i.severity]} ${i.code} — ${i.target}\n  ${i.message}\n  Что сделать: ${i.fix}`),
      ...(report.issues.length>issues.length ? [`Не показано: ${report.issues.length-issues.length}. Устраните указанные проблемы и повторите проверку.`] : []),
    ].join('\n');
  }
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
