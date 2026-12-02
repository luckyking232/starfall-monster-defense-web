import { battleOptions } from '../platform/battle-options';
import { createOrthographicProjection, type Point3 } from './orthographic';
import { compilePrefabPlayer, drawPrefabSpriteRange, type PrefabSpriteCommand } from './prefab-player';
import type { RuleState } from '../engine/protocol';
import { MeshProjectiles } from './mesh-projectiles';
import { loadBattleImage, type BattleImage, type GlMeshRenderer } from './gl-mesh';
import { assetUrl } from '../platform/assets';
import { GlSprites } from './gl-sprites';
import { visitWorldLayers } from './world-layers';
import { stampBattlePresentation } from './battle-presentation-marker';
import { takeBattleTrailFrames } from './battle-trail-frames';
import type { EffectHistoryFrame } from './offscreen-battle-channel';

export interface NativeModel {
  path: string;
  position: Point3;
  scale: Point3;
  clip?: string;
  time: number;
  order: number;
  right?: Point3;
  age?: number;
  instance?: number;
}
interface Catalog {
  prefabs: {container:string; json:string; kind:string}[];
}
declare const __STARFALL_STAGE_ASSETS__: Readonly<Record<number, readonly string[]>>;
const stageAssets = new Map<number, ReadonlySet<string>>(Object.entries(
  typeof __STARFALL_STAGE_ASSETS__ === 'undefined' ? {} : __STARFALL_STAGE_ASSETS__,
).map(([stage, paths]) => [Number(stage), new Set(paths)]));
const base = () => assetUrl('native/');
async function readJson<T>(url: URL): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error('无法读取原生画面资源 '+url.pathname);
  return await response.json() as T;
}
type Player = ReturnType<typeof compilePrefabPlayer>;
type Prefab = Parameters<typeof compilePrefabPlayer>[0];
interface StageResources {
  players: Map<string, Player>;
  frames: Map<string, BattleImage>;
  // Retain decoded effect textures for the same window as the sprite frames.
  effectImages: readonly BattleImage[];
}
const camera = {
  position:{x:0,y:0,z:-100},rotation:{x:0,y:0,z:0,w:1},orthographicSize:5,
};
let catalog: Promise<Catalog> | undefined;
const prefabs = new Map<string, Promise<{ player: Player; files: string[] }>>();
const stageLoads = new Map<string, Promise<StageResources>>();
const recentStages = new Map<string, StageResources>();
const RESIDENT_STAGES = 2;

function loadPrefab(item: Catalog['prefabs'][number]) {
  let entry = prefabs.get(item.json);
  if (!entry) {
    entry = readJson<Prefab>(new URL(item.json, base())).then(document => ({
      player: compilePrefabPlayer(document, { filterForTexture: () => item.kind === 'map' ? 'bilinear' : 'point' }),
      files: document.objects.sprites.map(sprite => sprite.frame.file),
    })).catch(error => { prefabs.delete(item.json); throw error; });
    prefabs.set(item.json, entry);
  }
  return entry;
}

function loadStage(stageId: number, offscreen: boolean, retryPending = false): Promise<StageResources> {
  const key = `${stageId}:${offscreen ? 'offscreen' : 'dom'}`;
  const cached = recentStages.get(key);
  if (cached) {
    recentStages.delete(key);
    recentStages.set(key, cached);
    return Promise.resolve(cached);
  }
  const existing = stageLoads.get(key);
  if (existing) return retryPending ? existing.catch(() => loadStage(stageId, offscreen)) : existing;
  catalog ??= readJson<Catalog>(new URL('manifest.json', base())).catch(error => { catalog = undefined; throw error; });
  const paths = stageAssets.get(stageId);
  const sprites = catalog.then(async manifest => {
    const entries = paths ? manifest.prefabs.filter(item => paths.has(item.container.toLowerCase())) : manifest.prefabs;
    const players = new Map<string,Player>();
    const files = new Set<string>();
    await Promise.all(entries.map(async item => {
      const prefab = await loadPrefab(item);
      players.set(item.container.toLowerCase(), prefab.player);
      for (const file of prefab.files) files.add(file);
    }));
    const frames = new Map<string,BattleImage>();
    await Promise.all([...files].map(async (file) => {
      // Match the DOM image's premultiplied pixels before painting the 2D atlas.
      frames.set(file,await loadBattleImage(new URL(file,base()).href, offscreen, 'premultiply'));
    }));
    return { players, frames };
  });
  const stage = Promise.all([sprites, MeshProjectiles.prefetch(paths, offscreen)]).then(([sprites, effectImages]) => {
    const resources = { ...sprites, effectImages };
    recentStages.set(key, resources);
    if (recentStages.size > RESIDENT_STAGES) recentStages.delete(recentStages.keys().next().value!);
    return resources;
  }).finally(() => stageLoads.delete(key));
  stageLoads.set(key, stage);
  return stage;
}

export class NativeBattlefield {
  private readonly effectSlots: ReturnType<MeshProjectiles['layers']> = [];
  private readonly ready: Promise<void>;
  private readonly batchEffects: boolean;
  private canvas!: HTMLCanvasElement | OffscreenCanvas;
  private context: CanvasRenderingContext2D | undefined;
  private effects!: MeshProjectiles;
  private sprites: GlSprites | undefined;
  private spriteRenderer: GlMeshRenderer | undefined;
  private resources: Awaited<ReturnType<typeof loadStage>> | undefined;
  private readonly commands: PrefabSpriteCommand[] = [];
  private readonly models: NativeModel[] = [];
  private readonly mapCommands: PrefabSpriteCommand[] = [];
  private map: NativeModel | undefined;
  private disposed = false;
  private generation = 0;
  private economy = false;
  private project = createOrthographicProjection(camera,{width:1334,height:750});

  setEconomy(enabled: boolean): void {
    if (this.economy === enabled) return;
    this.economy = enabled;
    const width = enabled ? 667 : 1334, height = enabled ? 375 : 750;
    this.project = createOrthographicProjection(camera,{width,height});
    this.canvas.width = width;
    this.canvas.height = height;
    this.effects?.resize(width,height);
    this.map = undefined;
    this.mapCommands.length = 0;
  }

  constructor(private readonly parent: HTMLElement | undefined, merged: boolean,
    private readonly callbacks: {restored: () => void; fail: (reason: unknown) => void},
    private readonly surface?: OffscreenCanvas, batchEffects?: boolean,
    private readonly preferWebGL2 = battleOptions().get('worldApi') === 'webgl2',
    private readonly shareParticleAges = !surface && merged && typeof location !== 'undefined' &&
      battleOptions().get('particleAgeCache') === '1',
    private readonly omitUnusedEffectInverse = !surface && merged && typeof location !== 'undefined' &&
      battleOptions().get('effectInverse') === 'linked') {
    this.batchEffects = batchEffects ?? (merged && battleOptions().get('worldBatch') !== '0');
    this.ready = this.prepareRenderer(merged);
    if (surface) void this.ready.catch(callbacks.fail);
  }

  get batching(): 'instanced' | 'legacy' {
    return this.effects?.renderer.hasInstancedEffects ? 'instanced' : 'legacy';
  }

  get api(): 'webgl' | 'webgl2' { return this.effects.renderer.api; }

  async prefetchStage(stageId: number): Promise<void> {
    await Promise.all([this.ready, loadStage(stageId, !!this.surface)]);
  }

  async prepareStage(stageId: number): Promise<void> {
    const generation = ++this.generation;
    const dependencies = stageAssets.get(stageId);
    const [, resources] = await Promise.all([this.ready, loadStage(stageId, !!this.surface, true)]);
    if (this.disposed || generation !== this.generation) return;
    while (!this.disposed && generation === this.generation) {
      await this.effects.prepare(dependencies);
      if (this.disposed || generation !== this.generation) return;
      try {
        this.prepareSprites(resources.frames);
      } catch (error) {
        if (this.effects.recoverFrom(error)) continue;
        if (this.context || this.surface) throw error;
        this.disposeGraphics();
        await this.prepareRenderer(false);
        continue;
      }
      this.resources = resources;
      return;
    }
  }

  private prepareSprites(images: StageResources['frames']): void {
    if (this.context) return;
    if (this.spriteRenderer !== this.effects.renderer) {
      this.sprites = new GlSprites(this.effects.renderer.gl, !!this.surface);
      this.spriteRenderer = this.effects.renderer;
    }
    this.sprites!.prepare(images);
    this.effects.renderer.endFrame();
    if (isDomCanvas(this.canvas)) {
      this.canvas.dataset['effectBatching'] = this.batching;
      this.canvas.dataset['worldApi'] = this.api;
    }
  }

  private async prepareRenderer(merged: boolean): Promise<void> {
    const canvas = this.surface ?? document.createElement('canvas');
    canvas.width = this.economy ? 667 : 1334;
    canvas.height = this.economy ? 375 : 750;
    if (isDomCanvas(canvas)) {
      canvas.style.cssText = 'width:100%;height:100%;display:block';
      canvas.setAttribute('aria-label','战场画面');
      canvas.dataset['renderer'] = merged ? 'webgl' : 'canvas';
      canvas.dataset['effectBatching'] = 'legacy';
      canvas.dataset['particleAgeCache'] = merged && this.shareParticleAges ? '1' : '0';
      canvas.dataset['effectInverse'] = merged && this.omitUnusedEffectInverse ? 'linked' : 'full';
    }
    this.canvas = canvas;
    try {
      if (!merged && isDomCanvas(canvas)) {
        const context = canvas.getContext('2d');
        if (!context) throw new Error('浏览器无法创建战场画布');
        this.context = context;
      }
      this.effects = new MeshProjectiles(canvas.width, canvas.height, 'battle', this.callbacks,
        merged ? canvas : undefined, merged && this.batchEffects, merged && this.preferWebGL2, merged && this.shareParticleAges,
        merged && this.omitUnusedEffectInverse, !this.surface || !merged);
      if (isDomCanvas(canvas)) this.parent?.replaceChildren(canvas);
    } catch (error) {
      this.disposeGraphics();
      if (!merged || this.disposed || this.surface) throw error;
      await this.prepareRenderer(false);
    }
  }

  private sample(model: NativeModel, output: PrefabSpriteCommand[]): void {
    const player = this.resources!.players.get(model.path);
    if (!player) return;
    const angle = model.right ? Math.atan2(model.right.y,model.right.x) / 2 : 0;
    player.sample(this.project, {
      pose: {position:model.position,scale:model.scale,rotation:{x:0,y:0,z:Math.sin(angle),w:Math.cos(angle)}},
      sortingOrderOffset:model.order,
      ...(model.clip ? {animation:{clipName:model.clip,elapsedSeconds:model.time}} : {}),
    }, output);
  }

  private readonly resolveFrame = (file: string) => this.resources!.frames.get(file);

  ingestHistory(history: readonly EffectHistoryFrame[]): void {
    if (this.resources && this.effects.drawable) for (const frame of history) this.effects.ingestHistory(frame);
  }

  render(state: RuleState, markerId?: number, authoritativeState = state): boolean {
    if (!this.resources || !this.effects.drawable) return false;
    try {
      if (!this.context && this.spriteRenderer !== this.effects.renderer) this.prepareSprites(this.resources.frames);
      if (!this.surface) {
        for (const frame of takeBattleTrailFrames(authoritativeState)) this.effects.ingestHistory(frame.models);
      }
      this.draw(state, authoritativeState);
      if (markerId !== undefined && this.surface) stampBattlePresentation(this.effects.renderer.gl, markerId);
      return true;
    } catch (error) {
      if (this.effects.recoverFrom(error)) return false;
      throw error;
    }
  }

  private draw(state: RuleState, authoritativeState = state): void {
    const { commands, models, context, sprites, effects } = this;
    const map = state.background;
    if (!sameMap(this.map, map)) {
      this.map = map;
      this.mapCommands.length = 0;
      if (map) this.sample(map, this.mapCommands);
    }
    commands.length = 0;
    commands.push(...this.mapCommands);
    models.length = 0;
    for (let index = 0; index < state.units.length; index++) {
      const unit = state.units[index]!;
      if (!unit.model) continue;
      this.sample(unit.model, commands);
      const original = authoritativeState === state ? unit.model : authoritativeState.units[index]?.model;
      if (original) models.push(original);
    }
    const units = models.length;
    if (state.bullets) models.push(...state.bullets);
    if (state.effects) models.push(...state.effects);
    for (let index = units; index < models.length; index++) this.sample(models[index]!, commands);
    const layers = effects.layers(models, state.fixedFrame / 30, this.effectSlots);
    if (sprites) {
      effects.renderer.beginFrame();
      visitWorldLayers(commands, layers, (start, end) => sprites.draw(commands, start, end),
        (start, end) => effects.drawRange(layers, start, end), effects.renderer.hasInstancedEffects);
      effects.renderer.endFrame();
    } else if (context) {
      context.clearRect(0,0,this.canvas.width,this.canvas.height);
      visitWorldLayers(commands, layers, (start, end) => drawPrefabSpriteRange(context, commands, this.resolveFrame, start, end),
        (start, end) => effects.draw(context, layers, start, end));
    }
  }

  reset(): void {
    this.generation++;
    this.resources = undefined;
    this.context?.clearRect(0,0,this.canvas.width,this.canvas.height);
    if (this.sprites && this.effects.drawable) {
      try { this.effects.renderer.beginFrame(); }
      catch (error) { if (!this.effects.recoverFrom(error)) throw error; }
    }
    this.effects?.clearStage();
    this.effectSlots.length = 0;
    this.map = undefined;
    this.mapCommands.length = this.commands.length = this.models.length = 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.resources = undefined;
    this.disposeGraphics();
    if (isDomCanvas(this.canvas)) this.canvas.remove();
  }

  private disposeGraphics(): void {
    this.effectSlots.length = 0;
    // A replaced context cannot delete handles from the previous generation.
    if (this.effects && this.spriteRenderer === this.effects.renderer && this.effects.drawable) this.sprites?.dispose();
    this.sprites = undefined;
    this.spriteRenderer = undefined;
    this.effects?.dispose();
    const gl = this.effects?.renderer.gl;
    if (gl && !gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

function isDomCanvas(canvas: HTMLCanvasElement | OffscreenCanvas): canvas is HTMLCanvasElement {
  return 'style' in canvas;
}

function samePoint(a: Point3 | undefined, b: Point3 | undefined): boolean {
  return a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.z === b.z);
}

function sameMap(a: NativeModel | undefined, b: NativeModel | undefined): boolean {
  return a === b || (!!a && !!b && a.path === b.path && a.order === b.order && a.clip === b.clip &&
    (!a.clip || a.time === b.time) && samePoint(a.position, b.position) && samePoint(a.scale, b.scale) && samePoint(a.right, b.right));
}
