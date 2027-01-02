export const REMOTE_AGENT_POOL_WATERMARK_RATIO = 0.8;
export const REMOTE_AGENT_POOL_CHECK_MS = 60_000;
export const REMOTE_AGENT_POOL_CLOSE_RETRY_MS = 2_000;
export const REMOTE_AGENT_POOL_CLOSE_HOLD_MS = 3 * 60_000 + 30_000;

export interface PooledRemoteConnection {
  occupiesSlot(): boolean;
  isIdle(): boolean;
  lastActivityAt(): number;
  release(): Promise<boolean>;
}

const rejectedOpens = new WeakSet<Error>();

export function noteRemoteCapacityRejection(error: Error): void {
  if (/^\[REMOTE_AGENT_BUSY\] \[(?:DEVICE|TOTAL)_LIMIT\](?: |$)/.test(error.message)) {
    rejectedOpens.add(error);
  }
}

export function isRemoteCapacityRejection(error: unknown): boolean {
  return error instanceof Error && rejectedOpens.has(error);
}

export function isRemoteRunLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (!message.includes('REMOTE_AGENT_BUSY')) return false;
  return /\[(?:DEVICE|TOTAL)_LIMIT\]/.test(message) || message.includes('too many tasks are running from this computer');
}

export interface RemoteConnectionPoolOptions {
  idleMinutes?(): number;
  readCaps?(): Promise<{ maxRuns: number; idleReclaimMinutes?: number }>;
  now?: () => number;
  checkMs?: number;
  closeRetryMs?: number;
  closeHoldMs?: number;
  log?: { info(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
}

export class RemoteConnectionPool {
  private readonly members = new Set<PooledRemoteConnection>();
  private readonly held = new Map<PooledRemoteConnection, { end: () => void; retryClose: () => Promise<unknown> }>();
  private maxRuns: number | null = null;
  private idleReclaimMinutes = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly options: RemoteConnectionPoolOptions) {
    this.now = options.now ?? Date.now;
  }

  add(member: PooledRemoteConnection): () => void {
    this.members.add(member);
    if (!this.timer) {
      this.timer = setInterval(() => void this.trim(), this.options.checkMs ?? REMOTE_AGENT_POOL_CHECK_MS);
      (this.timer as { unref?: () => void }).unref?.();
    }
    return () => {
      this.members.delete(member);
      if (this.members.size === 0 && this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    };
  }

  noteMaxRuns(maxRuns: number): void {
    if (Number.isInteger(maxRuns) && maxRuns >= 1) this.maxRuns = maxRuns;
  }

  noteIdleReclaimMinutes(minutes: number | undefined): void {
    this.idleReclaimMinutes = Number.isInteger(minutes) && minutes! > 0 ? minutes! : 0;
  }

  get size(): number {
    return this.members.size;
  }

  occupied(except?: PooledRemoteConnection): number {
    let count = this.held.size;
    for (const member of this.members) if (member !== except && member.occupiesSlot()) count += 1;
    return count;
  }

  holdAfterFailedClose(member: PooledRemoteConnection, retryClose: () => Promise<unknown>): void {
    this.held.get(member)?.end();
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      clearTimeout(retry);
      clearTimeout(expire);
      if (this.held.get(member) === record) this.held.delete(member);
    };
    const record = { end, retryClose };
    const retry = setTimeout(() => {
      retryClose().then(end, (error) => {
        this.options.log?.warn('remote agent pool: closing a released connection failed again', { error: String(error) });
      });
    }, this.options.closeRetryMs ?? REMOTE_AGENT_POOL_CLOSE_RETRY_MS);
    const expire = setTimeout(end, this.options.closeHoldMs ?? REMOTE_AGENT_POOL_CLOSE_HOLD_MS);
    (retry as { unref?: () => void }).unref?.();
    (expire as { unref?: () => void }).unref?.();
    this.held.set(member, record);
  }

  private async closeHeld(member: PooledRemoteConnection): Promise<boolean> {
    const record = this.held.get(member);
    if (!record) return false;
    try {
      await record.retryClose();
    } catch (error) {
      this.options.log?.warn('remote agent pool: closing a released connection failed again', { error: String(error) });
      return false;
    }
    record.end();
    return true;
  }

  watermark(): number | null {
    if (this.maxRuns === null) return null;
    const watermark = Math.ceil(this.maxRuns * REMOTE_AGENT_POOL_WATERMARK_RATIO);
    return watermark < this.maxRuns ? watermark : null;
  }

  private isEligible(member: PooledRemoteConnection): boolean {
    const minutes = this.options.idleMinutes?.() ?? this.idleReclaimMinutes;
    if (!Number.isFinite(minutes) || minutes <= 0) return false;
    return member.occupiesSlot() && member.isIdle() && this.now() - member.lastActivityAt() >= minutes * 60_000;
  }

  eligible(except?: PooledRemoteConnection): PooledRemoteConnection[] {
    return [...this.members]
      .filter((member) => member !== except && this.isEligible(member))
      .sort((a, b) => a.lastActivityAt() - b.lastActivityAt());
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(task, task);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async refreshPolicy(): Promise<boolean> {
    if (!this.options.readCaps) return true;
    try {
      const caps = await this.options.readCaps();
      this.noteMaxRuns(caps.maxRuns);
      this.noteIdleReclaimMinutes(caps.idleReclaimMinutes);
      return true;
    } catch (error) {
      this.options.log?.warn('remote agent pool: current reclaim policy unavailable; skipping release', { error: String(error) });
      return false;
    }
  }

  private async releaseNext(except?: PooledRemoteConnection): Promise<boolean> {
    for (const member of this.eligible(except)) {
      if (!this.isEligible(member)) continue;
      try {
        if (await member.release()) return true;
      } catch (error) {
        this.options.log?.warn('remote agent pool: release failed', { error: String(error) });
      }
    }
    return false;
  }

  trim(): Promise<void> {
    return this.serial(async () => {
      for (;;) {
        const watermark = this.watermark();
        if (watermark === null || this.occupied() < watermark) return;
        if (!await this.refreshPolicy()) return;
        const currentWatermark = this.watermark();
        if (currentWatermark === null || this.occupied() < currentWatermark) return;
        if (!await this.releaseNext()) return;
        this.options.log?.info('remote agent pool: released an idle connection', { occupied: this.occupied(), maxRuns: this.maxRuns });
      }
    });
  }

  async beforeOpen(self: PooledRemoteConnection): Promise<void> {
    await this.serial(async () => {
      await this.closeHeld(self);
      if (this.maxRuns === null || this.occupied(self) < this.maxRuns) return;
      if (!await this.refreshPolicy() || this.maxRuns === null || this.occupied(self) < this.maxRuns) return;
      if (await this.releaseNext(self)) {
        this.options.log?.info('remote agent pool: made room before opening', { maxRuns: this.maxRuns });
      }
    });
    void this.trim();
  }

  releaseForRetry(self: PooledRemoteConnection): Promise<boolean> {
    return this.serial(async () => {
      const released = await this.closeHeld(self) || (await this.refreshPolicy() && await this.releaseNext(self));
      this.options.log?.info('remote agent pool: open rejected for capacity', { released, maxRuns: this.maxRuns });
      return released;
    });
  }
}
