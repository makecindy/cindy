export class CongestionSendBudget {
  private window = -1;
  private spent = 0;
  private turn = -1;
  private turnAt = -Infinity;
  private readonly byPeer = new Map<string, number>();
  private blockedAt: number | null = null;
  private readonly reservations: Array<{ peer: string; frames: number; at: number }> = [];
  private synchronousSpent = 0;
  private yieldTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly capacity = 8,
    private readonly intervalMs = 250,
    private readonly allowOverflow = true,
    private readonly maxAtomicHeadFrames?: () => number,
  ) {}

  get lastBlockedAt(): number | null { return this.blockedAt; }

  reset(): void {
    this.window = -1;
    this.spent = 0;
    this.turn = -1;
    this.turnAt = -Infinity;
    this.byPeer.clear();
    this.blockedAt = null;
    this.reservations.length = 0;
    if (this.yieldTimer !== null) clearTimeout(this.yieldTimer);
    this.yieldTimer = null;
    this.synchronousSpent = 0;
  }

  refund(peer: string, unsentFrames: number): void {
    this.spent = Math.max(0, this.spent - unsentFrames);
    const remaining = Math.max(0, (this.byPeer.get(peer) ?? 0) - unsentFrames);
    if (remaining > 0) this.byPeer.set(peer, remaining);
    else this.byPeer.delete(peer);
    if (!this.allowOverflow) {
      this.synchronousSpent = Math.max(0, this.synchronousSpent - unsentFrames);
      for (let i = this.reservations.length - 1; i >= 0 && unsentFrames > 0; i--) {
        const entry = this.reservations[i]!;
        if (entry.peer !== peer) continue;
        const refund = Math.min(unsentFrames, entry.frames);
        entry.frames -= refund;
        unsentFrames -= refund;
        if (entry.frames === 0) this.reservations.splice(i, 1);
      }
    }
  }

  noteWrite(peer: string, now: number): void {
    if (this.allowOverflow) return;
    for (let i = this.reservations.length - 1; i >= 0; i--) {
      const entry = this.reservations[i]!;
      if (entry.peer === peer) { entry.at = Math.max(entry.at, now); return; }
    }
  }

  take(peer: string, frames: number, peers: readonly string[], now: number): boolean {
    if (!this.canTake(peer, frames, peers, now)) return false;
    this.spent += frames;
    this.byPeer.set(peer, (this.byPeer.get(peer) ?? 0) + frames);
    if (!this.allowOverflow) {
      this.reservations.push({ peer, frames, at: now });
      this.synchronousSpent += frames;
      if (this.yieldTimer === null) this.yieldTimer = setTimeout(() => {
        this.yieldTimer = null;
        this.synchronousSpent = 0;
      }, 0);
    }
    return true;
  }

  canTake(peer: string, frames: number, peers: readonly string[], now: number): boolean {
    if (!this.allowOverflow && this.synchronousSpent + frames > this.capacity) return this.block(now);
    if (!this.allowOverflow) {
      while (this.reservations.length && now - this.reservations[0]!.at >= this.intervalMs) {
        const expired = this.reservations.shift()!;
        this.spent -= expired.frames;
        const remaining = (this.byPeer.get(expired.peer) ?? 0) - expired.frames;
        if (remaining > 0) this.byPeer.set(expired.peer, remaining);
        else this.byPeer.delete(expired.peer);
      }
    }
    const window = Math.floor(now / this.intervalMs);
    if (!this.allowOverflow && this.spent < this.capacity && now - this.turnAt >= this.intervalMs) {
      this.turn++;
      this.turnAt = now;
    }
    if (window !== this.window) {
      if (this.allowOverflow) {
        this.spent = this.window >= 0 && window > this.window
          ? Math.max(0, this.spent - this.capacity * (window - this.window)) : 0;
        this.byPeer.clear();
      }
      if (this.allowOverflow && this.spent < this.capacity) this.turn++;
      this.window = window;
    }
    const index = peers.indexOf(peer);
    const count = Math.max(1, peers.length);
    const fairCapacity = !this.allowOverflow && count > 1
      ? Math.max(1, this.capacity - Math.max(frames, this.maxAtomicHeadFrames?.() ?? 1) + 1)
      : this.capacity;
    const offset = (Math.max(0, index) - this.turn % count + count) % count;
    if (offset >= fairCapacity) return this.block(now);
    const share = Math.max(1, Math.floor(fairCapacity / Math.min(fairCapacity, count)));
    const used = this.byPeer.get(peer) ?? 0;
    if (frames > share) {
      if (offset !== 0 || used !== 0 || this.spent >= this.capacity) return this.block(now);
    } else if (this.spent + frames > this.capacity || used + frames > share) return this.block(now);
    if (!this.allowOverflow && this.spent + frames > this.capacity) return this.block(now);
    return true;
  }

  private block(now: number): false {
    this.blockedAt = now;
    return false;
  }
}
