import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MemoryStore, type RetrievalCandidate } from '../src/memory/core';
import { usageReport } from '../src/memory/usage';

test('usage counts project versions only after final packing and explicit same-request rereads in order',()=>{
  const dir=mkdtempSync(join(tmpdir(),'huimem-usage-')),s=new MemoryStore(dir);
  try {
    const text='private project quote',episode=s.capture('source','user',text);
    const fact={id:'cache',kind:'fact',status:'active',text,expectedVersion:0,source:{episode,quote:text}};
    s.commit('one',[fact],'First');
    const first=s.current('cache')!;
    const candidate:RetrievalCandidate={id:'cache',version:1,score:1,stale:false,pinned:false,selectionBasis:['match:record'],reason:'selected',supersededVersions:0};
    const deliver=(run:string,stale:boolean)=>{
      const candidates=[{...candidate,stale},{...candidate,id:'cut'},{...candidate,id:'partial',reason:'quote-clipped'},
        {...candidate,id:'profile',scope:'personal' as const},{...candidate,id:'dialogue',scope:'session' as const}];
      const packed=candidates.filter(c=>c.id!=='cut').map(c=>JSON.stringify({id:c.id,version:c.version,scope:'scope' in c?c.scope:undefined})).join('\n');
      s.recordRetrieval(run,'context',{text,queryHash:'q',budget:500,candidates,counts:{selected:5},totalCandidates:5,detailsOmitted:0},packed);
    };
    s.recordIdRetrieval('run:0','cache',first);
    deliver('run:0',false);deliver('run:1',true);
    s.recordIdRetrieval('other:1','cache',first);
    s.recordEvidence('run:1','cache',{},[{id:'cache',version:1,match:true}]);
    s.commit('two',[{...fact,text:'New value',expectedVersion:1}],'Updated');
    s.recordIdRetrieval('run:1','cache',s.current('cache'));
    expect(usageReport(s)).toMatchObject({delivered:2,reread:0,stale:1,superseded:1});
    s.recordIdRetrieval('run:2','cache',first);
    s.recordIdRetrieval('run:3','cache',first);
    const reader=new MemoryStore(dir,{readOnly:true});
    try {
      const report=usageReport(reader);
      expect(report).toMatchObject({delivered:2,reread:1,stale:1,superseded:1,omitted:0});
      expect(report.records.map(r=>r.id).sort()).toEqual(['cache','partial']);
      expect(report.records.find(r=>r.id==='cache')).toMatchObject({version:1,deliveries:2,rereads:2,evidenceChecks:1,currentVersion:2});
      expect(JSON.stringify(report)).not.toContain(text);
      expect(usageReport(reader,1)).toMatchObject({delivered:2,omitted:1});
    } finally {reader.close();}
  } finally {s.close();rmSync(dir,{recursive:true,force:true});}
});
