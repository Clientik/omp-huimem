// Context preparation is observable, influence is not. Count once per request,
// project ID and version across repacks. The existing journal bounds this window.
import type { MemoryStore } from './core';

export const USAGE_RECORDS_LIMIT = 100;

export type UsageUnit = {
  run: string;
  id: string;
  version: number;
  deliveries: number;         // сколько записей журнала доставили эту версию в этом запуске
  rereads: number;            // явных recall id= по этой же версии после первой доставки
  staleAtDelivery: boolean;   // при выдаче запись была помечена STALE (наблюдалось, не выводится)
  currentVersion: number | null; // последняя версия сейчас; null — записи в реестре больше нет
  superseded: boolean;        // текущая версия новее доставленной
  evidenceChecks: number;     // сверок доказательств, назвавших ровно эту id@version
};
export type UsageReport = {
  delivered: number;  // различных доставленных единиц (run,id,version) в сохранённом окне
  reread: number;     // единиц, которые после доставки явно вызывали recall id= тем же запуском
  stale: number;      // единиц, доставленных уже устаревшими (наблюдалось при выдаче)
  superseded: number; // единиц, чья версия в реестре к сейчас ушла вперёд
  missing: number;    // единиц, чьей записи в реестре больше нет
  evidence: number;   // всех сверок доказательств в окне, включая чужие ID и эпизоды
  receipts: number;   // записей журнала прочитано
  runs: number;       // различных запусков в окне
  omitted: number;    // единиц не попавших в records из-за предела
  records: UsageUnit[];
  note: string;
};

type ReceiptRow = {run:string;channel:string;data:string};
type ReceiptCandidate = {id?:unknown;version?:unknown;stale?:unknown;scope?:unknown;finalBlock?:unknown;reason?:unknown};

function walkUsage(store:MemoryStore,visit:(run:string,channel:string,id:string,version:number,c:ReceiptCandidate)=>void) {
  const runs=new Set<string>();
  let evidence=0,receipts=0;
  // seq order makes an explicit read before delivery ineligible. The suffix of
  // run is the mutation generation, not a new user request.
  const rows=store.db.query<ReceiptRow,[]>('SELECT run,channel,data FROM retrieval_receipts ORDER BY seq');
  for(const row of rows.iterate()) {
    receipts++;
    const run=row.run.replace(/:\d+$/,'');
    runs.add(run);
    if(row.channel==='tool-search') continue;
    const data:{candidates?:ReceiptCandidate[]}=JSON.parse(row.data);
    for(const c of data.candidates ?? []) {
      if(c.scope!==undefined && c.scope!=='project') continue;
      if(row.channel==='tool-evidence') evidence++;
      if(typeof c.id!=='string' || typeof c.version!=='number' || !Number.isInteger(c.version) || c.version<1) continue;
      if(row.channel==='context' && c.finalBlock!=='complete' && c.finalBlock!=='quote-clipped') continue;
      visit(run,row.channel,c.id,c.version,c);
    }
  }
  return {runs,evidence,receipts};
}

// Unlike the bounded sample displayed by /usage, quality covers every current
// version in the retained window, including direct reads without prior delivery.
export function currentUsage(store:MemoryStore,versions:ReadonlyMap<string,number>) {
  const byId=new Map<string,{delivered:boolean;explicitReads:number;evidenceChecks:number}>();
  walkUsage(store,(_run,channel,id,version,c)=>{
    if(versions.get(id)!==version) return;
    const usage=byId.get(id) ?? {delivered:false,explicitReads:0,evidenceChecks:0};
    if(channel==='context') usage.delivered=true;
    else if(channel==='tool-id' && c.reason==='selected') usage.explicitReads++;
    else if(channel==='tool-evidence') usage.evidenceChecks++;
    byId.set(id,usage);
  });
  return byId;
}

export function usageReport(store: MemoryStore, limit: number = USAGE_RECORDS_LIMIT): UsageReport {
  return store.db.transaction(()=>{
    const units=new Map<string,UsageUnit>();
    const {runs,evidence,receipts}=walkUsage(store,(run,channel,id,version,c)=>{
      const key=`${run}\0${id}\0${version}`;
      let unit=units.get(key);
      if(channel==='context') {
        if(!unit) {
          unit={run,id,version,deliveries:0,rereads:0,staleAtDelivery:false,currentVersion:null,superseded:false,evidenceChecks:0};
          units.set(key,unit);
        }
        unit.deliveries++;
        unit.staleAtDelivery ||= c.stale===true;
      } else if(unit && channel==='tool-id' && c.reason==='selected') unit.rereads++;
      else if(unit && channel==='tool-evidence') unit.evidenceChecks++;
    });
    let reread=0,stale=0,superseded=0,missing=0;
    const latest=new Map<string,number|null>();
    const records:UsageUnit[]=[];
    const version=store.db.query<{v:number|null},[string]>('SELECT MAX(version) v FROM versions WHERE id=?');
    for(const u of units.values()) {
      if(!latest.has(u.id)) latest.set(u.id,version.get(u.id)?.v ?? null);
      u.currentVersion=latest.get(u.id) ?? null;
      u.superseded=u.currentVersion!==null && u.currentVersion>u.version;
      if(u.superseded) superseded++;
      if(u.currentVersion===null) missing++;
      if(u.rereads) reread++;
      if(u.staleAtDelivery) stale++;
      if(records.length<limit && records.length<USAGE_RECORDS_LIMIT) records.push(u);
    }
    return {delivered:units.size,reread,stale,superseded,missing,evidence,receipts,runs:runs.size,
      omitted:units.size-records.length,records,
      note:'Retained project receipts only. One delivery per request, ID and version; stale at delivery, explicit ID rereads afterwards. Not proof of influence.'};
  }).deferred();
}
