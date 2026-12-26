import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { UiLanguage } from './language';
import { imageType } from '../memory/native-links';

// Human-only viewer for one resolved original message. The caller has already
// located the record and scrubbed the text; nothing here navigates the session
// tree, injects a prompt or sends anything to the model. Attachments are read
// only on demand through load(), which revalidates integrity, and are opened
// or saved only after an explicit human choice. No networking, no temp-file
// library, and an attachment is never executed by huimem itself.

export type OriginalAttachment = {kind:string;mime:string;hash:string;load:()=>Promise<Uint8Array>};
export type OriginalSource = {session:string;entry:string;role:string;text:string;attachments:OriginalAttachment[]};

// One dialog page of original text. Lines are kept whole; a single line longer
// than the page is cut so the native editor dialog stays responsive.
const PAGE=16_000;

// The extension used by the OS is fixed by the detected bytes, never by a
// name from the archive. All other formats are explicit save-only.
const EXT:Record<string,string>={'image/png':'png','image/jpeg':'jpg','image/gif':'gif','image/webp':'webp'};

export function paginateText(text:string,size=PAGE):string[] {
  if(text.length<=size) return [text];
  const pages:string[]=[];
  let page='';
  const flush=()=>{if(page) pages.push(page);page='';};
  for(const line of text.split(/(?<=\n)/)) {
    let rest=line;
    while(rest.length>size) {
      if(page) {pages.push(page);page='';}
      const last=rest.charCodeAt(size-1);
      const end=size>1 && last>=0xd800 && last<=0xdbff?size-1:size;
      pages.push(rest.slice(0,end));
      rest=rest.slice(end);
    }
    if(page.length+rest.length>size) flush();
    page+=rest;
  }
  flush();
  return pages;
}

export async function showOriginal(ctx:any,language:UiLanguage,source:OriginalSource):Promise<void> {
  const t=language.text,ui=ctx?.ui;
  if(!ctx?.hasUI || ctx?.mode!=='tui' || typeof ui?.select!=='function' || typeof ui?.editor!=='function' || typeof ui?.input!=='function') {
    ui?.notify?.(t('Open original needs an interactive session.','Просмотр оригинала доступен в интерактивной сессии.'),'warning');
    return;
  }
  const root=ctx.cwd,id=ctx.sessionManager?.getSessionId?.();
  // A project or session switch while a dialog was open invalidates every
  // path and id this viewer resolved at entry; stop instead of acting on it.
  const stable=()=>{
    if(ctx.cwd!==root || ctx.sessionManager?.getSessionId?.()!==id) {
      ui.notify(t('Project or session changed. Reopen the original viewer.','Проект или сессия изменились. Откройте просмотр оригинала заново.'),'warning');
      return false;
    }
    return true;
  };
  const title=`${t('Original message','Оригинальное сообщение')} · ${source.role} · ${source.entry}`;
  const pages=paginateText(source.text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,''));
  const read=t('Read text','Читать текст');
  const attachments=t('Attachments','Вложения');
  const close=t('Close','Закрыть');
  const attachmentLabel=(a:OriginalAttachment,index:number)=>`${index+1}. ${a.kind} · ${a.mime}`;

  // load() is the integrity gate: bytes that no longer match the stored hash
  // are reported and never opened or saved.
  async function loadBytes(a:OriginalAttachment):Promise<Uint8Array|undefined> {
    try {return await a.load();}
    catch(e) {
      const code=e instanceof Error?e.message:'';
      ui.notify(code==='ATTACHMENT_DAMAGED'?t('Attachment checksum mismatch.','Хеш вложения не совпал.'):
        code==='ATTACHMENT_MISSING'?t('Attachment not found in this profile.','Вложения нет в этом профиле.'):
        t('The attachment could not be read.','Вложение не удалось прочитать.'),'error');
    }
  }

  // Never reuse a pre-existing temporary path (even a hash-derived one).
  async function openAttachment(a:OriginalAttachment,label:string) {
    const open=t('Open in system viewer','Открыть в системном просмотрщике');
    if(!await language.confirm(ui,open,label+'\n'+t('Save a temporary copy and ask the OS to open it outside OMP?', 'Сохранить временную копию и открыть её вне OMP?'))) return;
    if(!stable()) return;
    const bytes=await loadBytes(a);
    if(!bytes || !stable()) return;
    const mime=imageType(bytes);
    if(!mime) {ui.notify(t('Not a supported raster image.','Неизвестный формат изображения.'),'error');return;}
    const file=join(tmpdir(),`huimem-${randomUUID()}.${EXT[mime]}`);
    try {writeFileSync(file,bytes,{flag:'wx',mode:0o600});}
    catch {ui.notify(t('Cannot write the temporary copy.','Не удалось записать временную копию.'),'error');return;}
    const cmd=process.platform==='win32'?join(process.env.SystemRoot!,'explorer.exe'):process.platform==='darwin'?'/usr/bin/open':'xdg-open';
    const failed=()=>ui.notify(t(`Cannot start viewer. Copy: ${file}`,`Не удалось запустить просмотрщик. Копия: ${file}`),'warning');
    try {
      const child=spawn(cmd,[file],{detached:true,stdio:'ignore'});
      child.once('error',failed);
      child.once('spawn',()=>ui.notify(t(`Temporary copy: ${file}`,`Временная копия: ${file}`),'info'));
      child.unref();
    } catch {failed();}
  }

  // Explicit save to a human-typed absolute path. Existing files are never
  // overwritten; the write uses O_EXCL so the check cannot race.
  async function saveAttachment(a:OriginalAttachment) {
    const name=`${a.kind}-${a.hash.slice(0,8)}.${EXT[a.mime]??'bin'}`;
    const target=await ui.input(t('Absolute path to save (existing files are never overwritten)','Абсолютный путь сохранения (существующие файлы не перезаписываются)'),join(root,name));
    if(!stable() || target===undefined) return;
    const path=target.trim();
    if(!path || !isAbsolute(path)) {ui.notify(t('Enter an absolute path.','Введите абсолютный путь.'),'error');return;}
    const dir=dirname(path);
    if(!existsSync(dir) || !lstatSync(dir).isDirectory()) {ui.notify(t(`Folder not found: ${dir}`,`Папка не найдена: ${dir}`),'error');return;}
    if(existsSync(path)) {ui.notify(t(`The file exists, nothing was overwritten: ${path}`,`Файл уже есть, ничего не перезаписано: ${path}`),'warning');return;}
    if(!await language.confirm(ui,t('Save this copy?','Сохранить копию?'),path) || !stable()) return;
    const bytes=await loadBytes(a);
    if(!bytes || !stable()) return;
    try {writeFileSync(path,bytes,{flag:'wx',mode:0o600});}
    catch {ui.notify(t(`Could not write: ${path}`,`Не удалось записать: ${path}`),'error');return;}
    ui.notify(t(`Saved ${basename(path)}.`,`Сохранён файл ${basename(path)}.`),'info');
  }

  async function attachmentMenu() {
    const labels=source.attachments.map(attachmentLabel);
    for(;;) {
      if(!stable()) return;
      const picked=await ui.select(`${title} · ${attachments}`,source.attachments.map((a,i)=>({
        label:labels[i],
        description:a.hash.slice(0,12)+(!EXT[a.mime]?' · '+t('save only','только сохранение'):''),
      })),language.menu());
      if(picked===undefined || !stable()) return;
      const index=labels.indexOf(picked);
      if(index<0) return;
      const a=source.attachments[index];
      const openable=!!EXT[a.mime];
      const open=t('Open in system viewer','Открыть в системном просмотрщике');
      const save=t('Save to a path…','Сохранить в файл…');
      const back=t('Back','Назад');
      const action=await ui.select(`${title} · ${labels[index]}`,[
        ...(openable?[{label:open,description:t('The real attached image, opened outside OMP.','Настоящее изображение, откроется вне OMP.')}]:[]),
        {label:save,description:t('Choose an absolute path; nothing is overwritten.','Абсолютный путь по вашему выбору; перезаписи не будет.')},
        {label:back,description:''},
      ],language.menu());
      if(!stable() || action===undefined || action===back) continue;
      if(action===open && openable) await openAttachment(a,labels[index]);
      else if(action===save) await saveAttachment(a);
      if(!stable()) return;
    }
  }

  async function readPages() {
    let page=0;
    for(;;) {
      if(!stable()) return;
      await ui.editor(`${title} · ${page+1}/${pages.length}`,pages[page]);
      if(!stable()) return;
      if(pages.length<2) return;
      const previous=t('Previous page','Предыдущая страница');
      const next=t('Next page','Следующая страница');
      const done=t('Done reading','Закончить чтение');
      const nav=await ui.select(`${title} · ${t('page','стр.')} ${page+1}/${pages.length}`,[
        ...(page>0?[{label:previous,description:''}]:[]),
        ...(page+1<pages.length?[{label:next,description:''}]:[]),
        {label:done,description:''},
      ],language.menu());
      if(nav===undefined || nav===done || !stable()) return;
      page+=nav===next?1:-1;
    }
  }

  for(;;) {
    if(!stable()) return;
    const pick=await ui.select(title,[
      {label:read,description:t(`${source.text.length} characters · ${pages.length===1?'one page':`${pages.length} pages`}`,`символов: ${source.text.length} · ${pages.length===1?'одна страница':'страниц: '+pages.length}`)},
      ...(source.attachments.length?[{label:`${attachments} (${source.attachments.length})`,description:source.attachments.map((a,i)=>attachmentLabel(a,i)).join(' · ')}]:[]),
      {label:close,description:''},
    ],language.menu());
    if(pick===undefined || pick===close) return;
    if(!stable()) return;
    if(pick===read) await readPages();
    else if(pick.startsWith(attachments)) await attachmentMenu();
  }
}
