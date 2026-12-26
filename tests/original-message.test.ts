import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { UiLanguage } from '../src/ui/language';
import { paginateText, showOriginal, type OriginalSource } from '../src/ui/original-message';

const sha256=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const bytes=(text:string)=>new TextEncoder().encode(text);

function language(dir:string) {return new UiLanguage(async()=>dir);}
// Scripted native dialogs: select/editor/input consume one queued answer per
// call; confirm always answers yes. Notices are recorded as "level: text".
function fakeUi(steps:unknown[]) {
  const notices:string[]=[];
  const take=()=>steps.length?steps.shift():undefined;
  return {
    notices,
    notify:(text:string,level?:string)=>{notices.push(`${level}: ${text}`);},
    select:async(_title:string,options?:any)=>{const step=take();return typeof step==='function'?step(options):step;},
    editor:async(title:string)=>{notices.push(`editor: ${title}`);return undefined;},
    input:async(_title:string,placeholder?:string)=>{const step=take();return typeof step==='function'?step(placeholder):step;},
    confirm:async()=>true,
  };
}
function fakeCtx(ui:any,root:string) {
  return {hasUI:true,mode:'tui',cwd:root,ui,sessionManager:{getSessionId:()=>'session-1'}};
}
function source(overrides:Partial<OriginalSource>,attachment?:{mime:string;bytes:Uint8Array}):OriginalSource {
  return {session:'s1',entry:'e1',role:'user',text:'hello',attachments:attachment?[
    {kind:'file',mime:attachment.mime,hash:sha256(attachment.bytes),load:async()=>attachment.bytes},
  ]:[],...overrides};
}
function project(fn:(root:string)=>Promise<void>) {
  const root=mkdtempSync(join(tmpdir(),'huimem-original-'));
  return fn(root).finally(()=>rmSync(root,{recursive:true,force:true}));
}
const pick=(labelStart:string)=>(options:any[])=>options.find((o:any)=>String(o.label).startsWith(labelStart)).label;

test('paginateText keeps short text whole and reassembles long text exactly',()=>{
  expect(paginateText('')).toEqual(['']);
  expect(paginateText('one line')).toEqual(['one line']);
  const text=Array.from({length:400},(_,i)=>`line ${i} ${'x'.repeat(40)}\n`).join('');
  const pages=paginateText(text,1000);
  expect(pages.length).toBeGreaterThan(1);
  expect(pages.every(p=>p.length<=1000)).toBe(true);
  expect(pages.join('')).toBe(text);
  expect(paginateText('y'.repeat(2500),1000)).toEqual(['y'.repeat(1000),'y'.repeat(1000),'y'.repeat(500)]);
  expect(paginateText('a\u{10437}bc',2)).toEqual(['a','\u{10437}','bc']);
});

test('without an interactive session the viewer only warns',()=>project(async root=>{
  const ui=fakeUi([]);
  const ctx={hasUI:false,mode:'print',cwd:root,ui,sessionManager:{getSessionId:()=>'x'}};
  expect(await showOriginal(ctx,language(root),source({}))).toBeUndefined();
  expect(ui.notices).toEqual(['warning: Open original needs an interactive session.']);
}));

test('cancelling the main menu ends the viewer without notices',()=>project(async root=>{
  const ui=fakeUi([undefined]);
  await showOriginal(fakeCtx(ui,root),language(root),source({}));
  expect(ui.notices).toEqual([]);
}));

test('a session switch during a menu stops the viewer with a warning',()=>project(async root=>{
  const ctx=fakeCtx(fakeUi([]),root);
  ctx.ui.select=async()=>{ctx.sessionManager.getSessionId=()=>'session-2';return 'Read text';};
  await showOriginal(ctx,language(root),source({}));
  expect(ctx.ui.notices.some((n:string)=>n.includes('session changed'))).toBe(true);
}));

test('reading text opens the editor once per page and returns to the menu',()=>project(async root=>{
  const ui=fakeUi([pick('Read'),undefined]);
  await showOriginal(fakeCtx(ui,root),language(root),source({text:'short original'}));
  expect(ui.notices.filter((n:string)=>n.startsWith('editor:'))).toHaveLength(1);
}));

test('saving an attachment writes the exact bytes and never overwrites',()=>project(async root=>{
  const target=join(root,'copy.bin');
  const save=[pick('Attachments'),pick('1.'),pick('Save'),target,undefined,undefined];
  const ui=fakeUi([...save,...save]);
  const ctx=fakeCtx(ui,root);
  const src=source({text:'body'},{mime:'image/png',bytes:bytes('PNGDATA')});
  await showOriginal(ctx,language(root),src);
  expect(readFileSync(target).toString()).toBe('PNGDATA');
  await showOriginal(ctx,language(root),src);
  expect(ui.notices.some((n:string)=>n.startsWith('warning:')&&n.includes('overwritten'))).toBe(true);
  expect(readFileSync(target).toString()).toBe('PNGDATA');
}));

test('a relative path and a declined absolute save both leave the checkout untouched',()=>project(async root=>{
  const ui=fakeUi([
    pick('Attachments'),pick('1.'),pick('Save'),'one.bin',undefined,undefined,
    pick('Attachments'),pick('1.'),pick('Save'),join(root,'two.bin'),undefined,undefined,
  ]);
  const ctx=fakeCtx(ui,root);
  await showOriginal(ctx,language(root),source({},{mime:'image/png',bytes:bytes('PNGDATA')}));
  expect(existsSync(join(root,'one.bin'))).toBe(false);
  expect(ui.notices.some((n:string)=>n.startsWith('error:')&&n.includes('absolute'))).toBe(true);
  ui.confirm=async()=>false;
  await showOriginal(fakeCtx(ui,root),language(root),source({},{mime:'image/png',bytes:bytes('PNGDATA')}));
  expect(existsSync(join(root,'two.bin'))).toBe(false);
}));

test('an active format offers only save; an image also offers open',()=>project(async root=>{
  const menus:any[]=[];
  const ui=fakeUi([
    pick('Attachments'),pick('1.'),
    (options:any[])=>{menus.push(options.map((o:any)=>String(o.label)));return undefined;},
    undefined,undefined,
    pick('Attachments'),pick('1.'),
    (options:any[])=>{menus.push(options.map((o:any)=>String(o.label)));return undefined;},
    undefined,undefined,
  ]);
  const ctx=fakeCtx(ui,root);
  await showOriginal(ctx,language(root),source({},{mime:'application/x-msdownload',bytes:bytes('MZ')}));
  expect(menus[0].some(label=>label.startsWith('Open'))).toBe(false);
  expect(menus[0].some(label=>label.startsWith('Save'))).toBe(true);
  await showOriginal(ctx,language(root),source({},{mime:'image/png',bytes:bytes('PNGDATA')}));
  expect(menus[1].some(label=>label.startsWith('Open'))).toBe(true);
}));

test('a fake image type never reaches the system opener',()=>project(async root=>{
  const ui=fakeUi([pick('Attachments'),pick('1.'),pick('Open'),undefined,undefined]);
  await showOriginal(fakeCtx(ui,root),language(root),source({},{mime:'image/png',bytes:bytes('<svg></svg>')}));
  expect(ui.notices).toEqual(['error: Not a supported raster image.']);
}));
