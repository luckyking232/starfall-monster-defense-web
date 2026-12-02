import { afterEach, expect, test, vi } from 'vitest';
import { LoadingEffect } from '../../src/presentation/loading-effect';

const { renderers, plans } = vi.hoisted(() => ({
  renderers: [] as { canvas: HTMLCanvasElement | undefined; api: boolean | 'required' | undefined;
    prepare: () => Promise<void>; dispose: () => void; fail: (reason: unknown) => void }[],
  plans: [] as { prepare?: () => Promise<void>; createError?: Error }[],
}));

vi.mock('../../src/presentation/mesh-projectiles', () => ({
  MeshProjectiles: class {
    constructor(_width: number, _height: number, _group: string, { fail }: { fail: (reason: unknown) => void },
      canvas?: HTMLCanvasElement, _batch?: boolean, api?: boolean | 'required') {
      const plan = plans.shift() ?? {};
      const renderer = { canvas, api, prepare: vi.fn(plan.prepare ?? (() => Promise.resolve())), dispose: vi.fn(), fail };
      renderers.push(renderer);
      if (plan.createError) throw plan.createError;
      Object.assign(this, renderer);
    }
  },
}));

function createLoadingEffect(fail = vi.fn()) {
  const document = { createElement: () => ({ ownerDocument: document, setAttribute() {},
    getContext: () => ({ clearRect() {} }) }) };
  vi.stubGlobal('document', document);
  return new LoadingEffect(() => 1, () => false, fail);
}

function delayed() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.unstubAllGlobals();
  renderers.length = 0;
  plans.length = 0;
});

test('retries the original loading renderer on a fresh WebGL2 canvas after a WebGL1 shader failure', async () => {
  plans.push({ prepare: () => Promise.reject(new Error('fragment highp unavailable')) }, {});
  const loading = createLoadingEffect();
  const preparing = loading.prepare();
  const foreground = loading.prepare();
  await expect(Promise.all([preparing, foreground])).resolves.toEqual([undefined, undefined]);
  expect(foreground).toBe(preparing);
  expect(renderers.map(({ api }) => api)).toEqual([false, 'required']);
  expect(new Set([loading.canvas, ...renderers.map(({ canvas }) => canvas)]).size).toBe(3);
  expect(renderers[0]!.dispose).toHaveBeenCalledOnce();
  expect(renderers[1]!.dispose).not.toHaveBeenCalled();
  await loading.prepare();
  expect(renderers).toHaveLength(2);
  expect(renderers[1]!.prepare).toHaveBeenCalledTimes(2);
});

test('reports both causes and retries a transient fetch failure from a clean renderer', async () => {
  const download = new Error('loading texture HTTP 503');
  const webgl2 = new Error('WebGL 2 context unavailable');
  plans.push({ prepare: () => Promise.reject(download) }, { createError: webgl2 }, {});
  const loading = createLoadingEffect();
  const error = await loading.prepare().catch(reason => reason as AggregateError);
  expect(error).toBeInstanceOf(AggregateError);
  expect((error as AggregateError).message).toContain('WebGL 1');
  expect((error as AggregateError).message).toContain('loading texture HTTP 503');
  expect((error as AggregateError).message).toContain('WebGL 2 context unavailable');
  expect((error as AggregateError).errors.map(reason => reason.cause)).toEqual([download, webgl2]);
  await expect(loading.prepare()).resolves.toBeUndefined();
  expect(renderers.map(({ api }) => api)).toEqual([false, 'required', false]);
  expect(renderers[0]!.dispose).toHaveBeenCalledOnce();
});

test('keeps the existing renderer while its context restoration completes', async () => {
  const restoration = delayed();
  const prepare = vi.fn<() => Promise<void>>().mockResolvedValueOnce().mockReturnValue(restoration.promise);
  plans.push({ prepare });
  const loading = createLoadingEffect();
  await loading.prepare();
  const waiting = loading.prepare();
  expect(loading.prepare()).toBe(waiting);
  expect(renderers).toHaveLength(1);
  expect(renderers[0]!.dispose).not.toHaveBeenCalled();
  restoration.resolve();
  await expect(waiting).resolves.toBeUndefined();
});

test('disposing during preparation retires the attempt and prevents a stale retry on another canvas', async () => {
  const load = delayed();
  plans.push({ prepare: () => load.promise });
  const loading = createLoadingEffect();
  const preparing = loading.prepare();
  loading.dispose();
  load.reject(new Error('late driver failure'));
  await expect(preparing).resolves.toBeUndefined();
  expect(renderers).toHaveLength(1);
  expect(renderers[0]!.dispose).toHaveBeenCalledOnce();
});
