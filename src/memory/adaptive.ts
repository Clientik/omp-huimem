// Count the whole model request, including cache traffic. The host reports usage
// after a response, not before it. This is a gate between packets, not a price
// estimate or permission to abort a main-agent turn (which can take user input).
export type RequestUsage = { totalTokens?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
const valid = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
function tokens(usage?: RequestUsage) {
  if (!usage) return 0;
  if (valid(usage.totalTokens) && usage.totalTokens) return usage.totalTokens;
  const {input, output, cacheRead = 0, cacheWrite = 0} = usage;
  return valid(input) && valid(output) && valid(cacheRead) && valid(cacheWrite) ? input + output + cacheRead + cacheWrite : 0;
}

export class AdaptiveBudget {
  private used = 0;
  private unknown = false;
  private context?: number;
  private lastPacket = 0;
  private packet = 0;

  // Only called at an eligible idle boundary. The last user request is a
  // fallback estimate for hosts that cannot supply a current context size.
  admit(limit: number, context: number | undefined, previous?: RequestUsage) {
    this.context = valid(context) && context ? context : tokens(previous);
    return !this.status(limit).paused;
  }
  charge(usage?: RequestUsage) {
    const n = tokens(usage);
    if (!n) this.unknown = true;
    this.packet += n;
    this.used += n;
  }
  finish() {
    if (!this.packet) this.unknown = true;
    this.lastPacket = this.packet;
    this.packet = 0;
  }
  status(limit: number) {
    const remaining = Math.max(0, limit - this.used);
    const reserve = Math.max(this.context ?? 0, this.lastPacket);
    const paused = this.unknown ? 'usage unavailable' : !remaining ? 'budget reached'
      : this.context === 0 ? 'context unavailable' : remaining < reserve ? 'insufficient budget' : undefined;
    return {limit, used:this.used, remaining, lastPacketTokens:this.lastPacket, reserve, paused};
  }
}
