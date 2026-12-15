export class RichContentRuntime {
  private pending = new Set<() => void>();
  private paused = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private quietUntil = 0;
  private entries = new Map<string, string>();
  private bytes = 0;
  private activeSlots = new Map<string, Set<string>>();
  private waitingSlots = new Map<string, Map<string, { limit: number; grant: () => void }>>();

  constructor(private readonly maxBytes = 8 * 1024 * 1024) {}

  private stopTimer() {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  setPaused(paused: boolean) {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) this.stopTimer();
    else this.schedule();
  }

  onScroll = () => {
    this.quietUntil = Date.now() + 180;
    this.stopTimer();
    this.schedule();
  };

  request(run: () => void): () => void {
    this.pending.add(run);
    this.schedule();
    return () => { this.pending.delete(run); };
  }

  requestSlot(pool: string, token: string, limit: number, onGrant: () => void): () => void {
    let active = this.activeSlots.get(pool);
    if (!active) {
      active = new Set();
      this.activeSlots.set(pool, active);
    }
    let cancelRequest: (() => void) | null = null;
    const scheduleGrant = () => {
      cancelRequest = this.request(() => {
        cancelRequest = null;
        onGrant();
      });
    };
    if (active.has(token) || active.size < limit) {
      active.add(token);
      scheduleGrant();
    } else {
      let waiters = this.waitingSlots.get(pool);
      if (!waiters) {
        waiters = new Map();
        this.waitingSlots.set(pool, waiters);
      }
      waiters.set(token, { limit, grant: scheduleGrant });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      cancelRequest?.();
      cancelRequest = null;
      const waiters = this.waitingSlots.get(pool);
      if (waiters?.delete(token) && waiters.size === 0) this.waitingSlots.delete(pool);
      const currentActive = this.activeSlots.get(pool);
      if (!currentActive?.delete(token)) return;
      this.promoteWaiters(pool, currentActive);
      if (currentActive.size === 0) this.activeSlots.delete(pool);
    };
  }

  private promoteWaiters(pool: string, active: Set<string>) {
    const waiters = this.waitingSlots.get(pool);
    if (!waiters || waiters.size === 0) return;
    for (const [token, waiter] of waiters) {
      if (active.size >= waiter.limit) continue;
      waiters.delete(token);
      active.add(token);
      waiter.grant();
    }
    if (waiters.size === 0) this.waitingSlots.delete(pool);
  }

  private schedule() {
    if (this.paused || this.timer !== undefined || !this.pending.size) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const run = this.pending.values().next().value;
      if (run) { this.pending.delete(run); run(); }
      this.quietUntil = Date.now() + 100;
      this.schedule();
    }, Math.max(40, this.quietUntil - Date.now()));
  }

  clearPending() {
    this.stopTimer();
    this.pending.clear();
    this.quietUntil = 0;
  }

  get(key: string): string | undefined {
    const value = this.entries.get(key);
    if (value !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, value);
    }
    return value;
  }

  set(key: string, value: string): boolean {
    const size = 2 * (key.length + value.length);
    if (size > Math.min(this.maxBytes, 2 * 1024 * 1024)) return false;
    this.delete(key);
    while (this.entries.size >= 100 || this.bytes + size > this.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
    this.entries.set(key, value);
    this.bytes += size;
    return true;
  }

  delete(key: string) {
    const previous = this.entries.get(key);
    if (previous !== undefined) this.bytes -= 2 * (key.length + previous.length);
    this.entries.delete(key);
  }

  clear() {
    this.clearPending();
    this.activeSlots.clear();
    this.waitingSlots.clear();
    this.entries.clear();
    this.bytes = 0;
  }
}
