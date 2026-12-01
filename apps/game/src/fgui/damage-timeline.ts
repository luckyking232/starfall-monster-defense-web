import type { FguiTransition, FguiTransitionValue } from './package';

type Ease = (progress: number) => number;
interface Segment {
  at: number; end: number; duration: number; ease?: Ease;
  x: number; y: number; dx: number; dy: number;
}
interface DamageTimeline {
  child: string; duration: number;
  XY: Segment[]; Scale: Segment[]; Alpha: Segment[];
}

function explicit(value: FguiTransitionValue | undefined, pair: boolean): boolean {
  return !!value && !value.percent && value.b1 !== false && Number.isFinite(value.f1) &&
    (!pair || (value.b2 !== false && Number.isFinite(value.f2)));
}

/** The three original popup definitions have a single animated child and absolute, nonoverlapping tracks per property. */
export function compileDamageTimeline(definition: FguiTransition, getEase: (name: string) => Ease): DamageTimeline | undefined {
  const child = definition.items[0]?.targetName;
  if (!child) return;
  const result: DamageTimeline = { child, duration:0, XY:[], Scale:[], Alpha:[] };
  for (const track of definition.items) {
    const { type, time, tween } = track;
    if ((type !== 'XY' && type !== 'Scale' && type !== 'Alpha') || track.targetIndex !== 0 ||
        track.targetName !== child || track.label || !Number.isFinite(time) || time < 0) return;
    const previous = result[type].at(-1);
    if (previous ? time < previous.end || time === previous.at : time !== 0) return;
    if (tween && (tween.repeat !== 0 || tween.yoyo || tween.path || tween.endLabel ||
        !Number.isFinite(tween.duration) || tween.duration <= 0)) return;
    const a = tween?.startValue ?? track.value, b = tween?.endValue ?? a;
    if (!explicit(a,type !== 'Alpha') || !explicit(b,type !== 'Alpha')) return;
    const x = a!.f1!, y = a!.f2 ?? 0, duration = tween?.duration ?? 0, end = time + duration;
    result[type].push({ at:time, end, duration, ...(tween && { ease:getEase(tween.easeType) }),
      x, y, dx:b!.f1! - x, dy:(b!.f2 ?? 0) - y });
    result.duration = Math.max(result.duration, end);
  }
  if (result.XY.length && result.Scale.length && result.Alpha.length) return result;
}

function segmentAt(segments: readonly Segment[], time: number): Segment {
  let index = segments.length - 1;
  while (index > 0 && time < segments[index]!.at) index--;
  return segments[index]!;
}

function fraction(segment: Segment, time: number): number {
  if (!segment.ease) return 0;
  // The generic player takes its last sample at the original end cue, even when a tick crosses it.
  return segment.ease(Math.min(1, Math.max(0, (Math.min(time, segment.end) - segment.at) / segment.duration)));
}

export class DamageTimelinePlayback {
  readonly scaled = true;
  private time = 0;
  private stopped = false;
  constructor(private readonly definition: DamageTimeline,
    private readonly apply: (x:number, y:number, sx:number, sy:number, alpha:number) => void,
    private readonly complete: () => void) {}

  stop(): void { this.stopped = true; }

  advance(seconds: number): boolean {
    if (this.stopped) return true;
    this.time += seconds;
    const time = this.time, d = this.definition;
    const p = segmentAt(d.XY,time), s = segmentAt(d.Scale,time), a = segmentAt(d.Alpha,time);
    const pf = fraction(p,time), sf = fraction(s,time);
    this.apply(p.x + p.dx*pf, p.y + p.dy*pf, s.x + s.dx*sf, s.y + s.dy*sf, a.x + a.dx*fraction(a,time));
    if (time < d.duration) return false;
    this.stop();
    this.complete();
    return true;
  }
}
