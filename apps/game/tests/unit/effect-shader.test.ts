import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { stripUnusedEffectNormal } from '../../src/presentation/effect-shader';

const declaration = 'varying highp vec3 vs_TEXCOORD7;';
const writes = [
  '    vs_TEXCOORD7.x = dot(in_NORMAL0.xyz, hlslcc_mtx4x4unity_WorldToObject[0].xyz);',
  '    vs_TEXCOORD7.y = dot(in_NORMAL0.xyz, hlslcc_mtx4x4unity_WorldToObject[1].xyz);',
  '    vs_TEXCOORD7.z = dot(in_NORMAL0.xyz, hlslcc_mtx4x4unity_WorldToObject[2].xyz);',
];
const before = '#version 100\nuniform vec4 hlslcc_mtx4x4unity_WorldToObject[4];\nattribute highp vec3 in_NORMAL0;\n';
const stage = 'void main()\n{\n    gl_Position = vec4(0.0);\n';
const vertex = before + declaration + '\n' + stage + writes.join('\n') + '\n}\n';
const fragment = '#version 100\n#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\n#else\nprecision mediump float;\n#endif\n' +
  '#define SV_Target0 gl_FragData[0]\nvoid main() { SV_Target0 = vec4(1.0); }\n';

test('removes only the four original dead normal lines from the submitted vertex source', () => {
  expect(stripUnusedEffectNormal(vertex, fragment)).toBe(before + '\n' + stage + '\n\n\n}\n');
});

test.each([
  ['fragment reference', vertex, fragment + 'varying highp vec3 vs_TEXCOORD7;\n'],
  ['vertex read', vertex.replace('vec4(0.0)', 'vec4(vs_TEXCOORD7, 0.0)'), fragment],
  ['different swizzle', vertex.replace('in_NORMAL0.xyz', 'in_NORMAL0.zyx'), fragment],
  ['missing component', vertex.replace(writes[2]!, ''), fragment],
  ['second write', vertex.replace(writes[2]!, writes[2] + '\n    vs_TEXCOORD7.z = 0.0;'), fragment],
  ['unknown vertex macro', vertex + '#define NORMAL_ALIAS vs_TEXCOORD ## 7\n', fragment],
  ['unknown fragment macro', vertex, fragment + '#define NORMAL_ALIAS vs_TEXCOORD ## 7\n'],
  ['vertex block comment', vertex.replace(declaration, '/*\n' + declaration + '\n*/'), fragment],
  ['fragment continued directive', vertex, fragment + '#ifdef GL_FRAGMENT_PRECISION_HIGH\\\n'],
])('keeps the complete authored program for %s', (_case, original, pixelStage) => {
  expect(stripUnusedEffectNormal(original, pixelStage)).toBe(original);
});

test('classifies the frozen authored asset catalog without editing it', () => {
  const {shaders} = JSON.parse(readFileSync(new URL('../../public/assets/effects/mesh-effects.json', import.meta.url), 'utf8')) as
    { shaders: Record<string, { vertex: string; fragment: string }> };
  const normalLines = new Set([declaration, ...writes]);
  const changes = Object.entries(shaders).flatMap(([name, {vertex, fragment}]) => {
    const translated = stripUnusedEffectNormal(vertex, fragment);
    if (translated === vertex) return [];
    expect(vertex.split('\n').map(line => normalLines.has(line) ? '' : line).join('\n')).toBe(translated);
    return [name];
  });
  expect(changes.sort()).toEqual([
    '-4015514059479912215_161', '-4015514059479912215_446', '-4015514059479912215_602',
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map(index => '4117413565167889535_' + index),
  ].sort());
});
