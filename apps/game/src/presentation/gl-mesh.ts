import { GlContextLost, glFailure } from './gl-context';
import { batchMeshShader, isMeshInstanceAttribute, maxMeshBatch, maxMeshInstanceFloats, meshBatchEnd, writeMeshInstance,
  type MeshInstanceAttribute } from './gl-mesh-batch';

type Numbers = ArrayLike<number>;
type UniformValue = number | Numbers;
type TextureWrap = 'clamp' | 'repeat' | 'mirror';

export type GlMeshTexture = 'white' | 'black' | {
  url: string;
  filter: 'point' | 'bilinear';
  wrapU: TextureWrap;
  wrapV: TextureWrap;
};

export interface GlMeshData {
  vertices: Numbers;
  normals?: Numbers;
  colors?: Numbers;
  uv0?: Numbers;
  uv1?: Numbers;
  texcoord1?: Numbers;
  texcoord2?: Numbers;
  indices?: Numbers;
}

export interface GlMeshMaterial {
  vertexShader: string;
  fragmentShader: string;
  uniforms?: Readonly<Record<string, UniformValue>>;
  textures?: Readonly<Record<string, GlMeshTexture>>;
  /** The WebGL GLenum factors passed directly to blendFunc. */
  blend?: { src: number; dst: number };
  cull?: 'front' | 'back';
}

export interface GlMesh {
  readonly vertexCount: number;
}

export interface GlMeshMaterialHandle {
  readonly attributes: readonly string[];
  /** Includes both the scalar fallback and any linked instance input. */
  readonly needsWorldToObject?: boolean;
}

export interface GlMeshInstance {
  mesh: GlMesh;
  material: GlMeshMaterialHandle;
  /** Unity-compatible column-major matrices. */
  objectToWorld: Numbers;
  worldToObject?: Numbers | undefined;
  viewProjection: Numbers;
  time: Numbers;
  cameraPosition: Numbers;
  /** Modulates per-vertex colors, or supplies COLOR0 if there is no color buffer. */
  vertexColor?: Numbers;
  uvRect?: readonly [number, number, number, number] | undefined;
  custom1?: Numbers | undefined;
  uniforms?: Readonly<Record<string, UniformValue>>;
}

interface VertexBuffer {
  buffer: WebGLBuffer;
  components: number;
}

interface MeshBuffers {
  attributes: Map<string, VertexBuffer>;
  indices?: { buffer: WebGLBuffer; count: number; type: number };
  colors?: Float32Array<ArrayBuffer>;
  tinted?: { buffer: WebGLBuffer; values: Float32Array<ArrayBuffer> };
  uv?: Float32Array<ArrayBuffer>;
  sheet?: { buffer: WebGLBuffer; values: Float32Array<ArrayBuffer> };
}

interface ShaderUniform extends WebGLActiveInfo {
  location: WebGLUniformLocation;
}

interface ShaderAttribute {
  name: string;
  location: number;
  components: number;
}

type UniformCommand = (material: GlMeshMaterial, instance: GlMeshInstance) => void;

interface DrawProgram {
  program: WebGLProgram;
  attributes: ShaderAttribute[];
  uniforms: UniformCommand[];
  textures: { uniform: ShaderUniform; texture: WebGLTexture }[];
  samplersInitialized?: true;
}

interface BatchProgram extends DrawProgram {
  instanceAttributes: number[];
  instanceFields: MeshInstanceAttribute[];
  custom1: { location: WebGLUniformLocation; value?: boolean } | undefined;
  needsWorldToObject: boolean;
}

interface MaterialProgram extends DrawProgram {
  material: GlMeshMaterial;
  batch?: BatchProgram;
}

const attributeNames = new Set([
  'in_POSITION0', 'in_NORMAL0', 'in_COLOR0', 'in_TEXCOORD0', 'in_TEXCOORD1', 'in_TEXCOORD2',
]);

function floats(value: Numbers, length: number, label: string): Float32Array<ArrayBuffer> {
  if (value.length !== length) throw new RangeError(`${label} requires ${length} values.`);
  const data = Float32Array.from(value);
  if (!data.every(Number.isFinite)) throw new RangeError(`${label} contains a non-finite float.`);
  return data;
}

function linkProgram(gl: WebGLRenderingContext, { vertexShader, fragmentShader }: GlMeshMaterial): WebGLProgram {
  const shaders: WebGLShader[] = [];
  const program = gl.createProgram();
  if (!program) throw glFailure(gl, 'Cannot allocate a WebGL program.');
  try {
    for (const [kind, source, label] of [
      [gl.VERTEX_SHADER, vertexShader, 'Vertex'],
      [gl.FRAGMENT_SHADER, fragmentShader, 'Fragment'],
    ] as const) {
      const shader = gl.createShader(kind);
      if (!shader) throw glFailure(gl, `Cannot allocate the ${label.toLowerCase()} shader.`);
      shaders.push(shader);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        throw glFailure(gl, `${label} shader compilation failed. ${gl.getShaderInfoLog(shader) ?? ''}`);
      }
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw glFailure(gl, `Shader link failed. ${gl.getProgramInfoLog(program) ?? ''}`);
    }
    for (const shader of shaders) gl.detachShader(program, shader);
    return program;
  } catch (error) {
    gl.deleteProgram(program);
    throw error;
  } finally {
    for (const shader of shaders) gl.deleteShader(shader);
  }
}

function attributeComponents(gl: WebGLRenderingContext, type: number): number {
  switch (type) {
    case gl.FLOAT: return 1;
    case gl.FLOAT_VEC2: return 2;
    case gl.FLOAT_VEC3: return 3;
    case gl.FLOAT_VEC4: return 4;
    default: return 0;
  }
}

function reflectProgram(gl: WebGLRenderingContext, program: WebGLProgram, instanced = false) {
  const attributes: ShaderAttribute[] = [];
  const uniforms: ShaderUniform[] = [];
  const attributeCount = Number(gl.getProgramParameter(program, gl.ACTIVE_ATTRIBUTES));
  for (let i = 0; i < attributeCount; i++) {
    const info = gl.getActiveAttrib(program, i);
    if (!info) throw glFailure(gl, 'Could not read a shader attribute.');
    const components = attributeComponents(gl, info.type);
    if ((!attributeNames.has(info.name) && !(instanced && isMeshInstanceAttribute(info.name))) || !components || info.size !== 1) {
      throw new Error(`Unsupported shader attribute ${info.name}.`);
    }
    const location = gl.getAttribLocation(program, info.name);
    if (location < 0) throw glFailure(gl, `Missing location for attribute ${info.name}.`);
    attributes.push({ name: info.name, location, components });
  }
  const uniformCount = Number(gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS));
  for (let i = 0; i < uniformCount; i++) {
    const info = gl.getActiveUniform(program, i);
    if (!info) throw glFailure(gl, 'Could not read a shader uniform.');
    const name = info.name.replace(/\[0\]$/, '');
    let location = gl.getUniformLocation(program, info.name);
    if (location === null) {
      // GLES accepts both names for the first element of an active uniform array.
      if (name !== info.name) location = gl.getUniformLocation(program, name);
      else if (info.size > 1) location = gl.getUniformLocation(program, `${name}[0]`);
    }
    if (location === null) throw glFailure(gl, `Missing location for uniform ${info.name}.`);
    uniforms.push({ name, size: info.size, type: info.type, location });
  }
  return { attributes, uniforms };
}

// Frames and effect textures share the same burst of requests when the chooser opens.
export type BattleImage = HTMLImageElement | ImageBitmap;
const imageLoads = new Map<string,Promise<BattleImage>>();
const decodedImages = new Map<string, WeakRef<BattleImage>>();
const imageQueue: (() => void)[] = [];
const maxImageRequests = 8;
let activeImageRequests = 0;
type BitmapAlpha = 'none' | 'premultiply';

async function readBattleImage(url: string, bitmap: boolean, premultiplyAlpha: BitmapAlpha): Promise<BattleImage> {
  if (activeImageRequests < maxImageRequests) activeImageRequests++;
  else await new Promise<void>(resume => imageQueue.push(resume));
  try {
    let failure: unknown;
    for (const delay of [0,250,1000]) {
      if (delay) await new Promise(resolve => setTimeout(resolve,delay));
      try {
        if (bitmap) {
          const response = await fetch(url);
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return await createImageBitmap(await response.blob(), { premultiplyAlpha });
        }
        const image = new Image();
        image.crossOrigin = 'anonymous';
        image.src = url;
        await image.decode();
        return image;
      } catch (error) {
        failure = error;
      }
    }
    throw new Error(`无法读取战场贴图 ${url}`,{cause:failure});
  } finally {
    const next = imageQueue.shift();
    if (next) next();
    else activeImageRequests--;
  }
}

export function loadBattleImage(url: string, bitmap = false, premultiplyAlpha: BitmapAlpha = 'none'): Promise<BattleImage> {
  const key = bitmap ? `bitmap:${premultiplyAlpha}:${url}` : url;
  const decoded = decodedImages.get(key)?.deref();
  if (decoded) return Promise.resolve(decoded);
  const cached = imageLoads.get(key);
  if (cached) return cached;
  const pending = readBattleImage(url, bitmap, premultiplyAlpha).then(image => {
    decodedImages.set(key, new WeakRef(image));
    return image;
  }).finally(() => imageLoads.delete(key));
  imageLoads.set(key,pending);
  return pending;
}

export function imageSize(image: BattleImage): { width: number; height: number } {
  if ('naturalWidth' in image) return { width: image.naturalWidth, height: image.naturalHeight };
  return { width: image.width, height: image.height };
}

function textureWrap(gl: WebGLRenderingContext, wrap: TextureWrap): number {
  switch (wrap) {
    case 'clamp': return gl.CLAMP_TO_EDGE;
    case 'repeat': return gl.REPEAT;
    case 'mirror': return gl.MIRRORED_REPEAT;
    default: throw new RangeError(`Unsupported texture wrap ${wrap}.`);
  }
}

function powerOfTwo(n: number): boolean {
  return n > 0 && (n & (n - 1)) === 0;
}

function uploadTexture(
  gl: WebGLRenderingContext,
  input: GlMeshTexture,
  image: BattleImage | null,
  flipped: ImageBitmap | undefined,
  label: string,
  repackRepeat: boolean,
): WebGLTexture {
  const solid = typeof input === 'string';
  if (solid && input !== 'white' && input !== 'black') {
    throw new Error(`Unsupported solid texture for ${label}.`);
  }
  if (!solid && input.filter !== 'point' && input.filter !== 'bilinear') {
    throw new Error(`Unsupported filter for texture ${label}.`);
  }
  if (!solid && !image) throw new Error(`Missing image for texture ${label}.`);
  const size = image && imageSize(image);
  const repeatedNpot = !solid && size && !(powerOfTwo(size.width) && powerOfTwo(size.height)) &&
    (input.wrapU !== 'clamp' || input.wrapV !== 'clamp');
  if (repeatedNpot && !repackRepeat) {
    throw new Error(`WebGL1 texture ${label} must use clamp for non-power-of-two dimensions.`);
  }
  const texture = gl.createTexture();
  if (!texture) throw glFailure(gl, `Cannot allocate texture ${label}.`);
  try {
    gl.bindTexture(gl.TEXTURE_2D, texture);
    if (image) {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
      let pixels: TexImageSource = flipped ?? image;
      if (repeatedNpot && !solid) {
        // GLES supports the source wrap for these point-filtered NPOT textures.
        // Repack the upload to sample the same normalized UVs using WebGL 1.
        const width = 2 ** Math.ceil(Math.log2(size.width)), height = 2 ** Math.ceil(Math.log2(size.height));
        const surface = flipped ? new OffscreenCanvas(width, height) : document.createElement('canvas');
        surface.width = width;
        surface.height = height;
        const context = surface.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
        if (!context) throw new Error(`Cannot prepare repeated texture ${label}.`);
        context.imageSmoothingEnabled = input.filter !== 'point';
        context.drawImage(image, 0, 0, surface.width, surface.height);
        pixels = surface;
      }
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    } else {
      const channel = input === 'white' ? 255 : 0;
      const pixels = new Uint8Array([channel, channel, channel, 255]);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    }
    const filter = !solid && input.filter === 'point' ? gl.NEAREST : gl.LINEAR;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, solid ? gl.CLAMP_TO_EDGE : textureWrap(gl, input.wrapU));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, solid ? gl.CLAMP_TO_EDGE : textureWrap(gl, input.wrapV));
    const error = gl.getError();
    if (error !== gl.NO_ERROR) throw glFailure(gl, `Texture ${label} upload failed with WebGL error ${error}.`, error);
    return texture;
  } catch (error) {
    gl.deleteTexture(texture);
    throw error;
  } finally {
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }
}

function matrixSource(name: string): 'objectToWorld' | 'worldToObject' | 'viewProjection' | undefined {
  switch (name.replace(/^hlslcc_mtx4x4/, '')) {
    case 'unity_ObjectToWorld': return 'objectToWorld';
    case 'unity_WorldToObject': return 'worldToObject';
    case 'unity_MatrixVP': return 'viewProjection';
    default: return undefined;
  }
}

function needsWorldToObjectUniform(uniforms: readonly ShaderUniform[]): boolean {
  return uniforms.some(({ name }) => matrixSource(name) === 'worldToObject');
}

function prepareUniform(gl: WebGLRenderingContext, info: ShaderUniform): UniformCommand {
  const { name, size, type, location } = info;
  const matrix = matrixSource(name);
  const source = matrix ?? (name === '_Time' ? 'time' : name === '_WorldSpaceCameraPos' ? 'cameraPosition' : undefined);
  function value(material: GlMeshMaterial, instance: GlMeshInstance): UniformValue {
    const input = source ? instance[source] : instance.uniforms?.[name] ?? material.uniforms?.[name];
    if (input === undefined) throw new Error(`Missing active shader uniform ${name}.`);
    return input;
  }
  if (matrix && type === gl.FLOAT_MAT4 && size === 1) {
    return floatUniform(name, value, 16, 16, gl.uniformMatrix4fv.bind(gl, location, false));
  }
  const components = attributeComponents(gl, type);
  if (matrix && (components !== 4 || size > 4)) {
    return () => { throw new Error(`Unsupported Unity matrix uniform type for ${name}.`); };
  }
  if (components) {
    const upload = components === 1 ? gl.uniform1fv : components === 2 ? gl.uniform2fv :
      components === 3 ? gl.uniform3fv : gl.uniform4fv;
    const length = size * components;
    return floatUniform(name, value, matrix ? 16 : length, length, upload.bind(gl, location));
  }
  const intComponents = type === gl.INT || type === gl.BOOL ? 1
    : type === gl.INT_VEC2 || type === gl.BOOL_VEC2 ? 2
    : type === gl.INT_VEC3 || type === gl.BOOL_VEC3 ? 3
    : type === gl.INT_VEC4 || type === gl.BOOL_VEC4 ? 4 : 0;
  if (!intComponents) return (material, instance) => {
    value(material, instance);
    throw new Error(`Unsupported uniform type ${type} for ${name}.`);
  };
  const upload = intComponents === 1 ? gl.uniform1iv : intComponents === 2 ? gl.uniform2iv :
    intComponents === 3 ? gl.uniform3iv : gl.uniform4iv;
  return intUniform(name, value, size * intComponents, upload.bind(gl, location));
}

type UniformSource = (material: GlMeshMaterial, instance: GlMeshInstance) => UniformValue;

function floatUniform(name: string, source: UniformSource, length: number, uploaded: number,
  upload: (data: Float32Array<ArrayBuffer>) => void): UniformCommand {
  const data = new Float32Array(uploaded);
  let valid = false;
  return (material, instance) => {
    const input = source(material, instance);
    const scalar = typeof input === 'number';
    if ((scalar ? 1 : input.length) !== length) throw new RangeError(`${name} requires ${length} values.`);
    for (let i = 0; i < uploaded; i++) {
      const next = Math.fround(scalar ? input : input[i]!);
      if (Object.is(data[i], next)) continue; // The scratch array contains only validated floats.
      if (!Number.isFinite(next)) throw new RangeError(`${name} contains a non-finite float.`);
      // A later value or the upload can fail. The next valid draw must then upload the whole array.
      valid = false;
      data[i] = next;
    }
    for (let i = uploaded; i < length; i++) {
      if (!Number.isFinite(Math.fround(scalar ? input : input[i]!))) throw new RangeError(`${name} contains a non-finite float.`);
    }
    if (!valid) {
      upload(data);
      valid = true;
    }
  };
}

function intUniform(name: string, source: UniformSource, length: number,
  upload: (data: Int32Array<ArrayBuffer>) => void): UniformCommand {
  const data = new Int32Array(length);
  const invalid = () => new RangeError(`Uniform ${name} requires ${length} signed 32-bit integers.`);
  let valid = false;
  return (material, instance) => {
    const input = source(material, instance);
    const scalar = typeof input === 'number';
    if ((scalar ? 1 : input.length) !== length) throw invalid();
    for (let i = 0; i < length; i++) {
      const next = scalar ? input : input[i]!;
      if (data[i] === next) continue;
      if (!Number.isInteger(next) || next < -2147483648 || next > 2147483647) throw invalid();
      valid = false;
      data[i] = next;
    }
    if (!valid) {
      upload(data);
      valid = true;
    }
  };
}

type MeshInstancing = Pick<ANGLE_instanced_arrays,'vertexAttribDivisorANGLE'|'drawArraysInstancedANGLE'|'drawElementsInstancedANGLE'>;

/** Draw original mesh shaders on a transparent surface in caller-supplied order. */
export class GlMeshRenderer {
  readonly gl: WebGLRenderingContext;
  readonly api: 'webgl' | 'webgl2';
  private readonly instancing: MeshInstancing | null;
  private batchBuffer: { buffer: WebGLBuffer; values: Float32Array<ArrayBuffer> } | undefined;
  private usesInstancedMaterials = false;
  private readonly meshes = new Map<GlMesh, MeshBuffers>();
  private readonly materials = new Map<GlMeshMaterialHandle, MaterialProgram>();
  private disposed = false;
  private invalidated = false;

  constructor(canvas: HTMLCanvasElement | OffscreenCanvas, private readonly compositeEffects = false, batchEffects = false,
    private readonly bitmapTextures = false, preferWebGL2: boolean | 'required' = false, preserveDrawingBuffer = true) {
    const attributes = {
      alpha: true, premultipliedAlpha: compositeEffects, preserveDrawingBuffer, depth: false,
    };
    const modern = preferWebGL2 ? canvas.getContext('webgl2',attributes) as WebGL2RenderingContext | null : null;
    if (!modern && preferWebGL2 === 'required') throw new Error('Could not create a WebGL 2 context.');
    const gl = modern ?? canvas.getContext('webgl',attributes) as WebGLRenderingContext | null;
    if (!gl) throw new Error('Could not create a battlefield WebGL context.');
    const setup = gl.getContextAttributes();
    if (!setup?.alpha || (preserveDrawingBuffer && !setup.preserveDrawingBuffer)) {
      throw glFailure(gl, 'A transparent WebGL drawing buffer with preservation is required.');
    }
    this.gl = gl;
    this.api = modern ? 'webgl2' : 'webgl';
    this.instancing = !batchEffects ? null : modern ? {
      vertexAttribDivisorANGLE:modern.vertexAttribDivisor.bind(modern),
      drawElementsInstancedANGLE:modern.drawElementsInstanced.bind(modern),
      drawArraysInstancedANGLE:modern.drawArraysInstanced.bind(modern),
    } : gl.getExtension('ANGLE_instanced_arrays');
  }

  get hasInstancedEffects(): boolean {
    return this.usesInstancedMaterials;
  }

  private assertReady(): void {
    if (this.invalidated || this.gl.isContextLost()) throw new GlContextLost();
    if (this.disposed) throw new Error('The WebGL mesh renderer is disposed.');
  }

  private createBuffer(target: number, data: ArrayBufferView<ArrayBuffer>, usage: number): WebGLBuffer {
    const gl = this.gl;
    const buffer = gl.createBuffer();
    if (!buffer) throw glFailure(gl, 'Cannot allocate a WebGL buffer.');
    gl.bindBuffer(target, buffer);
    gl.bufferData(target, data, usage);
    return buffer;
  }

  createMesh(data: GlMeshData): GlMesh {
    this.assertReady();
    const gl = this.gl;
    const vertexCount = data.vertices.length / 3;
    if (!Number.isSafeInteger(vertexCount) || vertexCount === 0) {
      throw new RangeError('Mesh vertices must contain complete xyz positions.');
    }
    if (!data.indices && vertexCount % 3 !== 0) {
      throw new RangeError('An unindexed mesh needs complete triangles.');
    }
    const attributes = new Map<string, VertexBuffer>();
    const mesh: MeshBuffers = { attributes };
    const handle = { vertexCount };
    const add = (name: string, components: number, values: Numbers | undefined) => {
      if (values === undefined) return;
      const packed = floats(values, vertexCount * components, name);
      const buffer = this.createBuffer(gl.ARRAY_BUFFER, packed, gl.STATIC_DRAW);
      attributes.set(name, { buffer, components });
      if (name === 'in_COLOR0') mesh.colors = packed;
    };
    try {
      add('in_POSITION0', 3, data.vertices);
      add('in_NORMAL0', 3, data.normals);
      add('in_COLOR0', 4, data.colors);
      add('in_TEXCOORD1', 4, data.texcoord1);
      add('in_TEXCOORD2', 4, data.texcoord2);
      if (data.uv0) {
        const uv0 = floats(data.uv0, vertexCount * 2, 'uv0');
        const uv1 = data.uv1 && floats(data.uv1, vertexCount * 2, 'uv1');
        const packed = new Float32Array(vertexCount * 4);
        for (let i = 0; i < vertexCount; i++) {
          packed.set(uv0.subarray(i * 2, i * 2 + 2), i * 4);
          if (uv1) packed.set(uv1.subarray(i * 2, i * 2 + 2), i * 4 + 2);
        }
        add('in_TEXCOORD0', 4, packed);
        mesh.uv = packed;
      } else if (data.uv1) {
        throw new Error('uv1 requires uv0 for the packed TEXCOORD0 attribute.');
      }
      if (data.indices) {
        const indices = Array.from(data.indices);
        if (!indices.length || indices.length % 3 !== 0
          || !indices.every((index) => Number.isInteger(index) && index >= 0 && index < vertexCount)) {
          throw new RangeError('Mesh indices must form complete in-range triangles.');
        }
        // WebGL2 reserves the largest index of the chosen type for primitive restart.
        const maxIndex = this.api === 'webgl2' ? 65534 : 65535;
        const wide = indices.some((index) => index > maxIndex);
        if (wide && this.api === 'webgl' && !gl.getExtension('OES_element_index_uint')) {
          throw glFailure(gl, '32-bit mesh indices require OES_element_index_uint.');
        }
        const packed = wide ? Uint32Array.from(indices) : Uint16Array.from(indices);
        mesh.indices = {
          buffer: this.createBuffer(gl.ELEMENT_ARRAY_BUFFER, packed, gl.STATIC_DRAW),
          count: packed.length, type: wide ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT,
        };
      }
      this.meshes.set(handle, mesh);
      return handle;
    } catch (error) {
      this.deleteMesh(mesh);
      throw error;
    }
  }

  async createMaterial(material: GlMeshMaterial): Promise<GlMeshMaterialHandle> {
    this.assertReady();
    const gl = this.gl;
    const program = linkProgram(gl, material);
    const textures: MaterialProgram['textures'] = [];
    try {
      const { attributes, uniforms } = reflectProgram(gl, program);
      const samplers = uniforms.filter(({ type }) => type === gl.SAMPLER_2D || type === gl.SAMPLER_CUBE);
      if (samplers.length > Number(gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS))) {
        throw glFailure(gl, 'The material exceeds the WebGL texture unit limit.');
      }
      const images = await Promise.all(samplers.map(async (uniform) => {
        if (uniform.type !== gl.SAMPLER_2D || uniform.size !== 1) {
          throw new Error(`Only single sampler2D inputs are supported. Found ${uniform.name}.`);
        }
        const input = material.textures?.[uniform.name];
        if (input === undefined) throw new Error(`Missing active sampler texture ${uniform.name}.`);
        return { uniform, input, image: typeof input === 'string' ? null : await loadBattleImage(input.url, this.bitmapTextures) };
      }));
      this.assertReady();
      for (const { uniform, input, image } of images) {
        // WebGL unpack flags are ignored for ImageBitmap inputs. Decode the same orientation explicitly.
        const flipped = image && this.bitmapTextures ? await createImageBitmap(image, {
          imageOrientation: 'flipY', premultiplyAlpha: 'none',
        }) : undefined;
        try {
          this.assertReady();
          gl.activeTexture(gl.TEXTURE0);
          textures.push({ uniform, texture: uploadTexture(gl, input, image, flipped, uniform.name, this.compositeEffects) });
        } finally {
          flipped?.close();
        }
      }
      const draw: MaterialProgram = {
        program, attributes, uniforms: uniforms.filter(info => !samplers.includes(info)).map(info => prepareUniform(gl, info)),
        textures, material,
      };
      const batch = this.instancing && this.createBatchProgram(draw);
      if (batch) {
        draw.batch = batch;
        this.usesInstancedMaterials = true;
      }
      const handle = { attributes: attributes.map(({ name }) => name),
        needsWorldToObject: needsWorldToObjectUniform(uniforms) || !!batch && batch.needsWorldToObject };
      this.materials.set(handle, draw);
      return handle;
    } catch (error) {
      if (!this.invalidated) {
        for (const { texture } of textures) gl.deleteTexture(texture);
        gl.deleteProgram(program);
      }
      throw error;
    }
  }

  private createBatchProgram(base: MaterialProgram): BatchProgram | undefined {
    const gl = this.gl;
    const { material, attributes } = base;
    const sources = batchMeshShader(material.vertexShader, material.fragmentShader, new Set(attributes.map(x => x.name)));
    if (!sources) return undefined;
    let program: WebGLProgram | undefined;
    try {
      program = linkProgram(gl, { vertexShader: sources.vertex, fragmentShader: material.fragmentShader });
      const reflected = reflectProgram(gl, program, true);
      const instanceFields: MeshInstanceAttribute[] = [];
      const instanceAttributes: number[] = [];
      const meshAttributes = reflected.attributes.filter(({ name, location }) => {
        if (!isMeshInstanceAttribute(name)) return true;
        instanceFields.push(name);
        instanceAttributes.push(location);
        return false;
      });
      const textures: DrawProgram['textures'] = [];
      const uniforms = reflected.uniforms.filter(uniform => {
        if (uniform.name === 'sfUseCustom1') return false;
        if (uniform.type !== gl.SAMPLER_2D) return true;
        const texture = base.textures.find(input => input.uniform.name === uniform.name)?.texture;
        if (!texture) throw new Error(`Missing texture for instanced sampler ${uniform.name}.`);
        textures.push({ uniform, texture });
        return false;
      });
      const custom1 = reflected.uniforms.find(info => info.name === 'sfUseCustom1');
      return { program, attributes: meshAttributes, uniforms: uniforms.map(info => prepareUniform(gl, info)), textures,
        instanceFields, instanceAttributes, custom1: custom1 && { location: custom1.location },
        needsWorldToObject: instanceFields.some(name => name.startsWith('sfInverse')) || needsWorldToObjectUniform(uniforms) };
    } catch (error) {
      if (program) gl.deleteProgram(program);
      // A device may lack enough vertex attributes for the variant. The original program still draws it.
      if (error instanceof GlContextLost) throw error;
      return undefined;
    }
  }

  private colorBuffer(mesh: MeshBuffers, tint: Float32Array<ArrayBuffer>): WebGLBuffer {
    const gl = this.gl;
    const colors = mesh.colors;
    if (!colors) throw new Error('The mesh has no vertex color buffer.');
    if (!mesh.tinted) {
      const values = new Float32Array(colors.length);
      mesh.tinted = { values, buffer: this.createBuffer(gl.ARRAY_BUFFER, values, gl.DYNAMIC_DRAW) };
    }
    const { values, buffer } = mesh.tinted;
    for (let i = 0; i < values.length; i++) values[i] = colors[i]! * tint[i % 4]!;
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, values);
    return buffer;
  }

  private sheetBuffer(mesh: MeshBuffers, rect: readonly [number, number, number, number]): WebGLBuffer {
    const gl = this.gl;
    const uv = mesh.uv;
    if (!uv) throw new Error('The mesh has no source UV stream for its flipbook.');
    if (!mesh.sheet) {
      const values = Float32Array.from(uv);
      mesh.sheet = { values, buffer: this.createBuffer(gl.ARRAY_BUFFER, values, gl.DYNAMIC_DRAW) };
    }
    const { buffer, values } = mesh.sheet;
    for (let i = 0; i < values.length; i += 4) {
      values[i] = uv[i]! * rect[0] + rect[2];
      values[i + 1] = uv[i + 1]! * rect[1] + rect[3];
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, values);
    return buffer;
  }

  render(instances: readonly GlMeshInstance[]): void {
    this.beginFrame();
    for (const instance of instances) this.draw(instance);
    this.endFrame();
  }

  drawRange(commands: readonly { command: GlMeshInstance }[], from: number, to: number): void {
    const ext = this.instancing;
    for (let start = from; start < to;) {
      const { command } = commands[start]!;
      const material = ext && this.materials.get(command.material);
      const batch = material?.batch;
      const mesh = batch && this.meshes.get(command.mesh);
      if (mesh && batch && ext && material) {
        const needsTint = batch.instanceFields.includes('sfTint') && !mesh.colors;
        const end = meshBatchEnd(commands, start, to, batch.needsWorldToObject, needsTint);
        if (end > start + 1) {
          this.drawBatch(ext, mesh, material.material, batch, commands, start, end);
          start = end;
          continue;
        }
      }
      this.draw(command);
      start++;
    }
  }

  beginFrame(): void {
    this.assertReady();
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.SCISSOR_TEST);
    gl.colorMask(true, true, true, true);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  endFrame(): void {
    if (this.invalidated || this.disposed) this.assertReady();
    const error = this.gl.getError();
    if (error !== this.gl.NO_ERROR) throw glFailure(this.gl, `Mesh draw failed with WebGL error ${error}.`, error);
  }

  draw(instance: GlMeshInstance): void {
    const gl = this.gl;
    const mesh = this.meshes.get(instance.mesh);
    const program = this.materials.get(instance.material);
    if (!mesh || !program) throw new Error('This renderer does not own the mesh or material.');
    this.useMaterial(program, program.material, instance);

    const enabled: number[] = [];
    try {
      this.bindMeshAttributes(mesh, program.attributes, instance, enabled, false);
      if (mesh.indices) {
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.indices.buffer);
        gl.drawElements(gl.TRIANGLES, mesh.indices.count, mesh.indices.type, 0);
      } else {
        gl.drawArrays(gl.TRIANGLES, 0, instance.mesh.vertexCount);
      }
    } finally {
      for (const location of enabled) gl.disableVertexAttribArray(location);
    }
  }

  private useMaterial(program: DrawProgram, material: GlMeshMaterial, instance: GlMeshInstance): void {
    const gl = this.gl;
    gl.useProgram(program.program);
    // Values and sampler locations belong to this linked program. Texture bindings belong to the shared context.
    for (const apply of program.uniforms) apply(material, instance);
    for (let unit = 0; unit < program.textures.length; unit++) {
      const { uniform, texture } = program.textures[unit]!;
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      if (!program.samplersInitialized) gl.uniform1i(uniform.location, unit);
    }
    program.samplersInitialized = true;
    const { blend, cull } = material;
    if (cull) {
      gl.enable(gl.CULL_FACE);
      gl.cullFace(cull === 'front' ? gl.FRONT : gl.BACK);
    } else gl.disable(gl.CULL_FACE);
    if (blend) {
      gl.enable(gl.BLEND);
      gl.blendEquation(gl.FUNC_ADD);
      if (this.compositeEffects) {
        gl.blendFuncSeparate(blend.src, blend.dst, gl.ONE, blend.dst === gl.ONE ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA);
      } else gl.blendFunc(blend.src, blend.dst);
    } else {
      gl.disable(gl.BLEND);
    }
  }

  private bindMeshAttributes(mesh: MeshBuffers, attributes: ShaderAttribute[], instance: GlMeshInstance,
    enabled: number[], batched: boolean): void {
    const gl = this.gl;
    const tint = !batched && instance.vertexColor ? floats(instance.vertexColor, 4, 'vertexColor') : undefined;
    for (const { name, location, components } of attributes) {
      if (!batched && name === 'in_TEXCOORD1' && instance.custom1) {
        gl.disableVertexAttribArray(location);
        gl.vertexAttrib4fv(location, floats(instance.custom1, 4, 'custom1'));
        continue;
      }
      const source = mesh.attributes.get(name);
      if (!source) {
        gl.disableVertexAttribArray(location);
        if (name === 'in_COLOR0' && instance.vertexColor) {
          if (tint) gl.vertexAttrib4fv(location, tint);
          else gl.vertexAttrib4f(location, 1, 1, 1, 1);
        } else if (batched && name === 'in_TEXCOORD1' && instance.custom1) {
          gl.vertexAttrib4f(location, 0, 0, 0, 0);
        } else {
          throw new Error(`The mesh has no values for active shader attribute ${name}.`);
        }
        continue;
      }
      const buffer = name === 'in_COLOR0' && tint ? this.colorBuffer(mesh, tint)
        : !batched && name === 'in_TEXCOORD0' && instance.uvRect ? this.sheetBuffer(mesh, instance.uvRect) : source.buffer;
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      const size = Math.min(source.components, components);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, source.components * 4, 0);
      gl.enableVertexAttribArray(location);
      enabled.push(location);
    }
  }

  private drawBatch(ext: MeshInstancing, mesh: MeshBuffers, material: GlMeshMaterial, program: BatchProgram,
    commands: readonly { command: GlMeshInstance }[], start: number, end: number): void {
    const gl = this.gl;
    const first = commands[start]!.command;
    const width = program.instanceFields.length * 4;
    if (!this.batchBuffer) {
      const values = new Float32Array(maxMeshBatch * maxMeshInstanceFloats);
      this.batchBuffer = { values, buffer: this.createBuffer(gl.ARRAY_BUFFER, values, gl.DYNAMIC_DRAW) };
    }
    const { values, buffer } = this.batchBuffer;
    const count = end - start;
    for (let i = 0; i < count; i++) writeMeshInstance(values, i * width, program.instanceFields, commands[start + i]!.command);
    this.useMaterial(program, material, first);
    const custom1 = Boolean(first.custom1);
    if (program.custom1 && program.custom1.value !== custom1) {
      gl.uniform1f(program.custom1.location, custom1 ? 1 : 0);
      program.custom1.value = custom1;
    }
    const enabled: number[] = [];
    let instanced = 0;
    try {
      this.bindMeshAttributes(mesh, program.attributes, first, enabled, true);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, values.subarray(0, count * width));
      for (const location of program.instanceAttributes) {
        gl.vertexAttribPointer(location, 4, gl.FLOAT, false, width * 4, instanced * 16);
        gl.enableVertexAttribArray(location);
        ext.vertexAttribDivisorANGLE(location, 1);
        instanced++;
      }
      if (mesh.indices) {
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.indices.buffer);
        ext.drawElementsInstancedANGLE(gl.TRIANGLES, mesh.indices.count, mesh.indices.type, 0, count);
      } else {
        ext.drawArraysInstancedANGLE(gl.TRIANGLES, 0, first.mesh.vertexCount, count);
      }
    } finally {
      for (const location of enabled) gl.disableVertexAttribArray(location);
      for (let i = 0; i < instanced; i++) {
        const location = program.instanceAttributes[i]!;
        ext.vertexAttribDivisorANGLE(location, 0);
        gl.disableVertexAttribArray(location);
      }
    }
  }

  private deleteMesh(mesh: MeshBuffers): void {
    for (const { buffer } of mesh.attributes.values()) this.gl.deleteBuffer(buffer);
    if (mesh.indices) this.gl.deleteBuffer(mesh.indices.buffer);
    if (mesh.tinted) this.gl.deleteBuffer(mesh.tinted.buffer);
    if (mesh.sheet) this.gl.deleteBuffer(mesh.sheet.buffer);
  }

  invalidate(): void {
    this.invalidated = true;
    this.meshes.clear();
    this.materials.clear();
    this.batchBuffer = undefined;
    this.usesInstancedMaterials = false;
  }

  dispose(): void {
    if (this.disposed || this.invalidated) return;
    this.disposed = true;
    const gl = this.gl;
    gl.useProgram(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    if (this.batchBuffer) gl.deleteBuffer(this.batchBuffer.buffer);
    for (const mesh of this.meshes.values()) this.deleteMesh(mesh);
    for (const material of this.materials.values()) {
      for (const { texture } of material.textures) gl.deleteTexture(texture);
      gl.deleteProgram(material.program);
      if (material.batch) gl.deleteProgram(material.batch.program);
    }
    this.meshes.clear();
    this.materials.clear();
    this.batchBuffer = undefined;
    this.usesInstancedMaterials = false;
  }
}
