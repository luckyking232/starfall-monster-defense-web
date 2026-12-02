export const LUA_WASM_FALLBACK = 'compat/polywasm.worker.js';

function workerUnsupported(reason: string, cause?: unknown): never {
  throw Object.assign(new Error(`${reason}。请使用最新版 Chrome、Edge 或 Firefox 打开游戏。`, { cause }), {
    code: 'lua-worker-unsupported',
  });
}

export function importVerifiedWorkerScript(bytes: Uint8Array): void {
  const scope = globalThis as typeof globalThis & { importScripts?: (...urls: string[]) => void };
  if (typeof scope.importScripts !== 'function') workerUnsupported('当前浏览器无法加载游戏工作线程脚本');
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'text/javascript' }));
  try {
    scope.importScripts(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function ensureLuaWorkerWebAssembly(loadFallback: () => Promise<Uint8Array>): Promise<void> {
  if (typeof BigInt !== 'function' || typeof BigInt64Array !== 'function' || typeof BigUint64Array !== 'function') {
    workerUnsupported('当前浏览器缺少 Lua 所需的 64 位整数支持');
  }
  if (typeof globalThis.WebAssembly?.instantiate === 'function') return;

  const fallback = await loadFallback();
  try {
    importVerifiedWorkerScript(fallback);
  } catch (error) {
    if (error instanceof EvalError) {
      workerUnsupported('当前浏览器禁止动态编译 JavaScript，无法启动 Lua 兼容引擎', error);
    }
    if (error instanceof DOMException && error.name === 'SecurityError') {
      workerUnsupported('当前浏览器限制加载 Lua 兼容引擎', error);
    }
    throw error;
  }
  if (typeof globalThis.WebAssembly?.instantiate !== 'function') workerUnsupported('当前浏览器无法启动 Lua 兼容引擎');
}
