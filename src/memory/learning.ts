import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { scrub, type MemoryStore } from './core';
import type { WikiRecordRef } from './wiki';

// One ledger in the existing primary database, not another fact store. Older
// schema-2 writers ignore these namespaced meta keys and keep their own tables.
const STATE_KEY='learning.v1', RECEIPT_PREFIX='learning.v1.receipt:';
const MAX_CHARACTERS=12000, MAX_SOURCES=8, CONTEXT_BEFORE=400;
const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
const fail=(code:string,detail:string):never=>{throw new Error(`${code}: ${detail}`);};
type Cursor={position:number;id:string;offset:number;hash:string;complete:boolean};
type AutoLag={previousPending:number|null;pending:number};
type State={schema:1;cursor:Cursor|null;reviewedBatches:number;lastPacket:string|null;autoLag?:AutoLag};
type ReviewAudit={mode:'one'|'all'|'auto';conflictAttempts:number;skippedReports?:number;skippedProposals?:number};
export type LearningSource={id:string;role:'user'|'assistant';time:string;offset:number;endOffset:number;length:number;hash:string;text:string;contextBefore:string};
export type LearningPacket={id:string|null;sources:LearningSource[];characters:number;characterLimit:number;sourceLimit:number;coverageIsNotEvidence:true};
type WriteCounts={created:number;updated:number;reused:number};
export type LearningReceipt={id:string;time:string;outcome:'recorded'|'nothing-durable';summary:string;records:WikiRecordRef[];sources:Omit<LearningSource,'text'|'contextBefore'>[];inputHash:string;writes?:WriteCounts;conflictAttempts?:number;skippedReports?:number;skippedProposals?:number};
export type LearningCompletion={id:string;outcome:'recorded'|'nothing-durable';summary:string;records?:WikiRecordRef[]};
const nonnegative=(value:unknown):value is number=>typeof value==='number' && Number.isSafeInteger(value) && value>=0;
const digestPattern=/^[a-f0-9]{64}$/;
const object=(value:unknown):value is Record<string,unknown>=>!!value && typeof value==='object' && !Array.isArray(value);
function isCursor(value:unknown):value is Cursor {
  return object(value) && nonnegative(value.position) && value.position>0 && typeof value.id==='string' && !!value.id
    && nonnegative(value.offset) && typeof value.hash==='string' && digestPattern.test(value.hash) && typeof value.complete==='boolean';
}
function isRef(value:unknown):value is WikiRecordRef {
  return object(value) && typeof value.id==='string' && /^[a-zA-Z0-9_.:/-]{1,100}$/.test(value.id) && nonnegative(value.version) && value.version>0;
}
function isSourceRef(value:unknown):value is Omit<LearningSource,'text'|'contextBefore'> {
  return object(value) && typeof value.id==='string' && (value.role==='user' || value.role==='assistant') && typeof value.time==='string'
    && nonnegative(value.offset) && nonnegative(value.endOffset) && nonnegative(value.length) && value.offset<=value.endOffset && value.endOffset<=value.length
    && typeof value.hash==='string' && digestPattern.test(value.hash);
}
function isReceipt(value:unknown):value is LearningReceipt {
  return object(value) && typeof value.id==='string' && typeof value.time==='string' && (value.outcome==='recorded' || value.outcome==='nothing-durable')
    && typeof value.summary==='string' && typeof value.inputHash==='string' && digestPattern.test(value.inputHash)
    && Array.isArray(value.sources) && value.sources.every(isSourceRef) && Array.isArray(value.records) && value.records.every(isRef)
    && (value.conflictAttempts===undefined || nonnegative(value.conflictAttempts))
    && (value.skippedReports===undefined || nonnegative(value.skippedReports))
    && (value.skippedProposals===undefined || nonnegative(value.skippedProposals))
    && (value.writes===undefined || (object(value.writes) && nonnegative(value.writes.created) && nonnegative(value.writes.updated)
      && nonnegative(value.writes.reused) && value.writes.reused<=value.records.length));
}
function readState(store:MemoryStore):State {
  // Fixed SELECT over the schema-owned TEXT column; parse its JSON below before use.
  const row=store.db.query('SELECT value FROM meta WHERE key=?').get(STATE_KEY) as {value:string}|null;
  if(!row) return {schema:1,cursor:null,reviewedBatches:0,lastPacket:null};
  let state:unknown;
  try {state=JSON.parse(row.value);} catch {return fail('LEARN_STATE','learning metadata is not valid JSON; preserve it for inspection');}
  if(!object(state) || state.schema!==1 || !nonnegative(state.reviewedBatches) || (state.lastPacket!==null && typeof state.lastPacket!=='string'))
    return fail('LEARN_STATE','unsupported or damaged learning metadata; preserve it for inspection');
  const cursor=state.cursor;
  if(cursor!==null && !isCursor(cursor)) return fail('LEARN_STATE','damaged learning cursor; do not reset it to skip sources');
  const result:State={schema:1,cursor,reviewedBatches:state.reviewedBatches,lastPacket:state.lastPacket};
  const lag=state.autoLag;
  if(lag!==undefined) {
    if(!object(lag) || !nonnegative(lag.pending) || !(lag.previousPending===null || nonnegative(lag.previousPending)))
      return fail('LEARN_STATE','invalid automatic review counters');
    result.autoLag={pending:lag.pending,previousPending:lag.previousPending};
  }
  return result;
}
function anchor(store:MemoryStore,cursor:Cursor|null,checkText:boolean) {
  if(!cursor) return;
  // Column shapes are fixed by this schema-owned SELECT, not by external JSON.
  const row=store.db.query(`SELECT id${checkText?',text':''} FROM episodes WHERE rowid=?`).get(cursor.position) as {id:string;text?:string}|null;
  if(!row || row.id!==cursor.id || (checkText && (hash(row.text!)!==cursor.hash || cursor.offset>row.text!.length || (cursor.complete && cursor.offset!==row.text!.length))))
    fail('LEARN_STATE','the reviewed source anchor changed or disappeared; preserve original episodes and inspect the ledger');
}
function boundary(id:string) {
  const match=typeof id==='string' ? /^learn1:([1-9]\d*):(\d+):([a-f0-9]{64})$/.exec(id) : null;
  if(!match || !nonnegative(Number(match[1])) || !nonnegative(Number(match[2]))) return fail('LEARN_INPUT','use the exact packet id returned by learn action=next');
  return {position:Number(match[1]),offset:Number(match[2])};
}
function splits(text:string,at:number) {
  return at>0 && at<text.length && /[\uD800-\uDBFF]/.test(text[at-1]) && /[\uDC00-\uDFFF]/.test(text[at]);
}
// One set of cut rules for the real reader and the cost preview. No text copy in the preview.
function sourceSpan(text:string,offset:number,used:number,through=Infinity) {
  if(splits(text,offset)) fail('LEARN_STATE','source cursor splits a UTF-16 surrogate pair');
  let contextAt=Math.max(0,offset-CONTEXT_BEFORE);
  if(splits(text,contextAt)) contextAt--;
  const overlap=offset-contextAt, left=MAX_CHARACTERS-used-overlap;
  if(left<2 && text.length>offset) return;
  let endOffset=Math.min(text.length,offset+left,through);
  if(endOffset<offset) return;
  if(splits(text,endOffset)) endOffset--;
  return {contextAt,endOffset,overlap};
}
function packet(store:MemoryStore,through?:{position:number;offset:number},state=readState(store)) {
  const before=state.cursor;
  anchor(store,before,true);
  const sources:LearningSource[]=[];
  let characters=0, after=before;
  const comparison=before && !before.complete ? '>=' : '>';
  // A bounded reader exits early. Own and finalize its statement: Bun's cached
  // query iterator retains its cursor after break and cannot safely be rebound.
  const statement=store.db.prepare(`SELECT rowid AS position,id,role,time,text FROM episodes WHERE rowid ${comparison} ? AND rowid<=? ORDER BY rowid LIMIT ?`);
  try {
    // Column shapes are fixed by the schema-owned SELECT above.
    const rows=statement.iterate(before?.position ?? 0,through?.position ?? Number.MAX_SAFE_INTEGER,MAX_SOURCES) as
      Iterable<{position:number;id:string;role:'user'|'assistant';time:string;text:string}>;
    for(const row of rows) {
      if(row.role!=='user' && row.role!=='assistant') fail('LEARN_STATE',`source ${row.id} has an unsupported original role`);
      const offset=before && row.position===before.position ? before.offset : 0;
      const span=sourceSpan(row.text,offset,characters,through?.position===row.position ? through.offset : undefined);
      if(!span) break;
      const {contextAt,endOffset}=span;
      const contextBefore=row.text.slice(contextAt,offset), text=row.text.slice(offset,endOffset), sourceHash=hash(row.text);
      sources.push({id:row.id,role:row.role,time:row.time,offset,endOffset,length:row.text.length,hash:sourceHash,text,contextBefore});
      after={position:row.position,id:row.id,offset:endOffset,hash:sourceHash,complete:endOffset===row.text.length};
      characters+=contextBefore.length+text.length;
      if(!after.complete || characters>=MAX_CHARACTERS) break;
    }
  } finally {statement.finalize();}
  // The upper boundary is encoded in the offer. Appended messages cannot enlarge
  // that offer between next and complete; no reservation write or lease is needed.
  const sourceRefs=sources.map(({text:_,contextBefore:__,...source})=>source);
  const fingerprint=hash(JSON.stringify({schema:1,scope:resolve(store.storageRoot),before,sources:sourceRefs}));
  const id=sources.length ? `learn1:${after!.position}:${after!.offset}:${fingerprint}` : null;
  return {state,after,view:{id,sources,characters,characterLimit:MAX_CHARACTERS,sourceLimit:MAX_SOURCES,coverageIsNotEvidence:true as const}};
}
function pendingSources(store:MemoryStore,cursor:Cursor|null) {
  // COUNT always returns one numeric row for this fixed aggregate.
  const count=store.db.query('SELECT COUNT(*) n FROM episodes WHERE rowid>?').get(cursor?.position ?? 0) as {n:number};
  return count.n+(cursor && !cursor.complete ? 1 : 0);
}
const lagDelta=(lag:AutoLag)=>lag.previousPending===null ? null : lag.pending-lag.previousPending;
// The adaptive launch gate only needs the last two observations, not a queue scan.
export function learningDelta(store:MemoryStore) {
  const {autoLag}=readState(store);
  return autoLag ? lagDelta(autoLag) : null;
}

// Fast path for the terminal. Stop after five full source batches; the actual
// cost preview still uses sourceSpan and is only requested by a human.
export function learningPulse(store:MemoryStore) {
  const state=readState(store),{cursor,autoLag,reviewedBatches}=state;
  anchor(store,cursor,false);
  const limit=5*MAX_SOURCES;
  const count=store.db.query<{n:number},[number,number]>(
    'SELECT COUNT(*) n FROM (SELECT 1 FROM episodes WHERE rowid>? LIMIT ?)'
  ).get(cursor?.position ?? 0,limit)!.n;
  const pending=count+Number(!!cursor && !cursor.complete);
  return {large:pending>=limit,pending:Math.min(limit,pending),delta:autoLag ? lagDelta(autoLag) : null,reviewedBatches};
}
function backlog(store:MemoryStore,{cursor,autoLag}:State) {
  return {pendingSources:pendingSources(store,cursor),partialSource:!!cursor && !cursor.complete,
    ...(autoLag ? {autoLag:{...autoLag,delta:lagDelta(autoLag)}} : {})};
}
export function learningStatus(store:MemoryStore) {
  const state=readState(store);
  anchor(store,state.cursor,false);
  return {...backlog(store,state),reviewedBatches:state.reviewedBatches,lastPacket:state.lastPacket,
    reviewInProgress:learningBusy(store),coverageIsNotEvidence:true as const};
}
export function learningNext(store:MemoryStore) {return packet(store).view;}

export function learningPreview(store:MemoryStore) {
  return store.db.transaction(()=>{
    const {cursor}=readState(store);
    anchor(store,cursor,true);
    const partialSource=!!cursor && !cursor.complete;
    let packets=0, pendingSources=0, characters=0, overlapCharacters=0, used=0, count=0;
    const rows=store.db.prepare<{role:string;text:string},[number]>(
      `SELECT role,text FROM episodes WHERE rowid ${partialSource?'>=':'>'} ? ORDER BY rowid`);
    try {
      for(const row of rows.iterate(cursor?.position ?? 0)) {
        if(row.role!=='user' && row.role!=='assistant') fail('LEARN_STATE','source has an unsupported original role');
        let offset=partialSource && !pendingSources ? cursor.offset : 0;
        pendingSources++;
        characters+=row.text.length-offset;
        do {
          if(count===MAX_SOURCES || used===MAX_CHARACTERS) count=used=0;
          const span=sourceSpan(row.text,offset,used);
          if(!span) {count=used=0;continue;}
          if(!count) packets++;
          count++;
          overlapCharacters+=span.overlap;
          used+=span.endOffset-span.contextAt;
          offset=span.endOffset;
          if(offset<row.text.length) count=used=0;
        } while(offset<row.text.length);
      }
    } finally {rows.finalize();}
    return {pendingSources,partialSource,packets,characters,overlapCharacters,
      note:'One main-agent turn per packet. UTF-16 source units, repeated context counted separately. Not tokens or price.'};
  }).deferred();
}

// Freeze only the high-water mark, never the source text or a SQLite transaction.
// Each later offer revalidates the live cursor. Concurrent appends wait for the next command.
function learningQueue(store:MemoryStore) {
  const {position}=store.db.query('SELECT COALESCE(MAX(rowid),0) AS position FROM episodes').get() as {position:number};
  const through={position,offset:Number.MAX_SAFE_INTEGER};
  let previous:string|null=null;
  return () => {
    const {state,view}=packet(store,through);
    if(previous && state.lastPacket!==previous)
      fail('LEARN_CONFLICT','the review prefix changed during learn all; inspect learn status before resuming');
    previous=view.id;
    return view;
  };
}

// One main-agent review per project. Only the launch is transactional: normal
// work can still commit while the model runs. A slow live owner never times out.
const OWNER='learning.v1.owner';
export function learningBusy(store:MemoryStore) {
  const row=store.db.query<{value:string},[string]>('SELECT value FROM meta WHERE key=?').get(OWNER);
  if(!row) return false;
  const pid=Number(row.value.split(':',1)[0]);
  if(!Number.isSafeInteger(pid) || pid<=0) return fail('LEARN_STATE','invalid review owner');
  if(pid===process.pid) return true;
  try {process.kill(pid,0);return true;}
  catch(error) {
    if((error as NodeJS.ErrnoException).code==='ESRCH') return false;
    if((error as NodeJS.ErrnoException).code==='EPERM') return true;
    throw error;
  }
}

export function openReview(store:MemoryStore,mode:ReviewAudit['mode'],showTotal:boolean) {
  return store.db.transaction(()=>{
    if(learningBusy(store)) return;
    const next=mode==='all' ? learningQueue(store) : ()=>learningNext(store);
    const first=next(),total=showTotal && first.id ? pendingSources(store,readState(store).cursor) : 0;
    if(!first.id && mode!=='one') return {first,next,total};
    const owner=process.pid+':'+randomUUID();
    store.db.query('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run(OWNER,owner);
    return {first,next,total,release:()=>store.db.query('DELETE FROM meta WHERE key=? AND value=?').run(OWNER,owner)};
  }).immediate();
}

export function learningRead(store:MemoryStore,id:string):LearningReceipt & {found:true;coverageIsNotEvidence:true} | {id:string;found:false} {
  boundary(id);
  // Fixed SELECT over the schema-owned TEXT column; validate the persisted JSON.
  const row=store.db.query('SELECT value FROM meta WHERE key=?').get(RECEIPT_PREFIX+id) as {value:string}|null;
  if(!row) return {id,found:false};
  return {...parseReceipt(row.value,id),found:true,coverageIsNotEvidence:true};
}
function parseReceipt(value:string,id:string) {
  let receipt:unknown;
  try {receipt=JSON.parse(value);} catch {return fail('LEARN_STATE','review receipt is damaged; preserve it for inspection');}
  if(!isReceipt(receipt) || receipt.id!==id) return fail('LEARN_STATE','review receipt is invalid; preserve it for inspection');
  return receipt;
}

// For offline transfer only. Replay the original boundaries, not today's
// entire backlog. Packet IDs include the checkout path; equal IDs are neither
// required nor sufficient to prove that two receipts cover the same bytes.
export function verifiedReviews(store:MemoryStore) {
  const state=readState(store);
  const keys=store.db.query<{key:string},[string]>('SELECT key FROM meta WHERE key GLOB ?').all(RECEIPT_PREFIX+'*')
    .map(({key})=>{
      const id=key.slice(RECEIPT_PREFIX.length);
      return {id,...boundary(id)};
    }).sort((a,b)=>a.position-b.position || a.offset-b.offset);
  if(keys.length!==state.reviewedBatches || (keys.at(-1)?.id??null)!==state.lastPacket)
    fail('LEARN_STATE','receipt count or last receipt disagrees with the learning cursor');
  const cursor:State={schema:1,cursor:null,lastPacket:null,reviewedBatches:0};
  const version=store.db.query('SELECT 1 FROM versions WHERE id=? AND version=?');
  const reviews=keys.map(key=>{
    const raw=store.db.query<{value:string},[string]>('SELECT value FROM meta WHERE key=?').get(RECEIPT_PREFIX+key.id)!.value;
    const {sources,outcome,summary,records,inputHash}=parseReceipt(raw,key.id);
    const {view,after}=packet(store,key,cursor);
    const span=JSON.stringify(sources);
    if(!after || after.position!==key.position || after.offset!==key.offset || !sources.length ||
      span!==JSON.stringify(view.sources.map(({text,contextBefore,...ref})=>ref)) ||
      hash(JSON.stringify({outcome,summary,records}))!==inputHash || records.some(ref=>!version.get(ref.id,ref.version)))
      fail('LEARN_STATE','reviewed sources, result or pinned versions disagree with the original receipt');
    cursor.cursor=after;
    return {...key,span:hash(span),receipt:hash(raw)};
  });
  if(JSON.stringify(cursor.cursor)!==JSON.stringify(state.cursor))
    fail('LEARN_STATE','inconsistent end of the reviewed source prefix');
  return reviews;
}

export function learningReport(store:MemoryStore) {
  return store.db.transaction(()=>{
    const state=readState(store);
    anchor(store,state.cursor,true);
    let reviewedBatches=0, recordedBatches=0, nothingDurableBatches=0, unmeasuredBatches=0;
    let created=0,updated=0,reused=0,characters=0;
    let conflictAttempts=0,unmeasuredConflictBatches=0,skippedReports=0,skippedProposals=0;
    const rows=store.db.prepare<{key:string;value:string},[string]>('SELECT key,value FROM meta WHERE key GLOB ?');
    try {
      for(const row of rows.iterate(RECEIPT_PREFIX+'*')) {
        const receipt=parseReceipt(row.value,row.key.slice(RECEIPT_PREFIX.length));
        reviewedBatches++;
        if(receipt.outcome==='recorded') recordedBatches++;else nothingDurableBatches++;
        for(const ref of receipt.sources) characters+=ref.endOffset-ref.offset;
        if(receipt.conflictAttempts===undefined) unmeasuredConflictBatches++;
        else conflictAttempts+=receipt.conflictAttempts;
        skippedReports+=receipt.skippedReports ?? 0;
        skippedProposals+=receipt.skippedProposals ?? 0;
        if(!receipt.writes) {unmeasuredBatches++;continue;}
        created+=receipt.writes.created;updated+=receipt.writes.updated;reused+=receipt.writes.reused;
      }
    } finally {rows.finalize();}
    if(reviewedBatches!==state.reviewedBatches) fail('LEARN_STATE','receipt count disagrees with the learning cursor');
    return {reviewedBatches,recordedBatches,nothingDurableBatches,unmeasuredBatches,characters,created,updated,reused,
      conflictAttempts,unmeasuredConflictBatches,skippedReports,skippedProposals,...backlog(store,state),
      note:'Acknowledged packets only. Writes count versions, reuse counts existing versions cited. Conflict attempts were blocked before confirmation; not necessarily unresolved. Coverage is not evidence.'};
  }).deferred();
}

// Only the live adapter knows which successful commits belong to the supplied review.
// A v1 reference alone cannot distinguish creation from reuse of a previous record.
function writeCounts(writes:readonly WikiRecordRef[],records:readonly WikiRecordRef[]) {
  const written=new Set<string>();
  let created=0;
  for(const ref of writes) {
    const key=ref.id+'@'+ref.version;
    if(written.has(key)) continue;
    written.add(key);
    if(ref.version===1) created++;
  }
  const reused=records.reduce((n,ref)=>n+Number(!written.has(ref.id+'@'+ref.version)),0);
  return {created,updated:written.size-created,reused};
}
export function learningComplete(store:MemoryStore,input:LearningCompletion,signal?:AbortSignal,writes?:readonly WikiRecordRef[],audit?:ReviewAudit) {
  const cancelled=()=>{if(signal?.aborted) fail('LEARN_ABORTED','the review was cancelled; coverage was not advanced');};
  cancelled();
  const through=boundary(input.id), refs=input.records ?? [];
  if(!['recorded','nothing-durable'].includes(input.outcome) || typeof input.summary!=='string' || !input.summary.trim() || input.summary.length>2000 || scrub(input.summary)!==input.summary
    || !Array.isArray(refs) || refs.length>30 || (input.outcome==='recorded' ? refs.length===0 : refs.length!==0))
    fail('LEARN_INPUT','supply outcome=recorded with 1–30 checked record versions, or nothing-durable with no records, and a non-secret review summary of 1–2000 characters');
  const seen=new Set<string>();
  for(const ref of refs) {
    if(!isRef(ref) || seen.has(ref.id)) fail('LEARN_INPUT','record references need distinct existing IDs and exact positive versions');
    seen.add(ref.id);
  }
  const records=refs.map(({id,version})=>({id,version})).sort((a,b)=>a.id.localeCompare(b.id));
  const inputHash=hash(JSON.stringify({outcome:input.outcome,summary:input.summary,records}));
  return store.db.transaction(()=>{
    cancelled();
    const previous=learningRead(store,input.id);
    if(previous.found) {
      if(previous.inputHash!==inputHash) fail('LEARN_CONFLICT','this packet already has a different review result; read its receipt instead of replacing it');
      const {found:_,coverageIsNotEvidence:__,...receipt}=previous;
      return {unchanged:true,receipt,coverageIsNotEvidence:true as const};
    }
    const current=packet(store,through);
    if(!current.view.id || current.view.id!==input.id) fail('LEARN_CONFLICT','the packet sources or coverage prefix changed; request next again and review the current packet');
    for(const ref of records) {
      const record=store.current(ref.id), evidence=store.verifyRecord(ref.id);
      if(!record || record.version!==ref.version || record.freshness==='STALE' || !('match' in evidence) || evidence.match!==true)
        fail('LEARN_RECORD',`${ref.id} v${ref.version} is missing, changed, STALE or unsupported by its source; recall and check it before completing`);
    }
    const receipt:LearningReceipt={id:input.id,time:new Date().toISOString(),outcome:input.outcome,summary:input.summary,records,
      ...(writes ? {writes:writeCounts(writes,records)} : {}),
      ...(audit ? {conflictAttempts:audit.conflictAttempts,skippedReports:audit.skippedReports ?? 0,
        skippedProposals:audit.skippedProposals ?? 0} : {}),
      sources:current.view.sources.map(({text:_,contextBefore:__,...source})=>source),inputHash};
    const state:State={schema:1,cursor:current.after,reviewedBatches:current.state.reviewedBatches+1,lastPacket:input.id};
    // Measure the tail *after* successive automatic confirmations, including arrivals
    // between turns. Manual catch-up (or a legacy writer) starts a new baseline.
    if(audit?.mode==='auto') state.autoLag={previousPending:current.state.autoLag?.pending ?? null,pending:pendingSources(store,current.after)};
    cancelled();
    store.db.query('INSERT INTO meta(key,value) VALUES(?,?)').run(RECEIPT_PREFIX+input.id,JSON.stringify(receipt));
    store.db.query('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run(STATE_KEY,JSON.stringify(state));
    return {unchanged:false,receipt,coverageIsNotEvidence:true as const};
  }).immediate();
}
