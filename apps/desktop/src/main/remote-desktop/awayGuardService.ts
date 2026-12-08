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
const DEFAULT_AWAY_MS = 10 * 60_000;
const DISPLAY_SLEEP_REFRESH_MS = 60_000;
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
  excludedWindows(ids: number[]): void;
  notifyFailure(reason: AwayGuardFailure): void;
  enabled(): boolean;
  delaySeconds(): AwayGuardDelaySeconds | null;
  screenLocked(): boolean;
  computerInUse(): boolean;
  onComputerInUseChange(listener: () => void): () => void;
  remoteInUse(): boolean;
  closeTransientOverlays?(): void;
  seedScreenLocked(locked: boolean): void;
  msSinceOwnerInput(): number | null;
  needsDisplay(): boolean;
}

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

export const WINDOWS_PRIVACY_SCREEN_ENABLED = false;

export function supportsRemoteExitPrivacy(): boolean {
  return supportsAwayGuard();
}

let linuxPrivacyReady = false;
export function setLinuxPrivacyAvailable(available: boolean): void {
  linuxPrivacyReady = available && process.platform === 'linux';
  keepAwakeController.setPrivacyScreen(privacyScreenEnabled());
}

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
let hostPolicy: { enabled(): boolean; awayAfterMs(): number; needsDisplay(): boolean } | null =
  null;

export function privacyScreenEnabled(): boolean {
  return privacyScreenAvailable() && hostPolicy?.enabled() === true;
}

export function hostAwayAfterMs(): number | null {
  return hostPolicy?.awayAfterMs() ?? null;
}

export function displayNeededForWork(): boolean {
  return hostPolicy?.needsDisplay() === true;
}

export function isAwayCoverUp(): boolean {
  return controller?.inputShielded === true;
}

export function isAwayCoverMasked(): boolean {
  return controller?.masked === true || heldLockFailureCover;
}

export async function coverRemoteDesktopExit(): Promise<void> {
  if (!controller) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  await controller.coverRemoteExit();
}

let holdLockFailure: (() => void) | null = null;
let heldLockFailureCover = false;
export async function coverDesktopLockFailure(): Promise<void> {
  const target = controller;
  if (!target || !holdLockFailure) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  await target.coverRemoteExit();
  if (target.inputShielded) holdLockFailure();
}

export function startAwayGuard(deps: AwayGuardServiceDeps): void {
  if (controller || hostPolicy) return;
  // Name the owner's biometry the way Apple does, once, off the startup path.
  loadBiometryName();
  if (process.platform === 'linux') {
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
  let restoreWindow: BrowserWindow | null = null;
  const restoreFront = () => {
    const window = restoreWindow;
    restoreWindow = null;
    if (!window || window.isDestroyed() || deps.screenLocked()) return;
    window.show();
    window.focus();
    app.focus({ steal: true });
  };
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
    releaseHeld();
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
      masks.stop();
    }
    restoreFront();
  });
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

  const lockNow = async (): Promise<boolean> => {
    if (deps.screenLocked()) return true;
    try {
      await lockDesktopScreen(() => true, AbortSignal.timeout(9000));
      return true;
    } catch (error) {
      log.error('away guard lock failed', error);
      return deps.screenLocked();
    }
  };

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
      await masks.releaseInput();
      masks.lowerForSystemPrompt(true);
      const result = await verifyDesktopOwner(t('awayGuard.verifyReason'), masks.nativeWindowHandle());
      masks.lowerForSystemPrompt(false);
      if (!heldUntilLocked) return;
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
    (ids) => {
      coverWindowIds = ids;
      publishExcludedWindows();
    },
    async (): Promise<false | void> => {
      const transition = coverLockTransition;
      const locked = helperLocked || transition !== lockTransition || (await lockNow());
      controller?.masksEnded();
      if (transition !== lockTransition && !lockScreenUp) return;
      if (locked) {
        stopMasksUnderLockScreen();
        return false;
      }
      holdUntilLocked();
      return false;
    },
    async () => async () => {},
    async (_localInput, failed, pointer) => {
      helperLocked = false;
      const watched = await watchAwayGuardInput(
        (locked, failure) => {
          helperLocked = locked;
          if (failure) log.warn('away guard helper lock not confirmed', { reason: failure });
          if (monitor === watched) monitor = null;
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
  keepAwakeController.setPrivacyScreen(privacyScreenEnabled());

  controller = new AwayGuardController({
    enabled: () => supportsAwayGuard() && deps.enabled(),
    screenLocked: deps.screenLocked,
    msSinceOwnerInput: deps.msSinceOwnerInput,
    awayAfterMs: currentAwayAfterMs,
    keepDisplayAwake: (requested) => {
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
      const locked =
        transition !== lockTransition ||
        (monitor ? await monitor.lock() : false) ||
        transition !== lockTransition ||
        (await lockNow());
      if (!locked && transition === lockTransition) {
        holdUntilLocked();
        throw new Error('DESKTOP_LOCK_FAILED');
      }
      if (transition !== lockTransition && !lockScreenUp) return masks.stop();
      stopMasksUnderLockScreen();
    },
    hideMasks: () => {
      generation++;
      disarmOwnerPrompt();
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
    permission:
      status === 'granted' || status === 'notRequired'
        ? 'granted'
        : status === 'missing'
          ? 'missing'
          : 'unknown',
    biometry: await readDesktopBiometry(),
  };
}

async function prepareAwayGuardPermission() {
  const status = await readDesktopInputPermission();
  if (status !== 'missing') return status;
  await requestDesktopInputPermission(() => true, AbortSignal.timeout(6000)).catch((error) =>
    log.warn('away guard permission request failed', error),
  );
  return readDesktopInputPermission();
}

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
    await new Promise<void>((resolve) => setTimeout(resolve, AWAY_GUARD_PREVIEW_DELAY_MS));
    try {
      return await target.preview() ? { ok: true } : { ok: false, reason: 'unavailable' };
    } catch (error) {
      log.warn('away guard preview failed', error);
      return { ok: false, reason: awayGuardFailure(error) };
    }
  });
}
