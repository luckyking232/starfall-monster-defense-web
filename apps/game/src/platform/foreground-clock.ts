import { RULES_FPS } from '../engine/protocol';

// At 1x a display batch admits at most two original rule steps (four at 2x).
const MAX_BATCH_MS = 2 * 1000 / RULES_FPS;
export type BattlePublishSteps = 2 | 4;
export type BattlePublishMode = 'full' | 'pose' | 'step-pose';

interface Span {
  from: number;
  to: number;
  timeScale: number;
}

interface ForegroundBatch {
  milliseconds: number;
  timeScale?: number;
}

// Feed the original 30 Hz simulation small wall-time batches without throwing
// away active foreground time when the browser misses a refresh.
export class ForegroundClock {
  private last: number | null = null;
  private readonly owed: Span[] = [];
  private timeScale = 1;

  get hasBacklog(): boolean { return this.owed.length > 0; }

  reset(now: number): void {
    this.last = now;
    this.owed.length = 0;
  }

  suspend(now: number, simulating = true): void {
    if (this.last !== null && simulating) this.add(this.last, now);
    this.last = null;
  }

  resume(now: number): void {
    this.last = now;
  }

  setTimeScale(now: number, timeScale: number, simulating = true): void {
    if (timeScale <= 0 || timeScale === this.timeScale) return;
    if (this.last !== null && now >= this.last) {
      if (simulating) this.add(this.last, now);
      this.last = now;
    } else {
      // The Worker can report its effective timestamp after a main-thread refresh.
      // Correct the unpaid part of any span that crossed the reported boundary.
      const crossing = this.owed.findIndex(span => span.to > now);
      if (crossing !== -1) {
        const span = this.owed[crossing]!;
        if (span.from < now) {
          this.owed.splice(crossing + 1, 0, { from: now, to: span.to, timeScale });
          span.to = now;
        }
        for (let index = crossing; index < this.owed.length; index++) {
          const span = this.owed[index]!;
          if (span.from >= now) span.timeScale = timeScale;
        }
      }
    }
    this.timeScale = timeScale;
  }

  private add(from: number, to: number): void {
    if (from >= to) return;
    const last = this.owed.at(-1);
    if (last?.to === from && last.timeScale === this.timeScale) last.to = to;
    else this.owed.push({ from, to, timeScale: this.timeScale });
  }

  take(now: number, simulating = true, ruleStepLimit?: BattlePublishSteps): ForegroundBatch {
    const previous = this.last;
    const elapsedSinceCall = this.last === null ? 0 : Math.max(0, now - this.last);
    this.last = Math.max(this.last ?? now, now);
    // Native pause/choice windows still run UI timers. Their elapsed time must
    // neither consume the outstanding combat time nor accumulate new combat debt.
    if (!simulating) return { milliseconds: Math.min(elapsedSinceCall, 250) };
    if (previous !== null) this.add(previous, this.last);
    const next = this.owed[0];
    if (!next) return { milliseconds: 0 };
    const maximum = ruleStepLimit === undefined ? MAX_BATCH_MS : ruleStepLimit * 1000 / (RULES_FPS * next.timeScale);
    const milliseconds = Math.min(next.to - next.from, maximum);
    next.from += milliseconds;
    if (next.from >= next.to) this.owed.shift();
    return next.timeScale === this.timeScale ? { milliseconds } : { milliseconds, timeScale: next.timeScale };
  }
}

export class WorkerBattleClock {
  private readonly foreground = new ForegroundClock();
  private prepared = false;
  private nativeReady = false;
  private nativeScale = 1;
  private hidden = false;
  private settings = false;
  private windowPending = false;
  private uiAt: number | null = null;

  constructor(readonly publishSteps: BattlePublishSteps = 4, readonly publishMode: BattlePublishMode = 'full') {}

  get canTick(): boolean {
    return this.prepared && !this.hidden && !this.settings && !this.windowPending;
  }

  get effectiveScale(): number {
    return this.canTick && this.nativeReady ? this.nativeScale : 0;
  }

  get hasCombatBacklog(): boolean { return this.effectiveScale > 0 && this.foreground.hasBacklog; }

  start(now: number): void {
    this.prepared = this.nativeReady = this.windowPending = false;
    this.foreground.reset(now);
    this.foreground.suspend(now, false);
    this.uiAt = null;
  }

  private apply(now: number, change: () => void): void {
    const before = this.effectiveScale;
    const wasTicking = this.canTick;
    change();
    const after = this.effectiveScale;
    if (before > 0 && after === 0) this.foreground.suspend(now);
    if (after > 0 && before !== after) {
      this.foreground.setTimeScale(now, after);
      if (before === 0) this.foreground.resume(now);
    }
    if (wasTicking !== this.canTick) this.uiAt = this.canTick ? now : null;
    else if ((before === 0) !== (after === 0)) this.uiAt = this.canTick ? now : null;
  }

  setPresentationReady(now: number): void {
    this.apply(now, () => { this.prepared = true; });
  }

  setNativeReady(now: number, ready: boolean): void {
    this.apply(now, () => { this.nativeReady = ready; });
  }

  setNativeScale(now: number, scale: number): void {
    this.apply(now, () => { this.nativeScale = scale; });
  }

  setEnvironment(now: number, hidden: boolean, settings: boolean): void {
    this.apply(now, () => { this.hidden = hidden; this.settings = settings; });
  }

  setWindowPending(now: number, pending: boolean): void {
    this.apply(now, () => { this.windowPending = pending; });
  }

  take(now: number): ForegroundBatch & { uiMilliseconds: number; uiScale: number } {
    const uiMilliseconds = this.uiAt === null ? 0 : Math.min(250, Math.max(0, now - this.uiAt));
    if (this.canTick) this.uiAt = now;
    const combat = this.effectiveScale > 0 ?
      this.foreground.take(now, true, this.publishSteps === 2 && this.publishMode === 'full' ? 2 : undefined) : { milliseconds: 0 };
    return { ...combat, uiMilliseconds, uiScale: this.nativeScale };
  }
}
