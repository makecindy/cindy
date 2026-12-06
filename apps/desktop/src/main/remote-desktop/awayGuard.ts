/**
 * Away guard (Settings → App behavior → Keep working while away, macOS, default off).
 *
 * While it is on, this Mac never idle-sleeps its display into the lock screen, so an
 * Agent can start or keep working at any time, including tasks sent from a phone
 * later. Once the owner has been away for the chosen time (the system's own
 * display-sleep time by default), every display gets a black cover and Agents keep
 * working behind it. Physical input at this Mac turns into the real system lock (the
 * native helper does this itself), so the owner unlocks with Touch ID or password.
 * That deliberate touch is the only thing that locks: turning the setting off hands the
 * display back to the system's own sleep and lock while the cover stays, a new display
 * is covered too, and a failed mask or helper is restarted first; only a cover that
 * cannot be kept whole ends in the real lock. Remote desktop sessions do not end the
 * cover: the remote viewer captures through it, and a session alone does not prove
 * anyone protects this screen. Nothing here ever unlocks the screen.
 *
 * Fail-safe direction: whenever the guard cannot prove masks are up (missing
 * permission, mask failure, unknown input state), it releases the display
 * assertion so macOS sleeps and locks exactly as it would without Cindy.
 */

import type { AwayGuardFailure } from '../../shared/awayGuard';

export function awayGuardFailure(error: unknown): AwayGuardFailure {
  return error instanceof Error && error.message === 'DESKTOP_ACCESSIBILITY_REQUIRED'
    ? 'permission' : 'unavailable';
}

export interface AwayGuardDeps {
  enabled(): boolean;
  screenLocked(): boolean;
  /**
   * Milliseconds since the owner's last keyboard/pointer input. Infinity when the
   * newest input was the Agent's own; null when the system cannot tell.
   */
  msSinceOwnerInput(): number | null;
  /**
   * Optional: whether another app (excluding Cindy itself) holds a display-sleep
   * prevention assertion (e.g. video playback, presentation, meeting), or null when
   * the assertion list cannot be read. While true, the automatic away cover defers
   * and refreshes the absence baseline; a confirmed false after an active assertion
   * restarts the away countdown; null or errors fail safe without delaying cover.
   * Manual preview and remote-exit covers are unaffected.
   */
  externalDisplaySleepPrevented?(): boolean | null | Promise<boolean | null>;
  /** Owner absence after which the cover goes up. */
  awayAfterMs(): number;
  keepDisplayAwake(awake: boolean): void;
  /** Rejects when masks or the native input guard cannot start. */
  showMasks(): Promise<void>;
  /** Covers displays added since the masks went up; rejects when they cannot all be covered. */
  coverNewDisplays(): Promise<void>;
  /**
   * Locks the screen, then removes the masks. Rejects when the lock is not confirmed;
   * the masks then stay up until the system locks by itself.
   */
  lockAndHideMasks(): Promise<void>;
  /** Removes the masks without locking (already locked, or a preview ran out). */
  hideMasks(): void;
  notifyFailure(reason: AwayGuardFailure): void;
  now(): number;
  log(event: string, detail?: Record<string, unknown>): void;
}

/** After masks fail to start, fall back to the system lock instead of retrying every tick. */
export const AWAY_GUARD_RETRY_MS = 60_000;
/**
 * Minimum idle interval between periodic external display-sleep assertion probes.
 * Keeping the absence baseline fresh while a video/meeting plays ensures stopping
 * playback starts a fresh away countdown instead of covering on the very next tick,
 * without spawning a subprocess while the user is actively typing or moving the pointer.
 */
export const AWAY_GUARD_ASSERTION_CHECK_MS = 15_000;
/**
 * Settings → "Try it": cover now; if nobody touches the Mac, simply uncover when this
 * runs out. The owner was at this unlocked Mac a moment ago, so ending without a lock
 * leaves it exactly as it was.
 */
export const AWAY_GUARD_PREVIEW_MS = 2 * 60_000;

const DISPLAY_SLEEP_ASSERTION_TYPES = new Set([
  'NoDisplaySleepAssertion',
  'PreventUserIdleDisplaySleep',
]);
const PMSET_ASSERTION_LINE =
  /^\s+pid\s+(\d+)\((.*?)\):\s+\[0x[0-9a-f]+\]\s+\d+:\d{2}:\d{2}\s+([A-Za-z0-9_]+)(?:\s|$)/i;
const PMSET_CREATED_FOR_PID = /^\s+Created for PID:\s*(\d+)\b/i;

/**
 * Whether `pmset -g assertions` lists an active display-sleep prevention assertion
 * (`NoDisplaySleepAssertion` or `PreventUserIdleDisplaySleep`) held by a process
 * outside `ownPids`. System-internal assertions (`InternalPreventDisplaySleep`,
 * `powerd` without an external target PID) and non-display assertions
 * (`PreventUserIdleSystemSleep`, `NoIdleSleepAssertion`, `UserIsActive`) are ignored.
 * Returns null when the owning-process section is missing or unreadable so callers can
 * distinguish a failed/empty read from a confirmed absence of external assertions.
 */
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

/**
 * This user's console session from `ioreg -n Root -d1`: locked when its screen is
 * locked or another user has the console. Null when the session is not listed.
 */
export function consoleSessionLocked(ioreg: string, uid: number | undefined): boolean | null {
  if (uid === undefined) return null;
  const user = new RegExp(`"kCGSSessionUserIDKey"=${uid}(?![0-9])`);
  const session = ioreg.match(/\{[^{}]*\}/g)?.find((entry) => user.test(entry));
  if (!session) return null;
  return session.includes('"CGSSessionScreenIsLocked"=Yes') || !session.includes('"kCGSSessionOnConsoleKey"=Yes');
}

/**
 * Windows "Turn off the display after" from `powercfg /q SCHEME_CURRENT SUB_VIDEO VIDEOIDLE`,
 * in milliseconds; 0 when never or unreadable. Labels are localized, but the setting
 * block always ends with the AC index followed by the DC index, in seconds.
 */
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
  /**
   * The cover outlives the away rule: a remote exit put it up, or the setting was turned
   * off while covered. It stays until the system locks or someone here touches it.
   */
  private persistent = false;
  private showing: Promise<boolean> | null = null;

  constructor(private readonly deps: AwayGuardDeps) {
    const now = deps.now();
    this.ownerInputAt = now;
    this.assertionCheckedAt = now;
  }

  get masked(): boolean {
    return this.mask !== 'none';
  }

  /** Every display is covered and the helper is already consuming physical input. */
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

  /**
   * Settings → "Try it": cover the displays now, without waiting for work or absence,
   * so the owner can check the lock and unlock path. Physical input locks as with a
   * real cover; running out uncovers without a lock.
   */
  async preview(): Promise<boolean> {
    if (this.deps.screenLocked()) return false;
    if (this.mask === 'showing' && this.showing) return this.showing;
    if (this.mask !== 'none') return this.inputShielded;
    if (!(await this.show())) return false;
    // A remote exit can adopt a preview while its masks are still loading.
    if (this.persistent) return true;
    this.previewUntil = this.deps.now() + AWAY_GUARD_PREVIEW_MS;
    this.deps.keepDisplayAwake(true);
    this.deps.log('preview shown');
    return true;
  }

  /**
   * Protect a remote exit even when automatic away protection is disabled. The display
   * stays awake only while that setting is on; otherwise the system's own sleep and lock
   * apply behind the cover.
   */
  async coverRemoteExit(): Promise<void> {
    if (this.deps.screenLocked()) return;
    if (this.mask === 'ending') throw new Error('DESKTOP_LOCK_PENDING');
    this.persistent = true;
    this.previewUntil = 0;
    try {
      if (this.mask !== 'shown') await this.show();
      if (!this.inputShielded && !this.deps.screenLocked())
        throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      if (this.inputShielded) this.deps.keepDisplayAwake(this.deps.enabled());
    } catch (error) {
      this.persistent = false;
      throw error;
    }
  }

  /** Share a mask startup with previews, the idle timer and remote exit. */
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

  /**
   * The system locked by other means (Touch ID / power key, lid, the system's own lock):
   * the lock screen protects now, so the cover goes at once. Waiting for the next tick
   * left it up after a quick unlock (2026-11-14 real-device test: Touch ID key pressed
   * on the black cover, unlocked 1.6 s later, cover still there).
   */
  screenLockedNow(): void {
    const now = this.deps.now();
    this.persistent = false;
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

  /** The masks or the helper went away on their own (input lock, a cover that could not be kept). */
  masksEnded(): void {
    this.persistent = false;
    this.previewUntil = 0;
    this.externalAssertionActive = false;
    if (this.mask === 'none') return;
    this.mask = 'none';
    // Whoever touched this Mac counts as present: never re-cover right away.
    const now = this.deps.now();
    this.ownerInputAt = now;
    this.assertionCheckedAt = now;
    this.deps.log('masks ended');
  }

  /** A display was added while covered: cover it too, and lock only when that fails. */
  async displaysChanged(): Promise<void> {
    // Masks are built for the displays seen when showing began; recheck once they are up.
    if (this.mask === 'showing') this.displayAddedWhileShowing = true;
    if (this.mask !== 'shown') return;
    await this.coverAddedDisplays('display added');
  }

  private beginShowing(): void {
    this.mask = 'showing';
    this.displayAddedWhileShowing = false;
  }

  /** True when the masks are up and still cover every display. */
  private async finishShowing(): Promise<boolean> {
    if (this.mask !== 'showing') return false;
    this.mask = 'shown';
    if (this.displayAddedWhileShowing && !(await this.coverAddedDisplays('display added while covering')))
      return false;
    this.lastFailure = undefined;
    return true;
  }

  /**
   * Extends the cover to a display that appeared. An uncovered screen would show the
   * desktop, so a display that cannot be covered still ends in the real lock.
   */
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
    // A preview is still putting its masks up; let it finish first.
    if (this.mask === 'showing') return;
    const now = deps.now();
    if (deps.screenLocked()) {
      // The owner unlocking starts a fresh absence period.
      this.ownerInputAt = now;
      this.assertionCheckedAt = now;
      this.previewUntil = 0;
      this.persistent = false;
      return this.standDown('locked');
    }
    // A persistent cover stays until the lock. It keeps the display awake only while the
    // setting is on (failed-lock hold releases in the service); with it off, the system
    // sleeps and locks by its own settings behind the cover.
    if (this.persistent && this.mask === 'shown') return deps.keepDisplayAwake(deps.enabled());
    if (this.previewUntil) {
      if (this.mask === 'shown' && now < this.previewUntil) return deps.keepDisplayAwake(true);
      this.previewUntil = 0;
      if (this.mask === 'shown') return this.end(false, 'preview ended');
    }
    if (!deps.enabled()) {
      this.lastFailure = undefined;
      // Turned off while covered: hand the display back to the system's own sleep and lock.
      // Turning a setting off neither uncovers this unattended screen nor locks it; the
      // cover stays like a remote-exit cover until the system locks or someone touches it.
      if (this.mask === 'shown') {
        this.persistent = true;
        deps.log('cover kept for the system lock', { reason: 'disabled' });
        return deps.keepDisplayAwake(false);
      }
      return this.standDown('disabled');
    }
    if (this.mask !== 'none') {
      deps.keepDisplayAwake(this.mask !== 'ending');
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
    deps.keepDisplayAwake(true);
    const awayAfter = deps.awayAfterMs();
    const dueToCover = now - this.ownerInputAt >= awayAfter;
    if (deps.externalDisplaySleepPrevented) {
      const checkInterval = Math.min(AWAY_GUARD_ASSERTION_CHECK_MS, Math.max(1, awayAfter));
      const shouldProbe =
        dueToCover ||
        (now - this.ownerInputAt >= checkInterval && now - this.assertionCheckedAt >= checkInterval);
      if (shouldProbe) {
        this.assertionCheckedAt = now;
        const { prevented, failed } = await this.readExternalDisplaySleepPrevented();
        // State may have changed while the async probe was in flight (lock, disable,
        // preview/remote cover, resumed owner input, or unreadable input state).
        if (this.mask !== 'none') return;
        const postProbeNow = deps.now();
        this.assertionCheckedAt = postProbeNow;
        if (deps.screenLocked()) {
          this.ownerInputAt = postProbeNow;
          this.externalAssertionActive = false;
          return this.standDown('locked');
        }
        if (!deps.enabled()) {
          this.lastFailure = undefined;
          this.externalAssertionActive = false;
          return this.standDown('disabled');
        }
        const postProbeSince = deps.msSinceOwnerInput();
        if (postProbeSince === null) {
          this.externalAssertionActive = false;
          deps.keepDisplayAwake(false);
          return;
        }
        if (Number.isFinite(postProbeSince)) {
          this.ownerInputAt = Math.max(this.ownerInputAt, postProbeNow - postProbeSince);
        }
        if (postProbeNow < this.retryAt) {
          deps.keepDisplayAwake(false);
          return;
        }
        if (prevented) {
          this.ownerInputAt = Math.max(this.ownerInputAt, postProbeNow);
          if (!this.externalAssertionActive) {
            this.externalAssertionActive = true;
            deps.log('cover deferred by external display assertion');
          }
          return;
        }
        if (this.externalAssertionActive) {
          this.externalAssertionActive = false;
          // Start a fresh full away countdown when a confirmed probe observes playback ended;
          // on probe error, keep the existing baseline so fail-safe protection is never delayed.
          if (!failed) this.ownerInputAt = Math.max(this.ownerInputAt, postProbeNow);
          deps.log('external display assertion ended');
        }
      }
    }
    if (deps.now() - this.ownerInputAt < deps.awayAfterMs()) return;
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

  /** Fail-safe: null or any error probing external assertions never skips or delays protection. */
  private async readExternalDisplaySleepPrevented(): Promise<{ prevented: boolean; failed: boolean }> {
    try {
      const result = await this.deps.externalDisplaySleepPrevented?.();
      if (result === null || result === undefined) return { prevented: false, failed: true };
      return { prevented: result, failed: false };
    } catch {
      return { prevented: false, failed: true };
    }
  }

  /** Nothing to protect any more (the system locked, or nothing is covered): release. */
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
    this.persistent = false;
    this.previewUntil = 0;
    try {
      if (lock) await this.deps.lockAndHideMasks();
      else this.deps.hideMasks();
    } catch (error) {
      // The masks stay up; with the display released macOS sleeps and locks by itself.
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
