import WebSocket from 'ws';

export const MAX_DATAGRAM_QUEUE_DELAY_MS = 1_000;
const REPORT_INTERVAL_MS = 30_000;

export interface DatagramQueueReport {
  stateChanged?(stalled: boolean, waitedMs: number, bufferedBytes: number): void;
  stalled?(waitedMs: number, bufferedBytes: number): void;
  moving?(dropped: number, droppedBytes: number, bufferedBytes: number): void;
}

export class DatagramSendQueue {
  private times: number[] = [];
  private head = 0;
  private dropped = 0;
  private droppedBytes = 0;
  private stalled = false;
  private reported = false;
  private reportedAt = -Infinity;
  constructor(
    private readonly ws: WebSocket,
    private readonly report: DatagramQueueReport = {},
    private readonly maxDelayMs = MAX_DATAGRAM_QUEUE_DELAY_MS,
  ) {}
  sendControl(text: string): void { this.write(text, false); }
  sendDatagram(data: Uint8Array): boolean {
    const now = performance.now(), waitedMs = this.oldestWaitMs(now);
    if (waitedMs > this.maxDelayMs) {
      this.dropped++; this.droppedBytes += data.byteLength;
      if (!this.stalled) {
        this.stalled = true;
        this.report.stateChanged?.(true, waitedMs, this.ws.bufferedAmount);
        if (now - this.reportedAt >= REPORT_INTERVAL_MS) {
          this.reported = true; this.reportedAt = now;
          this.report.stalled?.(waitedMs, this.ws.bufferedAmount);
        }
      }
      return false;
    }
    this.write(data, true);
    return true;
  }
  private oldestWaitMs(now: number): number { return this.head < this.times.length ? now - this.times[this.head] : 0; }
  private write(data: string | Uint8Array, binary: boolean): void {
    this.times.push(performance.now());
    this.ws.send(data, { binary }, this.flushed);
  }
  private readonly flushed = (): void => {
    if (this.head < this.times.length) this.head++;
    if (this.head >= 1024 && this.head * 2 >= this.times.length) { this.times = this.times.slice(this.head); this.head = 0; }
    if (!this.stalled || this.oldestWaitMs(performance.now()) > this.maxDelayMs) return;
    this.report.stateChanged?.(false, 0, this.ws.bufferedAmount);
    if (this.reported && this.ws.readyState === WebSocket.OPEN) this.report.moving?.(this.dropped, this.droppedBytes, this.ws.bufferedAmount);
    this.stalled = false; this.reported = false; this.dropped = 0; this.droppedBytes = 0;
  };
}
