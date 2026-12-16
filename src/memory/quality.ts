import { normalizedRecordText, queryTerms, type Change, type MemoryStore } from './core';
import { currentUsage } from './usage';
import { laterUserWording, quoteKey } from './proposals';
import { wikiLint } from './wiki';

// Local checks nominate pairs for review. They neither decide semantic equivalence
// nor change the authority of an original, even for an exact match.
const SAMPLE=10, MAX_POSTINGS=64;
type Row={id:string;version:number;data:Change;staleReasons:string[]};
type Pair={ids:string[];versions:number[];reasons:string[]};
const cues={
  negation: /(?<!\p{L})(?:не|нет|нельзя|никогда|запрещ\p{L}*|отклон\p{L}*|без|no|not|never|without|avoid|forbid\p{L}*|reject\p{L}*|don't|mustn't)(?!\p{L})/iu,
  condition: /(?<!\p{L})(?:если|пока|только|кроме|исключ\p{L}*|при условии|if|unless|until|only|except|provided)(?!\p{L})/iu,
  obligation: /(?<!\p{L})(?:обязательн\p{L}*|всегда|долж\p{L}*|требуется|must|always|required|mandatory)(?!\p{L})/iu,
  preference: /(?<!\p{L})(?:можно|желательно|предпоч\p{L}*|хотел\p{L}*|prefer\p{L}*|may|optional|ideally)(?!\p{L})/iu,
};
function signals(text:string) {
  return {numbers:(text.match(/\d+(?:[.,]\d+)*/g) ?? []).sort().join(' '),negation:cues.negation.test(text),
    condition:cues.condition.test(text),obligation:cues.obligation.test(text),preference:cues.preference.test(text)};
}
function differences(a:ReturnType<typeof signals>,b:ReturnType<typeof signals>) {
  const reasons:string[]=[];
  if(a.numbers!==b.numbers) reasons.push('numbers');
  if(a.negation!==b.negation) reasons.push('negation');
  if(a.condition!==b.condition) reasons.push('condition');
  if(a.obligation!==b.obligation || a.preference!==b.preference) reasons.push('modality');
  return reasons;
}
function previous(store:MemoryStore,row:Row) {
  if(row.version<2) return;
  const old=store.db.query<{version:number;data:string},[string,number]>(
    'SELECT version,data FROM versions WHERE id=? AND version<? ORDER BY version DESC LIMIT 1').get(row.id,row.version);
  if(old) return {version:old.version,data:JSON.parse(old.data) as Change};
}
const common=/(?<!\p{L})(?:the|and|for|from|with|not|never|only|must|что|как|для|или|при|это|без|только|если|нельзя)(?!\p{L})/giu;
function describe(row:Row) {
  const text=normalizedRecordText(row.data.text);
  return {row,text,quote:quoteKey(row.data.source.quote),terms:new Set(queryTerms(text.replace(common,' ')).filter(t=>!/^\d+$/.test(t))),signs:signals(text)};
}
type Entry=ReturnType<typeof describe>;
function compare(a:Entry,b:Entry) {
  const x=a.row.data,y=b.row.data;
  if(x.exceptionTo===y.id || y.exceptionTo===x.id || x.exceptionTo!==y.exceptionTo || (x.topic && y.topic && x.topic!==y.topic)) return;
  if(JSON.stringify(x.when?.paths)!==JSON.stringify(y.when?.paths)) return;
  const exact=a.text===b.text,topic=!!x.topic && x.topic===y.topic;
  if(x.source.answers!==y.source.answers) return;
  const overlap=x.source.episode && x.source.episode===y.source.episode && (a.quote.includes(b.quote) || b.quote.includes(a.quote));
  if(!exact && !topic && !overlap) {
    let shared=0;
    for(const term of a.terms) if(b.terms.has(term)) shared++;
    // Two shared stems, and at least two thirds of the combined vocabulary
    // (Sørensen–Dice). A common word alone is never a merge suggestion.
    if(shared<2 || 3*shared<a.terms.size+b.terms.size) return;
  }
  const reasons=differences(a.signs,b.signs);
  if((overlap || exact) && a.quote!==b.quote) for(const reason of differences(signals(a.quote),signals(b.quote)))
    if(!reasons.includes(reason)) reasons.push(reason);
  if((x.status==='rejected')!==(y.status==='rejected')) reasons.push('rejection');
  if(topic && !exact) reasons.push('same decision topic');
  if(!reasons.length && !overlap && (x.kind!==y.kind || a.row.staleReasons.length || b.row.staleReasons.length)) return;
  return {conflict:!!reasons.length,pair:{ids:[x.id,y.id],versions:[a.row.version,b.row.version],
    reasons:reasons.length ? reasons : [overlap ? (a.quote===b.quote?'same quote':'overlapping quotes') : exact?'same text':'similar terms']}};
}
type Comparison=NonNullable<ReturnType<typeof compare>>;
function related(entries:Entry[],selected?:Entry,visit?:(a:Entry,b:Entry,result:Comparison)=>void) {
  const conflicts:Pair[]=[],mergeCandidates:Pair[]=[];
  let conflictCount=0,mergeCount=0,scanLimited=false;
  const add=(a:Entry,b:Entry)=>{
    const result=compare(a,b);
    if(!result) return;
    if(visit) {visit(a,b,result);return;}
    const list=result.conflict ? conflicts : mergeCandidates;
    if(result.conflict) conflictCount++;else mergeCount++;
    if(list.length<SAMPLE) list.push(result.pair);
  };
  if(selected) {
    for(const e of entries) if(e!==selected) add(selected,e);
  } else {
    // Bound broad scans on a large registry. A focused check above never uses
    // this cut-off. Identical texts always have a representative, even if short.
    const postings=new Map<string,Entry[]>(),exact=new Map<string,Entry>();
    for(const entry of entries) {
      const candidates=new Set<Entry>(),first=exact.get(entry.text);
      if(first) candidates.add(first);else exact.set(entry.text,entry);
      const index=(term:string)=>{
        const bucket=postings.get(term);
        if(!bucket) {postings.set(term,[entry]);return;}
        if(bucket.length>=MAX_POSTINGS) {scanLimited=true;return;}
        for(const candidate of bucket) candidates.add(candidate);
        bucket.push(entry);
      };
      for(const term of entry.terms) index(term);
      if(entry.row.data.topic) index('topic:'+entry.row.data.topic);
      if(entry.row.data.source.episode) index('episode:'+entry.row.data.source.episode);
      for(const candidate of candidates) add(candidate,entry);
    }
  }
  return {conflicts,mergeCandidates,conflictCount,mergeCount,scanLimited};
}
function inspect(store:MemoryStore,id?:string) {
  const entries=store.inspectRecords().filter(row=>row.data.status!=='retired').map(describe);
  const selected=id ? entries.find(e=>e.row.id===id) : undefined;
  if(id && !selected) throw new Error(`QUALITY_RECORD: ${id} is missing or retired. Use the ID of a current project record.`);
  return {entries,selected,pairs:related(entries,selected)};
}

// Keep only counters for the footer. No usage history, previous versions,
// conversation excerpts or model calls are needed for a routine check.
export type QualityHealth=ReturnType<typeof qualityHealth>;
export function qualityHealth(store:MemoryStore) {
  return store.db.transaction(()=>{
    const {entries,pairs}=inspect(store);
    let stale=0,missing=0;
    for(const {row} of entries) {
      if(row.staleReasons.length) stale++;
      if(!store.verifyRecordSource(row.id,row).match) missing++;
    }
    const wiki=wikiLint(store);
    return {stale,missing,conflicts:pairs.conflictCount,duplicates:pairs.mergeCount,
      wiki:wiki.issues.length,limited:pairs.scanLimited || wiki.truncated};
  }).deferred();
}

function evidence(store:MemoryStore,{data:c,version}:{data:Change;version:number}) {
  const s=c.source,original=s.episode ? store.episodeSource(s.episode,s.quote) : undefined;
  const question=s.answers ? store.episode(s.answers) : undefined;
  return {id:c.id,version,kind:c.kind,status:c.status,text:c.text,rationale:c.rationale,topic:c.topic,
    when:c.when,exceptionTo:c.exceptionTo,reconsiderWhen:c.reconsiderWhen,
    source:{episode:s.episode,path:s.path,quote:s.quote,role:s.path?'file':original?.role,found:original?.found,
      time:original?.time,context:original?.context,answers:s.answers,
      ...(question ? {question:{role:question.role,text:question.text.slice(0,1000),truncated:question.text.length>1000}} : {})}};
}

export function qualityReviewInput(store:MemoryStore,id:string) {
  return store.db.transaction(()=>{
    const {entries,selected,pairs}=inspect(store,id),row=selected!.row;
    const prior=previous(store,row);
    const ids=new Set<string>();
    if(row.data.exceptionTo) ids.add(row.data.exceptionTo);
    for(const pair of [...pairs.conflicts,...pairs.mergeCandidates]) ids.add(pair.ids[1]);
    for(const link of row.data.links ?? []) ids.add(link);
    ids.delete(id);
    const related=[];
    for(const key of ids) {
      const match=entries.find(e=>e.row.id===key);
      if(match) related.push({...evidence(store,match.row),staleReasons:match.row.staleReasons});
      if(related.length===3) break;
    }
    return {selected:evidence(store,row),verification:store.verifyRecord(id),staleReasons:row.staleReasons,
      previous:prior && evidence(store,prior),related,partial:ids.size>related.length || pairs.conflictCount+pairs.mergeCount>SAMPLE};
  }).deferred();
}

export function qualityReport(store:MemoryStore,id?:string) {
  return store.db.transaction(()=>{
    const {entries,selected,pairs}=inspect(store,id);
    const usage=currentUsage(store,new Map(entries.map(({row})=>[row.id,row.version])));
    const view=({row}:Entry)=>({id:row.id,version:row.version,status:row.data.status,stale:!!row.staleReasons.length,
      usage:usage.get(row.id) ?? {delivered:false,explicitReads:0,evidenceChecks:0}});
    const proposals={count:0,explicitlyRead:0,deliveredOnly:0,unobserved:0,checked:0};
    const sample:ReturnType<typeof view>[]=[],sourceChecks:{id:string;version:number;reasons:string[]}[]=[],changes:{id:string;version:number;previousVersion:number;reasons:string[]}[]=[];
    let sourceCheckCount=0,changeCount=0,stale=0;
    for(const entry of entries) {
      const {row,signs}=entry,{id:record,version,data}=row;
      if(row.staleReasons.length) stale++;
      if(data.status==='proposed') {
        proposals.count++;
        const signal=usage.get(record);
        if(signal?.explicitReads) proposals.explicitlyRead++;
        else if(signal?.delivered) proposals.deliveredOnly++;
        else proposals.unobserved++;
        if(signal?.evidenceChecks) proposals.checked++;
        if(!selected && sample.length<SAMPLE) sample.push(view(entry));
      }
      if(selected && entry!==selected) continue;
      const reasons=differences(signals(data.source.quote),signs);
      if(reasons.length && ++sourceCheckCount<=SAMPLE) sourceChecks.push({id:record,version,reasons});
      const old=previous(store,row);
      if(old) {
        const changed=differences(signals(old.data.text),signs);
        if(old.data.status!==data.status) changed.push('status');
        if(changed.length && ++changeCount<=SAMPLE) changes.push({id:record,version,previousVersion:old.version,reasons:changed});
      }
    }
    return {current:entries.length,stale,proposals,proposalSample:sample,selected:selected && {...view(selected),
      evidence:evidence(store,selected.row),verification:store.verifyRecord(selected.row.id)},
      ...pairs,sourceChecks,sourceCheckCount,changes,changeCount,sampleLimit:SAMPLE,
      note:'Review candidates, not verdicts. Compare sources and scope before any merge. Changes may be intentional. Usage is for current versions in retained receipts; unobserved means no delivery or explicit ID read, not useless. No automatic changes. /huimem quality review <id> asks the session model.'};
  }).deferred();
}

// Keep the report a projection of the current registry. No stored groups,
// inferred decisions, expirations or extra model turn.
type Candidate={ref:string;status:string;sameQuote:boolean;relation:'conflicts'|'supersedes'|'corroborates'|'duplicate';reason:string};
const priority={conflicts:0,supersedes:1,corroborates:2,duplicate:3};
const pin=({id,version}:Row)=>`${id}@${version}`;
function origin(store:MemoryStore,row:Row) {
  const {episode,quote}=row.data.source;
  if(!episode) return {role:'file',position:0,time:'',valid:store.verifyRecord(row.id).match===true};
  const original=store.db.query<{role:string;position:number;time:string;found:number},[string,string]>(
    'SELECT role,rowid AS position,time,instr(text,?) AS found FROM episodes WHERE id=?').get(quote,episode);
  return {role:original?.role ?? 'unknown',position:original?.position ?? 0,time:original?.time ?? '',valid:!!original?.found};
}

export function proposalReport(store:MemoryStore,page=1) {
  return store.db.transaction(()=>{
    const entries=store.inspectRecords().filter(row=>row.data.status!=='retired').map(describe);
    const sources=new Map(entries.map(({row})=>[row.id,origin(store,row)]));
    const groups=new Map<string,string[]>(),byOrigin:Record<string,number>={},byKind:Record<string,number>={};
    const drafts=entries.filter(e=>e.row.data.status==='proposed').map(({row})=>{
      const {id,version,data:c}=row,source=sources.get(id)!;
      const keys=[c.source.episode && 'episode:'+c.source.episode,c.topic && 'topic:'+c.topic].filter((k):k is string=>!!k);
      for(const key of keys) {
        const refs=groups.get(key);
        if(!refs) groups.set(key,[pin(row)]);else if(refs.length<4) refs.push(pin(row));
      }
      byOrigin[source.role]=(byOrigin[source.role] ?? 0)+1;
      byKind[c.kind]=(byKind[c.kind] ?? 0)+1;
      return {id,version,ref:pin(row),kind:c.kind,origin:source.role,priority:c.kind==='decision' && source.role==='user',
        stale:!!row.staleReasons.length || !source.valid,keys,data:c,candidates:[] as Candidate[]};
    });
    const byId=new Map(drafts.map(d=>[d.id,d]));
    const consider=(a:Entry,b:Entry,{pair,conflict}:Comparison)=>{
      const item=byId.get(a.row.id);
      if(!item) return;
      const other=b.row.data,from=sources.get(a.row.id)!,to=sources.get(b.row.id)!;
      const later=to.role==='user' && from.valid && from.position>0 && to.position>from.position && to.time>=from.time;
      const independent=later || (to.role==='file' && other.source.path!==item.data.source.path);
      const confirmed=to.valid && !b.row.staleReasons.length && (other.status==='active' || other.status==='accepted');
      let relation:Candidate['relation']='duplicate';
      if(conflict) relation='conflicts';
      else if(confirmed && later && other.status==='accepted' && item.kind==='decision' && a.text===b.text) relation='supersedes';
      else if(confirmed && independent && a.text===b.text && quoteKey(other.text)===b.quote) relation='corroborates';
      const list=item.candidates;
      const sameQuote=!!other.source.episode && other.source.episode===item.data.source.episode && a.quote===b.quote;
      list.push({ref:pin(b.row),status:other.status,sameQuote,relation,reason:pair.reasons.join(', ')});
      list.sort((x,y)=>Number(y.sameQuote)-Number(x.sameQuote) || priority[x.relation]-priority[y.relation]);
      if(list.length>3) list.pop();
    };
    const {scanLimited}=related(entries,undefined,(a,b,result)=>{consider(a,b,result);consider(b,a,result);});
    // inspectRecords is already in ID order; stable partition keeps pages repeatable.
    drafts.sort((a,b)=>Number(b.priority)-Number(a.priority));
    const offset=(page-1)*SAMPLE;
    const items=drafts.slice(offset,offset+SAMPLE).map(({keys,data,...item})=>({
      ...item,text:data.text.slice(0,160),episode:data.source.episode,topic:data.topic,laterUserEpisode:laterUserWording(store,data),
      group:[...new Set(keys.flatMap(k=>groups.get(k)!))].filter(ref=>ref!==item.ref).slice(0,3),
    }));
    return {page,pages:Math.ceil(drafts.length/SAMPLE),perPage:SAMPLE,items,scanLimited,
      counts:{proposed:drafts.length,decisions:byKind.decision ?? 0,byOrigin,byKind,
        stale:drafts.filter(d=>d.stale).length,withCandidates:drafts.filter(d=>d.candidates.length).length},
      note:'Possible matches, not verdicts. Groups share a source or topic. Compare scope, refusals and original evidence; no records changed.'};
  }).deferred();
}
