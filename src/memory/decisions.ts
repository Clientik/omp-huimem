import type { Change } from './core';

export const verdict = (c: Change) => c.kind === 'decision' && (c.status === 'accepted' || c.status === 'rejected');

type Basis = { data: Change; version: number };
const basis = (c: Change, version: number) => ({
  id:c.id, version, status:c.status, episode:c.source.episode, path:c.source.path,
  quote:c.source.quote.slice(0,240), ...(c.source.quote.length>240 ? {truncated:true} : {}),
});
type Review = {type:'correction'|'exception'|'requirement'; previous:ReturnType<typeof basis>; incoming:ReturnType<typeof basis>};

// Arbitrary glob containment cannot be inferred. For a scoped base accept a
// named matching file or a subpath of an explicit directory tree only.
function narrower(paths:string[], base?:string[]) {
  const clean=(p:string)=>p.replaceAll('\\','/').replace(/^\.\//,'');
  return paths.every(path=>{
    const child=clean(path);
    if(!/^[\p{L}\p{N}_.-]/u.test(child) || child==='.') return false;
    return !base || base.some(pattern=>{
      const parent=clean(pattern);
      if(parent===child) return false;
      if(!/[*?[\]{}!]/.test(child)) return new Bun.Glob(parent).match(child);
      return parent.endsWith('/**') && child.startsWith(parent.slice(0,-2));
    });
  });
}

// The same choice cannot have incompatible verdicts, including when the two
// records were created in different checkouts and have different IDs.
export function choiceConflict(c:Change,other:Change,statement:string,normalize:(text:string)=>string) {
  const sameScope=other.exceptionTo===c.exceptionTo && (!c.exceptionTo || c.when?.paths.some(p=>other.when?.paths.includes(p)));
  if(sameScope && c.topic && other.topic===c.topic) return 'This decision topic already has a verdict';
  if(sameScope && other.status!==c.status && (other.status==='rejected' || c.status==='rejected') && normalize(other.text)===statement)
    return 'The same choice has an explicit rejection';
}

// Called after source and version checks, under the same write lock as insertion.
// A topic is an explicit single choice, not a keyword. Linked choices can coexist.
export function reviewDecisions(changes:Change[], current:readonly Basis[], newerUser:(next:Change,old:Change)=>boolean,
  reviewing:boolean, normalize:(text:string)=>string) {
  const reviews:Review[]=[];
  const incoming=new Set(changes.map(c=>c.id));
  const existing=new Map<string,Basis>();
  const choices:Basis[]=[];
  for(const row of current) if(verdict(row.data)) {
    existing.set(row.data.id,row);
    if(!incoming.has(row.data.id)) choices.push(row);
  }
  // Compare against the final batch regardless of the order its entries arrived in.
  for(const c of changes) if(verdict(c)) choices.push({data:c,version:c.expectedVersion+1});
  for(const c of changes) {
    const next=basis(c,c.expectedVersion+1);
    const conflict=(row:Basis,reason:string):never=>{
      throw new Error(`DECISION_CONFLICT: ${reason}. ${JSON.stringify({previous:basis(row.data,row.version),incoming:next})}`);
    };
    const old=existing.get(c.id);
    if(old) {
      const prior=old.data;
      const retiring=c.kind==='decision' && c.status==='retired';
      if(!verdict(c) && !retiring) conflict(old,'A proposal or another kind cannot replace a user decision');
      const changed=prior.status!==c.status || prior.text!==c.text || prior.rationale!==c.rationale
        || prior.source.quote!==c.source.quote || prior.source.answers!==c.source.answers
        || prior.reconsiderWhen!==c.reconsiderWhen || prior.exceptionTo!==c.exceptionTo || prior.topic!==c.topic
        || JSON.stringify(prior.when)!==JSON.stringify(c.when);
      // A fresh dependency pin is not a reversal. Preserve ordinary user-backed archival,
      // but never let a historical review, or the rejection itself, undo a later verdict.
      if(changed || c.source.episode!==prior.source.episode) {
        const sameSource=c.source.episode===prior.source.episode;
        const archive=retiring && !reviewing && prior.status==='accepted' && sameSource;
        const laterRequired=reviewing || retiring || prior.status==='rejected' || c.status==='rejected' || !!prior.exceptionTo;
        if(!archive && (sameSource || (laterRequired && !newerUser(c,prior))))
          conflict(old,'A different decision needs new user evidence, not a reinterpretation or rollback');
        reviews.push({type:'correction',previous:basis(prior,old.version),incoming:next});
      }
    }
    if(c.kind!=='decision' || c.status==='retired') continue;
    if(c.exceptionTo) {
      const parent=existing.get(c.exceptionTo);
      if(!parent || parent.data.exceptionTo || incoming.has(c.exceptionTo) || !narrower(c.when!.paths,parent.data.when?.paths)
        || (c.topic && parent.data.topic && parent.data.topic!==c.topic) || !newerUser(c,parent.data))
        throw new Error('INVALID_EXCEPTION: name a saved base decision, use a later user quote and give the narrower scope in when.paths');
      reviews.push({type:'exception',previous:basis(parent.data,parent.version),incoming:next});
    }
    const statement=normalize(c.text);
    for(const row of choices) {
      const other=row.data;
      if(other.id===c.id || other.id===c.exceptionTo || other.exceptionTo===c.id) continue;
      const reason=choiceConflict(c,other,statement,normalize);
      if(reason) conflict(row,reason);
      if(c.links?.includes(other.id) && reviews.length<30)
        reviews.push({type:'requirement',previous:basis(other,row.version),incoming:next});
    }
    // Nothing is published until every entry has passed this comparison.
  }
  return reviews;
}
