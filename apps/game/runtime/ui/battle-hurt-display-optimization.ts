import type { UiOp } from './protocol';
import { DAMAGE_KIND_CODES } from './damage-popup-packet';

const originalStackShift = String.raw`  for i, v in ipairs(bindObject.cachedDisplayHurtTips) do
    v.y = v.y - v.height / 2
  end`;

const batchedStackShift = String.raw`  local stackIds = {}
  for i, v in ipairs(bindObject.cachedDisplayHurtTips) do
    stackIds[i] = v.__id
  end
  __HostCall('battle.hurt.shiftStack', table.concat(stackIds, ','))`;

const originalPopup = '  local hurtObject, text\n  hurtObject, text = GetHurtNumRes(hurt_type)';
const semanticPopup = String.raw`  if __HostCall('battle.hurt.show', hurt_type, math.floor(math.abs(num)),
      math.floor(pt.x), math.floor(pt.y - 40), bindObject.uid) then return end
`;

// Apply to the verified original Lua source before it is required by the host.
export function adaptHurtNumberDisplay(source: string, semantic = false, compact = false): string {
  const normalized = source.replaceAll('\r\n', '\n');
  if (normalized.split(originalStackShift).length !== 2) return source;
  const stacked = normalized.replace(originalStackShift, batchedStackShift);
  if (!semantic || stacked.split(originalPopup).length !== 2) return stacked;
  if (compact) {
    const codes = Object.entries(DAMAGE_KIND_CODES).map(([name, code]) => `${name}=${code}`).join(',');
    const popup = `  local digits,x,y = math.floor(math.abs(num)),math.floor(pt.x),math.floor(pt.y - 40)
  local code = damageKindCodes[hurt_type]
  if code and __WebWriteDamagePopup and type(bindObject.uid)=='number' and
     __WebWriteDamagePopup(code,bindObject.uid,digits,x,y) then return end
  if __HostCall('battle.hurt.show',hurt_type,digits,x,y,bindObject.uid) then return end
`;
    return `local damageKindCodes={${codes}}\n` + stacked.replace(originalPopup, popup + originalPopup);
  }
  return stacked.replace(originalPopup, semanticPopup + originalPopup);
}

export function shiftHurtNumberStack(
  ids: string,
  getNode: (id: number) => { id: number; y: number; height: number },
  pushOp: (op: UiOp) => void,
): void {
  for (const id of ids.split(',')) {
    const node = getNode(Number(id));
    node.y -= node.height / 2;
    pushOp({ op: 'set', id: node.id, key: 'y', value: node.y });
  }
}

export function bufferedTransition(ops: readonly UiOp[], playId: number) {
  const latest = ops.at(-1);
  if (latest?.op === 'transition-play' && latest.playId === playId) return latest;
  return ops.find(op => op.op === 'transition-play' && op.playId === playId);
}
