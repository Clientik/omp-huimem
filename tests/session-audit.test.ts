import {expect, test} from 'bun:test';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {copyFileSync,linkSync,mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {auditProject, bindOriginal, originalMessage, readLinks, searchAttachments, locatedMessage, verifySession, type NativeProject} from '../src/memory/session-audit';
import {AttachmentAccess} from '../src/ui/attachment-tool';
import {UiLanguage} from '../src/ui/language';
import {MemoryStore} from '../src/memory/core';
import {nativeLink} from '../src/memory/native-links';
import {exportTransfer,importTransfer,TRANSFER_PATH} from '../src/memory/transfer';

const session='867ab453-370d-7592-bdcc-ac7ffbea1074';
const text='This file is the approved specification.';
const bytes=Buffer.from('test document'),hash=createHash('sha256').update(bytes).digest('hex');
async function sample(run:(x:any)=>Promise<void>) {
  const root=mkdtempSync(join(tmpdir(),'project-session-'));
  const file=join(root,`2026-01-01_${session}.jsonl`),blob=join(root,hash);
  mkdirSync(join(root,'.memory'));writeFileSync(join(root,'.memory/MEMORY.md'),'# Review');
  writeFileSync(file,'');writeFileSync(blob,bytes);
  const header={type:'session',id:session,cwd:root};
  const entry={type:'message',id:'ab123cd4',timestamp:new Date().toISOString(),message:{role:'user',timestamp:Date.now(),content:[
    {type:'text',text},{type:'file',data:'blob:sha256:'+hash,mimeType:'application/octet-stream'}]}};
  const rows:any[]=[header,entry];
  const project:NativeProject={root,sessionDir:root,blobDir:root,visit:async(_path,visit)=>{for(const r of rows)visit(r);}};
  const s=new MemoryStore(root);
  try {
    const link=nativeLink(session,entry)!;
    const id=s.capture('a','user',text,{native:link});
    await run({s,root,entry,header,rows,blob,file,project,link,id,index:readLinks(s)});
  } finally {s.close();rmSync(root,{recursive:true,force:true});}
}

test('original opens by native identity and rechecks the artifact when the user requests it',()=>sample(async({s,project,blob,index,id})=>{
  // OMP's blob store also exposes its content-addressed image via a typed hard link.
  linkSync(blob,blob+'.png');
  const report=await auditProject(project,index);
  expect(report).toMatchObject({available:1,missing:0,damaged:0,verified:1,broken:0,unlinked:0});
  const item=await originalMessage(project,s.episode(id),index.byEpisode.get(id));
  expect(item).toMatchObject({session,entry:'ab123cd4',text});
  expect(Buffer.from(await item.attachments[0].load())).toEqual(bytes);
  writeFileSync(blob,'changed');
  await expect(item.attachments[0].load()).rejects.toThrow('ATTACHMENT_DAMAGED');
  expect(await auditProject(project,index)).toMatchObject({available:0,missing:0,damaged:1});
}));

test('missing blobs, absent native history and a changed attachment list never pass transfer verification',()=>sample(async({project,entry,blob,file,index})=>{
  rmSync(blob);
  expect(await auditProject(project,index)).toMatchObject({available:0,missing:1,damaged:0});
  await expect(verifySession(project,index,file,session)).rejects.toThrow('ATTACHMENT_MISSING');
  entry.message.content.pop();
  expect(await auditProject(project,index)).toMatchObject({broken:1,verified:0});
  await expect(verifySession(project,index,file,session)).rejects.toThrow('SESSION_CHANGED');
  rmSync(file);
  expect(await auditProject(project,index)).toMatchObject({broken:1,verified:0});
}));

test('rejects a foreign project, generated user messages and a forged same-caption session',()=>sample(async({s,project,header,entry,index,file,id})=>{
  header.cwd=tmpdir();
  await expect(verifySession(project,index,file,session)).rejects.toThrow('SESSION_PROJECT');
  header.cwd=project.root;
  entry.message.synthetic=true;
  await expect(originalMessage(project,s.episode(id),index.byEpisode.get(id))).rejects.toThrow('SESSION_CHANGED');
  entry.message.synthetic=false;entry.id='another';
  await expect(originalMessage(project,s.episode(id),index.byEpisode.get(id))).rejects.toThrow('SESSION_CHANGED');
  expect(s.episode(id).text).toBe(text);
}));

test('legacy lookup refuses ambiguous repeated originals and does not backfill while browsing',()=>sample(async({project,s,entry,rows})=>{
  const old=s.capture('old','user',text,{deduplicate:false});
  expect((await originalMessage(project,s.episode(old))).entry).toBe(entry.id);
  rows.push({...entry,id:'another'});
  await expect(originalMessage(project,s.episode(old))).rejects.toThrow('SESSION_AMBIGUOUS');
  expect(readLinks(s).unlinked).toBe(1);
}));

test('manual linking never reassigns a native entry or changes the original evidence',()=>sample(async({s,project,entry,rows,index})=>{
  const other='The original roof diagram';
  const id=s.capture('old','user',other);
  const episode=s.episode(id);
  rows.push({...entry,id:'diagram',message:{...entry.message,content:[{type:'text',text:other},entry.message.content[1]]}});
  const item=await originalMessage(project,episode);
  bindOriginal(s,episode,item);
  expect(s.episode(id)).toEqual(episode);
  expect(readLinks(s).byEpisode.get(id)).toEqual({session,entry:'diagram',files:[hash]});
  const duplicate=s.capture('old','user',other,{deduplicate:false});
  expect(()=>bindOriginal(s,s.episode(duplicate),item)).toThrow('SESSION_LINK');
  expect(readLinks(s).byEpisode.size).toBe(index.byEpisode.size+1);
}));
test('ordinary memory snapshots retain the address without embedding the native attachment',()=>sample(async({s,root,id,link})=>{
  const snapshot=exportTransfer(root);
  const target=join(root,'new');mkdirSync(join(target,'.memory'),{recursive:true});
  writeFileSync(join(target,'.memory/MEMORY.md'),'# Target');
  copyFileSync(join(root,TRANSFER_PATH),join(target,TRANSFER_PATH));importTransfer(target,snapshot.hash!);
  const t=new MemoryStore(target,{readOnly:true});
  try {
    expect(readLinks(t).byEpisode.get(id)).toEqual(link);
    expect(t.episode(id).text).toBe(text);
    expect(t.episodes('',{id})).not.toHaveProperty('native');
    expect(readLinks(s).byEpisode.get(id)).toEqual(link);
  } finally {t.close();}
}));

test('a damaged link is caught before publishing an apparently valid database snapshot',()=>sample(async({s,root,id})=>{
  s.db.query('UPDATE meta SET value=? WHERE key=?').run('not a valid address','native.v1:'+id);
  expect(()=>exportTransfer(root)).toThrow('SESSION_LINK');
}));

test('a search finds an old user attachment, not the assistant copy; a stale selection cannot return replacement bytes',()=>sample(async({project,entry,rows})=>{
  rows.push({...entry,id:'copy',message:{...entry.message,role:'assistant'}});
  const found=await searchAttachments(project,'approved file',0,10);
  expect(found.hits.map(h=>h.caption)).toEqual([text]);
  const id=found.hits[0].id;
  expect((await locatedMessage(project,id)).entry).toBe(entry.id);
  entry.message.content[1].data='blob:sha256:'+'1'.repeat(64);
  await expect(locatedMessage(project,id)).rejects.toThrow('SESSION_CHANGED');
}));

function chat(project:NativeProject,confirm:()=>Promise<boolean>) {
  const access=new AttachmentAccess(),language=new UiLanguage(async()=>project.root);
  const ctx={cwd:project.root,mode:'tui',hasUI:true,model:{provider:'local',id:'vision',input:['text','image'],baseUrl:''},
    sessionManager:{getSessionId:()=>'current'},ui:{confirm}};
  const request=(args:any,allowed=()=>true)=>access.request(ctx,args,language,async()=>project,allowed);
  return {access,ctx,request};
}

test('checking availability returns counts only, without asking for captions or granting a search',()=>sample(async({project,blob})=>{
  const {request}=chat(project,async()=>{throw new Error('unexpected dialog');});
  const r=await request({action:'status'});
  expect(r.details).toEqual({sessions:1,available:1,missing:0,damaged:0,unsupported:0,verified:1,broken:0,unlinked:0,unreadable:0});
  for(const secret of [session,text,hash,project.root]) expect(JSON.stringify(r)).not.toContain(secret);
  rmSync(blob);
  expect((await request({action:'status'})).details).toMatchObject({available:0,missing:1});
  await expect(request({action:'list'})).rejects.toThrow('unexpected dialog');
}));

test('concurrent queries share one local choice, never the hits; a large requested page stays bounded',()=>sample(async({project,entry,rows})=>{
  for(let i=0;i<11;i++) rows.push({...entry,id:'other'+i,message:{...entry.message,content:[
    {type:'text',text:'Other specification '+i},entry.message.content[1]]}});
  let prompts=0;
  const {request,access}=chat(project,async()=>++prompts===1);
  const search=(query:string,offset=0)=>request({action:'list',query,limit:65,offset});
  const [a,b,c]=await Promise.all([search('approved'),search('other'),search('absent')]);
  expect(a.details.hits.map((h:any)=>h.caption)).toEqual([text]);
  expect(b.details.hits).toHaveLength(10);
  expect((await search('other',b.details.nextOffset)).details.hits).toHaveLength(1);
  expect(c.details.hits).toEqual([]);
  expect(prompts).toBe(1);
  access.reset();
  await expect(search('approved')).rejects.toThrow('ATTACHMENT_DENIED');
  await expect(search('other')).rejects.toThrow('ATTACHMENT_DENIED');
  expect(prompts).toBe(2);
}));

test('consent cannot follow a session, provider, model, endpoint or project switch, nor survive a late answer',()=>sample(async({project})=>{
  let prompts=0;
  const {request,ctx,access}=chat(project,async()=>++prompts===1);
  const lookup=()=>request({action:'list'});
  expect((await lookup()).details.hits[0].caption).toBe(text);
  ctx.sessionManager.getSessionId=()=>'next';
  await expect(lookup()).rejects.toThrow('ATTACHMENT_DENIED');
  ctx.model.id='second';
  await expect(lookup()).rejects.toThrow('ATTACHMENT_DENIED');
  ctx.model.provider='elsewhere';
  await expect(lookup()).rejects.toThrow('ATTACHMENT_DENIED');
  ctx.model.baseUrl='https://example.invalid';
  await expect(lookup()).rejects.toThrow('ATTACHMENT_DENIED');
  ctx.cwd=join(ctx.cwd,'other');
  await expect(lookup()).rejects.toThrow('ATTACHMENT_DENIED');
  expect(prompts).toBe(6);
  access.reset();
  ctx.ui.confirm=async()=>{access.reset();return true;};
  await expect(lookup()).rejects.toThrow('ATTACHMENT_UNAVAILABLE');
  ctx.ui.confirm=async()=>false;
  await expect(lookup()).rejects.toThrow('ATTACHMENT_DENIED');
}));

test('only an approved, still-current image reaches the model and no payload leaks through details',()=>sample(async({project,entry})=>{
  const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  entry.message.content[1]={type:'image',mimeType:'image/png',data};
  entry.message.content.push({type:'image',mimeType:'image/png',data});
  const hit=(await searchAttachments(project,'',0,1)).hits[0];
  let allowed=true;
  const {request,ctx,access}=chat(project,async()=>true);
  const open=(offset=0)=>request({action:'read',id:hit.id,offset},()=>allowed);
  await request({action:'list'});
  ctx.ui.confirm=async()=>false;
  await expect(open()).rejects.toThrow('ATTACHMENT_DENIED');
  access.reset();
  ctx.ui.confirm=async()=>{allowed=false;return true;};
  await expect(open()).rejects.toThrow('ATTACHMENT_UNAVAILABLE');
  allowed=true;ctx.ui.confirm=async()=>true;
  const result=await open();
  expect(result.content[1]).toEqual({type:'image',mimeType:'image/png',data});
  expect(JSON.stringify(result.details)).not.toContain(data);
  ctx.ui.confirm=async()=>false;
  expect((await open()).content[1]).toEqual(result.content[1]);
  await expect(open(1)).rejects.toThrow('ATTACHMENT_DENIED');
  ctx.model.input=['text'];
  await expect(open()).rejects.toThrow('ATTACHMENT_MODEL');
}));

test('message search pages real user images, not URLs or invented file paths into the model',()=>sample(async({project,rows,entry})=>{
  const content=[{type:'text',text:'Another Polaris'}, {type:'image',mimeType:'image/png',data:'https://example.invalid/a.png'},
    {type:'image',mimeType:'image/png',data:Buffer.from('<svg></svg>').toString('base64')}];
  rows.push({...entry,id:'second',timestamp:new Date(Date.parse(entry.timestamp)+1000).toISOString(),message:{role:'user',content}});
  const first=await searchAttachments(project,'',0,1);
  expect(first.nextOffset).toBe(1);
  expect(first.hits[0].caption).toBe('Another Polaris');
  const other=await searchAttachments(project,'',first.nextOffset!,1);
  expect(other.hits[0].caption).toBe(text);
  expect(other.nextOffset).toBeNull();
  const item=await locatedMessage(project,first.hits[0].id);
  const {request}=chat(project,async()=>true);
  const open=(offset:number)=>request({action:'read',id:first.hits[0].id,offset});
  await expect(open(0)).rejects.toThrow('ATTACHMENT_FORMAT');
  await expect(open(1)).rejects.toThrow('ATTACHMENT_FORMAT');
  await expect(open(2)).rejects.toThrow('ATTACHMENT_INPUT');
  await expect(item.attachments[1].load(4)).rejects.toThrow('ATTACHMENT_SIZE');
}));
