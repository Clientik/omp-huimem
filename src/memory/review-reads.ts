import type { Change } from './core';
import type { LearningPacket } from './learning';

// Search rows omit fields that exact reads include. Keep their exposure separate.
// No bodies, misses or search results are cached: every lookup still checks the
// latest version and its dependencies. One exact ID always requests full detail.
export class ReviewReads {
  readonly query: string;
  readonly userSources = new Map<string,string>();
  private readonly shown = new Map<string,{version:number;call:string}>();

  constructor(packet: LearningPacket) {
    // Use the existing automatic retrieval budget. Bound matching work even for
    // a 12k-character packet, and give every source a chance to match.
    this.query = packet.sources.map(s=>s.text.slice(0,120).split(/\s+/,6).join(' ')).join(' ');
    for (const s of packet.sources) if (s.role==='user') this.userSources.set(s.id,s.text);
  }
  retain(messages: readonly {role:string;toolCallId?:string}[], compacted: boolean) {
    if (!this.shown.size) return;
    if (compacted) { this.shown.clear(); return; }
    const present = new Set<string>();
    for (const m of messages) if (m.role==='toolResult' && m.toolCallId) present.add(m.toolCallId);
    for (const [id, seen] of this.shown) if (!present.has(seen.call)) this.shown.delete(id);
  }
  remember(id:string, version:number, call:string, exact=false) {
    this.shown.set(exact ? '=' + id : id, {version,call});
  }
  reference(c:Pick<Change,'id'|'kind'|'status'>, version:number, exact=false) {
    // A task's checkpoint can change without a new record version. Never
    // compress a rejection: keep the original veto and its conditions visible.
    if (c.status==='rejected' || (exact && c.kind==='task')) return;
    if (this.shown.get(exact ? '=' + c.id : c.id)?.version===version)
      return {id:c.id,version,kind:c.kind,status:c.status,alreadyShown:true};
  }
}
