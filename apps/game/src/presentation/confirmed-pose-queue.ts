interface Frame {
  fixedFrame: number;
  stageId: number;
}
interface Entry<T> {
  state: T;
  epoch: number;
  publishedAt: number;
  receivedAt: number;
}

const receiptBudgetMs = 1000 / 30;
const nextRefreshMs = 17;

/** Retain a second real source frame only while there is time to draw both. */
export class ConfirmedPoseQueue<T extends Frame> {
  private earlier: Entry<T> | undefined;
  private latest: Entry<T> | undefined;
  private drawnEpoch: number | undefined;
  private drawnStage: number | undefined;
  private drawnFrame = -1;

  receive(state: T, epoch: number, publishedAt: number, receivedAt: number): void {
    const previous = this.latest;
    const consecutive = previous && previous.epoch === epoch && previous.state.stageId === state.stageId &&
      previous.state.fixedFrame + 1 === state.fixedFrame && previous.publishedAt <= publishedAt;
    this.earlier = consecutive ? previous : undefined;
    this.latest = { state, epoch, publishedAt, receivedAt };
  }

  observeControl(receipt: { applied: boolean; battleEpoch: number }): void {
    if (receipt.applied && receipt.battleEpoch === this.latest?.epoch) this.clear();
  }

  markDrawn(state: T, epoch: number): void {
    if (this.drawnEpoch !== epoch || this.drawnStage !== state.stageId) {
      this.drawnEpoch = epoch;
      this.drawnStage = state.stageId;
      this.drawnFrame = state.fixedFrame;
    } else this.drawnFrame = Math.max(this.drawnFrame, state.fixedFrame);
  }

  /** The caller draws pending directly when the earlier frame cannot use this opportunity. */
  takeEarlier(pending: T | undefined, now: number): T | undefined {
    const earlier = this.earlier, latest = this.latest;
    this.earlier = undefined;
    if (earlier && latest && latest.state === pending &&
        (earlier.epoch !== this.drawnEpoch || earlier.state.stageId !== this.drawnStage || earlier.state.fixedFrame > this.drawnFrame) &&
        now - earlier.receivedAt <= receiptBudgetMs &&
        now - earlier.publishedAt <= 50 && now - latest.receivedAt + nextRefreshMs <= receiptBudgetMs) {
      return earlier.state;
    }
    this.latest = undefined;
    return undefined;
  }

  clear(): void {
    this.earlier = this.latest = undefined;
  }
}
