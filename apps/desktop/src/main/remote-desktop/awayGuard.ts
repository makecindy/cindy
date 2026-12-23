import type { AwayGuardFailure } from '../../shared/awayGuard';

export function awayGuardFailure(error: unknown): AwayGuardFailure {
  return error instanceof Error && error.message === 'DESKTOP_ACCESSIBILITY_REQUIRED'
    ? 'permission' : 'unavailable';
}

export interface AwayGuardDeps {
  enabled(): boolean;
  screenLocked(): boolean;
  msSinceOwnerInput(): number | null;
  externalDisplaySleepPrevented?(): boolean | null | Promise<boolean | null>;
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
export const AWAY_GUARD_ASSERTION_CHECK_MS = 15_000;
export const AWAY_GUARD_PREVIEW_MS = 2 * 60_000;

const DISPLAY_SLEEP_ASSERTION_TYPES = new Set([
  'NoDisplaySleepAssertion',
  'PreventUserIdleDisplaySleep',
]);
const PMSET_ASSERTION_LINE =
  /^\s+pid\s+(\d+)\((.*?)\):\s+\[0x[0-9a-f]+\]\s+\d+:\d{2}:\d{2}\s+([A-Za-z0-9_]+)(?:\s|$)/i;
const PMSET_CREATED_FOR_PID = /^\s+Created for PID:\s*(\d+)\b/i;

export function parseExternalDisplaySleepAssertion(
  pmsetAssertions: string,
  ownPids: Iterable<number>,
): boolean | null {
  const excluded = new Set<number>();
  for (const pid of ownPids) {
    if (Number.isInteger(pid) && pid > 0) excluded.add(pid);
  }
  const lines = pmsetAssertions.split(/\r?\n/);
  let inOwningSection = false;
  let current: { pid: number; processName: string; type: string; createdForPid?: number } | null =
    null;

  const isExternalDisplayAssertion = (
    entry: { pid: number; processName: string; type: string; createdForPid?: number } | null,
  ): boolean => {
    if (!entry || !Number.isInteger(entry.pid) || entry.pid <= 0) return false;
    if (!DISPLAY_SLEEP_ASSERTION_TYPES.has(entry.type)) return false;
    if (excluded.has(entry.pid)) return false;
    if (entry.createdForPid !== undefined && excluded.has(entry.createdForPid)) return false;
    if (entry.processName === 'powerd' && entry.createdForPid === undefined) return false;
    return true;
  };

  for (const line of lines) {
    if (!inOwningSection) {
      if (/^Listed by owning process:\s*$/i.test(line)) inOwningSection = true;
      continue;
    }
    if (line.length > 0 && !/^\s/.test(line)) break;
    const match = PMSET_ASSERTION_LINE.exec(line);
    if (match) {
      if (isExternalDisplayAssertion(current)) return true;
      current = {
        pid: Number.parseInt(match[1], 10),
        processName: match[2].trim(),
        type: match[3],
      };
      continue;
    }
    if (current) {
      const createdFor = PMSET_CREATED_FOR_PID.exec(line);
      if (createdFor) current.createdForPid = Number.parseInt(createdFor[1], 10);
    }
  }
  if (!inOwningSection) return null;
  return isExternalDisplayAssertion(current);
}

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
  private assertionCheckedAt: number;
  private externalAssertionActive = false;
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

  constructor(private readonly deps: AwayGuardDeps) {
    const now = deps.now();
    this.ownerInputAt = now;
    this.assertionCheckedAt = now;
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
    if (!(await this.show())) return false;
    if (this.persistent) return true;
    this.previewUntil = this.deps.now() + AWAY_GUARD_PREVIEW_MS;
    this.deps.keepDisplayAwake(true);
    this.deps.log('preview shown');
    return true;
  }

  async activate(): Promise<void> {
    try {
      await this.coverRemoteExit();
      if (this.inputShielded) this.deps.log('manual cover shown');
    } catch (error) {
      this.deps.keepDisplayAwake(false);
      throw error;
    }
  }

  async coverRemoteExit(): Promise<void> {
    if (this.deps.screenLocked()) return;
    if (this.mask === 'ending') throw new Error('DESKTOP_LOCK_PENDING');
    this.persistent = 'awake';
    this.previewUntil = 0;
    try {
      if (this.mask !== 'shown') await this.show();
      if (!this.inputShielded && !this.deps.screenLocked())
        throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      if (this.inputShielded) this.deps.keepDisplayAwake(true);
    } catch (error) {
      this.persistent = null;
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
    this.showing = Promise.resolve().then(async () => {
      try {
        await this.deps.showMasks();
        return await this.finishShowing();
      } catch (error) {
        if (this.mask === 'showing') this.mask = 'none';
        throw error;
      } finally {
        this.showing = null;
      }
    });
    return this.showing;
  }

  screenLockedNow(): void {
    const now = this.deps.now();
    this.persistent = null;
    this.previewUntil = 0;
    this.externalAssertionActive = false;
    this.ownerInputAt = now;
    this.assertionCheckedAt = now;
    if (this.mask === 'shown' || this.mask === 'showing') {
      this.mask = 'none';
      this.deps.hideMasks();
      this.deps.log('masks released', { reason: 'locked' });
    }
    if (this.mask === 'none') this.deps.keepDisplayAwake(false);
  }

  masksEnded(): void {
    this.persistent = null;
    this.previewUntil = 0;
    this.externalAssertionActive = false;
    if (this.mask === 'none') return;
    this.mask = 'none';
    const now = this.deps.now();
    this.ownerInputAt = now;
    this.assertionCheckedAt = now;
    this.deps.log('masks ended');
  }

  async displaysChanged(): Promise<void> {
    if (this.mask === 'showing') this.displayAddedWhileShowing = true;
    if (this.mask !== 'shown') return;
    await this.coverAddedDisplays('display added');
  }

  private beginShowing(): void {
    this.mask = 'showing';
    this.displayAddedWhileShowing = false;
  }

  private async finishShowing(): Promise<boolean> {
    if (this.mask !== 'showing') return false;
    this.mask = 'shown';
    this.externalAssertionActive = false;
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
      this.assertionCheckedAt = now;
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
    const inRetryBackoff = now < this.retryAt;
    deps.keepDisplayAwake(!inRetryBackoff && (deps.needsDisplay?.() ?? true));
    const awayAfter = deps.awayAfterMs();
    const dueToCover = now - this.ownerInputAt >= awayAfter;
    if (deps.externalDisplaySleepPrevented) {
      const checkInterval = Math.min(AWAY_GUARD_ASSERTION_CHECK_MS, Math.max(1, awayAfter));
      const shouldProbe =
        (!inRetryBackoff && dueToCover) ||
        (now - this.ownerInputAt >= checkInterval && now - this.assertionCheckedAt >= checkInterval);
      if (shouldProbe) {
        this.assertionCheckedAt = now;
        const { prevented, failed } = await this.readExternalDisplaySleepPrevented();
        if (this.mask !== 'none') return;
        const postProbeNow = deps.now();
        this.assertionCheckedAt = postProbeNow;
        if (deps.screenLocked()) {
          this.ownerInputAt = postProbeNow;
          return this.standDown('locked');
        }
        if (!deps.enabled()) {
          this.lastFailure = undefined;
          return this.standDown('disabled');
        }
        this.applyAssertionProbe(postProbeNow, prevented, failed);
        const postProbeSince = deps.msSinceOwnerInput();
        if (postProbeSince === null) {
          deps.keepDisplayAwake(false);
          return;
        }
        if (Number.isFinite(postProbeSince)) {
          this.ownerInputAt = Math.max(this.ownerInputAt, postProbeNow - postProbeSince);
        }
        const postProbeInRetryBackoff = postProbeNow < this.retryAt;
        deps.keepDisplayAwake(!postProbeInRetryBackoff && (deps.needsDisplay?.() ?? true));
        if (prevented || postProbeInRetryBackoff) return;
      }
    }
    const coverNow = deps.now();
    if (coverNow < this.retryAt) {
      deps.keepDisplayAwake(false);
      return;
    }
    deps.keepDisplayAwake(deps.needsDisplay?.() ?? true);
    if (coverNow - this.ownerInputAt < deps.awayAfterMs()) return;
    try {
      if (await this.show()) deps.log('masks shown');
    } catch (error) {
      if ((this.mask as MaskState) === 'showing') this.mask = 'none';
      this.retryAt = deps.now() + AWAY_GUARD_RETRY_MS;
      deps.keepDisplayAwake(false);
      deps.log('masks unavailable', { error: error instanceof Error ? error.message : String(error) });
      const reason = awayGuardFailure(error);
      if (deps.enabled() && !deps.screenLocked() && reason !== this.lastFailure) {
        this.lastFailure = reason;
        deps.notifyFailure(reason);
      }
    }
  }

  private applyAssertionProbe(now: number, prevented: boolean, failed: boolean): void {
    if (prevented) {
      this.ownerInputAt = Math.max(this.ownerInputAt, now);
      if (!this.externalAssertionActive) {
        this.externalAssertionActive = true;
        this.deps.log('cover deferred by external display assertion');
      }
      return;
    }
    if (!failed && this.externalAssertionActive) {
      this.externalAssertionActive = false;
      this.ownerInputAt = Math.max(this.ownerInputAt, now);
      this.deps.log('external display assertion ended');
    }
  }

  private async readExternalDisplaySleepPrevented(): Promise<{ prevented: boolean; failed: boolean }> {
    try {
      const result = await this.deps.externalDisplaySleepPrevented?.();
      if (result === null || result === undefined) return { prevented: false, failed: true };
      return { prevented: result, failed: false };
    } catch {
      return { prevented: false, failed: true };
    }
  }

  private standDown(reason: string): void {
    this.externalAssertionActive = false;
    if (this.mask === 'shown' || this.mask === 'showing') {
      this.mask = 'none';
      this.deps.hideMasks();
      this.deps.log('masks released', { reason });
    }
    if (this.mask === 'none') this.deps.keepDisplayAwake(false);
  }

  private async end(lock: boolean, reason: string): Promise<void> {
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
      const endedAt = this.deps.now();
      this.ownerInputAt = endedAt;
      this.assertionCheckedAt = endedAt;
      this.externalAssertionActive = false;
      this.deps.keepDisplayAwake(false);
      this.deps.log('masks ended', { reason, locked: lock });
    }
  }
}
