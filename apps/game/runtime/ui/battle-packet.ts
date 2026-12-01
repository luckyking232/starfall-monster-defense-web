import type { RuleState } from '../../src/engine/protocol';
import type { NativeModel } from '../../src/presentation/native-world';

/** Self-contained little-endian world snapshots; string ID zero is absent. */
export const BATTLE_PACKET_LUA = String.raw`
local pack=string.pack
local function packBattleWorld(data,scene,control,worldPose,background,effects,fps,animationTime)
  local chunks,strings,ids,clocks={},{},{},{}
  local function add(value) chunks[#chunks+1]=value end
  local function clock(seconds)
    if not seconds or seconds==0 then return 0 end
    local legacy=clocks[seconds]
    if not legacy then
      -- Original JSON used Lua tostring. Retain its clock at discrete sprite/particle keys.
      legacy=tonumber(tostring(seconds))
      clocks[seconds]=legacy
    end
    return legacy
  end
  local function id(text)
    if not text then return 0 end
    local index=ids[text]
    if not index then
      index=#strings+1
      strings[index]=pack('<s2',text)
      ids[text]=index
    end
    return index
  end
  local frame=control.curFixedFrame or 0
  local function model(object,optional)
    local p,s,r=worldPose(object)
    if not p then
      if optional then add(pack('<I2',0)) end
      return false
    end
    add(pack('<I2I2ddddddddddB',id(object.worldPath),id(object.animation),p.x,p.y,p.z,s.x,s.y,s.z,
      clock(animationTime and animationTime(object) or object.animationTime),
      object.order or 0,clock(math.max(0,frame-object.bornFrame)/fps),object.instance,r and 1 or 0))
    if r then add(pack('<ddd',r.x,r.y,r.z)) end
    return true
  end
  local fields={data.curLevel or false,data.curExp or false,data.selfHp or false,data.selfMaxHp or false,data.speedIndex or false}
  local mask=control.isPause==true and 32 or 0
  for i,value in ipairs(fields) do if value~=false then mask=mask | (1 << (i-1)) end end
  add(pack('<I4I4I4I4B',frame,data.stageId,scene.curMonsterWave,data.killEnemyCount,mask))
  for _,value in ipairs(fields) do if value~=false then add(pack('<d',value)) end end

  local countAt=#chunks+1
  add('')
  local count=0
  for _,u in ipairs(scene.allUnit or {}) do
    if u.id and not u:IsDestroy() then
      local p=u.position
      add(pack('<dddddBI2B',u.uid,u.id,p.x,p.y,p.z,u.camp,id(u.curState),u.isFlip==true and 1 or 0))
      model(u.model,true)
      count=count+1
    end
  end
  chunks[countAt]=pack('<I4',count)
  model(background,true)

  countAt=#chunks+1
  add('')
  count=0
  for _,b in ipairs(scene.allBullet or {}) do if model(b.model,false) then count=count+1 end end
  chunks[countAt]=pack('<I4',count)

  countAt=#chunks+1
  add('')
  count=0
  local orderedEffects={}
  for _,effect in pairs(effects) do orderedEffects[#orderedEffects+1]=effect end
  table.sort(orderedEffects,function(a,b) return a.instance<b.instance end)
  for _,effect in ipairs(orderedEffects) do if model(effect,false) then count=count+1 end end
  chunks[countAt]=pack('<I4',count)
  return 'SBP1'..pack('<I2',#strings)..table.concat(strings)..table.concat(chunks)
end
`;

interface LuaRawGlobal {
  address: number;
  pop(): void;
  lua: {
    lua_getglobal(address: number, name: string): number;
    lua_setglobal(address: number, name: string): void;
    lua_pushnil(address: number): void;
    lua_rawlen(address: number, index: number): bigint;
    module: {
      _lua_tolstring(address: number, index: number, length: number): number;
      HEAPU8: Uint8Array<ArrayBuffer>;
    };
  };
}

/** Copy bytes out before letting Lua release the string. The supplied view may not escape. */
export function copyRawBattlePacket<Result>(global: object, copy: (data: Uint8Array) => Result): Result {
  const { address, lua } = global as LuaRawGlobal;
  if (typeof lua?.module?._lua_tolstring !== 'function') throw new Error('Lua snapshot byte access unavailable');
  const key = '__WebPackedBattleState';
  const type = lua.lua_getglobal(address, key);
  try {
    if (type !== 4) throw new Error('Missing Lua battle snapshot'); // LUA_TSTRING
    const length = Number(lua.lua_rawlen(address, -1));
    const data = lua.module._lua_tolstring(address, -1, 0);
    return copy(lua.module.HEAPU8.subarray(data, data + length));
  } finally {
    (global as LuaRawGlobal).pop();
    lua.lua_pushnil(address);
    lua.lua_setglobal(address, key);
  }
}

export function takeBattlePacket(global: object): ArrayBuffer {
  return copyRawBattlePacket(global, bytes => new Uint8Array(bytes).buffer);
}

const text = new TextDecoder('utf-8', { fatal: true });
const FORMAT = 0x31504253; // "SBP1"

export function readBattlePacketHeader(buffer: ArrayBuffer, usedBytes = buffer.byteLength) {
  const bytes = new DataView(buffer, 0, usedBytes);
  if (bytes.getUint32(0, true) !== FORMAT) throw new Error('Unknown battle snapshot format');
  let at = 6;
  for (let i = bytes.getUint16(4, true); i > 0; i--) at += 2 + bytes.getUint16(at, true);
  const frame = bytes.getUint32(at, true);
  const flags = bytes.getUint8(at + 16);
  at += 17;
  for (let bit = 1; bit < 16; bit *= 2) if (flags & bit) at += 8;
  return { frame, paused: (flags & 32) !== 0, speedIndex: flags & 16 ? bytes.getFloat64(at, true) : null };
}
export interface BattleRenderTransfer {
  packet: ArrayBuffer;
  bytes?: number;
  recycle?: (packet: ArrayBuffer) => void;
}
const renderPackets = new WeakMap<RuleState, BattleRenderTransfer>();

/** The UI and rendering owners can use the same wire packet without cloning its decoded model graph. */
export function rememberBattleRenderPacket(state: RuleState, packet: ArrayBuffer, bytes?: number,
  recycle?: (packet: ArrayBuffer) => void): void {
  renderPackets.set(state, { packet, ...(bytes !== undefined && { bytes }), ...(recycle && { recycle }) });
}

export function takeBattleRenderPacket(state: RuleState): ArrayBuffer | undefined {
  return takeBattleRenderTransfer(state)?.packet;
}

export function takeBattleRenderTransfer(state: RuleState): BattleRenderTransfer | undefined {
  const packet = renderPackets.get(state);
  renderPackets.delete(state);
  return packet;
}

export function releasePendingBattleRenderPacket(state: RuleState): void {
  const transfer = takeBattleRenderTransfer(state);
  if (transfer) transfer.recycle?.(transfer.packet);
}

export function decodeBattlePacket(buffer: ArrayBuffer, usedBytes = buffer.byteLength): RuleState {
  const bytes = new DataView(buffer, 0, usedBytes);
  let at = 0;
  const byte = () => bytes.getUint8(at++);
  const uint16 = () => bytes.getUint16((at += 2) - 2, true);
  const uint32 = () => bytes.getUint32((at += 4) - 4, true);
  const float64 = () => bytes.getFloat64((at += 8) - 8, true);
  const point = () => ({ x: float64(), y: float64(), z: float64() });
  if (uint32() !== FORMAT) throw new Error('Unknown battle snapshot format');
  const dictionary: string[] = [];
  const strings = uint16();
  for (let i = 0; i < strings; i++) {
    const length = uint16();
    dictionary.push(text.decode(new Uint8Array(buffer, at, length)));
    at += length;
  }
  function name(index: number): string | undefined {
    if (index > dictionary.length) throw new Error('Invalid battle snapshot string ID');
    return dictionary[index - 1];
  }
  function model(): NativeModel | undefined {
    const path = name(uint16());
    if (path === undefined) return undefined;
    const clip = name(uint16());
    const position = point(), scale = point();
    const time = float64(), order = float64(), age = float64(), instance = float64();
    const right = byte() ? point() : undefined;
    return { path, position, scale, time, order, age, instance,
      ...(clip !== undefined && { clip }), ...(right && { right }) };
  }
  function models(): NativeModel[] {
    const count = uint32();
    const result: NativeModel[] = [];
    for (let i = 0; i < count; i++) {
      const found = model();
      if (!found) throw new Error('Missing battle snapshot model');
      result.push(found);
    }
    return result;
  }
  const fixedFrame = uint32(), stageId = uint32(), curMonsterWave = uint32(), killEnemyCount = uint32();
  const flags = byte();
  const number = (mask: number) => flags & mask ? float64() : null;
  const curLevel = number(1), curExp = number(2), selfHp = number(4), selfMaxHp = number(8), speedIndex = number(16);
  const units: RuleState['units'] = [];
  const count = uint32();
  for (let i = 0; i < count; i++) {
    const uid = float64(), cardId = float64(), position = point(), camp = byte();
    const stateName = name(uint16());
    const flipped = byte() === 1;
    const nativeModel = model();
    units.push({ uid, cardId, ...position, camp, flipped,
      ...(stateName !== undefined && { stateName }), ...(nativeModel && { model: nativeModel }) });
  }
  const background = model();
  const bullets = models(), effects = models();
  if (at !== usedBytes) throw new Error('Trailing data in battle snapshot');
  return { fixedFrame, stageId, curMonsterWave, killEnemyCount, paused: Boolean(flags & 32), curLevel, curExp,
    selfHp, selfMaxHp, speedIndex, elapsedMs: 0, terminal: null, choice: null, units, bullets, effects,
    ...(background && { background }) };
}
