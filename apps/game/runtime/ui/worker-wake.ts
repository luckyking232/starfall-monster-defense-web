/** A new Worker task for an already-due slice. Other message and control tasks can run between slices. */
export class MessageWake {
  private readonly channel = new MessageChannel();
  private callback: (() => void) | undefined;
  private ticket = 0;

  constructor() {
    this.channel.port1.onmessage = event => {
      if (event.data !== this.ticket) return;
      const callback = this.callback;
      this.callback = undefined;
      callback?.();
    };
  }

  get pending(): boolean { return this.callback !== undefined; }

  request(callback: () => void): void {
    if (this.callback) return;
    this.callback = callback;
    this.channel.port2.postMessage(++this.ticket);
  }

  cancel(): void {
    if (!this.callback) return;
    this.callback = undefined;
    ++this.ticket;
  }

  close(): void {
    this.cancel();
    this.channel.port1.close();
    this.channel.port2.close();
  }
}
