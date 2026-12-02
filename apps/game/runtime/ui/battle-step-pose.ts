import type { RuleState, RuleUnitState } from '../../src/engine/protocol';
import type { NativeModel } from '../../src/presentation/native-world';

/** Ordered, battle-local poses. Full SBP1 rule/UI snapshots keep their existing format and cadence. */
export const BATTLE_STEP_POSE_LUA = String.raw`
local function newStepPoseEncoder()
  local priorFrame,strings,stringsCount,models,units=0,{},0,{},{}
  local pack=string.pack
  local function same(a,b) return a==b and (a~=0 or 1/a==1/b) end
  local function moved(x,y,z,row,at)
    return not (same(x,row[at]) and same(y,row[at+1]) and same(z,row[at+2]))
  end
  return function(data,scene,control,worldPose,background,effects,fps,animationTime)
    local frame=control.curFixedFrame or 0
    local chunks,added,clocks={},{},{}
    local liveModels,liveUnits={},{}
    local function add(value) chunks[#chunks+1]=value end
    local function id(value)
      if not value then return 0 end
      local found=strings[value]
      if not found then
        stringsCount=stringsCount+1
        found=stringsCount
        strings[value]=found
        added[#added+1]=pack('<s2',value)
      end
      return found
    end
    local function clock(seconds)
      if not seconds or seconds==0 then return 0 end
      local value=clocks[seconds]
      if not value then
        value=tonumber(tostring(seconds))
        clocks[seconds]=value
      end
      return value
    end
    local function model(object,optional,unit)
      local p,s,r,direct=worldPose(object)
      if not p then
        if optional then add(pack('<I4',0)) end
        return false
      end
      local instance=object.instance
      local row=liveModels[instance] or models[instance]
      local path,clip=object.worldPath,object.animation or false
      local time=clock(animationTime(object))
      local order=object.order or 0
      local rx,ry,rz=r and r.x,r and r.y,r and r.z
      local mask=0
      if not row or row[1]~=path or row[2]~=clip then mask=mask | 1 end
      if not row or moved(p.x,p.y,p.z,row,3) then mask=mask | (unit and direct==unit and 64 or 2) end
      if not row or moved(s.x,s.y,s.z,row,6) then mask=mask | 4 end
      if not row or row[9]~=time then mask=mask | 8 end
      if not row or not same(order,row[10]) then mask=mask | 16 end
      if not row or moved(rx,ry,rz,row,11) then mask=mask | 32 end
      add(pack('<I4Bd',instance,mask,clock(math.max(0,frame-object.bornFrame)/fps)))
      row=row or {}
      if mask & 1~=0 then add(pack('<I2I2',id(path),id(clip))); row[1],row[2]=path,clip end
      if mask & 2~=0 then add(pack('<ddd',p.x,p.y,p.z)); row[3],row[4],row[5]=p.x,p.y,p.z end
      if mask & 64~=0 then row[3],row[4],row[5]=p.x,p.y,p.z end
      if mask & 4~=0 then add(pack('<ddd',s.x,s.y,s.z)); row[6],row[7],row[8]=s.x,s.y,s.z end
      if mask & 8~=0 then add(pack('<d',time)); row[9]=time end
      if mask & 16~=0 then add(pack('<d',order)); row[10]=order end
      if mask & 32~=0 then
        add(r and pack('<Bddd',1,rx,ry,rz) or pack('<B',0))
        row[11],row[12],row[13]=rx,ry,rz
      end
      liveModels[instance]=row
      return true
    end
    local fields={data.curLevel or false,data.curExp or false,data.selfHp or false,data.selfMaxHp or false,data.speedIndex or false}
    local mask=control.isPause==true and 32 or 0
    for i,value in ipairs(fields) do if value~=false then mask=mask | (1 << (i-1)) end end
    add(pack('<I4I4I4Bd',data.stageId,scene.curMonsterWave,data.killEnemyCount,mask,scene.pixelsPerUnit))
    for _,value in ipairs(fields) do if value~=false then add(pack('<d',value)) end end

    local countAt,count=#chunks+1,0
    add('')
    for _,u in ipairs(scene.allUnit or {}) do
      if u.id and not u:IsDestroy() then
        local p,uid,state,flipped=u.position,u.uid,u.curState or false,u.isFlip==true
        local row=units[uid]
        local flags=0
        if not row or row[1]~=u.id or row[2]~=u.camp then flags=flags | 1 end
        if not row or moved(p.x,p.y,p.z,row,3) then flags=flags | 2 end
        if not row or row[6]~=state or row[7]~=flipped then flags=flags | 4 end
        add(pack('<I4B',uid,flags))
        row=row or {}
        if flags & 1~=0 then add(pack('<dB',u.id,u.camp)); row[1],row[2]=u.id,u.camp end
        if flags & 2~=0 then add(pack('<ddd',p.x,p.y,p.z)); row[3],row[4],row[5]=p.x,p.y,p.z end
        if flags & 4~=0 then add(pack('<I2B',id(state),flipped and 1 or 0)); row[6],row[7]=state,flipped end
        liveUnits[uid]=row
        model(u.model,true,p)
        count=count+1
      end
    end
    chunks[countAt]=pack('<I4',count)
    model(background,true)

    countAt,count=#chunks+1,0
    add('')
    for _,b in ipairs(scene.allBullet or {}) do if model(b.model,false) then count=count+1 end end
    chunks[countAt]=pack('<I4',count)

    countAt,count=#chunks+1,0
    add('')
    local ordered={}
    for _,effect in pairs(effects) do ordered[#ordered+1]=effect end
    table.sort(ordered,function(a,b) return a.instance<b.instance end)
    for _,effect in ipairs(ordered) do if model(effect,false) then count=count+1 end end
    chunks[countAt]=pack('<I4',count)
    local packet='SPP1'..pack('<I4I4I2',priorFrame,frame,#added)..table.concat(added)..table.concat(chunks)
    priorFrame,models,units=frame,liveModels,liveUnits
    return packet
  end
end
`;

const text = new TextDecoder('utf-8', { fatal: true });
const FORMAT = 0x31505053; // "SPP1"

/** Consume all pose packets in Worker delivery order, even when the renderer coalesces updates. */
export class BattleStepPoseDecoder {
  private frame = 0;
  private readonly strings: string[] = [];
  private models = new Map<number, NativeModel>();
  private units = new Map<number, RuleUnitState>();

  decode(buffer: ArrayBuffer, usedBytes = buffer.byteLength): RuleState {
    const bytes = new DataView(buffer, 0, usedBytes);
    let at = 0;
    const byte = () => bytes.getUint8(at++);
    const uint16 = () => bytes.getUint16((at += 2) - 2, true);
    const uint32 = () => bytes.getUint32((at += 4) - 4, true);
    const float64 = () => bytes.getFloat64((at += 8) - 8, true);
    const point = () => ({ x: float64(), y: float64(), z: float64() });
    if (uint32() !== FORMAT) throw new Error('Unknown battle step pose format');
    const base = uint32(), fixedFrame = uint32();
    if (base !== this.frame || fixedFrame <= base) throw new Error('Missing battle step pose base');
    const added: string[] = [];
    const stringCount = uint16();
    for (let i = 0; i < stringCount; i++) {
      const length = uint16();
      added.push(text.decode(new Uint8Array(buffer, at, length)));
      at += length;
    }
    const name = (id: number) => {
      if (id === 0) return undefined;
      const found = this.strings[id - 1] ?? added[id - 1 - this.strings.length];
      if (found === undefined) throw new Error('Invalid battle step pose string ID');
      return found;
    };
    const stageId = uint32(), curMonsterWave = uint32(), killEnemyCount = uint32();
    const flags = byte(), pixelsPerUnit = float64();
    const number = (mask: number) => flags & mask ? float64() : null;
    const curLevel = number(1), curExp = number(2), selfHp = number(4), selfMaxHp = number(8), speedIndex = number(16);
    const modelRows = new Map<number, NativeModel>();
    const model = (unitPosition?: NativeModel['position']): NativeModel | undefined => {
      const instance = uint32();
      if (instance === 0) return undefined;
      const flags = byte(), age = float64();
      const previous = modelRows.get(instance) ?? this.models.get(instance);
      if (!previous && flags !== 63 && flags !== 125) throw new Error('Missing battle step pose model');
      const path = flags & 1 ? name(uint16())! : previous!.path;
      const clip = flags & 1 ? name(uint16()) : previous!.clip;
      let position = flags & 2 ? point() : previous?.position;
      if (flags & 64) {
        if (!unitPosition) throw new Error('Missing battle step pose rule position');
        position = { x: unitPosition.x / pixelsPerUnit, y: unitPosition.y / pixelsPerUnit, z: unitPosition.z / pixelsPerUnit };
      }
      if (!position) throw new Error('Missing battle step pose model position');
      const scale = flags & 4 ? point() : previous!.scale;
      const time = flags & 8 ? float64() : previous!.time;
      const order = flags & 16 ? float64() : previous!.order;
      const right = flags & 32 ? byte() ? point() : undefined : previous!.right;
      const result = { instance, path, position, scale, time, order, age,
        ...(clip !== undefined && { clip }), ...(right && { right }) };
      modelRows.set(instance, result);
      return result;
    };
    const modelList = () => {
      const count = uint32(), list: NativeModel[] = [];
      for (let i = 0; i < count; i++) {
        const row = model();
        if (!row) throw new Error('Missing model in battle step pose list');
        list.push(row);
      }
      return list;
    };
    const unitRows = new Map<number, RuleUnitState>(), units: RuleUnitState[] = [];
    const unitCount = uint32();
    for (let i = 0; i < unitCount; i++) {
      const uid = uint32(), fields = byte();
      const previous = this.units.get(uid);
      if (!previous && fields !== 7) throw new Error('Missing battle step pose unit');
      const cardId = fields & 1 ? float64() : previous!.cardId;
      const camp = fields & 1 ? byte() : previous!.camp;
      const position = fields & 2 ? point() : previous!;
      const { x, y, z } = position;
      const stateName = fields & 4 ? name(uint16()) : previous!.stateName;
      const flipped = fields & 4 ? byte() === 1 : previous!.flipped;
      const native = model(position);
      const row = { uid, cardId, camp, x, y, z, flipped, ...(stateName !== undefined && { stateName }), ...(native && { model: native }) };
      unitRows.set(uid, row);
      units.push(row);
    }
    const background = model(), bullets = modelList(), effects = modelList();
    if (at !== usedBytes) throw new Error('Trailing data in battle step pose');
    this.frame = fixedFrame;
    this.strings.push(...added);
    this.models = modelRows;
    this.units = unitRows;
    return { fixedFrame, stageId, curMonsterWave, killEnemyCount, paused: Boolean(flags & 32), curLevel, curExp,
      selfHp, selfMaxHp, speedIndex, elapsedMs: 0, terminal: null, choice: null, units, bullets, effects,
      ...(background && { background }) };
  }
}
