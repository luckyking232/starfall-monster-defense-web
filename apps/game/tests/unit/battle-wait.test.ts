import { afterEach, expect, test, vi } from 'vitest';
import { BattleWait, prepareBattleResource } from '../../src/ui/battle-wait';

class FakeElement {
  readonly children: FakeElement[] = [];
  readonly classList = {toggle:vi.fn()};
  readonly select = vi.fn();
  readonly focus = vi.fn();
  hidden = false;
  open = false;
  value = '';
  className = '';
  onclick?: () => void | Promise<void>;
  private parent?: FakeElement;
  private text = '';

  constructor(readonly tag: string) {}
  get childElementCount(): number { return this.children.length; }
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(''); }
  set textContent(value: string) { this.text = value; this.replaceChildren(); }
  setAttribute() {}
  append(...children: FakeElement[]): void {
    this.children.push(...children);
    for (const child of children) child.parent = this;
  }
  replaceChildren(...children: FakeElement[]): void { this.children.length = 0; this.append(...children); }
  remove(): void { this.parent?.children.splice(this.parent.children.indexOf(this),1); }
  find(tag: string, text?: string): FakeElement | undefined {
    if (this.tag === tag && (text === undefined || this.textContent === text)) return this;
    for (const child of this.children) {
      const found = child.find(tag,text);
      if (found) return found;
    }
  }
}

function loadingScreen(copy = vi.fn(async (_message: string) => {})) {
  vi.stubGlobal('document',{
    createElement:(tag: string) => new FakeElement(tag),
    querySelector:(selector: string) => {
      if (selector.includes('game-build')) return {content:'qa-revision'};
      if (selector.includes('game-channel')) return {content:'test'};
    },
  });
  vi.stubGlobal('navigator',{clipboard:{writeText:copy}});
  const wait = new BattleWait();
  const root = wait.root as unknown as FakeElement;
  return {wait,root,copy};
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test('shows the curtain effect failure inline, copies its cause chain and retries the original resources', async () => {
  vi.spyOn(console,'warn').mockImplementation(() => {});
  const {wait,root,copy} = loadingScreen();
  const texture = new Error('HTTP 503 https://fallstar.online/assets/loading.png?session=private#preview');
  const shader = new AggregateError([
    new Error('WebGL 1 material setup failed', {cause:texture}),
    new Error('WebGL 2 shader compiler error', {cause:new Error('Fragment shader link failed',{cause:new Error(texture.message)})}),
  ], 'WebGL material setup failed');
  const prepare = vi.fn(async () => {}).mockRejectedValueOnce(shader);
  wait.open();
  const ready = wait.prepare({label:'过场画面',stageId:78000001,
    prepare:() => prepareBattleResource('原版过场特效',prepare)});
  await vi.waitFor(() => expect(root.find('button','重试画面')).toBeDefined());

  expect(root.textContent).toContain('原版过场特效');
  expect(root.textContent).toContain('WebGL 1 material setup failed');
  expect(root.find('details')?.open).toBe(false);
  await root.find('button','复制诊断')!.onclick!();
  const report = copy.mock.calls[0]?.[0];
  expect(report).toContain('构建 qa-revision');
  expect(report).toContain('发布渠道 test');
  expect(report).toContain('关卡 78000001');
  expect(report).toContain('HTTP 503 https://fallstar.online/assets/loading.png');
  expect(report?.match(/HTTP 503/g)).toHaveLength(1);
  expect(report).toContain('WebGL 2 shader compiler error');
  expect(report).toContain('Fragment shader link failed');
  expect(report).not.toMatch(/session=|#preview/);

  await root.find('button','重试画面')!.onclick!();
  await ready;
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(root.find('details')).toBeUndefined();
});

test('labels the original FGUI window and makes the diagnostic selectable when clipboard fails', async () => {
  vi.spyOn(console,'warn').mockImplementation(() => {});
  const {wait,root} = loadingScreen(vi.fn(async () => { throw new Error('clipboard unavailable'); }));
  wait.open();
  const ready = wait.prepare({label:'过场画面', prepare:() => prepareBattleResource('原版过场界面（FGUI）',() => {
    throw new Error('FGUI 图集加载失败', {cause:'assets/loading.webp?temporary=private'});
  })});
  await vi.waitFor(() => expect(root.find('button','复制诊断')).toBeDefined());
  expect(root.textContent).toContain('原版过场界面（FGUI）');
  expect(root.textContent).toContain('FGUI 图集加载失败');
  await root.find('button','复制诊断')!.onclick!();
  const field = root.find('textarea');
  expect(field?.select).toHaveBeenCalledOnce();
  expect(field?.value).toContain('assets/loading.webp');
  expect(field?.value).not.toContain('temporary=');
  wait.close();
  await ready;
  expect(root.find('details')).toBeUndefined();
});
