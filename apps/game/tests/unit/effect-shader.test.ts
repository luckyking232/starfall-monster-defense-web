import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { stripUnusedEffectLightingInputs, stripUnusedEffectNormal, stripUnusedEffectVertexInputs } from '../../src/presentation/effect-shader';

const declaration = 'varying highp vec3 vs_TEXCOORD7;';
const writes = [
  '    vs_TEXCOORD7.x = dot(in_NORMAL0.xyz, hlslcc_mtx4x4unity_WorldToObject[0].xyz);',
  '    vs_TEXCOORD7.y = dot(in_NORMAL0.xyz, hlslcc_mtx4x4unity_WorldToObject[1].xyz);',
  '    vs_TEXCOORD7.z = dot(in_NORMAL0.xyz, hlslcc_mtx4x4unity_WorldToObject[2].xyz);',
];
const inverseDeclaration = 'uniform vec4 hlslcc_mtx4x4unity_WorldToObject[4];';
const attributeDeclaration = 'attribute highp vec3 in_NORMAL0;';
const before = `#version 100\n${inverseDeclaration}\n${attributeDeclaration}\n`;
const stage = 'void main()\n{\n    gl_Position = vec4(0.0);\n';
const vertex = before + declaration + '\n' + stage + writes.join('\n') + '\n}\n';
const fragment = '#version 100\n#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\n#else\nprecision mediump float;\n#endif\n' +
  '#define SV_Target0 gl_FragData[0]\nvoid main() { SV_Target0 = vec4(1.0); }\n';
const {shaders, materials} = JSON.parse(readFileSync(new URL('../../public/assets/effects/mesh-effects.json', import.meta.url), 'utf8')) as {
  shaders: Record<string, { vertex: string; fragment: string }>;
  materials: Record<string, { name: string; shader: string }>;
};

function shaderForMaterial(name: string) {
  return shaders[Object.values(materials).find(material => material.name === name)!.shader]!;
}

test('removes the dead normal and both declarations when they supply only the unused varying', () => {
  expect(stripUnusedEffectNormal(vertex, fragment)).toBe('#version 100\n\n\n\n' + stage + '\n\n\n}\n');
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
  const normalLines = new Set([declaration, ...writes, attributeDeclaration, 'uniform \tvec4 hlslcc_mtx4x4unity_WorldToObject[4];']);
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

test.each(['loading_cube_edge', 'loading_word'])('removes every normal input from the affected original %s shader', material => {
  const { vertex, fragment } = shaderForMaterial(material);
  const translated = stripUnusedEffectNormal(vertex, fragment);
  expect(translated).not.toMatch(/\b(?:hlslcc_mtx4x4unity_WorldToObject|in_NORMAL0|vs_TEXCOORD7)\b/);
  const transforms = /\b(?:hlslcc_mtx4x4unity_ObjectToWorld|hlslcc_mtx4x4unity_MatrixVP|in_POSITION0)\b/;
  expect(translated.split('\n').filter(line => transforms.test(line))).toEqual(vertex.split('\n').filter(line => transforms.test(line)));
});

test('removes the dead normal while retaining an inverse matrix used by another expression', () => {
  const liveRead = '    gl_Position += hlslcc_mtx4x4unity_WorldToObject[3];';
  const translated = stripUnusedEffectNormal(vertex.replace('    gl_Position = vec4(0.0);', '$&\n' + liveRead), fragment);
  expect(translated).toContain(inverseDeclaration);
  expect(translated).toContain(liveRead);
  expect(translated).not.toMatch(/\b(?:in_NORMAL0|vs_TEXCOORD7)\b/);
});

test('removes the dead normal while retaining an attribute read by another expression', () => {
  const liveRead = '    gl_Position.xyz += in_NORMAL0;';
  const translated = stripUnusedEffectNormal(vertex.replace('    gl_Position = vec4(0.0);', '$&\n' + liveRead), fragment);
  expect(translated).toContain(attributeDeclaration);
  expect(translated).toContain(liveRead);
  expect(translated).not.toMatch(/\b(?:hlslcc_mtx4x4unity_WorldToObject|vs_TEXCOORD7)\b/);
});

test('leaves the active explosion normal unchanged', () => {
  const { vertex, fragment } = shaderForMaterial('MiniGame022_liedixiya_boomnoise');
  expect(stripUnusedEffectNormal(vertex, fragment)).toBe(vertex);
});

test('drops the authored second texture coordinate only for programs with no fragment consumer', () => {
  const input = /\b(?:in_TEXCOORD2|vs_TEXCOORD2)\b/;
  const changes = Object.entries(shaders).flatMap(([id, { vertex, fragment }]) => {
    const rewritten = stripUnusedEffectVertexInputs(vertex, fragment);
    if (!input.test(vertex)) return [];
    if (input.test(fragment)) {
      expect(rewritten.split('\n').filter(line => input.test(line))).toEqual(vertex.split('\n').filter(line => input.test(line)));
      return [];
    }
    return input.test(rewritten) ? [] : [id];
  });
  expect(changes.sort()).toEqual([
    '-4015514059479912215_161', '-4015514059479912215_446',
    ...[5, 6, 8, 9, 11, 14].map(index => '4117413565167889535_' + index),
  ].sort());
});

test('keeps the second texture coordinate attribute if another vertex expression reads it', () => {
  const { vertex, fragment } = shaderForMaterial('loading_cube_edge');
  const liveRead = '    gl_Position += in_TEXCOORD2;';
  const translated = stripUnusedEffectVertexInputs(vertex.replace('    return;', liveRead + '\n    return;'), fragment);
  expect(translated).toContain('attribute highp vec4 in_TEXCOORD2;');
  expect(translated).toContain(liveRead);
  expect(translated).not.toMatch(/\bvs_TEXCOORD2\b/);
});

const deadLightingLines = new Set([
  'uniform \tvec3 _WorldSpaceCameraPos;',
  'varying highp vec3 vs_TEXCOORD8;',
  'vs_TEXCOORD8.xyz = (-u_xlat0.xyz) + _WorldSpaceCameraPos.xyz;',
  'uniform \tvec4 _WorldSpaceLightPos0;',
  'varying highp vec3 vs_TEXCOORD6;',
  'vs_TEXCOORD6.xyz = (-u_xlat0.xyz) * _WorldSpaceLightPos0.www + _WorldSpaceLightPos0.xyz;',
]);

test.each(['loading_cube_edge', 'loading_word', 'MiniGame022_bullet1_lizi', 'MiniGame022_bullet2_shuibo'])
('removes only unconsumed camera and light inputs from %s', name => {
  const {vertex, fragment} = shaderForMaterial(name);
  const compat = stripUnusedEffectLightingInputs(vertex, fragment);
  expect(compat).toBe(vertex.split('\n').map(line => deadLightingLines.has(line.trim()) ? '' : line).join('\n'));
  expect(compat).not.toMatch(/\b(?:_WorldSpaceCameraPos|_WorldSpaceLightPos0|vs_TEXCOORD[68])\b/);
});

test('preserves the camera direction and normal read by the original explosion fragment', () => {
  const {vertex, fragment} = shaderForMaterial('MiniGame022_liedixiya_boomnoise');
  const compat = stripUnusedEffectLightingInputs(vertex, fragment);
  expect(compat.split('\n').filter(line => /\b(?:_WorldSpaceCameraPos|vs_TEXCOORD[78])\b/.test(line)))
    .toEqual(vertex.split('\n').filter(line => /\b(?:_WorldSpaceCameraPos|vs_TEXCOORD[78])\b/.test(line)));
  expect(compat).not.toContain('_WorldSpaceLightPos0');
});

test('leaves the camera input alone when other expressions read it', () => {
  const {vertex, fragment} = shaderForMaterial('loading_word');
  const extraRead = vertex.replace('    return;', '    gl_Position.xyz += _WorldSpaceCameraPos;\n    return;');
  expect(stripUnusedEffectLightingInputs(extraRead, fragment)).toContain('gl_Position.xyz += _WorldSpaceCameraPos;');
  expect(stripUnusedEffectLightingInputs(extraRead, fragment)).toContain('uniform \tvec3 _WorldSpaceCameraPos;');
});
