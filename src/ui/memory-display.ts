import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { LearningReceipt } from '../memory/learning';
import type { MemoryHealth } from './memory-health';
import type { UiLanguage } from './language';

type Mode = 'auto' | 'all' | 'one';
type Progress = {
  mode: Mode; packet: number; total: number; done: number; partial: boolean; saved: number;
  stage: string; finished?: { acknowledged: boolean; left: number };
};
type Tone = 'accent' | 'success' | 'warning' | 'error' | 'muted';
type Operation = { op?: string; action?: string; scope?: string };
const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const operation = (input: Operation) => [input.op, input.action].filter(Boolean).join(' ');
const stages:Record<string,string>={
  read:'чтение', finish:'завершение', status:'состояние', recall:'поиск', episodes:'сообщения', attachments:'вложения', history:'история',
  evidence:'источники', doctor:'проверка', commit:'сохранение', wiki:'Wiki', index:'индекс', learn:'обучение',
  next:'следующий пакет',complete:'подтверждение',publish:'публикация',plan:'план',list:'список',lint:'проверка',
  discover:'связи',rebuild:'перестроение',session:'сессия',personal:'личная',auto:'авто',one:'пакет',all:'очередь',
};
const stageName=(name:string,ru:boolean)=>ru?name.split(' ').map(k=>stages[k]??k).join(' '):name;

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
  constructor(private readonly language:UiLanguage) {}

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
    report?.(this.language.ru ? `huimem: записи не сохранены (${problems.join('; ')}). Подробнее: Ctrl+O.`
      : `huimem: unresolved review commit (${problems.join('; ')}). Ctrl+O for details.`);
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
    const {ru,text:t}=this.language;
    const idle = `${records} ${t('rec','зап.')} · ` + (automatic ? color('success',t('auto','авто')) : color('muted',t('auto off','авто выкл.')));
    const lag=report?.lag ?? 0;
    const count=report?.visible.length ?? 0;
    const attention=count ? ' · '+color('warning',`${t('attention','подсказки')}: ${count} · /huimem`) : '';
    const healthy=report?.checked && !report.items.length && !flags && !pause && !this.checkpointMissing
      ? ' · '+color('success',t('healthy','в норме')) : '';
    const alert = (lag > 0 ? ' · ' + color('warning', `${t('lag','очередь')} +${lag}`) : '')
      + (pause ? ' · ' + color('warning', `! ${this.language.pause(pause)}`) : '');
    const warnings = (tui && this.checkpointMissing ? ' · ' + color('warning', t('! no checkpoint','! нет сводки')) : '')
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
        const coverage = p.total ? `${p.done}/${p.total} ${t('msg','сообщ.')}` + (p.partial ? t(' partial',' частично') : ` · ${Math.floor(100*p.done/p.total)}%`) : t('empty queue','очередь пуста');
        const step = p.finished ? (ru?`осталось ${p.finished.left}`:`${p.finished.left} left`) : color('accent',stageName(p.stage,ru));
        const code = this.issues.keys().next().value;
        const issue = code ? ' · ' + color('warning', `! ${code}`) : '';
        body = `${state}${stageName(p.mode,ru)} #${p.packet}${issue} · ${coverage} · ` + color(p.saved ? 'success' : 'muted', ru?`сохранено ${p.saved}`:`${p.saved} saved`)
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
export function renderMemoryCall(input: Operation, options: DrawOptions,ru=false) {
  if (options.cancelled) return ru?'Память проекта · отменено':'Project memory · cancelled';
  if (options.expanded) return (ru?'Память проекта · ':'Project memory · ') + JSON.stringify(input, null, 2);
}
export function renderMemoryResult(result: { content: readonly { type: string; text?: string }[]; details?: unknown; isError?: boolean },
    options: DrawOptions, _theme: unknown, input: Operation = {},ru=false) {
  if (options.expanded) return result.content.map(part => part.text ?? '').join('\n');
  if (reviewResult(result.details)) return;
  const label=ru?'Память проекта':'Project memory';
  if(input.op==='attachments' && result.details && typeof result.details==='object' &&
    'code' in result.details && result.details.code==='ATTACHMENT_DENIED')
    return `${label} · ${ru?'Вложения не переданы':'No attachments shared'} · Ctrl+O`;
  if (result.isError) {
    const d=result.details;
    const code=d && typeof d==='object' && 'code' in d && typeof d.code==='string' ? d.code : 'MEMORY_ERROR';
    if(code==='ATTACHMENT_MODEL') return `${label} · ${ru?'Текущая модель не принимает изображения':'This model cannot receive images'} · ${code} · Ctrl+O`;
    if(ru) {
      return `${label} · Ошибка: ${code} · Ctrl+O`;
    }
    const first = result.content[0]?.text?.split('\n', 1)[0] ?? 'Failed';
    return `Project memory · ${first.slice(0, 160)} · Ctrl+O`;
  }
  const scope = input.scope && input.scope !== 'project' ? ` · ${stageName(input.scope,ru)}` : '';
  return `${label}${scope} · ${stageName(operation(input),ru)} · Ctrl+O`;
}
