import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { ensureLuaWorkerWebAssembly, LUA_WASM_FALLBACK } from '../../runtime/lua-worker';
import type { LuaEngineLike } from '../../runtime/ui/host';

const runtime = new URL('../../public/assets/runtime/', import.meta.url);

afterEach(() => vi.unstubAllGlobals());

it('keeps native WebAssembly and skips the compatibility asset', async () => {
  const loadFallback = vi.fn(async () => new Uint8Array());

  await ensureLuaWorkerWebAssembly(loadFallback);

  expect(loadFallback).not.toHaveBeenCalled();
});

it('loads the verified compatibility asset once when the Worker lacks native WebAssembly', async () => {
  const native = globalThis.WebAssembly;
  vi.stubGlobal('WebAssembly', undefined);
  const importScripts = vi.fn(() => { globalThis.WebAssembly = native; });
  vi.stubGlobal('importScripts', importScripts);
  const loadFallback = vi.fn(async () => new Uint8Array([1]));

  await ensureLuaWorkerWebAssembly(loadFallback);
  await ensureLuaWorkerWebAssembly(loadFallback);

  expect(loadFallback).toHaveBeenCalledTimes(1);
  expect(importScripts).toHaveBeenCalledOnce();
  expect(globalThis.WebAssembly).toBe(native);
});

it('reports a browser upgrade when native Wasm and 64-bit BigInt arrays are unavailable', async () => {
  vi.stubGlobal('WebAssembly', undefined);
  vi.stubGlobal('BigInt64Array', undefined);
  const loadFallback = vi.fn(async () => new Uint8Array());

  await expect(ensureLuaWorkerWebAssembly(loadFallback)).rejects.toMatchObject({
    code: 'lua-worker-unsupported',
    message: expect.stringContaining('最新版 Chrome'),
  });
  expect(loadFallback).not.toHaveBeenCalled();
});

it('reports a dynamic compilation restriction when the shipped compatibility script is blocked', async () => {
  const sandbox = createContext({}, { codeGeneration: { strings: false } });
  const source = readFileSync(new URL(LUA_WASM_FALLBACK, runtime));
  const importScripts = vi.fn(() => {
    try {
      runInContext(source.toString('utf8'), sandbox);
    } catch (error) {
      expect(error).toHaveProperty('name', 'EvalError');
      // A browser's importScripts runs in the caller realm, unlike this Node test context.
      throw new EvalError((error as Error).message, { cause: error });
    }
  });
  vi.stubGlobal('importScripts', importScripts);
  const loadFallback = vi.fn(async () => Uint8Array.from(source));

  await ensureLuaWorkerWebAssembly(loadFallback);
  expect(loadFallback).not.toHaveBeenCalled();
  expect(importScripts).not.toHaveBeenCalled();
  vi.stubGlobal('WebAssembly', undefined);

  await expect(ensureLuaWorkerWebAssembly(loadFallback)).rejects.toMatchObject({
    code: 'lua-worker-unsupported',
    message: expect.stringContaining('禁止动态编译 JavaScript'),
    cause: expect.any(EvalError),
  });
});

it('runs the shipped Wasmoon, Lua callbacks and seeded random numbers without native Wasm', async () => {
  const vendor = new URL('core-worker/inputs/vendor/', runtime);
  const location = { href: 'https://localhost/ui-host-worker.js' };
  const wasmUrl = new URL('glue.wasm', location.href).href;
  const context = createContext({
    console, location, self: { location }, importScripts() {},
    wasmBytes: readFileSync(new URL('glue.wasm', vendor)), wasmUrl,
    performance, structuredClone, setTimeout, clearTimeout, TextDecoder, TextEncoder,
  });
  runInContext(`
    delete globalThis.WebAssembly;
    globalThis.fetch = async (url) => {
      if (url !== wasmUrl) throw Error('Unexpected fetch: ' + url);
      return { arrayBuffer: async () => Uint8Array.from(wasmBytes).buffer };
    };
  `, context);
  runInContext(readFileSync(new URL(LUA_WASM_FALLBACK, runtime), 'utf8'), context);
  runInContext(readFileSync(new URL('index.js', vendor), 'utf8'), context);

  const { wasmoon } = context as {
    wasmoon: { LuaFactory: new (url: string) => { createEngine(options: object): Promise<LuaEngineLike> } };
  };
  const engine = await new wasmoon.LuaFactory(wasmUrl).createEngine({
    openStandardLibs: true, injectObjects: false, enableProxy: false, functionTimeout: 30000,
  });

  try {
    engine.global.set('__HostCall', (operation: string, value: number) => `${operation}:${value}`);
    await expect(engine.doString(`
      local co = coroutine.create(function() coroutine.yield(__HostCall('callback', 7)) end)
      assert(select(2, coroutine.resume(co)) == 'callback:7')
      assert(coroutine.resume(co))
      assert(0x7fffffffffffffff + 1 == math.mininteger)
      assert(not pcall(function() error('expected Lua error') end))
      math.randomseed(70441022, 78000001)
      return _VERSION .. ':' .. table.concat({math.random(1, 100), math.random(1, 100), math.random(1, 100)}, ',')
    `)).resolves.toBe('Lua 5.4:81,1,62');
    const dispatch = await engine.doString('return function(v) return __HostCall("dispatch", v) end');
    expect((dispatch as (value: number) => string)(12)).toBe('dispatch:12');
  } finally {
    engine.global.close();
  }
});
