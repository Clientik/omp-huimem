import { normalizedRecordText, type Change, type MemoryStore, type WorkCheck } from './core';

// Comparison only. Never change the quote saved as evidence or drop a question mark.
export const quoteKey = (text:string) => text.trim().replace(/\s+/g,' ').replace(/(?<=[\p{L}\p{N}])[.。]$/u,'');

// Only a complete, later user statement counts as repeated wording. A substring
// could omit a negation; a form value without its question has no meaning here.
export function laterUserWording(store:MemoryStore,draft:Change) {
  if(!draft.source.episode || draft.source.answers) return;
  const text=quoteKey(draft.text);
  return store.db.query<{id:string},[string,string,string]>(`SELECT u.id FROM episodes original
    JOIN episodes u ON u.rowid>original.rowid AND u.time>=original.time
    WHERE original.id=? AND u.role='user' AND u.text IN (?,?)
    AND NOT EXISTS (SELECT 1 FROM meta WHERE key='ask.v1:'||u.id)
    ORDER BY u.rowid DESC LIMIT 1`).get(draft.source.episode,text,text+'.')?.id;
}

type Suggestion = {id:string; kind:'fact'|'decision'|'procedure'; text:string; quote:string};
type UserSource = {id:string; answers?:string};

// The side turn sees older conversation too. It may rescue only this request's
// own prompt and form answers, not material from another turn or open session.
export function saveSuggestions(store:MemoryStore,run:string,sources:UserSource[],items:Suggestion[],fix?:WorkCheck) {
  const saved:string[]=[],skipped:string[]=[];
  if(!items.length) return {saved,skipped};
  const originals=sources.map(({id,answers})=>({episode:id,answers,text:store.episode(id).text as string}));
  const ids=new Set<string>(),quotes=new Set<string>(),texts=new Set<string>();
  const wording=(kind:string,text:string)=>kind+'\n'+normalizedRecordText(text);
  const excerpt=(s:{quote:string;answers?:string})=>(s.answers ?? '')+'\n'+quoteKey(s.quote);
  for(const {id,data} of store.latestRecords()) {
    ids.add(id);
    if(data.status==='retired') {
      if(originals.some(o=>o.episode===data.source.episode)) quotes.add(excerpt(data.source));
      continue;
    }
    quotes.add(excerpt(data.source));
    texts.add(wording(data.kind,data.text));
  }
  for(const {id,kind,text,quote} of items) {
    // The same option value can answer unrelated questions. Never guess its form.
    const matches=kind==='procedure' ? [] : originals.filter(o=>o.text.includes(quote));
    if(matches.length>1) {skipped.push(`${id}:ambiguous-quote`);continue;}
    const user=matches[0];
    const assistant=kind==='procedure' && store.assistantEpisodeQuoting(quote,run);
    const source=assistant ? {episode:assistant.id,quote:assistant.quote}
      : user && {episode:user.episode,answers:user.answers,quote};
    if(!source) {skipped.push(`${id}:quote-not-found`);continue;}
    const key=excerpt(source),claim=wording(kind,text);
    if(ids.has(id)) {skipped.push(`${id}:id-exists`);continue;}
    if(quotes.has(key) || texts.has(claim)) {skipped.push(`${id}:already-saved`);continue;}
    const verified=kind==='procedure' && fix ? {
      text:`${text} Verified by code: \`${fix.text}\` exited ${fix.recovered}, then passed after the fix.`,
      dependsOn:Object.entries(fix.files).flatMap(([path,hash])=>hash ? [{path,hash}] : []).slice(0,20),
    } : {text};
    try {
      store.commit(run,[{id,kind,status:'proposed',expectedVersion:0,...verified,source,
        ...(kind==='decision' ? {rationale:source.quote} : {})}],'curator',{checkpoint:false});
      saved.push(`${id} (${kind})`);
      ids.add(id);quotes.add(key);texts.add(claim);
    } catch(e) {skipped.push(`${id}:${String(e).slice(0,80)}`);}
  }
  return {saved,skipped};
}
