import type { AwayGuardFailure } from '../../shared/awayGuard';

export function awayGuardFailure(error: unknown): AwayGuardFailure {
  if (error instanceof Error && error.message === 'DESKTOP_ACCESSIBILITY_REQUIRED')
    return 'permission';
  if (error instanceof Error && error.message === 'DESKTOP_LOCK_UNAVAILABLE')
    return 'lockerUnavailable';
  return 'unavailable';
}

export interface AwayGuardDeps {
  enabled(): boolean;
  screenLocked(): boolean;
  msSinceOwnerInput(): number | null;
  awayAfterMs(): number;
  needsDisplay?(): boolean;
  keepDisplayAwake(awake: boolean): void;
  showMasks(): Promise<void>;
  coverNewDisplays(): Promise<void>;
  lockAndHideMasks(): Promise<void>;
  hideMasks(): void;
  notifyFailure(reason: AwayGuardFailure): void;
  now(): number;
  log(event: string, detail?: Record<string, unknown>): void;
}

export const AWAY_GUARD_RETRY_MS = 60_000;
export const AWAY_GUARD_PREVIEW_MS = 2 * 60_000;

export function consoleSessionLocked(ioreg: string, uid: number | undefined): boolean | null {
  if (uid === undefined) return null;
  const user = new RegExp(`"kCGSSessionUserIDKey"=${uid}(?![0-9])`);
  const session = ioreg.match(/\{[^{}]*\}/g)?.find((entry) => user.test(entry));
  if (!session) return null;
  return session.includes('"CGSSessionScreenIsLocked"=Yes') || !session.includes('"kCGSSessionOnConsoleKey"=Yes');
}

export function parseWindowsDisplayOffMs(stdout: string, onBattery: boolean): number {
  const values = [...stdout.matchAll(/:\s*0x([0-9a-f]+)\s*$/gim)].map((match) =>
    Number.parseInt(match[1], 16),
  );
  if (values.length < 2) return 0;
  const seconds = values[values.length - (onBattery ? 1 : 2)];
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

type MaskState = 'none' | 'showing' | 'shown' | 'ending';

export class AwayGuardController {
  private mask: MaskState = 'none';
  private ownerInputAt: number;
  private retryAt = 0;
  private lastFailure?: AwayGuardFailure;
  get backgroundFailure(): AwayGuardFailure | undefined {
    return this.lastFailure;
  }
  private previewUntil = 0;
  private displayAddedWhileShowing = false;
  private ticking = false;
  private persistent: 'awake' | 'system' | null = null;
  private showing: Promise<boolean> | null = null;
  private coverGeneration = 0;

  constructor(private readonly deps: AwayGuardDeps) {
    this.ownerInputAt = deps.now();
  }

  get masked(): boolean {
    return this.mask !== 'none';
  }

  get inputShielded(): boolean {
    return this.mask === 'shown';
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.evaluate();
    } finally {
      this.ticking = false;
    }
  }

  async preview(): Promise<boolean> {
    if (this.deps.screenLocked()) return false;
    if (this.mask === 'showing' && this.showing) return this.showing;
    if (this.mask !== 'none') return this.inputShielded;
    const showing = this.show();
    const generation = this.coverGeneration;
    if (!(await showing) || this.coverGeneration !== generation) return false;
    if (this.persistent) return true;
    this.previewUntil = this.deps.now() + AWAY_GUARD_PREVIEW_MS;
    this.deps.keepDisplayAwake(true);
    this.deps.log('preview shown');
    return true;
  }

  async activate(): Promise<void> {
    if (await this.coverRemoteExitInternal(true)) this.deps.log('manual cover shown');
  }

  async coverRemoteExit(): Promise<void> {
    await this.coverRemoteExitInternal(false);
  }

  private async coverRemoteExitInternal(releaseAwakeOnFailure: boolean): Promise<boolean> {
    if (this.deps.screenLocked()) return false;
    if (this.mask === 'ending') {
      if (releaseAwakeOnFailure) this.deps.keepDisplayAwake(false);
      throw new Error('DESKTOP_LOCK_PENDING');
    }
    this.persistent = 'awake';
    this.previewUntil = 0;
    const showing = this.mask !== 'shown' ? this.show() : null;
    const generation = this.coverGeneration;
    try {
      const shown = showing ? await showing : true;
      if (this.coverGeneration !== generation || !shown || !this.inputShielded) {
        if (!this.deps.screenLocked()) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
        return false;
      }
      this.deps.keepDisplayAwake(true);
      return true;
    } catch (error) {
      if (this.coverGeneration === generation) {
        this.persistent = null;
        if (releaseAwakeOnFailure) this.deps.keepDisplayAwake(false);
      }
      throw error;
    }
  }

  async lockCover(reason: string): Promise<boolean> {
    if (this.mask === 'showing' && this.showing) await this.showing.catch(() => false);
    if (this.mask === 'ending') return true;
    if (this.mask !== 'shown') return false;
    await this.end(true, reason);
    return true;
  }

  private show(): Promise<boolean> {
    if (this.showing) return this.showing;
    this.beginShowing();
    const generation = this.coverGeneration;
    const showing: Promise<boolean> = Promise.resolve().then(async (): Promise<boolean> => {
      try {
        if (this.showing !== showing || this.mask !== 'showing' || this.coverGeneration !== generation) return false;
        await this.deps.showMasks();
        return this.showing === showing && this.coverGeneration === generation ? await this.finishShowing() : false;
      } catch (error) {
        if (this.showing !== showing || this.coverGeneration !== generation) return false;
        if (this.mask === 'showing') this.mask = 'none';
        throw error;
      } finally {
        if (this.showing === showing) this.showing = null;
      }
    });
    this.showing = showing;
    return showing;
  }

  screenLockedNow(): void {
    this.persistent = null;
    this.previewUntil = 0;
    this.ownerInputAt = this.deps.now();
    if (this.mask === 'shown' || this.mask === 'showing') {
      this.coverGeneration++;
      this.showing = null;
      this.mask = 'none';
      this.deps.hideMasks();
      this.deps.log('masks released', { reason: 'locked' });
    }
    this.deps.keepDisplayAwake(false);
  }

  masksEnded(): void {
    this.persistent = null;
    this.previewUntil = 0;
    if (this.mask === 'none') return;
    this.coverGeneration++;
    this.showing = null;
    this.mask = 'none';
    this.ownerInputAt = this.deps.now();
    this.deps.log('masks ended');
  }

  async displaysChanged(): Promise<void> {
    if (this.mask === 'showing') this.displayAddedWhileShowing = true;
    if (this.mask !== 'shown') return;
    await this.coverAddedDisplays('display added');
  }

  private beginShowing(): void {
    this.coverGeneration++;
    this.mask = 'showing';
    this.displayAddedWhileShowing = false;
  }

  private async finishShowing(): Promise<boolean> {
    if (this.mask !== 'showing') return false;
    this.mask = 'shown';
    if (this.displayAddedWhileShowing && !(await this.coverAddedDisplays('display added while covering')))
      return false;
    this.lastFailure = undefined;
    return true;
  }

  private async coverAddedDisplays(reason: string): Promise<boolean> {
    try {
      await this.deps.coverNewDisplays();
      this.deps.log('masks extended', { reason });
      return this.mask === 'shown';
    } catch (error) {
      this.deps.log('masks not extended', { reason, error: error instanceof Error ? error.message : String(error) });
      if (this.mask === 'shown') await this.end(true, reason);
      return false;
    }
  }

  private async evaluate(): Promise<void> {
    const { deps } = this;
    if (this.mask === 'showing') return;
    const now = deps.now();
    if (deps.screenLocked()) {
      this.ownerInputAt = now;
      this.previewUntil = 0;
      this.persistent = null;
      return this.standDown('locked');
    }
    if (this.persistent && this.mask === 'shown') return deps.keepDisplayAwake(this.persistent === 'awake' || deps.enabled());
    if (this.previewUntil) {
      if (this.mask === 'shown' && now < this.previewUntil) return deps.keepDisplayAwake(true);
      this.previewUntil = 0;
      if (this.mask === 'shown') return this.end(false, 'preview ended');
    }
    if (!deps.enabled()) {
      this.lastFailure = undefined;
      if (this.mask === 'shown') {
        this.persistent = 'system';
        deps.log('cover kept for the system lock', { reason: 'disabled' });
        return deps.keepDisplayAwake(false);
      }
      return this.standDown('disabled');
    }
    if (this.mask !== 'none') {
      deps.keepDisplayAwake(this.mask !== 'ending' && (deps.needsDisplay?.() ?? true));
      return;
    }
    const since = deps.msSinceOwnerInput();
    if (since === null) {
      deps.keepDisplayAwake(false);
      return;
    }
    if (Number.isFinite(since)) this.ownerInputAt = Math.max(this.ownerInputAt, now - since);
    if (now < this.retryAt) {
      deps.keepDisplayAwake(false);
      return;
    }
    deps.keepDisplayAwake(deps.needsDisplay?.() ?? true);
    if (now - this.ownerInputAt < deps.awayAfterMs()) return;
    const showing = this.show();
    const generation = this.coverGeneration;
    try {
      if ((await showing) && this.coverGeneration === generation) deps.log('masks shown');
    } catch (error) {
      if (this.coverGeneration !== generation) return;
      if ((this.mask as MaskState) === 'showing') this.mask = 'none';
      this.retryAt = now + AWAY_GUARD_RETRY_MS;
      deps.keepDisplayAwake(false);
      deps.log('masks unavailable', { error: error instanceof Error ? error.message : String(error) });
      const reason = awayGuardFailure(error);
      if (deps.enabled() && !deps.screenLocked() && reason !== this.lastFailure) {
        this.lastFailure = reason;
        deps.notifyFailure(reason);
      }
    }
  }

  private standDown(reason: string): void {
    if (this.mask === 'shown' || this.mask === 'showing') {
      this.coverGeneration++;
      this.showing = null;
      this.mask = 'none';
      this.deps.hideMasks();
      this.deps.log('masks released', { reason });
    }
    if (this.mask === 'none') this.deps.keepDisplayAwake(false);
  }

  private async end(lock: boolean, reason: string): Promise<void> {
    this.coverGeneration++;
    this.mask = 'ending';
    this.persistent = null;
    this.previewUntil = 0;
    try {
      if (lock) await this.deps.lockAndHideMasks();
      else this.deps.hideMasks();
    } catch (error) {
      this.deps.log('lock not confirmed', { reason, error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.mask = 'none';
      this.ownerInputAt = this.deps.now();
      this.deps.keepDisplayAwake(false);
      this.deps.log('masks ended', { reason, locked: lock });
    }
  }
}
