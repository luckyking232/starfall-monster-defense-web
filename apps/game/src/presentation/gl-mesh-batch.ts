import type { GlMeshInstance } from './gl-mesh';

const objectRows = ['sfObjectX', 'sfObjectY', 'sfObjectZ'] as const;
const inverseRows = ['sfInverseX', 'sfInverseY', 'sfInverseZ'] as const;
const names = [...objectRows, ...inverseRows, 'sfTint', 'sfUvRect', 'sfCustom1'] as const;
export type MeshInstanceAttribute = typeof names[number];
const instanceAttributes = new Set<string>(names);
export const maxMeshBatch = 512;
export const maxMeshInstanceFloats = names.length * 4;

export function isMeshInstanceAttribute(name: string): name is MeshInstanceAttribute {
  return instanceAttributes.has(name);
}

export function batchMeshShader(vertex: string, fragment: string, attributes: ReadonlySet<string>): { vertex: string } | undefined {
  if (/\b(?:hlslcc_mtx4x4)?unity_(?:ObjectToWorld|WorldToObject)\b/.test(fragment)) return undefined;
  const main = /\bvoid\s+main\s*\(\s*(?:void\s*)?\)\s*\{/.exec(vertex);
  if (!main) return undefined;
  let header = vertex.slice(0, main.index);
  let body = vertex.slice(main.index + main[0].length);
  const declarations: string[] = [];
  const locals: string[] = [];

  for (const [suffix, rows, label] of [
    ['ObjectToWorld', objectRows, 'sfObjectColumn'], ['WorldToObject', inverseRows, 'sfInverseColumn'],
  ] as const) {
    const name = `hlslcc_mtx4x4unity_${suffix}`;
    const uniform = new RegExp(`\\buniform\\s+vec4\\s+${name}\\s*\\[\\s*4\\s*\\]\\s*;`);
    if (!uniform.test(header)) continue;
    header = header.replace(uniform, '');
    for (const row of rows) declarations.push(`attribute highp vec4 ${row};`);
    body = body.replace(new RegExp(`\\b${name}\\s*\\[\\s*([0-3])\\s*\\]`, 'g'), (_, index: string) => `${label}${index}`);
    for (const [index, component] of [...'xyzw'].entries()) {
      const xyz = rows.map(row => `${row}.${component}`).join(', ');
      const w = index === 3 ? '1.0' : '0.0';
      locals.push(`highp vec4 ${label}${index} = vec4(${xyz}, ${w});`);
    }
  }
  const transform = /\b(?:hlslcc_mtx4x4)?unity_(?:ObjectToWorld|WorldToObject)\b/;
  if (!declarations.includes('attribute highp vec4 sfObjectX;') || transform.test(header) || transform.test(body)) return undefined;

  for (const [source, input, local] of [
    ['in_COLOR0', 'sfTint', 'sfTintedColor'], ['in_TEXCOORD0', 'sfUvRect', 'sfSheetUv'],
    ['in_TEXCOORD1', 'sfCustom1', 'sfParticleCustom'],
  ] as const) {
    if (!attributes.has(source)) continue;
    const declaration = new RegExp(`\\battribute\\s+(?:(lowp|mediump|highp)\\s+)?(vec[24])\\s+${source}\\s*;`);
    const original = declaration.exec(header);
    const token = new RegExp(`\\b${source}\\b`, 'g');
    if (!original || new RegExp(`\\b${source}\\b`).test(header.replace(declaration, ''))) return undefined;
    const [, precision = 'highp', type] = original;
    if (type !== 'vec4' && source !== 'in_TEXCOORD0') return undefined;
    let value: string;
    body = body.replace(token, local);
    declarations.push(`attribute highp vec4 ${input};`);
    if (source === 'in_COLOR0') {
      header = header.replace(declaration, `attribute highp vec4 ${source};`);
      value = `${source} * ${input}`;
    } else if (source === 'in_TEXCOORD0') {
      const uv = `${source}.xy * ${input}.xy + ${input}.zw`;
      value = type === 'vec2' ? uv : `vec4(${uv}, ${source}.zw)`;
    } else {
      declarations.push('uniform float sfUseCustom1;');
      value = `sfUseCustom1 > 0.5 ? ${input} : ${source}`;
    }
    locals.push(`${precision} ${type} ${local} = ${value};`);
  }
  return { vertex: `${header}\n${declarations.join('\n')}\n${main[0]}\n${locals.join('\n')}\n${body}` };
}

type Values = ArrayLike<number>;

function affine(matrix: Values | undefined): boolean {
  return matrix !== undefined && matrix.length === 16 && matrix[3] === 0 && matrix[7] === 0 && matrix[11] === 0 && matrix[15] === 1;
}

function supported(instance: GlMeshInstance, needsWorldToObject: boolean, needsTint: boolean): boolean {
  return affine(instance.objectToWorld) && (!needsWorldToObject || affine(instance.worldToObject)) &&
    (!needsTint || !!instance.vertexColor);
}

function sameValues(left: Values, right: Values): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
  return true;
}

type EffectCommand = {command: GlMeshInstance};

/** Find a contiguous run that shares a program, geometry, and all remaining uniforms. */
export function meshBatchEnd(commands: readonly EffectCommand[], start: number, end: number,
  needsWorldToObject: boolean, needsTint: boolean): number {
  const first = commands[start]!.command;
  let next = start + 1;
  if (!supported(first, needsWorldToObject, needsTint)) return next;
  const limit = Math.min(end, start + maxMeshBatch);
  for (; next < limit; next++) {
    const instance = commands[next]!.command;
    if (instance.mesh !== first.mesh || instance.material !== first.material ||
      instance.uniforms !== first.uniforms || !!instance.custom1 !== !!first.custom1 ||
      !sameValues(instance.time, first.time) || !sameValues(instance.cameraPosition, first.cameraPosition) ||
      !sameValues(instance.viewProjection, first.viewProjection) || !supported(instance, needsWorldToObject, needsTint)) break;
  }
  return next;
}

const white = [1, 1, 1, 1];
const fullUv = [1, 1, 0, 0];
const zero = [0, 0, 0, 0];

export function writeMeshInstance(data: Float32Array, offset: number,
  attributes: readonly MeshInstanceAttribute[], instance: GlMeshInstance): void {
  for (const name of attributes) {
    let values: Values, row = 0, stride = 1;
    switch (name) {
      case 'sfObjectX': case 'sfObjectY': case 'sfObjectZ':
        values = instance.objectToWorld;
        row = objectRows.indexOf(name);
        stride = 4;
        break;
      case 'sfInverseX': case 'sfInverseY': case 'sfInverseZ':
        if (!instance.worldToObject) throw new Error(`Missing worldToObject for ${name}`);
        values = instance.worldToObject;
        row = inverseRows.indexOf(name);
        stride = 4;
        break;
      case 'sfTint': values = instance.vertexColor ?? white; break;
      case 'sfUvRect': values = instance.uvRect ?? fullUv; break;
      case 'sfCustom1': values = instance.custom1 ?? zero; break;
    }
    if (stride === 1 && values.length !== 4) throw new RangeError(`${name} requires four values.`);
    for (let i = 0; i < 4; i++) {
      const value = values[row + i * stride]!;
      if (!Number.isFinite(value)) throw new RangeError(`${name} contains a non-finite value.`);
      data[offset++] = value;
    }
  }
}
