import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { LearningReceipt } from '../memory/learning';
import type { MemoryHealth } from './memory-health';

type Mode = 'auto' | 'all' | 'one';
type Progress = {
  mode: Mode; packet: number; total: number; done: number; partial: boolean; saved: number;
  stage: string; finished?: { acknowledged: boolean; left: number };
};
type Tone = 'accent' | 'success' | 'warning' | 'error' | 'muted';
type Operation = { op?: string; action?: string; scope?: string };
const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const operation = (input: Operation) => [input.op, input.action].filter(Boolean).join(' ');

// A single host-owned row. Only the cached glyph changes on a tick: no queries,
// file reads, model calls or background learning scheduler.
export class MemoryFooter {
  private progress?: Progress;
  private redraw?: () => void;
  private clearLine?: () => void;
  private stopClock?: () => void;
  private frame = 0;
  private readonly issues = new Map<string,Set<string>>();
  private report?: (message:string)=>void;
  checkpointMissing = false;

  get visible() { return !!this.redraw; }
  get reviewing() { return this.visible && !!this.progress && !this.progress.finished; }

  // A rejected batch is atomic. A successful but unrelated operation, including
  // a receipt, cannot clear its error. Retries may split it across commits.
  defer(code:string, ids:string[], report:(message:string)=>void) {
    const pending = this.issues.get(code) ?? new Set<string>();
    for (const id of ids) pending.add(id);
    this.issues.set(code,pending);
    this.report=report;
    this.redraw?.();
  }
  committed(ids:string[], corrected:(code:string)=>void) {
    for (const [code,pending] of this.issues) {
      for (const id of ids) pending.delete(id);
      if (!pending.size) { this.issues.delete(code); corrected(code); }
    }
    if (!this.issues.size) this.report=undefined;
  }
  private flush() {
    if (!this.issues.size) return;
    const problems=Array.from(this.issues,([code,ids])=>`${code}: ${Array.from(ids).join(', ')}`);
    this.issues.clear();
    const report=this.report;
    this.report=undefined;
    report?.(`huimem: unresolved review commit (${problems.join('; ')}). Ctrl+O for details.`);
  }

  begin(mode: Mode, packet: number, total: number) {
    this.flush();
    if (packet === 1) this.progress = { mode, packet, total, done: 0, partial: false, saved: 0, stage: 'read' };
    else if (this.progress) {
      this.progress.packet = packet;
      this.progress.stage = 'read';
    }
  }
  activity(input: Operation) {
    const p = this.progress;
    if (!p || p.finished || !input.op) return;
    const stage = operation(input);
    if (stage !== p.stage) { p.stage = stage; this.redraw?.(); }
  }
  written(saved: number) {
    if (this.progress) this.progress.saved = saved;
  }
  acknowledge(receipt: LearningReceipt) {
    const p = this.progress;
    if (!p) return;
    for (const source of receipt.sources) {
      p.partial = source.endOffset < source.length;
      if (!p.partial) p.done++;
    }
    p.stage = 'finish';
    this.redraw?.();
  }
  finish(acknowledged: boolean, left: number) {
    this.flush();
    if (this.progress) this.progress.finished = { acknowledged, left };
    this.stopClock?.();
  }
  nextRequest() {
    this.flush();
    this.progress = undefined;
    this.checkpointMissing = false;
    this.stopClock?.();
    this.redraw = undefined;
  }
  reset() {
    this.nextRequest();
    this.hide();
  }
  hide() {
    this.flush();
    this.stopClock?.();
    this.redraw = undefined;
    this.clearLine?.();
    this.clearLine = undefined;
  }
  invite(ctx:ExtensionContext,hint:string) {
    const ui=ctx.ui;
    ui.setStatus('huimem','huimem · '+(ui.theme?.fg ? ui.theme.fg('accent',hint) : hint));
    this.clearLine=()=>ui.setStatus('huimem',undefined);
  }
  show(ctx: ExtensionContext, records: number, flags: string, automatic: boolean, report?:ReturnType<MemoryHealth['report']>, pause?: string) {
    const ui = ctx.ui;
    const tui = ctx.hasUI && ctx.mode === 'tui';
    const color = (tone: Tone, text: string) => tui && ui.theme?.fg ? ui.theme.fg(tone, text) : text;
    const brand = color('accent', 'huimem') + ' ';
    const idle = `${records} rec · ` + (automatic ? color('success','auto') : color('muted','auto off'));
    const lag=report?.lag ?? 0;
    const count=report?.visible.length ?? 0;
    const attention=count ? ' · '+color('warning',`attention: ${count} · /huimem`) : '';
    const healthy=report?.checked && !report.items.length && !flags && !pause && !this.checkpointMissing
      ? ' · '+color('success','healthy') : '';
    const alert = (lag > 0 ? ' · ' + color('warning', `lag +${lag}`) : '')
      + (pause ? ' · ' + color('warning', `! ${pause}`) : '');
    const warnings = (tui && this.checkpointMissing ? ' · ' + color('warning', '! no checkpoint') : '')
      + (flags ? color('error', flags) : '');
    const p = tui ? this.progress : undefined;
    const running = !!p && !p.finished;
    let body = '';
    const paint = () => {
      try { ui.setStatus('huimem', brand + (running ? color('accent', frames[this.frame]) + ' ' : '') + body); }
      catch {
        // A detached UI must not turn a committed receipt into a tool failure.
        this.stopClock?.();
        this.redraw = this.clearLine = undefined;
      }
    };
    const redraw = () => {
      if (!p) body = idle + alert + warnings + (attention || healthy);
      else {
        const state = p.finished ? (p.finished.acknowledged ? color('success', '✓') : color('warning', '!')) + ' ' : '';
        const coverage = p.total ? `${p.done}/${p.total} msg` + (p.partial ? ' partial' : ` · ${Math.floor(100*p.done/p.total)}%`) : 'empty queue';
        const step = p.finished ? `${p.finished.left} left` : color('accent', p.stage);
        const code = this.issues.keys().next().value;
        const issue = code ? ' · ' + color('warning', `! ${code}`) : '';
        body = `${state}${p.mode} #${p.packet}${issue} · ${coverage} · ` + color(p.saved ? 'success' : 'muted', `${p.saved} saved`)
          + ` · ${step}${alert}${warnings}${p.finished ? attention : ''}`;
      }
      paint();
    };
    this.clearLine = () => ui.setStatus('huimem', undefined);
    this.stopClock?.();
    this.redraw = tui ? redraw : undefined;
    redraw();
    if (running && this.visible && ctx.setInterval && ctx.clearTimer) {
      const clock = ctx.setInterval(() => {
        this.frame = (this.frame + 1) % frames.length;
        paint();
      }, 160);
      this.stopClock = () => { ctx.clearTimer(clock); this.stopClock = undefined; };
    }
  }
}

// The result's display tag survives replay. Never decide whether a settled
// card is hidden from the *current* turn: Ctrl+O can redraw old calls too.
export function reviewResult(details: unknown) {
  return !!details && typeof details === 'object' && 'huimemReview' in details;
}

type DrawOptions = { expanded: boolean; cancelled?: boolean };
export function renderMemoryCall(input: Operation, options: DrawOptions) {
  if (options.cancelled) return 'Project memory · cancelled';
  if (options.expanded) return 'Project memory · ' + JSON.stringify(input, null, 2);
}
export function renderMemoryResult(result: { content: readonly { type: string; text?: string }[]; details?: unknown; isError?: boolean },
    options: DrawOptions, _theme: unknown, input: Operation = {}) {
  if (options.expanded) return result.content.map(part => part.text ?? '').join('\n');
  if (reviewResult(result.details)) return;
  if (result.isError) {
    const first = result.content[0]?.text?.split('\n', 1)[0] ?? 'Failed';
    return `Project memory · ${first.slice(0, 160)} · Ctrl+O`;
  }
  const scope = input.scope && input.scope !== 'project' ? ` · ${input.scope}` : '';
  return `Project memory${scope} · ${operation(input)} · Ctrl+O`;
}
