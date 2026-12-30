import type { DiscoveryOptions } from './socketPorts.js';

const WINDOW_MS = 8_000;
const INITIAL_DELAY_MS = 15_000;
const MAX_DELAY_MS = 300_000;
const PORT_WAIT_MS = 1_000;

type Timer = ReturnType<typeof setTimeout>;
function later(callback: () => void, delay: number): Timer {
  const timer = setTimeout(callback, delay);
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

export class DiscoverySchedule {
  private previous: ReturnType<DiscoveryOptions['peers']> = new Map();
  private readonly answered = new Map<string, number>();
  private nextAnswerAt = 0;
  private retry?: Timer;
  private rebind?: Timer;
  private expiry?: Timer;
  private delay = INITIAL_DELAY_MS;
  constructor(
    private readonly peers: DiscoveryOptions['peers'],
    private readonly publish: () => void | boolean | Promise<boolean>,
    private readonly withdraw: () => void,
    private readonly stopListening: () => void,
  ) {}

  get advertising(): boolean { return this.expiry !== undefined; }
  get waitingForPort(): boolean { return this.rebind !== undefined; }

  networkChanged(): void {
    this.cancelRetry();
    this.end();
    if (!this.waitingForPort) this.rebind = later(() => this.sync(true), PORT_WAIT_MS);
  }

  sync(refresh = false): void {
    const peers = this.peers();
    if (!peers.size) {
      this.pause();
      return;
    }
    if (this.waitingForPort) {
      if (!refresh) return;
      clearTimeout(this.rebind);
      this.rebind = undefined;
    }
    let pending = false, changed = false;
    for (const [id, state] of peers) {
      if (state === 'direct') continue;
      pending = true;
      const previous = this.previous.get(id);
      if (!previous || previous === 'direct' || previous === 'offline' && state === 'online') changed = true;
    }
    this.previous = peers;
    for (const id of this.answered.keys()) if (!peers.has(id) || peers.get(id) === 'direct') this.answered.delete(id);
    if (!pending && !refresh) {
      this.cancelRetry();
      this.end();
      return;
    }
    if (refresh || changed) this.cancelRetry();
    if (this.retry !== undefined) return;
    if (pending) {
      this.retry = later(() => {
        this.retry = undefined;
        this.sync();
      }, Math.round(this.delay * (0.8 + Math.random() * 0.2)));
      this.delay = Math.min(MAX_DELAY_MS, this.delay * 2);
    }
    if (refresh || !this.advertising) this.open();
  }

  answer(id: string, repeatDatagram?: () => boolean): void {
    if (this.waitingForPort || (this.advertising && !repeatDatagram)) return;
    const now = performance.now();
    if (now < this.nextAnswerAt || now < (this.answered.get(id) ?? 0)) return;
    const state = this.peers().get(id);
    if (!state || state === 'direct') return;
    const result = this.advertising ? repeatDatagram?.() : this.open();
    const window = this.expiry;
    const remember = () => {
      if (window === undefined || this.expiry !== window) return;
      this.nextAnswerAt = now + WINDOW_MS;
      this.answered.set(id, now + MAX_DELAY_MS);
    };
    if (result instanceof Promise) void result.then(sent => { if (sent) remember(); });
    else if (result !== false) remember();
  }

  private open() {
    clearTimeout(this.expiry);
    this.expiry = later(() => this.end(), WINDOW_MS);
    return this.publish();
  }

  private end(): void {
    if (!this.advertising) return;
    clearTimeout(this.expiry);
    this.expiry = undefined;
    this.withdraw();
  }

  private cancelRetry(): void {
    clearTimeout(this.retry);
    this.retry = undefined;
    this.delay = INITIAL_DELAY_MS;
  }

  pause(): void {
    this.cancelRetry();
    clearTimeout(this.rebind);
    this.rebind = undefined;
    this.previous = new Map();
    this.answered.clear();
    this.nextAnswerAt = 0;
    this.end();
    this.stopListening();
  }
}
