import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { gitDirectory, type MemoryStore } from '../memory/core';
import { memoryToolError } from '../memory/errors';
import { learningPulse } from '../memory/learning';
import { projectionStatus, type ProjectionStatus } from '../memory/projection';
import { qualityHealth, type QualityHealth } from '../memory/quality';

export type Advice = {
  label:string; detail:string;
  action:'check'|'review'|'learning'|'quality'|'proposals'|'wiki'|'records';
};

// Only the failure class goes into the existing bounded event journal. Never
// persist or display provider payloads, user input, or unconfirmed writes here.
type Failure={code:string;reviewed:number;count:number};
function lastFailure(store:MemoryStore):Failure|undefined {
  const row=store.db.query<{detail:string},[]>("SELECT detail FROM events WHERE kind='review-failed' ORDER BY seq DESC LIMIT 1").get();
  const parts=row?.detail.match(/^([A-Z][A-Z_0-9]{0,63}):(\d+):(\d+)$/);
  if(parts) return {code:parts[1],reviewed:Number(parts[2]),count:Number(parts[3])};
}

export function reviewFailure(store:MemoryStore,code:string) {
  const {reviewedBatches}=learningPulse(store), prior=lastFailure(store);
  const count=prior?.code===code && prior.reviewed===reviewedBatches ? prior.count+1 : 1;
  return `${code}:${reviewedBatches}:${count}`;
}

export function reviewStop(message?:{stopReason?:string;errorMessage?:string}) {
  if(message?.stopReason==='length') return 'CONTEXT_LIMIT';
  if(message?.stopReason==='aborted') return 'LEARN_ABORTED';
  if(message?.stopReason==='error') return /context.{0,30}(?:length|window|limit|overflow|exceed|full)|too many (?:input )?tokens/i.test(message.errorMessage ?? '')
    ? 'CONTEXT_LIMIT' : 'MODEL_ERROR';
}

function remedy({code,count}:Failure):Advice {
  const label=`Review stopped · ${code}`+(count>1?` ×${count}`:'');
  if(code==='MODEL_ERROR') return {label,action:'learning',detail:'Check the current provider and model connection. Review only after service returns.'};
  if(code==='CONTEXT_LIMIT') return {label,action:'learning',detail:'Compact or start a fresh session with enough context. The unconfirmed packet is still waiting.'};
  if(code==='NO_RECEIPT') return {label,action:'review',detail:count>1?'No confirmation again. Check model tool support before another review.':'No confirmation. Preview the pending messages before resuming.'};
  if(code==='VERSION_CONFLICT') return {label,action:'records',detail:'A record was updated elsewhere. Inspect the latest version and its source before another review.'};
  if(code==='LEARN_CONFLICT') return {label,action:'review',detail:'Another review changed the queue. Check the remaining messages before resuming.'};
  if(code==='SOURCE' || code==='USER_SOURCE_REQUIRED' || code==='LEARN_RECORD')
    return {label,action:'check',detail:'A quote or record could not be verified. Check original sources and versions. Do not invent missing evidence.'};
  const detail=memoryToolError(code).details.fix;
  if(code==='LEARN_ABORTED') return {label,action:'review',detail};
  return {label,action:code==='DECISION_CONFLICT'?'quality':'check',detail};
}

function stamp(root:string,path:string) {
  const info=lstatSync(resolve(root,path),{throwIfNoEntry:false});
  return info ? `${info.mtimeMs}/${info.size}` : '-';
}

// No timers, Git commands or full doctor in the prompt path. Compare local
// checkout metadata at settled turns; unchanged projects are rechecked every
// 20 ordinary turns to pick up edits that bypass Git and huimem.
export class MemoryHealth {
  private files='';
  private registry='';
  private turns=0;
  private quality?:QualityHealth;
  private partial=false;
  private readonly deferred=new Set<string>();
  view:ProjectionStatus['state']='empty';
  policyFailed=false;
  constructor(readonly root:string) {}

  inspect(store:MemoryStore,manual=false) {
    try {
      const git=gitDirectory(this.root);
      const head=git ? stamp(git,'logs/HEAD') : '-';
      const files=[git && stamp(git,'HEAD'),git && head==='-' ? stamp(git,'index') : head,
        ...['MEMORY.md','PROJECT.md','architecture.json'].map(p=>stamp(this.root,'.memory/'+p))].join('|');
      const registry=stamp(this.root,'.memory/RECORDS.md');
      const due=manual || files!==this.files || ++this.turns>=20;
      if(due || registry!==this.registry) {
        this.view=projectionStatus(store.db,store.storageRoot).state;
        this.registry=registry;
      }
      if(!due) return;
      this.files=files;this.turns=0;
      this.quality=qualityHealth(store);
      this.partial=false;
    } catch {
      // A diagnostic failure is not a storage write failure. Never block ordinary work.
      this.quality=undefined;
      this.partial=true;
    }
  }

  later(items:Advice[]) { for(const item of items) this.deferred.add(item.label); }

  report(store:MemoryStore,drafts:number,automatic:boolean,paused?:string) {
    const items:Advice[]=[];
    let lag=0;
    try {
      const pulse=learningPulse(store), failure=lastFailure(store);
      if(failure && failure.reviewed===pulse.reviewedBatches && pulse.pending) items.push(remedy(failure));
      if(paused) items.push({label:`Learning paused · ${paused}`,action:'learning',detail:paused.includes('budget')
        ? 'Check the session budget or wait for a new session. Manual review costs extra.'
        : 'Usage or context estimates are missing. Check model reporting before starting a new session.'});
      lag=automatic ? Math.max(0,pulse.delta ?? 0) : 0;
      if(pulse.large || lag) items.push({label:pulse.large?`Catch up · ${pulse.pending}+ messages waiting`:'Catch up · queue growing',
        detail:'Preview the exact message count and model turns, or adjust auto learning. No review starts without confirmation.',action:'review'});
    } catch (e) {
      const {code,fix}=memoryToolError(e).details;
      items.push({label:`Check learning · ${code}`,detail:fix,action:'check'});
    }
    const q=this.quality;
    if(this.policyFailed) items.push({label:'Check architecture rules',detail:'Review the configured policy and affected files. No rules were changed.',action:'check'});
    if(this.partial) items.push({label:'Memory check incomplete',detail:'Check the local database, documents and source permissions.',action:'check'});
    if(this.view==='empty' && this.registry && this.registry!=='-') items.push({label:'Check external snapshot',
      detail:'RECORDS.md has no local registry behind it. Preserve it separately; it is not original evidence.',action:'check'});
    if(q?.missing || q?.stale) items.push({label:`Check sources · ${q.missing} unverified · ${q.stale} stale`,
      detail:'Compare original evidence, tracked files and documentation. Do not rely on outdated claims.',action:'check'});
    if(q?.wiki) items.push({label:`Check Wiki · ${q.wiki} stale or broken`,detail:'Inspect affected pages and recheck original sources before republishing.',action:'wiki'});
    if(q?.conflicts || q?.duplicates) items.push({label:`Compare records · ${q.conflicts} possible conflicts · ${q.duplicates} similar`,
      detail:'Review candidates, not verdicts. Nothing will be merged or approved.',action:'quality'});
    if(drafts>=30) items.push({label:`Review proposals · ${drafts} drafts`,detail:'Inspect drafts and their sources. No automatic acceptance or removal.',action:'proposals'});
    for(const label of this.deferred) if(!items.some(item=>item.label===label)) this.deferred.delete(label);
    const visible=this.deferred.size ? items.filter(item=>!this.deferred.has(item.label)) : items;
    return {items,visible,lag,checked:!!q && !q.limited && !this.partial};
  }
}
