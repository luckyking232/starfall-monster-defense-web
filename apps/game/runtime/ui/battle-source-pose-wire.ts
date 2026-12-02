import type { RuleState, RuleUnitState } from '../../src/engine/protocol';
import type { NativeModel } from '../../src/presentation/native-world';

export const BATTLE_SOURCE_POSE_WIRE_LUA = String.raw`
local function newSourcePoseWire()
  local pack=string.pack
  local previousFrame,strings,stringCount=0,{},0
  local models,units={},{ }
  local function changed(a,b)
    return a~=b or (a==0 and 1/a~=1/b)
  end
  local function moved(a,b)
    if not a or not b then return a~=b end
    return changed(a.x,b.x) or changed(a.y,b.y) or changed(a.z,b.z)
  end
  local function storePoint(old,value)
    if not value then return nil end
    old=old or {}
    old.x,old.y,old.z=value.x,value.y,value.z
    return old
  end
  local function point(p) return pack('<ddd',p.x,p.y,p.z) end
  return function(batch,fps,full)
    local added,rows={},{}
    local function add(data) rows[#rows+1]=data end
    local function id(value)
      if not value then return 0 end
      local found=strings[value]
      if not found then
        stringCount=stringCount+1
        found=stringCount
        strings[value]=found
        added[#added+1]=pack('<s2',value)
      end
      return found
    end
    local function group()
      local index=#rows+1
      rows[index]=''
      return function(count) rows[index]=pack('<I4',count) end
    end
    local stage,control=batch.stage,batch.frame
    local frame=control.curFixedFrame or 0
    local stageMask=(control.isPause==true and 32 or 0) | (full and 64 or 0)
    local fields={stage.curLevel or false,stage.curExp or false,stage.selfHp or false,stage.selfMaxHp or false,stage.speedIndex or false}
    for i,value in ipairs(fields) do if value~=false then stageMask=stageMask | (1 << (i-1)) end end
    add(pack('<I4I4I4BddI4',stage.stageId,stage.curMonsterWave,stage.killEnemyCount,stageMask,
      stage.pixelsPerUnit,batch.seconds,batch.background or 0))
    for _,value in ipairs(fields) do if value~=false then add(pack('<d',value)) end end

    local owners,starts=batch.owners,batch.starts
    local count,finish=0,group()
    for instance,row in pairs(batch.models) do
      local old=models[instance]
      if row.destroyed then
        add(pack('<I4I2',instance,512))
        models[instance]=nil
        count=count+1
      else
        local position,scale,right,parent,clipStart
        if owners then
          local transform=row.transform
          local parentModel=owners[transform.parent]
          position,scale,right=transform.localPosition,transform.localScale,transform.right
          parent,clipStart=parentModel and parentModel.instance,starts[row]
        else
          position,scale,right=row.localPosition,row.localScale,row.right
          parent,clipStart=row.parent,row.clipStart
        end
        local animation,clock,visible,flipped,order=row.animation,row.animationTime,row.visible,row.flipped,row.order
        local mask=0
        if old then
          if moved(position,old.position) then mask=mask | 1 end
          if moved(scale,old.scale) then mask=mask | 2 end
          if moved(right,old.right) then mask=mask | 4 end
          if parent~=old.parent then mask=mask | 8 end
          if animation~=old.animation or clipStart~=old.clipStart then mask=mask | 16 end
          if changed(clock,old.clock) then mask=mask | 32 end
          if visible~=old.visible or flipped~=old.flipped then mask=mask | 64 end
          if changed(order,old.order) then mask=mask | 128 end
        else
          mask=511
          old={}
          models[instance]=old
        end
        if mask~=0 then
          add(pack('<I4I2',instance,mask))
          -- Keep only the prior wire values. The next native rule step may mutate a vector in place.
          if mask & 1~=0 then add(point(position)); old.position=storePoint(old.position,position) end
          if mask & 2~=0 then add(point(scale)); old.scale=storePoint(old.scale,scale) end
          if mask & 4~=0 then
            add(right and pack('<Bddd',1,right.x,right.y,right.z) or '\0')
            old.right=storePoint(old.right,right)
          end
          if mask & 8~=0 then add(pack('<I4',parent or 0)); old.parent=parent end
          if mask & 16~=0 then
            add(pack('<I2I4',id(animation),clipStart or row.bornFrame))
            old.animation,old.clipStart=animation,clipStart
          end
          if mask & 32~=0 then add(pack('<d',clock or 0)); old.clock=clock end
          if mask & 64~=0 then
            add(pack('<B',(visible==false and 1 or 0) | (flipped and 2 or 0)))
            old.visible,old.flipped=visible,flipped
          end
          if mask & 128~=0 then add(pack('<d',order or 0)); old.order=order end
          if mask & 256~=0 then add(pack('<I2I4',id(row.worldPath),row.bornFrame)) end
          count=count+1
        end
      end
    end
    finish(count)
    count,finish=0,group()
    for uid,row in pairs(batch.units) do
      local old=units[uid]
      if not row then
        if old then add(pack('<I4B',uid,0)); count=count+1; units[uid]=nil end
      else
        local position,model,scale,state,flipped=row.position,row.model,row.modelTimeScale,row.curState,row.isFlip
        if owners then model=model and model.instance end
        local mask=0
        if old then
          if moved(position,old.position) then mask=mask | 1 end
          if changed(scale,old.scale) or model~=old.model then mask=mask | 2 end
          if state~=old.state or flipped~=old.flipped then mask=mask | 4 end
        else
          mask=15
          old={}
          units[uid]=old
        end
        if mask==1 then
          add(pack('<I4Bddd',uid,mask,position.x,position.y,position.z))
        elseif mask~=0 then
          add(pack('<I4B',uid,mask))
          if mask & 1~=0 then add(point(position)) end
          if mask & 2~=0 then add(pack('<I4d',model or 0,scale or 1)); old.model,old.scale=model,scale end
          if mask & 4~=0 then add(pack('<I2B',id(state),flipped==true and 1 or 0)); old.state,old.flipped=state,flipped end
          if mask & 8~=0 then add(pack('<dB',row.id,row.camp)) end
        end
        if mask & 1~=0 then old.position=storePoint(old.position,position) end
        if mask~=0 then count=count+1 end
      end
    end
    finish(count)
    count,finish=0,group()
    for uid,row in pairs(batch.bullets) do
      if row then
        local p,model=row.position,row.model
        if owners then model=model and model.instance end
        if p then add(pack('<I4BI4ddd',uid,3,model or 0,p.x,p.y,p.z))
        else add(pack('<I4BI4',uid,1,model or 0)) end
      else add(pack('<I4B',uid,0)) end
      count=count+1
    end
    finish(count)
    count,finish=0,group()
    for instance,active in pairs(batch.effects) do
      add(pack('<I4B',instance,active and 1 or 0))
      count=count+1
    end
    finish(count)
    local packet='SJP1'..pack('<I4I4I2I2',previousFrame,frame,fps,#added)..table.concat(added)..table.concat(rows)
    previousFrame=frame
    return packet
  end
end
`;

type Point = NativeModel['position'];
type SourceUnit = { uid: number; cardId: number; camp: number; position: Point; stateName?: string;
  flipped: boolean; model: number; scale: number };
type SourceModel = { position: Point; scale: Point; right?: Point; parent: number; path: string;
  clip?: string; start: number; base: number; flags: number; order: number; born: number };
type SourceBullet = { position?: Point; model: number };
type Pose = Pick<NativeModel, 'position' | 'scale' | 'right'>;

const text = new TextDecoder('utf-8', { fatal: true });
const FORMAT = 0x31504a53; // SJP1

/** Original Lua's tonumber(tostring(clock)) uses %.14g and rounds exact ties to even. */
export function normalizeSourcePoseClock(value: number): number {
  if (value === 0) return 0;
  const decimal = value.toExponential(13);
  const at = decimal.indexOf('e');
  if (at < 0) return value;
  const place = 13 - Number(decimal.slice(at + 1));
  if (place >= 0 && (Math.abs(value) * 2 ** (place + 1)) % 2 === 1 &&
      Number(decimal[at - 1]) % 2 === 1) {
    const digits = Number(decimal.slice(0, at).replace('.', ''));
    return Number(`${digits - Math.sign(digits)}e${-place}`);
  }
  return Number(decimal);
}

/** Apply every ordered message even when only the latest visible scene is rendered. */
export class BattleSourcePoseDecoder {
  private frame = 0;
  private readonly strings: string[] = [];
  private readonly models = new Map<number, SourceModel>();
  private readonly units = new Map<number, SourceUnit>();
  private readonly bullets = new Map<number, SourceBullet>();
  private readonly effects = new Set<number>();
  private unitOrder: number[] = [];
  private bulletOrder: number[] = [];
  private effectOrder: number[] = [];

  decode(packet: ArrayBuffer, usedBytes = packet.byteLength): RuleState {
    const bytes = new DataView(packet, 0, usedBytes);
    let at = 0;
    const u8 = () => bytes.getUint8(at++);
    const u16 = () => bytes.getUint16((at += 2) - 2, true);
    const u32 = () => bytes.getUint32((at += 4) - 4, true);
    const float = () => bytes.getFloat64((at += 8) - 8, true);
    const point = (): Point => ({ x: float(), y: float(), z: float() });
    if (u32() !== FORMAT) throw new Error('Unknown source pose format');
    const previous = u32(), fixedFrame = u32(), fps = u16(), stringCount = u16();
    if (previous !== this.frame || fixedFrame <= previous) throw new Error('Missing battle source pose base');
    for (let i = 0; i < stringCount; i++) {
      const length = u16();
      this.strings.push(text.decode(new Uint8Array(packet, at, length)));
      at += length;
    }
    const name = () => {
      const id = u16();
      if (id === 0) return undefined;
      const value = this.strings[id - 1];
      if (value === undefined) throw new Error('Invalid source pose string ID');
      return value;
    };
    const stageId = u32(), curMonsterWave = u32(), killEnemyCount = u32(), flags = u8();
    // Full frames arrive after native display and expiry; the stored local fields are authoritative.
    const full = Boolean(flags & 64);
    const pixelsPerUnit = float(), seconds = float(), backgroundInstance = u32();
    const field = (mask: number) => flags & mask ? float() : null;
    const curLevel = field(1), curExp = field(2), selfHp = field(4), selfMaxHp = field(8), speedIndex = field(16);
    for (let i = u32(); i > 0; i--) {
      const instance = u32(), mask = u16();
      if (mask === 512) { this.models.delete(instance); continue; }
      const old = this.models.get(instance);
      if (!old && mask !== 511) throw new Error('Missing source pose model');
      const position = mask & 1 ? point() : old!.position;
      const scale = mask & 2 ? point() : old!.scale;
      const right = mask & 4 ? (u8() ? point() : undefined) : old!.right;
      const parent = mask & 8 ? u32() : old!.parent;
      const clip = mask & 16 ? name() : old!.clip;
      const start = mask & 16 ? u32() : old!.start;
      const base = mask & 32 ? float() : old!.base;
      const flags = mask & 64 ? u8() : old!.flags;
      const order = mask & 128 ? float() : old!.order;
      const path = mask & 256 ? name()! : old!.path;
      const born = mask & 256 ? u32() : old!.born;
      this.models.set(instance, { position, scale, parent, path, start, base, flags, order, born,
        ...(right && { right }), ...(clip !== undefined && { clip }) });
    }
    let unitsChanged = false, bulletsChanged = false, effectsChanged = false;
    for (let i = u32(); i > 0; i--) {
      const uid = u32(), mask = u8();
      if (mask === 0) { unitsChanged = this.units.delete(uid) || unitsChanged; continue; }
      const old = this.units.get(uid);
      if (!old && mask !== 15) throw new Error('Missing source pose unit');
      const position = mask & 1 ? point() : old!.position;
      const model = mask & 2 ? u32() : old!.model;
      const scale = mask & 2 ? float() : old!.scale;
      const stateName = mask & 4 ? name() : old!.stateName;
      const flipped = mask & 4 ? Boolean(u8()) : old!.flipped;
      const cardId = mask & 8 ? float() : old!.cardId;
      const camp = mask & 8 ? u8() : old!.camp;
      const unit = { uid, cardId, camp, position, flipped, model, scale, ...(stateName !== undefined && { stateName }) };
      if (!old) unitsChanged = true;
      this.units.set(uid, unit);
    }
    for (let i = u32(); i > 0; i--) {
      const uid = u32(), mask = u8();
      if (mask) {
        if (!this.bullets.has(uid)) bulletsChanged = true;
        this.bullets.set(uid, { model: u32(), ...(mask & 2 && { position: point() }) });
      } else bulletsChanged = this.bullets.delete(uid) || bulletsChanged;
    }
    for (let i = u32(); i > 0; i--) {
      const instance = u32();
      if (u8()) {
        if (!this.effects.has(instance)) effectsChanged = true;
        this.effects.add(instance);
      } else effectsChanged = this.effects.delete(instance) || effectsChanged;
    }
    if (at !== usedBytes) throw new Error('Trailing data in source battle pose');
    this.frame = fixedFrame;
    if (unitsChanged) this.unitOrder = [...this.units.keys()].sort((a, b) => b - a);
    if (bulletsChanged) this.bulletOrder = [...this.bullets.keys()].sort((a, b) => b - a);
    if (effectsChanged) this.effectOrder = [...this.effects].sort((a, b) => a - b);

    const positions = new Map<number, Point>(), scales = new Map<number, number>();
    if (!full) {
      for (const unit of this.units.values()) {
        if (unit.model) {
          positions.set(unit.model, unit.position);
          if (this.models.get(unit.model)?.clip) scales.set(unit.model, unit.scale);
        }
      }
      for (const bullet of this.bullets.values()) if (bullet.model && bullet.position) positions.set(bullet.model, bullet.position);
    }
    const poses = new Map<number, Pose | null>();
    const worldPose = (instance: number): Pose | null => {
      const cached = poses.get(instance);
      if (cached !== undefined) return cached;
      const source = this.models.get(instance);
      if (!source || source.flags & 1) return null;
      const raw = positions.get(instance);
      let position = raw ? { x: raw.x / pixelsPerUnit, y: raw.y / pixelsPerUnit, z: raw.z / pixelsPerUnit } : source.position;
      let scale = source.flags & 2 ? { ...source.scale, x: -source.scale.x } : source.scale;
      let right = source.right;
      if (source.parent) {
        const parent = worldPose(source.parent);
        if (!parent) { poses.set(instance, null); return null; }
        let cos = 1, sin = 0;
        if (parent.right) {
          const length = Math.sqrt(parent.right.x ** 2 + parent.right.y ** 2);
          if (length > 0) { cos = parent.right.x / length; sin = parent.right.y / length; }
        }
        const x = position.x * parent.scale.x, y = position.y * parent.scale.y;
        position = { x: parent.position.x + x * cos - y * sin, y: parent.position.y + x * sin + y * cos,
          z: parent.position.z + position.z * parent.scale.z };
        scale = { x: scale.x * parent.scale.x, y: scale.y * parent.scale.y, z: scale.z * parent.scale.z };
        right = right ? { x: right.x * cos - right.y * sin, y: right.x * sin + right.y * cos, z: right.z } : parent.right;
      }
      const result = { position, scale, ...(right && { right }) };
      poses.set(instance, result);
      return result;
    };
    const clocks = new Map<number, number>();
    const clock = (value: number) => {
      const cached = clocks.get(value);
      if (cached !== undefined) return cached;
      const normalized = normalizeSourcePoseClock(value);
      clocks.set(value, normalized);
      return normalized;
    };
    const rendered = new Map<number, NativeModel>();
    const model = (instance: number): NativeModel | undefined => {
      if (instance === 0) return undefined;
      const old = rendered.get(instance);
      if (old) return old;
      const pose = worldPose(instance);
      if (!pose) return undefined;
      const row = this.models.get(instance)!;
      const scale = scales.get(instance);
      const elapsed = scale === undefined ? 0 : Math.min(seconds, Math.max(0, fixedFrame - row.start) / fps) * scale;
      const result: NativeModel = { ...pose, instance, path: row.path, order: row.order, time: clock(full ? row.base : row.base + elapsed),
        age: clock(Math.max(0, fixedFrame - row.born) / fps), ...(row.clip !== undefined && { clip: row.clip }) };
      rendered.set(instance, result);
      return result;
    };
    const units = this.unitOrder.map((uid): RuleUnitState => {
      const row = this.units.get(uid)!;
      const native = model(row.model);
      return { uid, cardId: row.cardId, ...row.position, camp: row.camp, flipped: row.flipped,
        ...(row.stateName !== undefined && { stateName: row.stateName }), ...(native && { model: native }) };
    });
    const background = model(backgroundInstance);
    const bullets = this.bulletOrder.flatMap(uid => model(this.bullets.get(uid)!.model) ?? []);
    const effects = this.effectOrder.flatMap(instance => model(instance) ?? []);
    return { fixedFrame, stageId, curMonsterWave, killEnemyCount, paused: Boolean(flags & 32), curLevel, curExp, selfHp,
      selfMaxHp, speedIndex, elapsedMs: 0, terminal: null, choice: null, units, bullets, effects, ...(background && { background }) };
  }
}
