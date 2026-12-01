export interface BattlePacketLoan {
  packet: ArrayBuffer;
  bytes: number;
  leaseId?: number;
}

/** Bounds retained memory without letting an unrecovered consumer stop the original battle. */
export class BattlePacketPool {
  private readonly free: ArrayBuffer[] = [];
  private readonly outstanding = new Map<number, number>();
  private nextLease = 0;

  constructor(private readonly slots: number) {}

  copy(source: Uint8Array): BattlePacketLoan {
    const bytes = source.byteLength;
    const capacity = Math.max(4096, 2 ** Math.ceil(Math.log2(bytes)));
    let packet: ArrayBuffer;
    const reuse = this.free.findIndex(buffer => buffer.byteLength === capacity);
    if (reuse >= 0) {
      packet = this.free.splice(reuse, 1)[0]!;
    } else {
      if (this.outstanding.size >= this.slots) return { packet: new Uint8Array(source).buffer, bytes };
      if (this.outstanding.size + this.free.length >= this.slots) this.free.shift();
      packet = new ArrayBuffer(capacity);
    }
    new Uint8Array(packet, 0, bytes).set(source);
    const leaseId = ++this.nextLease;
    this.outstanding.set(leaseId, capacity);
    return { packet, leaseId, bytes };
  }

  release(leaseId: number, packet: ArrayBuffer): boolean {
    if (!(packet instanceof ArrayBuffer) || this.outstanding.get(leaseId) !== packet.byteLength) return false;
    this.outstanding.delete(leaseId);
    this.free.push(packet);
    return true;
  }

  abandon(leaseId: number): void {
    this.outstanding.delete(leaseId);
  }
}
