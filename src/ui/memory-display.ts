import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { LearningReceipt } from '../memory/learning';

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
  checkpointMissing = false;

  get visible() { return !!this.redraw; }
  get reviewing() { return this.visible && !!this.progress && !this.progress.finished; }

  begin(mode: Mode, packet: number, total: number) {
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
    if (this.progress) this.progress.finished = { acknowledged, left };
    this.stopClock?.();
  }
  nextRequest() {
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
    this.stopClock?.();
    this.redraw = undefined;
    this.clearLine?.();
    this.clearLine = undefined;
  }
  show(ctx: ExtensionContext, records: number, proposals: number, flags: string, idle: string) {
    const ui = ctx.ui;
    const tui = ctx.hasUI && ctx.mode === 'tui';
    const color = (tone: Tone, text: string) => tui && ui.theme?.fg ? ui.theme.fg(tone, text) : text;
    const brand = color('accent', 'huimem') + ' ';
    const counts = `${records} rec` + (proposals ? ' · ' + color('warning', `${proposals} proposed`) : '');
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
      if (!p) body = counts + idle + warnings;
      else {
        const state = p.finished ? (p.finished.acknowledged ? color('success', '✓') : color('warning', '!')) + ' ' : '';
        const coverage = p.total ? `${p.done}/${p.total} msg` + (p.partial ? ' partial' : '') : 'empty queue';
        const step = p.finished ? `${p.finished.left} left` : color('accent', p.stage);
        body = `${state}${p.mode} #${p.packet} · ${coverage} · ` + color(p.saved ? 'success' : 'muted', `${p.saved} saved`)
          + ` · ${step}${warnings} · ${counts}`;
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
  if (result.isError) {
    const first = result.content[0]?.text?.split('\n', 1)[0] ?? 'Failed';
    return `Project memory · ${first.slice(0, 160)} · Ctrl+O`;
  }
  if (reviewResult(result.details)) return;
  const scope = input.scope && input.scope !== 'project' ? ` · ${input.scope}` : '';
  return `Project memory${scope} · ${operation(input)} · Ctrl+O`;
}
