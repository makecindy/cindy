import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { release as osRelease } from 'node:os';
import { app, BrowserWindow, ipcMain, powerMonitor, powerSaveBlocker, screen } from 'electron';
import type { DesktopPermissionStatus } from '@cindy/device-link';
import { createLogger } from '../logger';
import { onPowerMonitorEvent } from '../powerMonitorHub.js';
import { t } from '../i18n.desktop';
import { onQuit } from '../lifecycle';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer';
import { requireBoolean, throwIpcError } from '../utils/ipcValidate';
import { AwayGuardController, awayGuardFailure, consoleSessionLocked, parseWindowsDisplayOffMs } from './awayGuard';
import {
  verifyDesktopOwner,
  lockDesktopScreen,
  readDesktopLockState,
  readDesktopInputPermission,
  readDesktopBiometry,
  requestDesktopInputPermission,
} from './inputHost';
import { watchAwayGuardInput, type AwayGuardInputMonitor } from './privacyInput';
import {
  watchEmbeddedOwnerPrompt,
  watchOwnerPrompt,
  type OwnerPrompt,
} from './ownerPrompt';
import { keepAwakeController } from '../device-link/power-blocker';
import { PrivacyScreen } from './privacyScreen';
import { privacyScreenHtml } from './privacyScreenHtml';
import { macPermissionAppPath } from '../../shared/macControlPermission';
import {
  AWAY_GUARD_GET_STATE_CHANNEL,
  AWAY_GUARD_PREVIEW_CHANNEL,
  AWAY_GUARD_PREVIEW_DELAY_MS,
  AWAY_GUARD_SET_DELAY_CHANNEL,
  AWAY_GUARD_SET_ENABLED_CHANNEL,
  isAwayGuardDelaySeconds,
  type AwayGuardDelaySeconds,
  type AwayGuardFailure,
  type AwayGuardPreviewResult,
  type AwayGuardState,
  biometryLabel,
} from '../../shared/awayGuard';

const log = createLogger('remote-desktop:away-guard');
const exec = promisify(execFile);
const TICK_MS = 2_000;
/** Used when the system never sleeps the display on its own. */
const DEFAULT_AWAY_MS = 10 * 60_000;
const DISPLAY_SLEEP_REFRESH_MS = 60_000;
/** Time for the system lock screen to fade in above the masks before they are removed. */
const LOCK_SCREEN_SETTLE_MS = 1500;

/**
 * Panels that may still be on screen. The system prompt's panel can outlive its helper
 * (a killed helper leaves the request up for about ten seconds), and the exclusion list
 * only reaches the remote viewer's capture: Computer Use reads the same display through
 * its own MCP session, so it waits on this barrier before it touches the desktop.
 */
const pendingOwnerPromptHelpers = new Set<Promise<void>>();

/** Resolves once no Touch ID helper can still be drawing a panel on this display. */
export function ownerPromptTeardownSettled(): Promise<void> {
  if (pendingOwnerPromptHelpers.size === 0) return Promise.resolve();
  return Promise.allSettled([...pendingOwnerPromptHelpers]).then(() => undefined);
}

/**
 * Copy names the owner's biometry the way Apple does (Touch ID / Face ID / Optic ID).
 * Read once per run; until then the wording stays on today's Touch ID.
 */
let biometryName = 'Touch ID';
let biometryAsked = false;
const loadBiometryName = () => {
  if (biometryAsked) return;
  biometryAsked = true;
  void readDesktopBiometry().then((type) => {
    biometryName = biometryLabel(type);
  });
};
/** Main's i18n only fills `{{appName}}`, so the hardware name is filled here. */
const withBiometry = (text: string) => text.replace('{{biometry}}', biometryName);

export interface AwayGuardServiceDeps {
  /** Publish cover IDs to the shared remote-capture exclusion filter. */
  excludedWindows(ids: number[]): void;
  notifyFailure(reason: AwayGuardFailure): void;
  enabled(): boolean;
  /** Chosen absence before the cover; null follows the system display-sleep time. */
  delaySeconds(): AwayGuardDelaySeconds | null;
  screenLocked(): boolean;
  /** Startup lock state, used until the first lock/unlock event. */
  /** The Agent is driving this desktop through Computer Use right now. */
  computerInUse(): boolean;
  /** Fires when Computer Use sessions open or close. */
  onComputerInUseChange(listener: () => void): () => void;
  /** A remote viewer is connected to this desktop (control or view-only) right now. */
  remoteInUse(): boolean;
  /**
   * End transient windows that sit above the masks, e.g. the frozen region-screenshot
   * overlay (`screen-saver` + 1). The cover must never leave a captured desktop on screen
   * (docs/product-rules/privacy-screen.md「隐私屏不是认证边界」).
   */
  closeTransientOverlays?(): void;
  seedScreenLocked(locked: boolean): void;
  msSinceOwnerInput(): number | null;
  /** Work currently needs this screen (see displayDemand.ts), used for remote desktop idle keep-alive. */
  needsDisplay(): boolean;
}

/**
 * The privacy screen with its native input guard: macOS 14+ and Windows 10 build 19041+,
 * the same floor as the remote desktop privacy masks. Hyprland has its own compositor
 * backend (linuxPrivacy.ts).
 */
export function supportsAwayGuard(): boolean {
  if (process.platform === 'darwin')
    return (
      typeof process.getSystemVersion === 'function' &&
      Number(process.getSystemVersion().split('.')[0]) >= 14
    );
  return (
    WINDOWS_PRIVACY_SCREEN_ENABLED &&
    process.platform === 'win32' &&
    Number(osRelease().split('.')[2]) >= 19041
  );
}

/**
 * Windows: the helper's lock and lock confirmation, the away cover, "follow system" and
 * Windows Hello verification are implemented but stay off until they are verified on
 * Windows hardware (user decision 2026-11-14, docs/product-rules/privacy-screen.md).
 * Until then Windows keeps the released behavior: only the in-session privacy screen,
 * no lock on exit and no idle lock.
 */
export const WINDOWS_PRIVACY_SCREEN_ENABLED = false;

/** The persistent cover after a remote session uses the same masks. */
export function supportsRemoteExitPrivacy(): boolean {
  return supportsAwayGuard();
}

/** Hyprland's compositor backend answered as usable (set once its plugin check resolves). */
let linuxPrivacyReady = false;
export function setLinuxPrivacyAvailable(available: boolean): void {
  linuxPrivacyReady = available && process.platform === 'linux';
  keepAwakeController.setPrivacyScreen(privacyScreenEnabled());
}

/** This computer can offer 「用隐私屏代替锁屏」: macOS, Windows or a supported Hyprland. */
export function privacyScreenAvailable(): boolean {
  return supportsAwayGuard() || linuxPrivacyReady;
}

async function readWindowsDisplayOff(): Promise<number[]> {
  const powercfg = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\powercfg.exe`;
  try {
    const { stdout } = await exec(powercfg, ['/q', 'SCHEME_CURRENT', 'SUB_VIDEO', 'VIDEOIDLE'], {
      timeout: 5000,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    });
    return [parseWindowsDisplayOffMs(stdout, powerMonitor.isOnBatteryPower())];
  } catch {
    return [0];
  }
}

let controller: AwayGuardController | null = null;
/** This computer's own privacy-screen policy, shared with remote desktop sessions. */
let hostPolicy: { enabled(): boolean; awayAfterMs(): number; needsDisplay(): boolean } | null =
  null;

/**
 * 「用隐私屏代替锁屏」 is on and usable here: the privacy screen replaces the system's own
 * sleep and lock, so covers keep the display awake. With it off, a protected remote exit
 * still covers, but the system sleeps and locks by its own settings behind the cover
 * (docs/product-rules/privacy-screen.md).
 */
export function privacyScreenEnabled(): boolean {
  return privacyScreenAvailable() && hostPolicy?.enabled() === true;
}

/** This computer's away time, also applied to idle remote desktop viewers. */
export function hostAwayAfterMs(): number | null {
  return hostPolicy?.awayAfterMs() ?? null;
}

/** Work currently needs this screen (running Agent task or a scheduled task about to start). */
export function displayNeededForWork(): boolean {
  return hostPolicy?.needsDisplay() === true;
}

/** True while the away cover is up (physical input cannot reach any app). */
/** Physical input is already consumed by the helper, so Agent input cannot hit the owner's work. */
export function isAwayCoverUp(): boolean {
  return controller?.inputShielded === true;
}

/**
 * A cover is on screen *or on its way up*: the masks' startup still has no shielded input,
 * but a frozen region-selection overlay started then would draw above them, so callers that
 * keep things off the display must treat startup as covered too.
 */
export function isAwayCoverMasked(): boolean {
  return controller?.masked === true || heldLockFailureCover;
}

/**
 * Reuse the persistent local cover; remote lease cleanup must not remove it. Used whatever
 * the 「用隐私屏代替锁屏」 setting: a remote session ending is not someone here asking to
 * leave the privacy screen, so it never forces the lock by itself.
 */
export async function coverRemoteDesktopExit(): Promise<void> {
  if (!controller) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  await controller.coverRemoteExit();
}

let holdLockFailure: (() => void) | null = null;
/**
 * A lock someone at this computer asked for was not confirmed: the cover stays up with the
 * lock-failed note, but the controller's own mask state already went back to `none`, so the
 * held windows must count as a cover for callers that keep overlays off the display.
 */
let heldLockFailureCover = false;
/**
 * A lock someone at this computer asked for was not confirmed (local privacy exit):
 * take the same persistent cover, show the lock-failed note and keep it until the OS
 * locks, exactly as when the away cover itself cannot lock.
 */
export async function coverDesktopLockFailure(): Promise<void> {
  const target = controller;
  if (!target || !holdLockFailure) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  await target.coverRemoteExit();
  // coverRemoteExit returns without masks only when the screen is already locked.
  if (target.inputShielded) holdLockFailure();
}

export function startAwayGuard(deps: AwayGuardServiceDeps): void {
  if (controller || hostPolicy) return;
  // Name the owner's biometry the way Apple does, once, off the startup path.
  loadBiometryName();
  if (process.platform === 'linux') {
    // Hyprland's compositor draws and guards the cover (index.ts startLinuxAwayCover);
    // only the policy lives here. "Follow system" has no readable system time there.
    hostPolicy = {
      enabled: deps.enabled,
      awayAfterMs: () => (deps.delaySeconds() ?? DEFAULT_AWAY_MS / 1000) * 1000,
      needsDisplay: deps.needsDisplay,
    };
    keepAwakeController.setPrivacyScreen(privacyScreenEnabled());
    return;
  }
  if (!supportsRemoteExitPrivacy()) return;
  let monitor: AwayGuardInputMonitor | null = null;
  let helperLocked = false;
  let displayAwake: number | null = null;
  let awayAfterMs = DEFAULT_AWAY_MS;
  let displaySleepReadAt = 0;
  let generation = 0;
  let lockTransition = 0;
  let coverLockTransition = 0;
  // The system lock screen takes the front; after unlock, give the owner back the
  // Cindy window they were using rather than whatever macOS picks.
  let restoreWindow: BrowserWindow | null = null;
  const restoreFront = () => {
    const window = restoreWindow;
    restoreWindow = null;
    if (!window || window.isDestroyed() || deps.screenLocked()) return;
    window.show();
    window.focus();
    app.focus({ steal: true });
  };
  // The system marks the session locked before its lock screen has faded in; removing the
  // masks at that instant showed the desktop for a moment (real-device test 2026-11-15).
  // The lock screen draws above the masks, so they stay until it is up, or until unlock.
  let lockScreenUp = false;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  const stopMasksUnderLockScreen = () => {
    disarmOwnerPrompt();
    if (settleTimer) return;
    settleTimer = setTimeout(() => {
      settleTimer = null;
      masks.stop();
    }, LOCK_SCREEN_SETTLE_MS);
    settleTimer.unref?.();
  };
  const stopUnlockScreen = onPowerMonitorEvent('unlock-screen', () => {
    lockScreenUp = false;
    // An OS unlock also ends a held cover (#10665); with the owner back, uncover now.
    releaseHeld();
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
      masks.stop();
    }
    restoreFront();
  });
  // Started on a locked screen there is no lock event yet; read the console session so
  // the guard does not hold the display on behind the lock screen.
  if (process.platform === 'darwin') {
    void exec('/usr/sbin/ioreg', ['-n', 'Root', '-d1'], { timeout: 5000, maxBuffer: 1024 * 1024 })
      .then(({ stdout }) => {
        const locked = consoleSessionLocked(stdout, process.getuid?.());
        if (locked !== null) deps.seedScreenLocked(locked);
      })
      .catch(() => {});
  } else {
    void readDesktopLockState().then((state) => {
      if (state !== 'unavailable') deps.seedScreenLocked(state === 'locked');
    });
  }

  const refreshDisplaySleep = () => {
    if (Date.now() - displaySleepReadAt < DISPLAY_SLEEP_REFRESH_MS) return;
    displaySleepReadAt = Date.now();
    // By default cover when the system would have locked: display sleep, or an earlier
    // screen saver. Read while the guard keeps the display awake, so it never sleeps.
    void (process.platform === 'win32' ? readWindowsDisplayOff() : Promise.all([
      exec('/usr/bin/pmset', ['-g'], { timeout: 5000, maxBuffer: 64 * 1024 })
        .then(({ stdout }) => Number(/^\s*displaysleep\s+(\d+)/m.exec(stdout)?.[1]) * 60_000)
        .catch(() => 0),
      exec('/usr/bin/defaults', ['-currentHost', 'read', 'com.apple.screensaver', 'idleTime'], {
        timeout: 5000,
        maxBuffer: 1024,
      })
        .then(({ stdout }) => Number(stdout.trim()) * 1000)
        .catch(() => 0),
    ])).then((values) => {
      const set = values.filter((value) => Number.isFinite(value) && value > 0);
      awayAfterMs = set.length ? Math.min(...set) : DEFAULT_AWAY_MS;
    });
  };

  /** True only when the screen is confirmed locked. */
  const lockNow = async (): Promise<boolean> => {
    if (deps.screenLocked()) return true;
    try {
      // The helper tries the system lock, then the shortcut (about 5 s at worst).
      await lockDesktopScreen(() => true, AbortSignal.timeout(9000));
      return true;
    } catch (error) {
      log.error('away guard lock failed', error);
      return deps.screenLocked();
    }
  };

  // The lock could not be confirmed: never uncover an unlocked desktop, and never shut the
  // owner out (docs/product-rules/privacy-screen.md 「锁屏与锁不上时」). The masks stay with a
  // note and catch clicks, the controller releases the display, and the system's own
  // owner verification (Touch ID / password, Windows Hello / PIN) uncovers them. Cancelled
  // or unavailable: input is watched again, so the next touch retries the lock first. The
  // masks also go once the system locks by itself or the owner locks.
  let heldUntilLocked = false;
  let verifying = false;
  // While the cover itself keeps the display awake, the system's own Touch ID check stays
  // armed: resting a finger on the sensor uncovers without locking (user decision
  // 2026-11-17, docs/product-rules/privacy-screen.md). Keys and clicks still lock.
  let ownerPrompt: OwnerPrompt | null = null;
  let ownerPromptBusy = false;
  // One answer per cover: a failed or cancelled check is not turned into a prompt loop.
  let ownerPromptAnswered = false;
  let ownerPromptGeneration = 0;
  // A start still waiting for the helper's `ready`; the display can be released first.
  let ownerPromptStart: AbortController | null = null;
  // Older helpers drew their own Touch ID panel and reported its window id; the sheet is
  // the system's now (hidden under the cover), so no id arrives. The publishing path stays:
  // modern ScreenCaptureKit only excludes ids it is handed, and a viewer that starts its
  // lease between two ticks must not catch anything still on screen.
  let coverWindowIds: number[] = [];
  // Panel window id per live helper process. A re-armed prompt can overlap a helper that is
  // still closing (2 s kill fallback), so the ids are tracked per helper: publishing only the
  // newest one would let an older visible panel into a viewer's frames.
  const ownerPromptPanelIds = new Map<Promise<void>, number>();
  // Helper processes that have not closed yet; each can still be drawing its panel.
  const ownerPromptHelpers = pendingOwnerPromptHelpers;
  const publishExcludedWindows = () =>
    deps.excludedWindows([...coverWindowIds, ...ownerPromptPanelIds.values()]);
  /** The last display request the controller made, so a session change can re-evaluate. */
  let displayRequested = false;
  const disarmOwnerPrompt = () => {
    ownerPromptGeneration++;
    const prompt = ownerPrompt;
    const start = ownerPromptStart;
    ownerPrompt = null;
    ownerPromptStart = null;
    // A start still in flight may yet put the system prompt on screen: cancel the helper
    // now rather than waiting for its `ready`.
    start?.abort();
    // A helper still starting or already closing keeps its own panel id published until its
    // `close` (see the helper-tracking callback); a repeated tick changes nothing here.
    if (!prompt) return;
    void prompt.stop().catch(() => undefined);
  };
  const armOwnerPrompt = () => {
    if (
      process.platform !== 'darwin' ||
      ownerPromptAnswered ||
      ownerPromptBusy ||
      ownerPrompt ||
      heldUntilLocked ||
      verifying
    )
      return;
    // Only while the cover itself guards physical input; never during its startup.
    if (controller?.inputShielded !== true || deps.screenLocked()) return;
    ownerPromptBusy = true;
    const generation = ++ownerPromptGeneration;
    // The masks stay at the screen-saver level above everything. The bundled helper hosts
    // the control itself, so no dialog is drawn at all; the system's own sheet stays the
    // fallback for a macOS that refuses an embedded control.
    const start = new AbortController();
    ownerPromptStart = start;
    // The helper this start spawned, by its `close`; its panel id is tracked against it.
    let closedHelper: Promise<void> | null = null;
    // Each attempt gets its own ticket: a retry after `fallback` must be able to replace the
    // state the first attempt left behind, and the first attempt's handlers must not clear
    // the retry's.
    let spawnTicket = 0;
    const spawn = (embedded: boolean) => {
      let abandoned = false;
      const ticket = ++spawnTicket;
      // A retry is a new in-flight start. The first attempt's `.then` already cleared both
      // flags once its helper reached `ready`, so without this the caller can no longer
      // cancel the sheet while it resolves its helper, and `ownerPromptTeardownSettled()`
      // hands Computer Use an empty snapshot before the sheet is on screen.
      ownerPromptStart = start;
      ownerPromptBusy = true;
      const watch = embedded ? watchEmbeddedOwnerPrompt : watchOwnerPrompt;
      void watch(
        (answer) => {
          if (generation !== ownerPromptGeneration) return;
          if (answer === 'fallback') {
            // This macOS will not accept an embedded control: let it draw its sheet, which
            // the mask covers, instead of leaving touch-to-return silently broken.
            abandoned = true;
            ownerPrompt = null;
            // The retry keeps the same abort controller: releasing the display must still
            // cancel the sheet this cover just started.
            log.info('away guard embedded prompt unavailable, using the system sheet');
            spawn(false);
            return;
          }
          ownerPrompt = null;
          ownerPromptStart = null;
          ownerPromptGeneration++;
          // One answer per cover: a failed or cancelled check must not become a prompt loop.
          ownerPromptAnswered = answer !== 'verified';
          if (answer !== 'verified') return;
          log.info('away guard owner verified');
          controller?.ownerPresent();
        },
        t('awayGuard.verifyReason'),
        undefined,
        start.signal,
        (windowId) => {
          // A late id from a helper this cover already let go of is not published: the
          // prompt has been stopped and its replacement may reuse the number.
          if (generation !== ownerPromptGeneration) return;
          if (!closedHelper || windowId === null) return;
          if (ownerPromptPanelIds.get(closedHelper) === windowId) return;
          ownerPromptPanelIds.set(closedHelper, windowId);
          publishExcludedWindows();
        },
        (closed) => {
          closedHelper = closed;
          ownerPromptHelpers.add(closed);
          void closed.then(() => {
            ownerPromptHelpers.delete(closed);
            // Window numbers get reused once this helper is gone: stop excluding its panel.
            ownerPromptPanelIds.delete(closed);
            publishExcludedWindows();
          });
        },
      )
        .then((prompt) => {
          if (abandoned) {
            void prompt.stop().catch(() => undefined);
            return;
          }
          if (ticket === spawnTicket) ownerPromptStart = null;
          if (generation === ownerPromptGeneration) {
            ownerPrompt = prompt;
            return;
          }
          // The cover let go while the helper was coming up: stop it like any other teardown
          // so its panel id survives until `close`.
          ownerPrompt = prompt;
          disarmOwnerPrompt();
        })
        .catch(() => {
          if (ticket === spawnTicket) ownerPromptStart = null;
          if (generation !== ownerPromptGeneration) return;
          // The bundled helper could not even start: the system's own sheet still works.
          if (embedded) {
            abandoned = true;
            log.info('away guard embedded prompt failed to start, using the system sheet');
            spawn(false);
            return;
          }
          // A cancelled start is not an answer: once the cover holds the display again it
          // may arm a fresh prompt (unlike a helper that cannot start at all).
          ownerPromptAnswered = true;
        })
        .finally(() => {
          if (!abandoned && ticket === spawnTicket) ownerPromptBusy = false;
        });
    };
    spawn(true);
  };
  const syncOwnerPrompt = (awake: boolean) => {
    displayRequested = awake;
    // Computer Use reads the whole display and clicks desktop coordinates, so the system
    // prompt is never in its way (2026-11-18 user decision). A remote viewer gets the same
    // screen in its video and its clicks land on desktop coordinates, so a live lease keeps
    // the prompt off too (docs/product-rules/privacy-screen.md「远程控制」).
    if (awake && !deps.computerInUse() && !deps.remoteInUse()) armOwnerPrompt();
    else disarmOwnerPrompt();
  };
  // A session that opens mid-cover takes the prompt down at once, not on the next tick.
  onQuit(
    'away-guard-owner-prompt',
    deps.onComputerInUseChange(() => syncOwnerPrompt(displayRequested)),
  );
  const verifyOwnerOrRetry = async () => {
    if (verifying || !heldUntilLocked) return;
    verifying = true;
    disarmOwnerPrompt();
    try {
      // The prompt needs the owner's typing; the input guard would swallow it.
      await masks.releaseInput();
      masks.lowerForSystemPrompt(true);
      const result = await verifyDesktopOwner(t('awayGuard.verifyReason'), masks.nativeWindowHandle());
      masks.lowerForSystemPrompt(false);
      if (!heldUntilLocked) return; // The system locked meanwhile.
      log.info('away guard owner verification', { result });
      if (result === 'verified') {
        heldUntilLocked = false;
        heldLockFailureCover = false;
        masks.stop();
        controller?.masksEnded();
        restoreFront();
        return;
      }
      await masks.rearmInput().catch((error) => log.warn('away guard input re-arm failed', error));
    } finally {
      verifying = false;
    }
  };
  const holdUntilLocked = () => {
    heldUntilLocked = true;
    heldLockFailureCover = true;
    disarmOwnerPrompt();
    masks.holdInput();
    void masks
      .replacePage(privacyScreenHtml(
        t('awayGuard.lockFailed.status'),
        withBiometry(t(process.platform === 'win32' ? 'awayGuard.lockFailed.hintWindows' : 'awayGuard.lockFailed.hint')),
      ))
      .catch(() => {});
    void verifyOwnerOrRetry();
  };
  const releaseHeld = () => {
    // An OS unlock also proves the owner passed the system lock. Remember both
    // transitions so a late failed lock attempt cannot put its old cover back.
    lockTransition++;
    heldLockFailureCover = false;
    if (!heldUntilLocked) return;
    heldUntilLocked = false;
    stopMasksUnderLockScreen();
  };
  const stopLockScreen = onPowerMonitorEvent('lock-screen', () => {
    lockScreenUp = true;
    releaseHeld();
    controller?.screenLockedNow();
  });
  holdLockFailure = holdUntilLocked;

  const masks = new PrivacyScreen(
    // Persistent covers must also be excluded when a viewer reconnects.
    (ids) => {
      coverWindowIds = ids;
      publishExcludedWindows();
    },
    // The helper locked (or tried to) because someone touched this Mac, or the cover could
    // not be kept whole even after restarting its helper or replacing a mask: never leave
    // the desktop without a lock.
    async (): Promise<false | void> => {
      const transition = coverLockTransition;
      const locked = helperLocked || transition !== lockTransition || (await lockNow());
      controller?.masksEnded();
      // The system unlocked meanwhile: the owner passed it, so uncover now (#10665).
      if (transition !== lockTransition && !lockScreenUp) return;
      if (locked) {
        stopMasksUnderLockScreen();
        return false;
      }
      holdUntilLocked();
      return false;
    },
    // No local confirmation dialog: physical input goes straight to the system lock.
    async () => async () => {},
    async (_localInput, failed, pointer) => {
      helperLocked = false;
      const watched = await watchAwayGuardInput(
        (locked, failure) => {
          helperLocked = locked;
          if (failure) log.warn('away guard helper lock not confirmed', { reason: failure });
          if (monitor === watched) monitor = null;
          // Gone without locking or trying to (crashed, killed): the masks restart it first.
          failed(!locked && !failure);
        },
        (reason) => log.info('away guard locking', { reason }),
        undefined,
        pointer,
      );
      monitor = watched;
      return watched;
    },
    {
      html: () => privacyScreenHtml(
        t('awayGuard.status'),
        withBiometry(t(process.platform === 'win32' ? 'awayGuard.hintWindows' : 'awayGuard.hint')),
      ),
      nonActivating: true,
      // No new UI or native permission: the held mask already catches local clicks.
      // If the helper cannot re-arm, the next click still retries lock + verification.
      heldInput: () => {
        if (verifying || !heldUntilLocked) return;
        verifying = true;
        void lockNow().then((locked) => {
          verifying = false;
          if (!heldUntilLocked) return;
          if (locked) releaseHeld();
          else void verifyOwnerOrRetry();
        });
      },
    },
  );

  function currentAwayAfterMs(): number {
    const chosen = deps.delaySeconds();
    if (chosen !== null) return chosen * 1000;
    refreshDisplaySleep();
    return awayAfterMs;
  }
  hostPolicy = { enabled: deps.enabled, awayAfterMs: currentAwayAfterMs, needsDisplay: deps.needsDisplay };
  // AI must be able to use this computer at any time: the privacy screen includes 「保持电脑唤醒」.
  keepAwakeController.setPrivacyScreen(privacyScreenEnabled());

  controller = new AwayGuardController({
    enabled: () => supportsAwayGuard() && deps.enabled(),
    screenLocked: deps.screenLocked,
    msSinceOwnerInput: deps.msSinceOwnerInput,
    awayAfterMs: currentAwayAfterMs,
    keepDisplayAwake: (requested) => {
      // While masks wait for macOS to lock by itself, the display must be free to sleep.
      const awake = requested && !heldUntilLocked;
      if (awake && displayAwake === null) {
        displayAwake = powerSaveBlocker.start('prevent-display-sleep');
      } else if (!awake && displayAwake !== null) {
        powerSaveBlocker.stop(displayAwake);
        displayAwake = null;
      }
      // The Touch ID prompt only lives as long as the cover holds the display awake.
      syncOwnerPrompt(awake);
    },
    showMasks: async () => {
      if (heldUntilLocked) {
        if (!deps.screenLocked()) throw new Error('DESKTOP_LOCK_PENDING');
        releaseHeld();
      }
      // Nothing may sit above the masks: a region-screenshot selection draws the frozen
      // desktop one level higher and would stay visible over the cover for as long as it
      // is open. The cover wins; the owner can start a new selection after unlocking.
      deps.closeTransientOverlays?.();
      ownerPromptAnswered = false;
      const current = ++generation;
      coverLockTransition = lockTransition;
      restoreWindow = BrowserWindow.getFocusedWindow();
      try {
        await masks.set(true, () => current === generation);
      } catch (error) {
        restoreFront();
        throw error;
      }
    },
    coverNewDisplays: () => masks.extend(),
    lockAndHideMasks: async () => {
      generation++;
      disarmOwnerPrompt();
      const transition = coverLockTransition;
      // Do not send another lock shortcut after an intervening OS unlock.
      const locked =
        transition !== lockTransition ||
        (monitor ? await monitor.lock() : false) ||
        transition !== lockTransition ||
        (await lockNow());
      if (!locked && transition === lockTransition) {
        holdUntilLocked();
        throw new Error('DESKTOP_LOCK_FAILED');
      }
      // Unlocked in between (#10665): no lock screen will cover the desktop, uncover now.
      if (transition !== lockTransition && !lockScreenUp) return masks.stop();
      stopMasksUnderLockScreen();
    },
    hideMasks: () => {
      generation++;
      disarmOwnerPrompt();
      // Locked by other means (Touch ID / power key, the system): uncover under the lock
      // screen. Otherwise (a preview ran out) the owner was here: uncover now.
      if (lockScreenUp || deps.screenLocked()) return stopMasksUnderLockScreen();
      masks.stop();
      restoreFront();
    },
    notifyFailure: deps.notifyFailure,
    now: Date.now,
    log: (event, detail) => log.info(event, detail ?? {}),
  });

  screen.on('display-added', () => void controller?.displaysChanged());
  const timer = setInterval(() => void controller?.tick(), TICK_MS);
  timer.unref();
  onQuit('away-guard', () => {
    clearInterval(timer);
    stopUnlockScreen();
    stopLockScreen();
    // The helper also locks on EOF; ask first so the lock does not wait for exit.
    monitor?.lockOnExit();
  });
}

interface AwayGuardSettings {
  enabled: boolean;
  delaySeconds: AwayGuardDelaySeconds | null;
}

export async function readAwayGuardState(
  settings: AwayGuardSettings,
  knownPermission?: DesktopPermissionStatus,
): Promise<AwayGuardState> {
  if (!privacyScreenAvailable())
    return {
      available: false,
      enabled: false,
      delaySeconds: null,
      permission: 'unknown',
      biometry: 'none',
    };
  const status = knownPermission ?? await readDesktopInputPermission();
  return {
    available: true,
    enabled: settings.enabled,
    permissionAppPath: macPermissionAppPath(process.platform, process.execPath),
    backgroundFailure: settings.enabled ? controller?.backgroundFailure : undefined,
    delaySeconds: settings.delaySeconds,
    // Windows needs no Accessibility-style grant for the input guard.
    permission:
      status === 'granted' || status === 'notRequired'
        ? 'granted'
        : status === 'missing'
          ? 'missing'
          : 'unknown',
    biometry: await readDesktopBiometry(),
  };
}

/** Turning the guard on asks macOS for the input helper's Accessibility access once. */
async function prepareAwayGuardPermission() {
  const status = await readDesktopInputPermission();
  if (status !== 'missing') return status;
  await requestDesktopInputPermission(() => true, AbortSignal.timeout(6000)).catch((error) =>
    log.warn('away guard permission request failed', error),
  );
  return readDesktopInputPermission();
}

/** Settings → App behavior toggle. Local app renderer only; not a device-link capability. */
export function registerAwayGuardIpc(settings: {
  read(): AwayGuardSettings;
  writeEnabled(enabled: boolean): void;
  writeDelay(delaySeconds: AwayGuardDelaySeconds | null): void;
}): void {
  ipcMain.handle(AWAY_GUARD_GET_STATE_CHANNEL, (event) => {
    assertTrustedAppRendererEvent(event);
    return readAwayGuardState(settings.read());
  });
  ipcMain.handle(AWAY_GUARD_SET_ENABLED_CHANNEL, async (event, enabled: unknown) => {
    assertTrustedAppRendererEvent(event);
    const next = requireBoolean(enabled, 'enabled');
    if (!privacyScreenAvailable()) return readAwayGuardState(settings.read());
    const permission = next && supportsAwayGuard() ? await prepareAwayGuardPermission() : undefined;
    settings.writeEnabled(next);
    keepAwakeController.setPrivacyScreen(privacyScreenEnabled());
    // Apply now: turning it off while covered releases the display to the system's own
    // sleep and lock; the cover stays until that lock or someone touches it.
    void controller?.tick();
    return readAwayGuardState(settings.read(), permission);
  });
  ipcMain.handle(AWAY_GUARD_SET_DELAY_CHANNEL, async (event, delaySeconds: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (delaySeconds !== null && !isAwayGuardDelaySeconds(delaySeconds))
      throwIpcError('INVALID_PARAMS', 'delaySeconds must be one of the offered choices or null');
    settings.writeDelay(delaySeconds);
    return readAwayGuardState(settings.read());
  });
  ipcMain.handle(AWAY_GUARD_PREVIEW_CHANNEL, async (event): Promise<AwayGuardPreviewResult> => {
    assertTrustedAppRendererEvent(event);
    if (!supportsAwayGuard() || !controller) return { ok: false, reason: 'unavailable' };
    const permission = await prepareAwayGuardPermission();
    if (permission === 'missing') return { ok: false, reason: 'permission' };
    if (permission === 'unknown') return { ok: false, reason: 'checkFailed' };
    const target = controller;
    // The click that asked for this must not count as someone touching the Mac.
    await new Promise<void>((resolve) => setTimeout(resolve, AWAY_GUARD_PREVIEW_DELAY_MS));
    try {
      return await target.preview() ? { ok: true } : { ok: false, reason: 'unavailable' };
    } catch (error) {
      log.warn('away guard preview failed', error);
      return { ok: false, reason: awayGuardFailure(error) };
    }
  });
}
