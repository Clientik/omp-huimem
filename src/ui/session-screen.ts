import { basename } from 'node:path';
import { MemoryStore } from '../memory/core';
import { pushGuard } from '../memory/push-guard';
import { auditProject, bindOriginal, nativeProject, originalMessage, readLink, readLinks, verifySession } from '../memory/session-audit';
import { listArchives, packSession, unpackSession } from '../memory/session-transport';
import type { CommandDeps } from './huimem-command';
import type { UiLanguage } from './language';
import { showOriginal } from './original-message';

function hint(language:UiLanguage,code:string) {
  const t=language.text;
  switch(code) {
    case 'SESSION_UNLINKED':return t('No link. Import the project snapshot or find a source under What was saved.', 'Нет связи. Загрузите снимок проекта или найдите источник в «Что сохранено».');
    case 'SESSION_MISSING':return t('Original not found here. Check the source device.', 'Оригинал здесь не найден. Проверьте исходное устройство.');
    case 'SESSION_AMBIGUOUS':return t('Multiple matches. No original was selected.', 'Совпадений несколько. Оригинал не выбран.');
    case 'SESSION_LINK':return t('Invalid or already assigned link. Check the source snapshot.', 'Связь повреждена или уже занята. Проверьте исходный снимок.');
    case 'SESSION_PROJECT':return t('This session does not match the project.', 'Сессия не соответствует проекту.');
    case 'SESSION_BUSY':case 'SESSION_ACTIVE':return t('Close the selected session and use a different main session.', 'Закройте выбранную сессию и откройте другую основную сессию.');
    case 'SESSION_EXISTS':return t('This session already exists. It will not be overwritten.', 'Такая сессия уже есть. Перезаписи не будет.');
    case 'ATTACHMENT_FORMAT':return t('Unrecognized attachment format. Check it in the source session.', 'Нераспознанный формат вложения. Проверьте его в исходной сессии.');
    case 'ATTACHMENT_MISSING':return t('Attachment missing. Check the source profile.', 'Вложения нет. Проверьте исходный профиль.');
    case 'ATTACHMENT_DAMAGED':return t('Attachment checksum mismatch. Keep both copies.', 'Хеш вложения не совпал. Сохраните обе копии.');
    case 'SESSION_CHANGED':case 'SESSION_CORRUPT':return t('Session changed or damaged. Check both copies before retrying.', 'Сессия изменилась или повреждена. Сравните обе копии.');
    case 'PUSH_GUARD':return t('Update push confirmation in Transfer memory first.', 'Сначала обновите подтверждение push в разделе «Перенос памяти».');
    default:return t('Check the local OMP session, archive and CLI version. Keep the originals.', 'Проверьте локальную сессию, архив и версию OMP. Сохраните оригиналы.');
  }
}
function reportError(ctx:any,language:UiLanguage,error:unknown) {
  const code=error instanceof Error && error.message.match(/^[A-Z][A-Z_]+\b/)?.[0] || 'SESSION_UNAVAILABLE';
  ctx.ui.notify(`${code}: ${hint(language,code)}`,'error');
}
function readOnly<T>(root:string,fn:(s:MemoryStore)=>T) {
  const s=new MemoryStore(root,{readOnly:true});
  try {return fn(s);} finally {s.close();}
}

export async function originalScreen(ctx:any,deps:CommandDeps,id:string) {
  const {language}=deps,t=language.text,root=ctx.cwd,current=ctx.sessionManager?.getSessionId?.();
  const ready=()=>ctx.mode==='tui' && ctx.hasUI && ctx.cwd===root && ctx.sessionManager?.getSessionId?.()===current &&
    !deps.subagent(ctx) && deps.deployed(ctx) && deps.switchedOn(ctx) && !deps.entry.gap(root) &&
    !deps.learnState().review && ctx.isIdle?.()!==false && !ctx.hasPendingMessages?.();
  if(!ready()) return;
  try {
    const {episode,link}=readOnly(root,s=>({episode:s.episode(id),link:readLink(s,id)}));
    if(!episode) throw new Error('SESSION_MISSING');
    const label=link?t('Open original message','Открыть исходное сообщение'):t('Find original message','Найти исходное сообщение');
    const detail=link?t(`Attachments: ${link.files.length}`,`Вложений: ${link.files.length}`):
      t('Older source without a link. Check the local history by text, role and time.', 'Источник без связи. Поиск по тексту, роли и времени в локальной истории.');
    const pick=await ctx.ui.select(t('Source · local only','Источник · только локально'),[
      {label,description:detail},{label:t('Back','Назад'),description:''}],language.menu());
    if(pick!==label || !ready()) return;
    const project=await nativeProject(ctx,await deps.agentDir());
    const item=await originalMessage(project,episode,link);
    if(!ready()) return;
    await showOriginal(ctx,language,item);
    if(link || !ready() || deps.commitsPaused(ctx)) return;
    if(!await language.confirm(ctx.ui,t('Link this original?','Связать с этим оригиналом?'),
      `${item.session} · ${item.entry}\n`+t('Confirm the match. Only the address and attachment hashes are saved.',
        'Подтвердите совпадение. Сохранятся только адрес и хеши вложений.'))) return;
    if(!ready() || deps.commitsPaused(ctx)) return;
    bindOriginal(deps.store(ctx),episode,item);
    ctx.ui.notify(t('Linked. Prepare a new snapshot before transfer.', 'Связь сохранена. Перед переносом подготовьте новый снимок.'),'info');
  } catch(error) {reportError(ctx,language,error);}
}

type Audit=Awaited<ReturnType<typeof auditProject>>;
function counts(r:Audit|Audit['sessions'][number],t:UiLanguage['text']) {
  const total=r.available+r.missing+r.damaged+r.unsupported;
  return [t(`Attachments ${r.available}/${total}`,`Вложения ${r.available}/${total}`),
    r.missing && t(`missing ${r.missing}`,`нет ${r.missing}`),r.damaged && t(`damaged ${r.damaged}`,`повреждено ${r.damaged}`),
    r.unsupported && t(`unsupported ${r.unsupported}`,`не распознано ${r.unsupported}`),
    t(`linked messages ${r.verified}/${r.verified+r.broken}`,`связанные сообщения ${r.verified}/${r.verified+r.broken}`)].filter(Boolean).join(' · ');
}

function auditSummary(report:Audit,t:UiLanguage['text']) {
  return counts(report,t)+'\n'+t(`Sessions unavailable: ${report.unreadable}/${report.sessions.length} · messages without links: ${report.unlinked}`,
    `Недоступно сессий: ${report.unreadable}/${report.sessions.length} · сообщений без связи: ${report.unlinked}`);
}

// Separate from installation: unavailable profile files are not a failed SQL
// import. Only counts reach the human; the model gets no attachment access.
export async function transferAudit(ctx:any,language:UiLanguage,profile:string,ready:()=>boolean) {
  const t=language.text,root=ctx.cwd;
  try {
    const project=await nativeProject(ctx,profile);
    if(!ready()) return;
    const r=await auditProject(project,readOnly(root,readLinks));
    if(!ready()) return;
    const issue=r.missing || r.damaged || r.unsupported || r.broken || r.unreadable;
    ctx.ui.notify(auditSummary(r,t)+(issue?t('\nCheck sessions and attachments on the source device.','\nПроверьте сессии и вложения на исходном устройстве.'):''),
      issue?'warning':'info');
  } catch {
    if(ready()) ctx.ui.notify(t('Native sessions and attachments not verified. Open “Check sessions and attachments” in OMP.',
      'Исходные сессии и вложения не проверены. Откройте «Проверить сессии и вложения» в OMP.'),'warning');
  }
}

// A full disk scan is explicit. No history scan, CLI or Git command in the
// capture path. Export and import independently verify the selected session.
export async function sessionScreen(ctx:any,language:UiLanguage,agentDir:()=>Promise<string>,ready:()=>boolean) {
  const root=ctx.cwd,ui=ctx.ui,t=language.text,currentId=ctx.sessionManager?.getSessionId?.();
  if(!ctx.hasUI || ctx.mode!=='tui' || !ready()) return;
  try {
    const profile=await agentDir(),project=await nativeProject(ctx,profile);
    if(!ready()) return;
    const links=readOnly(root,readLinks);
    ui.notify(t('Checking local OMP messages and attachment hashes…','Проверяю сообщения OMP и хеши локальных вложений…'),'info');
    const report=await auditProject(project,links);
    if(!ready()) return;
    const title=auditSummary(report,t);
    const transport={root,agentDir:profile,sessionDir:project.sessionDir,currentId,ready,
      verify:(file:string,blobDir:string,id:string)=>verifySession({...project,blobDir},links,file,id)};
    const options:{label:string;description:string;run:()=>Promise<void>}[]=[];
    for(const a of listArchives(root)) {
      const label=t('Import','Загрузить')+` · ${a.id} · ${a.hash.slice(0,12)}`;
      const description=`${a.bytes} `+t('bytes · check before and after import','байт · проверка до и после загрузки');
      options.push({label,description,run:async()=>{
        if(!links.sessions.has(a.id)) throw new Error('SESSION_UNLINKED');
        if(!await language.confirm(ui,label+'?',`${description}\n`+t('Only trust archives from this project. Restore the entire chat and files into this OMP profile without replacing existing sessions?',
          'Только для доверенного архива этого проекта. Восстановить весь чат и файлы в профиле OMP без замены существующих сессий?')) || !ready()) return;
        await unpackSession(transport,a);
        ui.notify(t('Session restored and verified.','Сессия восстановлена и проверена.'),'info');
      }});
    }
    for(const r of report.sessions) {
      const blocked=r.error || (r.id===currentId?'SESSION_BUSY':!r.verified && !r.broken?'SESSION_UNLINKED':undefined);
      const date=basename(r.file).match(/^\d{4}-\d{2}-\d{2}/)?.[0];
      const label=[blocked?t('Check','Проверка'):t('Export','Выгрузить'),date,r.id].filter(Boolean).join(' · ');
      const description=counts(r,t)+(blocked?' · '+hint(language,blocked):'');
      options.push({label,description,run:async()=>{
        if(blocked) throw new Error(blocked);
        if(pushGuard(root).state==='legacy') throw new Error('PUSH_GUARD');
        if(!await language.confirm(ui,label+'?',`${description}\n.memory/omp-sessions/\n`+t('Unencrypted full OMP session, including files, tool results and possible secrets. Only use a trusted private repository. No commit or push.',
          'Полная сессия OMP БЕЗ шифрования: файлы, результаты инструментов и возможные секреты. Только для доверенного закрытого репозитория. Без коммита и отправки.')) || !ready()) return;
        const a=await packSession(transport,r.id,r.file);
        ui.notify(t('Archive verified. Transfer it with a fresh project snapshot: ','Архив проверен. Перенесите его со свежим снимком проекта: ')+`.memory/omp-sessions/${a.id}-${a.hash}.tar`,'info');
      }});
    }
    const choice=await ui.select(title,[...options.map(({label,description})=>({label,description})),{label:t('Back','Назад'),description:''}],language.menu());
    if(ready()) await options.find(o=>o.label===choice)?.run();
  } catch(error) {reportError(ctx,language,error);}
}
