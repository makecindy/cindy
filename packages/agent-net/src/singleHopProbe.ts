import { randomBytes } from 'node:crypto';
import { AUTO_CONFIRM_MS, ACTIVE_RTT_WINDOW_MS, decideAutoPreferRelay } from './pathRouter.js';

const PROBE = 1, ECHO = 2, RETURN = 3, REPORT = 4, STATUS = 5, IDLE = 6, BUSY = 7;
const TIMEOUT_MS = 1_000;
export const CONTROL_BYTES = 19;
export type ControlPath = 'original' | 'single-hop';
export type ControlStatus = { path: ControlPath; busy: boolean };
export type ControlSample = { outboundRttMs: number; returnRttMs: number };
type Pending = {
  id: Buffer;
  roundStartedAt: number;
  timer: ReturnType<typeof setTimeout>;
  outbound?: number;
  finish: (reply: ControlSample | boolean | null) => void;
};
type Request = 'probe' | 'status';

export class ControlExchange {
  private reverse?: { id: Buffer; start: number };
  private readonly pending = new Map<Request, Pending>();
  private tail = Buffer.alloc(0);
  private discardPartial = false;
  private nextStatus = 0;
  private nextProbe = 0;

  constructor(private readonly source: boolean, private readonly send: (packet: Buffer) => boolean,
    private readonly targetStatus: () => boolean | null) {}

  private write(kind: number, id: Buffer, rtt = 0): boolean {
    const packet = Buffer.alloc(CONTROL_BYTES);
    packet[0] = kind;
    id.copy(packet, 1);
    packet.writeUInt16BE(rtt, 17);
    return this.send(packet);
  }

  request(request: 'status'): Promise<boolean | null>;
  request(request: 'probe'): Promise<ControlSample | null>;
  request(request: Request): Promise<ControlSample | boolean | null> {
    if (!this.source || this.pending.has(request)) return Promise.resolve(null);
    return new Promise(resolve => {
      const id = randomBytes(16);
      const pending: Pending = {
        id, roundStartedAt: performance.now(),
        timer: setTimeout(() => pending.finish(null), TIMEOUT_MS),
        finish: result => {
          clearTimeout(pending.timer);
          this.pending.delete(request);
          resolve(result);
        },
      };
      this.pending.set(request, pending);
      if (!this.write(request === 'status' ? STATUS : PROBE, id)) pending.finish(null);
    });
  }

  receive(bytes: Uint8Array, admitted = true): void {
    const data = this.tail.length ? Buffer.concat([this.tail, bytes]) : Buffer.from(bytes);
    let at = 0;
    for (; at + CONTROL_BYTES <= data.length; at += CONTROL_BYTES) {
      if (admitted && !this.discardPartial) this.consume(data.subarray(at, at + CONTROL_BYTES));
      this.discardPartial = false;
    }
    this.tail = Buffer.from(data.subarray(at));
    if (!admitted && this.tail.length) this.discardPartial = true;
  }

  private consume(packet: Buffer): void {
    const kind = packet[0], id = packet.subarray(1, 17), now = performance.now();
    if (kind !== REPORT && packet.readUInt16BE(17) !== 0) return;
    if (!this.source) {
      const busy = this.targetStatus();
      if (busy === null) return;
      if (kind === STATUS && now >= this.nextStatus) {
        this.nextStatus = now + 50;
        this.write(busy ? BUSY : IDLE, id);
      }
      if (kind === PROBE && now >= this.nextProbe) {
        this.nextProbe = now + 500;
        this.reverse = { id, start: now };
        this.write(ECHO, id);
      }
      if (kind === RETURN && this.reverse?.id.equals(id)) {
        const elapsed = now - this.reverse.start;
        this.reverse = undefined;
        if (elapsed >= 0 && elapsed < TIMEOUT_MS) this.write(REPORT, id, Math.ceil(elapsed));
      }
      return;
    }
    const status = kind === BUSY || kind === IDLE;
    const p = this.pending.get(status ? 'status' : 'probe');
    if (!p || !p.id.equals(id) || now - p.roundStartedAt >= TIMEOUT_MS) return;
    if (status) p.finish(kind === BUSY);
    else if (kind === ECHO && p.outbound === undefined) {
      p.outbound = now - p.roundStartedAt;
      p.roundStartedAt = now;
      p.timer.refresh();
      if (!this.write(RETURN, id)) p.finish(null);
    } else if (kind === REPORT && p.outbound !== undefined && packet.readUInt16BE(17) <= TIMEOUT_MS) {
      p.finish({ outboundRttMs: p.outbound, returnRttMs: packet.readUInt16BE(17) });
    }
  }

  cancelPending(): void {
    for (const request of this.pending.values()) request.finish(null);
    this.reverse = undefined;
    this.discardPartial = this.tail.length > 0;
  }

  clear(): void {
    this.tail = Buffer.alloc(0);
    this.cancelPending();
  }
}

export class ControlSelection {
  private selected = false;
  private changeAt = -Infinity;
  private sampleAt = -Infinity;
  private streak?: { since: number; count: number };

  get preferred(): ControlPath {
    if (performance.now() - this.sampleAt > ACTIVE_RTT_WINDOW_MS) this.reset();
    return this.selected ? 'single-hop' : 'original';
  }

  reset(): void {
    if (this.selected) this.changeAt = performance.now();
    this.selected = false;
    this.streak = undefined;
  }

  record(original: ControlSample, candidate: ControlSample): void {
    const now = performance.now();
    if (now - this.sampleAt > ACTIVE_RTT_WINDOW_MS) this.reset();
    this.sampleAt = now;
    const bothFaster = candidate.outboundRttMs < original.outboundRttMs && candidate.returnRttMs < original.returnRttMs;
    const next = (this.selected || bothFaster) && decideAutoPreferRelay({
      currentPreferRelay: this.selected,
      directRttMs: Math.max(original.outboundRttMs, original.returnRttMs),
      relayRttMs: Math.max(candidate.outboundRttMs, candidate.returnRttMs),
      msSinceLastSwitch: now - this.changeAt,
    });
    if (next === this.selected) { this.streak = undefined; return; }
    this.streak ??= { since: now, count: 0 };
    if (++this.streak.count < 3 || now - this.streak.since < AUTO_CONFIRM_MS) return;
    this.changeAt = now;
    this.selected = next;
    this.streak = undefined;
  }
}
