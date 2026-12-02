import { element } from '../scenes/dom';
import { redactUiDiagnosticText, type UiErrorMessage } from '../../runtime/ui/protocol';

type Task = { label:string; stageId?:number; prepare:()=>Promise<void>; skip?:()=>void };

class BattleResourceError extends Error {
  constructor(readonly resource: string, override readonly cause: unknown) { super(resource); }
}

export async function prepareBattleResource(resource: string, prepare: () => Promise<void>): Promise<void> {
  try { await prepare(); }
  catch (error) { throw new BattleResourceError(resource,error); }
}

function failureReasons(error: unknown): string[] {
  const reasons: string[] = [];
  const seen = new Set<unknown>();
  const messages = new Set<string>();
  const append = (message: string, depth: number) => {
    const clean = redactUiDiagnosticText(message.trim());
    if (!clean || messages.has(clean)) return;
    messages.add(clean);
    reasons.push('  '.repeat(depth) + clean);
  };
  const visit = (reason: unknown, depth: number) => {
    if (reason === undefined || seen.has(reason) || seen.size >= 12) return;
    seen.add(reason);
    if (!(reason instanceof Error) && !(typeof DOMException === 'function' && reason instanceof DOMException)) {
      if (typeof reason === 'string') append(reason,depth);
      return;
    }
    if ('errors' in reason && Array.isArray(reason.errors) && reason.errors.length) {
      for (const failure of reason.errors.slice(0,8)) visit(failure,depth);
    } else {
      append(reason.name === 'Error' ? reason.message : [reason.name,reason.message].filter(Boolean).join(' · '),depth);
    }
    if ('cause' in reason) visit(reason.cause,depth+1);
  };
  visit(error,0);
  return reasons.length ? reasons : ['浏览器未提供错误详情'];
}

function diagnosticContext(stageId?: number) {
  const build = document.querySelector<HTMLMetaElement>('meta[name="game-build"]')?.content;
  const channel = document.querySelector<HTMLMetaElement>('meta[name="game-channel"]')?.content;
  return [build && `构建 ${build}`, channel && `发布渠道 ${channel}`, stageId !== undefined && `关卡 ${stageId}`];
}

function appendDiagnosticDetails(row: HTMLElement, report: string): void {
  const details = element('details','battle-wait-diagnostic');
  const text = element('textarea');
  text.value = report;
  text.readOnly = true;
  text.spellcheck = false;
  text.rows = 4;
  text.setAttribute('aria-label','诊断文本');
  const status = element('span','battle-wait-copy-status');
  status.setAttribute('role','status');
  const copy = element('button',undefined,'复制诊断');
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(report);
      status.textContent = '诊断已复制';
    } catch {
      details.open = true;
      text.focus();
      text.select();
      status.textContent = '已选中诊断文本，可长按复制';
    }
  };
  details.append(element('summary',undefined,'查看诊断'),text,copy,status);
  row.append(details);
}

function appendDiagnostic(row: HTMLElement, task: Task, error: unknown): void {
  const resource = error instanceof BattleResourceError ? error.resource : undefined;
  const reasons = failureReasons(error instanceof BattleResourceError ? error.cause : error);
  const direct = reasons[0]!.trim().replace(/\s+/g,' ');
  const shortReason = direct.length > 140 ? direct.slice(0,139) + '…' : direct;
  row.append(element('p','battle-wait-reason',[resource,shortReason].filter(Boolean).join(' · ')));
  appendDiagnosticDetails(row, [task.label + '加载失败', ...diagnosticContext(task.stageId), resource, ...reasons].filter(Boolean).join('\n'));
}

export function appendBattleFailureDiagnostic(panel: HTMLElement, failure: UiErrorMessage, stageId: number, frame?: number): void {
  const { diagnostic, requestId } = failure;
  const report = ['战斗失败', ...diagnosticContext(stageId), `最后已知帧 ${frame ?? '未知'}`,
    diagnostic?.phase && `阶段 ${diagnostic.phase}`, requestId !== undefined && `请求编号 ${requestId}`,
    `${failure.code}: ${failure.message}`, diagnostic?.stack].filter(Boolean).join('\n');
  appendDiagnosticDetails(panel, redactUiDiagnosticText(report));
}

/** Shows only the resources that still prevent the original battle from starting. */
export class BattleWait {
  readonly root = element('div','battle-wait');
  private readonly list = element('div','battle-wait-list');
  private cancel = new AbortController();

  constructor() {
    this.root.hidden = true;
    this.root.setAttribute('aria-label','战斗资源加载');
    this.list.setAttribute('aria-live','polite');
    this.root.append(this.list);
  }

  open(): void {
    this.close();
    this.root.hidden = false;
  }

  async prepare(task: Task): Promise<void> {
    const signal = this.cancel.signal;
    const row = element('div','battle-wait-row');
    this.list.append(row);
    while (!signal.aborted) {
      row.textContent = '正在准备' + task.label + '…';
      try {
        await task.prepare();
        break;
      } catch (error) {
        if (signal.aborted) break;
        console.warn(task.label + '准备失败',error);
        const choice = await new Promise<'retry'|'skip'|'cancel'>(resolve => {
          const cancel = () => resolve('cancel');
          signal.addEventListener('abort', cancel, {once:true});
          row.textContent = task.label + '加载失败';
          const action = (label:string, value:'retry'|'skip') => {
            const button = element('button',undefined,label);
            button.onclick = () => { signal.removeEventListener('abort',cancel); resolve(value); };
            row.append(button);
          };
          action(task.skip ? '重试音乐' : '重试画面','retry');
          if (task.skip) action('无音乐进入','skip');
          appendDiagnostic(row,task,error);
        });
        if (choice === 'retry') continue;
        if (choice === 'skip') task.skip?.();
        break;
      }
    }
    row.remove();
    if (!signal.aborted && !this.list.childElementCount) this.list.textContent = '正在进入战斗…';
  }

  nativeVisible(visible:boolean): void {
    this.root.classList.toggle('with-original',visible);
  }

  close(): void {
    this.cancel.abort();
    this.cancel = new AbortController();
    this.list.replaceChildren();
    this.root.hidden = true;
    this.nativeVisible(false);
  }
}
