import { expect, test } from 'vitest';
import { GlMeshRenderer, type GlMeshInstance } from '../../src/presentation/gl-mesh';

const GL = {
  VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
  ACTIVE_ATTRIBUTES: 5, ACTIVE_UNIFORMS: 6, MAX_COMBINED_TEXTURE_IMAGE_UNITS: 7,
  FLOAT: 8, FLOAT_VEC3: 9, FLOAT_VEC4: 10, BOOL_VEC2: 11, SAMPLER_2D: 12,
  TEXTURE0: 20, TEXTURE_2D: 21, NO_ERROR: 0,
};

const inputs = [
  { name: 'hlslcc_mtx4x4unity_MatrixVP[0]', type: GL.FLOAT_VEC4, size: 2 },
  { name: '_Tint', type: GL.FLOAT_VEC4, size: 1 },
  { name: '_Time', type: GL.FLOAT_VEC4, size: 1 },
  { name: '_Gain', type: GL.FLOAT, size: 1 },
  { name: '_Flags', type: GL.BOOL_VEC2, size: 1 },
  { name: '_Mask', type: GL.SAMPLER_2D, size: 1 },
  { name: '_MainTex', type: GL.SAMPLER_2D, size: 1 },
];

function context(uniforms: (program: number) => typeof inputs = () => inputs,
  batchAttributes: { name: string; size: number; type: number }[] = [],
  bindable: (name: string) => boolean = () => true) {
  type Location = { program: number; name: string };
  let count = 0, current = 0;
  const writes: { location: Location; value: number[]; source: ArrayLike<number> | number }[] = [];
  const binds: unknown[] = [];
  const attributes = (program: number) => [{name:'in_POSITION0',size:1,type:GL.FLOAT_VEC3},
    ...(program === 2 ? batchAttributes : [])];
  function write(location: Location, source: ArrayLike<number> | number): void {
    expect(current).toBe(location.program);
    writes.push({ location, source, value: typeof source === 'number' ? [source] : Array.from(source) });
  }
  const gl = new Proxy({
    ...GL,
    getContextAttributes: () => ({ alpha: true, preserveDrawingBuffer: true }),
    getExtension: () => batchAttributes.length ? {vertexAttribDivisorANGLE:()=>{},drawArraysInstancedANGLE:()=>{},drawElementsInstancedANGLE:()=>{}} : null,
    isContextLost: () => false,
    getError: () => GL.NO_ERROR,
    createProgram: () => ++count,
    createShader: () => ({}),
    createBuffer: () => ({}),
    createTexture: () => ({}),
    getShaderParameter: () => true,
    getProgramParameter: (program: number, param: number) =>
      param === GL.ACTIVE_ATTRIBUTES ? attributes(program).length : param === GL.ACTIVE_UNIFORMS ? uniforms(program).length : true,
    getParameter: () => 8,
    getActiveAttrib: (program: number, i: number) => attributes(program)[i],
    getAttribLocation: (program: number, name: string) => attributes(program).findIndex(attribute => attribute.name === name),
    getActiveUniform: (program: number, i: number) => uniforms(program)[i],
    getUniformLocation: (program: number, name: string) => bindable(name) ? ({ program, name }) : null,
    useProgram: (program: number) => { current = program; },
    uniform1fv: write, uniform3fv: write, uniform4fv: write, uniform2iv: write, uniform1i: write,
    bindTexture: (_type: number, texture: unknown) => { binds.push(texture); },
  } as Record<string, unknown>, { get: (target, key: string) => target[key] ?? (() => undefined) });
  const canvas = { getContext: () => gl } as unknown as HTMLCanvasElement;
  return { canvas, writes, binds };
}

const xyzw = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

async function material(renderer: GlMeshRenderer, tint: number[], flags: number[]) {
  return renderer.createMaterial({ vertexShader: '', fragmentShader: '',
    uniforms: { _Tint: tint, _Gain: .25, _Flags: flags }, textures: { _Mask: 'black', _MainTex: 'white' } });
}

function instance(renderer: GlMeshRenderer, handle: Awaited<ReturnType<typeof material>>): GlMeshInstance {
  return { mesh: renderer.createMesh({ vertices: [-1, -1, 0, 1, -1, 0, 0, 1, 0] }), material: handle,
    objectToWorld: xyzw, worldToObject: xyzw, viewProjection: [...xyzw], time: new Float32Array(4), cameraPosition: [0, 0, 0] };
}

test('programs retain their own uploaded values and still bind sampler textures after interleaving', async () => {
  const { canvas, writes, binds } = context();
  const renderer = new GlMeshRenderer(canvas);
  const a = instance(renderer, await material(renderer, [1, 0, 0, 1], [1, 0]));
  const b = instance(renderer, await material(renderer, [0, 1, 0, 1], [0, 1]));
  const uploaded = (name: string) => writes.filter(write => write.location.name === name);
  binds.length = 0;
  renderer.render([a, b, a]);
  expect(uploaded('_Tint').map(write => [write.location.program, ...write.value])).toEqual([[1, 1, 0, 0, 1], [2, 0, 1, 0, 1]]);
  expect(uploaded('_Time')).toHaveLength(2);
  expect(uploaded('_Mask').map(write => write.value)).toEqual([[0], [0]]);
  expect(uploaded('_MainTex').map(write => write.value)).toEqual([[1], [1]]);
  expect(binds).toHaveLength(6);
  expect(binds.slice(4)).toEqual(binds.slice(0, 2));
});

test('observes mutable references and overrides while reusing packed typed arrays', async () => {
  const { canvas, writes } = context();
  const renderer = new GlMeshRenderer(canvas);
  const tint = [0, 0, 0, 1], flags = [0, 1];
  const a = instance(renderer, await material(renderer, tint, flags));
  const time = a.time as Float32Array, vp = a.viewProjection as number[];
  const uploaded = (name: string) => writes.filter(write => write.location.name === name);
  renderer.render([a]);
  tint[1] = .5;
  flags[1] = 0;
  time[0] = .25;
  vp[15] = 9; // Reflected vec4[2] uses only the first 8 numbers.
  renderer.render([a]);
  renderer.render([{ ...a, uniforms: { _Gain: .5 } }, a]);
  expect(uploaded('_Tint').map(write => write.value)).toEqual([[0, 0, 0, 1], [0, .5, 0, 1]]);
  expect(uploaded('_Flags').map(write => write.value)).toEqual([[0, 1], [0, 0]]);
  expect(uploaded('_Time').map(write => write.value)).toEqual([[0, 0, 0, 0], [.25, 0, 0, 0]]);
  expect(uploaded('_Gain').map(write => write.value)).toEqual([[.25], [.5], [.25]]);
  expect(uploaded('hlslcc_mtx4x4unity_MatrixVP[0]')).toHaveLength(1);
  for (const name of ['_Tint', '_Flags', '_Time', '_Gain']) {
    expect(new Set(uploaded(name).map(write => write.source)).size).toBe(1);
  }
  renderer.render([{ ...a, uniforms: { _Gain: .25 + Number.EPSILON } }]);
  expect(uploaded('_Gain')).toHaveLength(3);
  time[1] = -0;
  renderer.render([a]);
  expect(Object.is(uploaded('_Time').at(-1)?.value[1], -0)).toBe(true);

  tint[0] = .25;
  tint[3] = Number.POSITIVE_INFINITY;
  expect(() => renderer.render([a])).toThrow('_Tint contains a non-finite float');
  tint[3] = 1;
  renderer.render([a]);
  expect(uploaded('_Tint').at(-1)?.value).toEqual([.25, .5, 0, 1]);
  vp[15] = Number.POSITIVE_INFINITY;
  expect(() => renderer.render([a])).toThrow('unity_MatrixVP contains a non-finite float');
});

test.each(['webgl', 'webgl2'] as const)('reuploads on restored %s using a newly linked program and freshly reflected locations', async api => {
  const camera = { name: '_WorldSpaceCameraPos', size: 1, type: GL.FLOAT_VEC3 };
  const { canvas, writes } = context(() => [...inputs, camera]);
  const render = async () => {
    const renderer = new GlMeshRenderer(canvas, false, false, false, api === 'webgl2');
    expect(renderer.api).toBe(api);
    const draw = instance(renderer, await material(renderer, [1, 0, 1, 1], [0, 1]));
    renderer.render([{ ...draw, cameraPosition: [2, 3, -4] }]);
    return renderer;
  };
  const before = await render();
  before.invalidate();
  expect(() => before.beginFrame()).toThrow();
  await render();
  expect(writes.filter(write => write.location.name === '_Tint').map(write => write.location.program)).toEqual([1, 2]);
  expect(writes.filter(write => write.location.name === '_MainTex').map(write => write.location.program)).toEqual([1, 2]);
  expect(writes.filter(write => write.location.name === camera.name).map(write => [write.location.program, write.value]))
    .toEqual([[1, [2, 3, -4]], [2, [2, 3, -4]]]);
});

test('only the linked base uniforms determine scalar inverse consumption', async () => {
  const inverse = {name:'hlslcc_mtx4x4unity_WorldToObject[0]', type:GL.FLOAT_VEC4, size:3};
  const {canvas,writes}=context(program=>program===2?[inverse]:[]);
  const renderer = new GlMeshRenderer(canvas);
  const unused=await material(renderer,[1,1,1,1],[0,1]);
  const used=await material(renderer,[1,1,1,1],[0,1]);
  expect(unused.needsWorldToObject).toBe(false);
  expect(used.needsWorldToObject).toBe(true);
  const { worldToObject, ...objectOnly }=instance(renderer, unused);
  renderer.render([objectOnly]);
  expect(()=>renderer.render([{...objectOnly,material:used}])).toThrow('Missing active shader uniform hlslcc_mtx4x4unity_WorldToObject.');
  renderer.render([{...objectOnly,material:used,worldToObject}]);
  expect(writes.at(-1)?.value).toEqual(xyzw.slice(0,12));
});

test.each([
  ['hlslcc_mtx4x4unity_MatrixVP[0]', 'hlslcc_mtx4x4unity_MatrixVP'],
  ['hlslcc_mtx4x4unity_MatrixVP', 'hlslcc_mtx4x4unity_MatrixVP[0]'],
])('uploads the matrix array when reflection reports %s but the driver binds %s', async (reflected, location) => {
  const vp = { name: reflected, size: 4, type: GL.FLOAT_VEC4 };
  const { canvas, writes } = context(() => [vp], [], name => name === location);
  const renderer = new GlMeshRenderer(canvas);
  const handle = await material(renderer, [1, 1, 1, 1], [0, 1]);
  renderer.render([instance(renderer, handle)]);
  expect(writes.map(write => [write.location.name, write.value])).toEqual([[location, xyzw]]);
});

test('an unbindable live camera uniform still reports a fatal reflection error', async () => {
  const camera = { name: '_WorldSpaceCameraPos', size: 1, type: GL.FLOAT_VEC3 };
  const { canvas } = context(() => [camera], [], () => false);
  const renderer = new GlMeshRenderer(canvas);
  await expect(material(renderer, [1, 1, 1, 1], [0, 1]))
    .rejects.toThrow('Missing location for uniform _WorldSpaceCameraPos.');
});

test('the reflected inverse requirement includes linked instancing and scalar fallbacks', async () => {
  const vertexShader = '#version 100\nuniform vec4 hlslcc_mtx4x4unity_ObjectToWorld[4];\nvoid main() { gl_Position = hlslcc_mtx4x4unity_ObjectToWorld[0]; }';
  const inverseUniform = {name:'unity_WorldToObject[0]',type:GL.FLOAT_VEC4,size:1};
  for (const [base,batched,expected] of [[false,true,true], [true,false,true], [false,false,false]] as const) {
    const attrs=[{name:'sfObjectX',size:1,type:GL.FLOAT_VEC4}];
    if (batched) attrs.push({name:'sfInverseX',size:1,type:GL.FLOAT_VEC4});
    const {canvas}=context(program=>program===1&&base?[inverseUniform]:[],attrs);
    const renderer=new GlMeshRenderer(canvas,true,true);
    const handle=await renderer.createMaterial({vertexShader,fragmentShader:''});
    expect(renderer.hasInstancedEffects).toBe(true);
    expect(handle.needsWorldToObject).toBe(expected);
  }
});
test('configures the drawing buffer according to whether the caller needs WebGL readback after composition', () => {
  const options: WebGLContextAttributes[] = [];
  const canvas = { getContext: (_:string, args:WebGLContextAttributes) => {
    options.push(args);
    return { getContextAttributes:()=>args, getExtension:()=>null };
  }} as unknown as OffscreenCanvas;
  new GlMeshRenderer(canvas);
  new GlMeshRenderer(canvas,true,false,false,false,false);
  expect(options.map(value=>value.preserveDrawingBuffer)).toEqual([true,false]);
  expect(options[1]).toMatchObject({alpha:true,premultipliedAlpha:true,depth:false});
});

test('a strict WebGL2 retry does not create another WebGL1 context', () => {
  const requested: string[] = [];
  const canvas = { getContext: (name: string, attributes: WebGLContextAttributes) => {
    requested.push(name);
    return name === 'webgl2' ? null : { getContextAttributes: () => attributes };
  }} as unknown as HTMLCanvasElement;
  expect(() => new GlMeshRenderer(canvas, true, false, false, 'required')).toThrow('Could not create a WebGL 2 context.');
  expect(requested).toEqual(['webgl2']);
  expect(new GlMeshRenderer(canvas, true, false, false, true).api).toBe('webgl');
  expect(requested.slice(1)).toEqual(['webgl2', 'webgl']);
});
