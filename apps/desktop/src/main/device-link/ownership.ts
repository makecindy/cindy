import type Database from 'better-sqlite3';
import {
  createSqliteExclusiveFileLock as createSharedSqliteExclusiveFileLock,
  isSqliteLockContention,
} from '@cindy/maker-core/runtime-owner-lock';
import { markStartupMilestone } from '../startupTimeline';

import { createBetterSqliteDatabase } from '../localDb/betterSqliteFactory';

import { createLogger } from '../logger';

const log = createLogger('device-link-ownership');

export const DEFAULT_LOCK_RETRY_MS = 500;

export { isSqliteLockContention };

export interface OwnershipLock {
  tryAcquire(): boolean;
  release(): void;
  isHeld(): boolean;
}

export interface OwnershipArbiterOptions {
  getLock: () => OwnershipLock | null;
  onAcquire: () => void;
  onDemote: () => void;
  onStandbyChanged?: (standby: boolean) => void;
  retryMs?: number;
}

export class DeviceLinkOwnershipArbiter {
  private readonly retryMs: number;
  private readonly opts: OwnershipArbiterOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private owner = false;
  private grant?: { lock: OwnershipLock; pending: Set<Promise<unknown>> };
  private retirement?: Promise<void>;
  private stopped = false;
  private standby = false;

  constructor(options: OwnershipArbiterOptions) {
    this.opts = options;
    this.retryMs = options.retryMs ?? DEFAULT_LOCK_RETRY_MS;
  }

  isOwner(): boolean {
    return this.owner;
  }

  isStandby(): boolean {
    return this.standby;
  }

  start(): void {
    if (this.timer || this.retirement) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      this.tick();
    }, this.retryMs);
    this.timer.unref?.();
    this.tick();
  }

  captureForRetirement() {
    const grant = this.grant;
    if (!grant || !this.owner || this.stopped || !grant.lock.isHeld()) throw new Error('Device Link writer unavailable');
    let retiring = false;
    let released = false;
    const held = () => this.grant === grant && (!this.retirement || retiring) && grant.lock.isHeld();
    const assertHeld = () => {
      if (!held() || this.safeGetLock() !== grant.lock) throw new Error('Device Link writer replaced');
    };
    return {
      pending: grant.pending, holdsWriter: held,
      retire: (drain: (check: () => void) => Promise<() => void>) => {
        assertHeld();
        if (this.retirement || !this.owner || this.stopped) throw new Error('Device Link already retiring');
        retiring = true;
        this.stopped = true;
        this.owner = false;
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        this.retirement = Promise.resolve().then(async () => {
          const confirm = await drain(assertHeld);
          confirm();
          assertHeld();
          grant.lock.release();
          if (grant.lock.isHeld()) throw new Error('Device Link writer not released');
          released = true;
          this.grant = undefined;
        });
        return this.retirement;
      },
      assertReleased: () => {
        if (!released || this.grant || grant.lock.isHeld()) throw new Error('Device Link retirement incomplete');
      },
    };
  }

  stop(): Promise<void> {
    if (this.retirement) return this.retirement;
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.setStandby(false);
    const lock = this.safeGetLock();
    lock?.release();
    if (this.owner) this.demote('stopped');
    return Promise.resolve();
  }

  tick(): void {
    if (this.stopped) return;
    const lock = this.safeGetLock();
    if (!lock) {
      if (this.owner) this.demote('lock-unavailable');
      return;
    }
    if (this.owner) {
      if (!lock.isHeld()) this.demote('lock-lost');
      return;
    }
    let acquired = false;
    try {
      acquired = lock.tryAcquire();
    } catch (err) {
      log.warn('ownership lock acquire failed (will retry)', err);
      return;
    }
    if (acquired) {
      this.grant = { lock, pending: new Set() };
      this.promote();
      return;
    }
    this.setStandby(true);
  }

  private safeGetLock(): OwnershipLock | null {
    try {
      return this.opts.getLock();
    } catch {
      return null;
    }
  }

  private promote(): void {
    this.owner = true;
    this.setStandby(false);
    log.info('became device-link owner (file-lock)');
    markStartupMilestone('device-link-owner');
    try {
      this.opts.onAcquire();
    } catch (err) {
      log.error('onAcquire callback failed', err);
    }
  }

  private demote(reason: string): void {
    this.grant = undefined;
    this.owner = false;
    this.setStandby(reason !== 'stopped' && reason !== 'lock-unavailable');
    log.info(`no longer device-link owner (${reason})`);
    try {
      this.opts.onDemote();
    } catch (err) {
      log.error('onDemote callback failed', err);
    }
  }

  private setStandby(next: boolean): void {
    if (this.standby === next) return;
    this.standby = next;
    try {
      this.opts.onStandbyChanged?.(next);
    } catch (err) {
      log.error('onStandbyChanged callback failed', err);
    }
  }
}

export function createSqliteExclusiveFileLock(
  lockPath: string,
  openDatabase?: (lockPath: string) => Database.Database,
): OwnershipLock {
  const open =
    openDatabase ??
    ((file) =>
      createBetterSqliteDatabase(file, {
        timeout: 0,
      }));
  return createSharedSqliteExclusiveFileLock(lockPath, open);
}
