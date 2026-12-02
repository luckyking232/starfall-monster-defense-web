import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const input = process.argv[2];
if (!input) throw new Error('Usage: node scripts/prepare_polywasm.mjs <extracted npm package directory>');

const output = new URL('../public/assets/runtime/compat/', import.meta.url);
const provenance = JSON.parse(readFileSync(new URL('polywasm.provenance.json', output), 'utf8'));

function readPinned(name) {
  const bytes = readFileSync(join(input, name));
  if (createHash('sha256').update(bytes).digest('hex') !== provenance.upstreamFiles[name]) {
    throw new Error(`Unexpected polywasm input: ${name}`);
  }
  return bytes;
}

function replaceOnce(source, from, to) {
  if (source.split(from).length !== 2) throw new Error(`Unexpected upstream polywasm code: ${from}`);
  return source.replace(from, to);
}

const source = readPinned('index.min.js').toString('utf8');
const license = readPinned('LICENSE.md');
// Match the native function table's treatment of an omitted funcref and invalid JS functions.
// Emscripten catches the TypeError and uses the module wrapper constructor at vendor index.js:1377.
const typedTable = replaceOnce(source, 'throw Error("Unexpected foreign function object")',
  'throw new TypeError("Unexpected foreign function object")');
const grow = replaceOnce(typedTable, 'this.grow=(x,T)=>{let A=te.w(p,O?te.h(T):T,x)',
  'this.grow=(x,T)=>{let A=te.w(p,O?te.h(T===undefined?null:T):T,x)');
// Serve a classic Worker script and expose the constructor Wasmoon uses in its abort path.
const classic = replaceOnce(grow, 'export{Rt as WebAssembly};',
  'globalThis.WebAssembly={...Rt,RuntimeError:class RuntimeError extends Error {}};');

mkdirSync(output, { recursive: true });
writeFileSync(new URL('polywasm.worker.js', output), `/* polywasm 0.2.0, Copyright (c) 2024 Evan Wallace. See polywasm.MIT.txt. */\n(() => {\n${classic}})();\n`);
writeFileSync(new URL('polywasm.MIT.txt', output), license);
