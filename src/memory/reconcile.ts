import { Database } from 'bun:sqlite';
import { normalizedRecordText, type Change } from './core';
import { choiceConflict } from './decisions';
import type { validateBackup } from './restore';

type Staged=ReturnType<typeof validateBackup> & {path:string};
const conflict=(detail:string):never=>{throw new Error('TRANSFER_CONFLICT: '+detail);};
const safeId=(id:string)=>/^[a-zA-Z0-9_.:/-]{1,100}$/.test(id)?id:'unknown';

// A path-dependent packet ID is local to the checkout which reviewed it. Only
// matching ordered spans count as duplicate coverage, never matching totals.
function mergeReviews(db:Database,local:Staged,incoming:Staged,alternatives:string[]) {
  for(const [i,row] of local.reviews.entries()) {
    const other=incoming.reviews[i];
    if(other) {
      if(other.span!==row.span || other.position!==row.position) conflict('incompatible review boundaries');
      if(other.receipt!==row.receipt) alternatives.push(`learn:${row.position}:${row.offset}`);
    } else {
      db.query('INSERT INTO main.meta SELECT * FROM src.meta WHERE key=?').run('learning.v1.receipt:'+row.id);
    }
  }
  if(local.reviews.length>incoming.reviews.length) {
    // Never move a reviewed message to another rowid or jump over an unreviewed tail.
    if(db.query(`SELECT 1 FROM src.episodes s LEFT JOIN main.episodes m ON m.rowid=s.rowid
      WHERE s.rowid<=? AND m.id IS NOT s.id LIMIT 1`).get(local.reviews.at(-1)!.position))
      conflict('the longer review would skip messages from the other checkout');
    db.exec("INSERT OR REPLACE INTO main.meta SELECT * FROM src.meta WHERE key='learning.v1'");
  }
}

// Validate each input on its own. A missing version or original must not be
// masked by an otherwise successful subset comparison or by the other copy.
export function validateRecordHistory(db:Database) {
  if(db.query('SELECT 1 FROM versions GROUP BY id HAVING min(version)<>1 OR max(version)<>count(*) LIMIT 1').get())
    conflict('incomplete version history');
  const broken=db.query<{id:string},[]>(`SELECT v.id FROM versions v
    LEFT JOIN episodes e ON e.id=json_extract(v.data,'$.source.episode')
    WHERE v.id IS NOT json_extract(v.data,'$.id') OR v.version IS NOT json_extract(v.data,'$.expectedVersion')+1
    OR (json_extract(v.data,'$.source.episode') IS NOT NULL AND
      (e.id IS NULL OR NOT instr(e.text,json_extract(v.data,'$.source.quote'))))
    OR (json_extract(v.data,'$.kind')='decision' AND json_extract(v.data,'$.status') IN ('accepted','rejected')
      AND e.role IS NOT 'user') LIMIT 1`).get();
  if(broken) conflict('invalid record evidence: '+safeId(broken.id));
}

// The active record always comes from a whole existing version chain. A
// different interpretation of the same words needs separate human approval;
// a different verdict, source, rejection or exception is not a wording choice.
function mergeVersions(db:Database,alternatives:string[]) {
  const collisions=db.query<{id:string;version:number;a:string;b:string;longer:number},[]>(`SELECT s.id,s.version,s.data a,m.data b,
    (SELECT max(version) FROM src.versions WHERE id=s.id)>(SELECT max(version) FROM main.versions WHERE id=s.id) longer
    FROM src.versions s JOIN main.versions m USING(id,version) WHERE s.data<>m.data OR s.time IS NOT m.time`);
  for(const row of collisions.iterate()) {
    const a=JSON.parse(row.a) as Change,b=JSON.parse(row.b) as Change,key=`${safeId(row.id)}@${row.version}`;
    if(row.longer || a.kind!==b.kind || a.status!==b.status || a.status==='rejected' || a.exceptionTo!==b.exceptionTo ||
      !a.source.episode || a.source.episode!==b.source.episode || a.source.answers!==b.source.answers ||
      !(a.source.quote.includes(b.source.quote) || b.source.quote.includes(a.source.quote))) conflict('incompatible versions: '+key);
    alternatives.push(key);
  }
  const versions=db.query(`INSERT INTO main.versions SELECT * FROM src.versions s WHERE NOT EXISTS
    (SELECT 1 FROM main.versions m WHERE m.id=s.id AND m.version=s.version)`).run().changes;
  if(!versions) return 0;
  const verdicts:Change[]=[];
  const latest=db.query<{data:string},[]>(`SELECT data FROM main.versions JOIN
    (SELECT id,max(version) version FROM main.versions GROUP BY id) USING(id,version)
    WHERE json_extract(data,'$.kind')='decision' AND json_extract(data,'$.status') IN ('accepted','rejected')`);
  for(const row of latest.iterate()) {
    const c=JSON.parse(row.data) as Change,statement=normalizedRecordText(c.text);
    for(const other of verdicts) {
      if(c.exceptionTo===other.id || other.exceptionTo===c.id) continue;
      if(choiceConflict(c,other,statement,normalizedRecordText)) conflict('incompatible decisions: '+safeId(c.id)+' / '+safeId(other.id));
    }
    verdicts.push(c);
  }
  return versions;
}

// Both paths are validated, isolated images. Keep incoming rowids for the next
// fast-forward export. No database or journal in the live project is opened.
export function reconcileDatabase(local:Staged,incoming:Staged,scope:string) {
  const db=new Database(incoming.path,{readwrite:true,strict:true});
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    db.query('ATTACH DATABASE ? AS src').run(local.path);
    return db.transaction(()=>{
      const alternatives:string[]=[];
      if(!db.query(`SELECT 1 FROM main.episodes m JOIN src.episodes s ON m.id=s.id AND m.rowid=s.rowid
        WHERE m.rowid=(SELECT min(rowid) FROM main.episodes) AND s.rowid=(SELECT min(rowid) FROM src.episodes)`).get())
        conflict(`${scope}: no shared original history`);
      if(db.query(`SELECT 1 FROM src.episodes s JOIN main.episodes m USING(id) WHERE s.text IS NOT m.text
        OR s.time IS NOT m.time OR s.role IS NOT m.role OR s.session IS NOT m.session LIMIT 1`).get())
        conflict(`${scope}: different originals share a message ID`);
      const localOnly=db.query(`INSERT INTO main.episodes SELECT * FROM src.episodes s WHERE NOT EXISTS
        (SELECT 1 FROM main.episodes m WHERE m.id=s.id) ORDER BY s.rowid`).run().changes;
      const versions=mergeVersions(db,alternatives);
      mergeReviews(db,local,incoming,alternatives);
      // Preserve source navigation, ask bindings and checkpoint history. Ignore
      // only writer stamps and the ledger handled above. A duplicate key must
      // carry the identical value, even in a table with a composite key.
      for(const table of ['meta','checkpoints','checkpoint_scope','checkpoint_archive']) {
        const filter=table==='meta'?` WHERE key NOT IN ('plugin','upgradeFrom','learning.v1') AND key NOT GLOB 'learning.v1.receipt:*'`:'';
        const absent=`SELECT * FROM src.${table}${filter} EXCEPT SELECT * FROM main.${table}`;
        db.exec(`INSERT OR IGNORE INTO main.${table} ${absent}`);
        if(db.query(`SELECT 1 FROM (${absent}) LIMIT 1`).get()) conflict(`${scope}: incompatible ${table} history`);
      }
      if(db.query(`SELECT 1 FROM main.versions v,json_each(v.data,'$.dependsOn') d WHERE json_extract(d.value,'$.id') IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM main.versions p WHERE p.id=json_extract(d.value,'$.id') AND p.version=json_extract(d.value,'$.version')) LIMIT 1`).get())
        conflict('missing pinned record version');
      return {localOnly,incomingOnly:incoming.episodes-local.episodes+localOnly,versions,alternatives};
    }).immediate();
  } finally {db.close();}
}
