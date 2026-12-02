const defaults = {
  world: 'webgl', worldApi: 'webgl2', worldBatch: '1',
  battleClock: 'worker', clockWake: 'message',
  worldPacket: 'compact', worldPacketPool: '1', publishSteps: '4', publishMode: 'step-pose',
  sourcePosePackets: '1', sourceFullPackets: '1', trailHistory: 'delta',
  damageBatch: '1', damageCommands: '1', damageFlatten: '1', damageTimeline: 'sampled',
  linearCatapult: '1', buffDispatch: 'indexed', unitMaintenance: 'lean', summonStorage: 'weak',
  annisiCenterSnapshot: '1', audioImpactRepeats: '1', particleAgeCache: '1',
  rangeGeometry: 'scalar', emptyTargetClear: '1', buffLedger: 'linked',
  worldLink: 'direct', renderOwner: 'worker', effectInverse: 'linked', buffTargetUidSnapshot: '1',
};

export function resolvePlayerBattleOptions(search: string): URLSearchParams {
  const options = new URLSearchParams(search);
  if (options.get('battleProfile') !== 'custom') {
    for (const [name, value] of Object.entries(defaults)) {
      if (!options.has(name)) options.set(name, value);
    }
  }
  return options;
}

let playerOptions: URLSearchParams | undefined;

export function initializePlayerBattleOptions(): void {
  playerOptions = resolvePlayerBattleOptions(location.search);
}

// Standalone replay tools construct the same components without starting the player.
export function battleOptions(): URLSearchParams {
  return playerOptions ?? new URLSearchParams(typeof window === 'undefined' ? globalThis.location?.search : window.location.search);
}
