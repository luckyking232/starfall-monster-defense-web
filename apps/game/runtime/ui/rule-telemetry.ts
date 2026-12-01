import { stressMonsterTarget } from '../../src/content/stress-stage';
import type { UiEvent } from './protocol';

export class RuleTelemetry {
  private epoch = 0;
  private step = 0;
  private scale = 1;
  private ready = false;
  private running = false;
  private stress = false;
  private closed = true;
  private target = 0;
  private completions: number[] = [];
  stateAt = 0;

  constructor(private readonly emit: (event: UiEvent) => void) {}

  get battleEpoch(): number { return this.epoch; }

  start(stress: boolean): void {
    this.flush();
    ++this.epoch;
    this.step = 0;
    this.ready = this.running = false;
    this.stress = stress;
    this.closed = false;
    this.target = 0;
    this.stateAt = performance.timeOrigin + performance.now();
    this.reference(this.stateAt, 0);
  }

  private reference(at: number, step: number): void {
    this.emit({ name: 'rule-reference', battleEpoch: this.epoch, at, step,
      ready: this.ready, timeScale: this.running && !this.closed ? this.scale : 0,
      target: this.target, closed: this.closed });
  }

  nativeScale(at: number, scale: number, step: number): void {
    this.scale = scale;
    if (this.running && !this.closed) this.reference(at, step);
  }

  nativeReady(running: boolean, step: number): void {
    if (this.closed) return;
    this.running = running;
    this.ready ||= running;
    this.reference(performance.timeOrigin + performance.now(), step);
  }

  completed(step: number): void {
    // UpdateProcess can end the battle without advancing the original frame.
    if (this.closed || step <= this.step) return;
    this.step = step;
    const at = this.stateAt = performance.timeOrigin + performance.now();
    this.completions.push(at);
    if (!this.stress) return;
    const target = stressMonsterTarget(step);
    if (target === this.target) return;
    this.target = target;
    this.reference(at, step);
  }

  flush(): void {
    if (this.completions.length === 0) return;
    this.emit({ name: 'rule-steps', battleEpoch: this.epoch,
      firstStep: this.step - this.completions.length + 1, completedAt: this.completions });
    this.completions = [];
  }

  close(): void {
    if (this.closed) return;
    this.flush();
    this.closed = true;
    this.reference(performance.timeOrigin + performance.now(), this.step);
  }
}
