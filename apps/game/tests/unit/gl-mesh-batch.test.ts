import { describe, expect, test } from 'vitest';
import catalog from '../../public/assets/effects/mesh-effects.json';
import type { GlMeshInstance } from '../../src/presentation/gl-mesh';
import { batchMeshShader, meshBatchEnd, writeMeshInstance } from '../../src/presentation/gl-mesh-batch';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const first: GlMeshInstance = {
  mesh: { vertexCount: 4 }, material: { attributes: [] },
  objectToWorld: identity, worldToObject: identity, viewProjection: identity,
  time: [0, 0, 0, 0], cameraPosition: [0, 0, -100], vertexColor: [1, 1, 1, 1],
};

describe('effect instances', () => {
  test('compacts both affine matrices and keeps instance tint, UV and custom particle data', () => {
    const packed = new Float32Array(38);
    const transform = [1, 2, 3, 0, 4, 5, 6, 0, 7, 8, 9, 0, 10, 11, 12, 1];
    writeMeshInstance(packed, 2, [
      'sfObjectX', 'sfObjectY', 'sfObjectZ', 'sfInverseX', 'sfInverseY', 'sfInverseZ',
      'sfTint', 'sfUvRect', 'sfCustom1',
    ], { ...first, objectToWorld: transform, vertexColor: [0.25, 0.5, 0.75, 1],
      uvRect: [0.5, 0.25, 0.5, 0.75], custom1: [4, 3, 2, 1] });
    expect([...packed]).toEqual([
      0, 0, 1, 4, 7, 10, 2, 5, 8, 11, 3, 6, 9, 12,
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0,
      0.25, 0.5, 0.75, 1, 0.5, 0.25, 0.5, 0.75, 4, 3, 2, 1,
    ]);
  });

  test('uses identity tint and UV when a mesh instance has no override', () => {
    const packed = new Float32Array(12).fill(99);
    const { vertexColor: _, ...untinted } = first;
    writeMeshInstance(packed, 0, ['sfTint', 'sfUvRect', 'sfCustom1'], untinted);
    expect([...packed]).toEqual([1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0]);
  });

  test('stops at each change of mesh, material, shared uniform or custom-stream source', () => {
    const unsupported = [
      { mesh: { vertexCount: 4 } }, { material: { attributes: [] } },
      { time: [0, 1, 1, 3] }, { cameraPosition: [0, 0, -20] },
      { viewProjection: [...identity.slice(0, 15), 2] }, { uniforms: { _Gain: 0.5 } },
      { custom1: [0, 0, 0, 1] }, { objectToWorld: [...identity.slice(0, 15), 0] },
      { worldToObject: [...identity.slice(0, 15), 0] },
    ];
    for (const change of unsupported) {
      const commands = [first, { ...first, vertexColor: [1, 0.5, 1, 1] }, { ...first, ...change }, first]
        .map(command => ({ command }));
      expect(meshBatchEnd(commands, 0, commands.length, true, false)).toBe(2);
    }
  });

  test('rejects instancing when the first command lacks needed input', () => {
    const { vertexColor: _, ...untinted } = first;
    const commands = [{ command: untinted }, { command: first }];
    expect(meshBatchEnd(commands, 0, 2, false, true)).toBe(1);
  });

  test('allows a missing inverse only when the linked batch does not need it', () => {
    const {worldToObject: _, ...objectOnly} = first;
    const commands = [{command:objectOnly}, {command:objectOnly}];
    expect(meshBatchEnd(commands,0,2,false,false)).toBe(2);
    expect(meshBatchEnd(commands,0,2,true,false)).toBe(1);
    expect(()=>writeMeshInstance(new Float32Array(4),0,['sfInverseX'],objectOnly)).toThrow('Missing worldToObject for sfInverseX');
  });
});

describe('original effect shaders', () => {
  test('keeps the original shader body with column inputs and optional particle streams', () => {
    for (const { vertex, fragment } of Object.values(catalog.shaders)) {
      const attributes = new Set([...vertex.matchAll(/attribute\s+\w+\s+\w+\s+(in_\w+)/g)].map(m => m[1]!));
      const result = batchMeshShader(vertex, fragment, attributes);
      expect(result).toBeDefined();
      expect(result?.vertex).toMatch(/^#version 100/);
      expect(result?.vertex).not.toMatch(/unity_(?:ObjectToWorld|WorldToObject)/);
      expect(result?.vertex).toContain('hlslcc_mtx4x4unity_MatrixVP');
      expect(result?.vertex).toContain('sfUvRect');
      expect(result?.vertex).toContain('sfTint');
      expect(result?.vertex.includes('sfCustom1')).toBe(attributes.has('in_TEXCOORD1'));
    }
  });

  test('keeps shaders with fragment transforms or indirect matrix indexing on the original path', () => {
    const { vertex, fragment } = Object.values(catalog.shaders)[0]!;
    expect(batchMeshShader(vertex, `${fragment}\n// unity_ObjectToWorld`, new Set())).toBeUndefined();
    expect(batchMeshShader(vertex.replace('unity_ObjectToWorld[1]', 'unity_ObjectToWorld[i]'), fragment, new Set()))
      .toBeUndefined();
  });
});
