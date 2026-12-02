import { MeshProjectiles } from './mesh-projectiles';

const model = {
  path:'assets/art/effects/prefab/ui_prefab/loading/fx_ui_loading.prefab',
  position:{x:0,y:0,z:0}, scale:{x:1,y:1,z:1}, order:0, time:0, age:0, instance:1,
};

type LoadingApi = 'webgl' | 'webgl2';
type Attempt = { api: LoadingApi; effects: MeshProjectiles };

export class LoadingEffect {
  readonly canvas = document.createElement('canvas');
  private readonly context: CanvasRenderingContext2D;
  private active: Attempt | undefined;
  private preparing: Promise<void> | undefined;
  private disposed = false;
  private frame = 0;

  constructor(private readonly alpha: () => number, private readonly paused: () => boolean,
    private readonly fail: (reason: unknown) => void) {
    this.canvas.className = 'loading-art';
    this.canvas.setAttribute('aria-hidden','true');
    this.canvas.width = 1334;
    this.canvas.height = 750;
    this.canvas.hidden = true;
    const context = this.canvas.getContext('2d');
    if (!context) throw new Error('无法创建过场画布');
    this.context = context;
  }

  prepare(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.preparing ??= this.prepareRenderers().finally(() => { this.preparing = undefined; });
    return this.preparing;
  }

  private createRenderer(api: LoadingApi): Attempt {
    // The browser binds a drawing context type to its canvas after the first successful creation.
    const source = this.canvas.ownerDocument.createElement('canvas');
    const effects = new MeshProjectiles(this.canvas.width, this.canvas.height, 'loading', {
      fail: reason => {
        if (this.active?.effects !== effects || this.preparing) return;
        if (this.canvas.hidden) this.releaseRenderer();
        else this.fail(reason);
      },
    }, source, false, api === 'webgl2' ? 'required' : false);
    return { api, effects };
  }

  private async prepareRenderers(): Promise<void> {
    const preferred = this.active?.api ?? 'webgl';
    const attempts: Error[] = [];
    for (const api of [preferred, preferred === 'webgl' ? 'webgl2' : 'webgl'] as const) {
      try {
        this.active ??= this.createRenderer(api);
        await this.active.effects.prepare();
        return;
      } catch (cause) {
        if (this.disposed) return;
        this.releaseRenderer();
        const details = cause instanceof Error ? cause.message : String(cause);
        attempts.push(new Error(`${api === 'webgl' ? 'WebGL 1' : 'WebGL 2'}：${details}`, { cause }));
      }
    }
    throw new AggregateError(attempts, attempts.map(error => error.message).join('；'));
  }

  private releaseRenderer(): void {
    const active = this.active;
    this.active = undefined;
    active?.effects.dispose();
  }

  show(visible: boolean): void {
    if (visible && this.disposed) return;
    if (visible === !this.canvas.hidden) return;
    this.canvas.hidden = !visible;
    cancelAnimationFrame(this.frame);
    this.context.clearRect(0,0,this.canvas.width,this.canvas.height);
    if (!visible) return;
    let last = performance.now(), age = 0;
    const paint = (now:number) => {
      if (!this.paused()) age += Math.min(0.1,(now-last)/1000);
      last = now;
      const effects = this.active?.effects;
      if (!this.preparing && effects?.drawable) {
        try {
          this.context.clearRect(0,0,this.canvas.width,this.canvas.height);
          this.context.globalAlpha = this.alpha();
          effects.draw(this.context,effects.layers([{...model,age,time:age}],age));
        } catch (error) {
          if (!effects.recoverFrom(error)) {
            this.fail(error);
            return;
          }
        }
      }
      this.frame = requestAnimationFrame(paint);
    };
    this.frame = requestAnimationFrame(paint);
  }

  dispose(): void {
    this.disposed = true;
    this.show(false);
    this.releaseRenderer();
  }
}
