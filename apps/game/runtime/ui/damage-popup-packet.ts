export const DAMAGE_POPUP_NAMES = ['NormalHitNumberTips', 'CritHitNumberTips', 'GreenHpNumberTips'] as const;
export const DAMAGE_KIND_CODES = { NOR_HURT: 0, CRI_HURT: 1, NOR_TREATMENT: 2 } as const;
export const DAMAGE_POPUP_WIDTH = 5; // kind, target UID, absolute digit value, x and y

interface LuaNumericGlobal {
  address: number;
  lua: {
    lua_pushcclosure(state: number, pointer: number, upvalues: number): void;
    lua_setglobal(state: number, name: string): void;
    lua_tonumberx(state: number, index: number, isNumber: number): number;
    lua_pushboolean(state: number, value: number): void;
    module: {
      addFunction(callback: (state: number) => number, signature: 'ii'): number;
      removeFunction(pointer: number): void;
    };
  };
}

/** The verified Lua producer supplies five numbers. Use the calling coroutine's stack. */
export function bindDamagePopupWriter(global: object,
  append: (kind: number, uid: number, digits: number, x: number, y: number) => boolean,
): (() => void) | undefined {
  const { address, lua } = global as LuaNumericGlobal;
  if (typeof lua?.module?.addFunction !== 'function') return;
  const pointer = lua.module.addFunction(state => {
    const kind = lua.lua_tonumberx(state, 1, 0);
    const uid = lua.lua_tonumberx(state, 2, 0);
    const digits = lua.lua_tonumberx(state, 3, 0);
    const x = lua.lua_tonumberx(state, 4, 0);
    const y = lua.lua_tonumberx(state, 5, 0);
    const accepted = Number.isFinite(digits) && Number.isFinite(x) && Number.isFinite(y) &&
      append(kind, uid, digits, x, y);
    lua.lua_pushboolean(state, accepted ? 1 : 0);
    return 1;
  }, 'ii');
  lua.lua_pushcclosure(address, pointer, 0);
  lua.lua_setglobal(address, '__WebWriteDamagePopup');
  return () => lua.module.removeFunction(pointer);
}
