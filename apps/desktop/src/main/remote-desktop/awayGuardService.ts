import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { release as osRelease } from 'node:os';
import { app, BrowserWindow, ipcMain, Notification, powerMonitor, powerSaveBlocker, screen, shell } from 'electron';
import type { DesktopPermissionStatus } from '@cindy/device-link';
import { MAC_ACCESSIBILITY_SETTINGS_URL } from '../computer-permission-guide/request';
import { createLogger } from '../logger';
import { showLocalDesktopNotification } from '../localDesktopNotification.js';
import { confirmInWindow, isMainConfirmationHostReady } from '../mainConfirmation.js';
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
  requestDesktopInputPermission,
} from './inputHost';
import { watchAwayGuardInput, type AwayGuardInputMonitor } from './privacyInput';
import { keepAwakeController } from '../device-link/power-blocker';
import { PrivacyScreen } from './privacyScreen';
import { installAwayGuardShortcut, type AwayGuardShortcut } from './awayGuardShortcut';
import { answerLockKey, installAwayGuardLockKeys, type AwayGuardLockKeys } from './awayGuardLockKeys';
import { holdSystemLockShortcut } from './systemLockShortcut';
import { privacyScreenHtml } from './privacyScreenHtml';
import { macPermissionAppPath } from '../../shared/macControlPermission';
import {
  AWAY_GUARD_ACTIVATE_CHANNEL,
  AWAY_GUARD_ACTIVATE_DELAY_MS,
  AWAY_GUARD_GET_STATE_CHANNEL,
  AWAY_GUARD_PREVIEW_CHANNEL,
  AWAY_GUARD_SET_APPEARANCE_CHANNEL,
  AWAY_GUARD_SET_DELAY_CHANNEL,
  AWAY_GUARD_SET_ENABLED_CHANNEL,
  isAwayGuardAppearance,
  isAwayGuardDelaySeconds,
  isAwayGuardSupportedPlatform,
  type AwayGuardActivateResult,
  type AwayGuardAppearance,
  type AwayGuardDelaySeconds,
  type AwayGuardFailure,
  type AwayGuardPreviewResult,
  type AwayGuardState,
} from '../../shared/awayGuard';

const log = createLogger('remote-desktop:away-guard');
const exec = promisify(execFile);
const TICK_MS = 2_000;
const DEFAULT_AWAY_MS = 10 * 60_000;
const DISPLAY_SLEEP_REFRESH_MS = 60_000;
const LOCK_SCREEN_SETTLE_MS = 1500;

export interface AwayGuardServiceDeps {
  excludedWindows(ids: number[]): void;
  notifyFailure(reason: AwayGuardFailure): void;
  enabled(): boolean;
  delaySeconds(): AwayGuardDelaySeconds | null;
  appearance(): AwayGuardAppearance;
  screenLocked(): boolean;
  seedScreenLocked(locked: boolean): void;
  msSinceOwnerInput(): number | null;
  needsDisplay(): boolean;
}

export function supportsAwayGuard(): boolean {
  if (process.platform === 'darwin') return isAwayGuardSupportedPlatform(process.platform, osRelease());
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
let linuxPrivacyLock: (() => Promise<void>) | null = null;
export function setLinuxPrivacyAvailable(
  available: boolean,
  lockCover: (() => Promise<void>) | null = null,
): void {
  linuxPrivacyReady = available && process.platform === 'linux';
  linuxPrivacyLock = linuxPrivacyReady ? lockCover : null;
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
let pendingActivation: Promise<AwayGuardActivateResult> | null = null;
let nativeFailureDialogOpen = false;
let hostPolicy: { enabled(): boolean; awayAfterMs(): number; needsDisplay(): boolean } | null =
  null;

export function canActivateAwayGuard(): boolean {
  return supportsAwayGuard() && controller !== null;
}

export function activateAwayGuardNow(options?: {
  delayMs?: number;
}): Promise<AwayGuardActivateResult> {
  if (pendingActivation) return pendingActivation;
  const delayMs = options?.delayMs ?? AWAY_GUARD_ACTIVATE_DELAY_MS;
  const run = (async (): Promise<AwayGuardActivateResult> => {
    const target = controller;
    if (!supportsAwayGuard() || !target) {
      return { ok: false, reason: 'unavailable' };
    }
    const permission = await prepareAwayGuardPermission();
    if (permission === 'missing') {
      return { ok: false, reason: 'permission' };
    }
    if (permission === 'unknown') {
      return { ok: false, reason: 'checkFailed' };
    }
    if (!target.inputShielded && delayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
    try {
      await target.activate();
      return { ok: true };
    } catch (error) {
      log.warn('away guard activation failed', error);
      return { ok: false, reason: awayGuardFailure(error) };
    }
  })().finally(() => {
    if (pendingActivation === run) {
      pendingActivation = null;
    }
  });
  pendingActivation = run;
  return run;
}

function findNativeConfirmationWindow(): BrowserWindow | null {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && isMainConfirmationHostReady(focused)) return focused;
  return BrowserWindow.getAllWindows().find((win) => isMainConfirmationHostReady(win)) ?? null;
}

async function presentNativeActivationFailure(
  reason: Extract<AwayGuardActivateResult, { ok: false }>['reason'],
): Promise<void> {
  if (nativeFailureDialogOpen) return;
  nativeFailureDialogOpen = true;
  try {
    const hostWindow = findNativeConfirmationWindow();
    if (hostWindow) {
      app.focus({ steal: true });
      if (reason === 'permission') {
        const confirmed = await confirmInWindow(hostWindow, {
          title: t('settings.windowBehavior.awayGuard.permissionMissing'),
          message: t('settings.windowBehavior.awayGuard.permissionMissing'),
          detail: t('settings.windowBehavior.awayGuard.permission'),
          confirmText: t('regionScreenshot.permission.openSettings'),
          cancelText: t('regionScreenshot.permission.later'),
          bringToFront: true,
        });
        if (confirmed) await shell.openExternal(MAC_ACCESSIBILITY_SETTINGS_URL);
        return;
      }
      const message = t(
        reason === 'checkFailed'
          ? 'settings.windowBehavior.awayGuard.checkFailed'
          : 'settings.windowBehavior.awayGuard.previewUnavailable',
      );
      await confirmInWindow(hostWindow, {
        title: message,
        message,
        confirmText: t('commonUi.confirmDialog.confirm'),
        showCancel: false,
        bringToFront: true,
      });
      return;
    }
    if (!Notification.isSupported()) return;
    const notice =
      reason === 'permission'
        ? new Notification({
            title: t('settings.windowBehavior.awayGuard.permissionMissing'),
            body: t('settings.windowBehavior.awayGuard.permission'),
          })
        : new Notification({
            title: t(
              reason === 'checkFailed'
                ? 'settings.windowBehavior.awayGuard.checkFailed'
                : 'settings.windowBehavior.awayGuard.previewUnavailable',
            ),
            body: t('awayGuard.quickAction.label'),
          });
    if (reason === 'permission') {
      notice.on('click', () => {
        void shell.openExternal(MAC_ACCESSIBILITY_SETTINGS_URL);
      });
    }
    showLocalDesktopNotification(notice);
  } catch (error) {
    log.warn('away guard failure dialog failed', error);
  } finally {
    nativeFailureDialogOpen = false;
  }
}

export async function activateAwayGuardFromNativeMenu(options?: {
  delayMs?: number;
}): Promise<AwayGuardActivateResult> {
  const result = await activateAwayGuardNow(options);
  if (!result.ok) {
    await presentNativeActivationFailure(result.reason);
  }
  return result;
}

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

export async function coverRemoteDesktopExit(): Promise<void> {
  if (!controller) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  if (!privacyScreenEnabled()) throw new Error('DESKTOP_PRIVACY_DISABLED');
  await controller.coverRemoteExit();
}

let lockKeys: AwayGuardLockKeys | null = null;
let shortcut: AwayGuardShortcut | null = null;
let holdLockFailure: (() => void) | null = null;
export async function coverDesktopLockFailure(): Promise<void> {
  const target = controller;
  if (!target || !holdLockFailure) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  await target.coverRemoteExit();
  if (target.inputShielded) holdLockFailure();
}

export function startAwayGuard(deps: AwayGuardServiceDeps): void {
  if (controller || hostPolicy) return;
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
    if (!window || window.isDestroyed() || lockScreenUp || osLockDetected || deps.screenLocked()) return;
    window.show();
    window.focus();
    app.focus({ steal: true });
  };
  let disposed = false;
  let osLockDetected = false;
  let loweredForLockAttempt = false;
  let lockProbeGeneration = 0;
  let watchGeneration = 0;
  let unlockEpoch = 0;
  let lockProbeInFlight = false;
  let lockScreenUp = false;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  const invalidateLockProbes = () => {
    lockProbeGeneration++;
  };
  const readMacConsoleSessionLocked = async (): Promise<boolean | null> => {
    const uid = process.getuid?.();
    if (uid === undefined) return null;
    try {
      const { stdout } = await exec('/usr/sbin/ioreg', ['-n', 'Root', '-d1'], {
        timeout: 5000,
        maxBuffer: 1024 * 1024,
      });
      return consoleSessionLocked(stdout, uid);
    } catch {
      return null;
    }
  };
  const stopMasksUnderLockScreen = () => {
    invalidateLockProbes();
    if (!masks.active) return;
    loweredForLockAttempt = false;
    masks.lowerForSystemPrompt(true);
    void masks.releaseInput().catch(() => {});
    if (settleTimer) return;
    settleTimer = setTimeout(() => {
      settleTimer = null;
      masks.stop();
    }, LOCK_SCREEN_SETTLE_MS);
    settleTimer.unref?.();
  };
  const finishSettling = () => {
    if (!settleTimer) return;
    clearTimeout(settleTimer);
    settleTimer = null;
    masks.stop();
  };
  const stopUnlockScreen = onPowerMonitorEvent('unlock-screen', () => {
    unlockEpoch++;
    invalidateLockProbes();
    lockScreenUp = false;
    osLockDetected = false;
    loweredForLockAttempt = false;
    releaseHeld(true);
    finishSettling();
    restoreFront();
  });
  if (process.platform === 'darwin') {
    void readMacConsoleSessionLocked().then((locked) => {
      if (!disposed && locked !== null) deps.seedScreenLocked(locked);
    });
  } else {
    void readDesktopLockState().then((state) => {
      if (!disposed && state !== 'unavailable') deps.seedScreenLocked(state === 'locked');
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
  let releaseHeldShortcut: (() => void) | null = null;
  let verifying = false;
  const verifyOwnerOrRetry = async () => {
    if (verifying || !heldUntilLocked) return;
    verifying = true;
    try {
      await masks.releaseInput();
      masks.lowerForSystemPrompt(true);
      const result = await verifyDesktopOwner(t('awayGuard.verifyReason'), masks.nativeWindowHandle());
      if (!heldUntilLocked || disposed) return;
      log.info('away guard owner verification', { result });
      if (result === 'verified') {
        heldUntilLocked = false;
        releaseHeldShortcut?.();
        releaseHeldShortcut = null;
        invalidateLockProbes();
        masks.stop();
        controller?.masksEnded();
        restoreFront();
        return;
      }
      masks.lowerForSystemPrompt(false);
      await masks.rearmInput().catch((error) => log.warn('away guard input re-arm failed', error));
    } finally {
      verifying = false;
    }
  };
  const holdUntilLocked = () => {
    heldUntilLocked = true;
    if (process.platform === 'darwin') releaseHeldShortcut ??= holdSystemLockShortcut();
    masks.holdInput();
    void masks
      .replacePage(privacyScreenHtml(
        t('awayGuard.lockFailed.status'),
        t(process.platform === 'win32' ? 'awayGuard.lockFailed.hintWindows' : 'awayGuard.lockFailed.hint'),
      ))
      .catch(() => {});
    void verifyOwnerOrRetry();
  };
  const releaseHeld = (stopImmediately = false) => {
    lockTransition++;
    releaseHeldShortcut?.();
    releaseHeldShortcut = null;
    if (!heldUntilLocked) return;
    heldUntilLocked = false;
    invalidateLockProbes();
    if (stopImmediately) {
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      loweredForLockAttempt = false;
      masks.stop();
    } else {
      stopMasksUnderLockScreen();
    }
  };
  const handleScreenLocked = (source: 'power-monitor' | 'ioreg') => {
    invalidateLockProbes();
    lockScreenUp = true;
    if (source === 'ioreg') {
      osLockDetected = true;
      log.info('away guard os lock detected', {
        masked: controller?.masked === true,
        heldUntilLocked,
      });
    } else {
      osLockDetected = false;
    }
    releaseHeld();
    controller?.screenLockedNow();
    if (masks.active && !settleTimer) stopMasksUnderLockScreen();
  };
  const stopLockScreen = onPowerMonitorEvent('lock-screen', () => {
    handleScreenLocked('power-monitor');
  });
  holdLockFailure = holdUntilLocked;

  const masks = new PrivacyScreen(
    deps.excludedWindows,
    async (): Promise<false | void> => {
      const current = generation;
      const transition = coverLockTransition;
      if (!helperLocked && transition === lockTransition && masks.active) {
        loweredForLockAttempt = true;
        masks.lowerForSystemPrompt(true);
      }
      const locked = helperLocked || transition !== lockTransition || (await lockNow());
      if (current !== generation) return false;
      controller?.masksEnded();
      if (transition !== lockTransition && !lockScreenUp) {
        invalidateLockProbes();
        return;
      }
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
      if (loweredForLockAttempt && !heldUntilLocked && !lockScreenUp && !settleTimer) {
        loweredForLockAttempt = false;
        masks.lowerForSystemPrompt(false);
      }
      const currentWatch = ++watchGeneration;
      const watched = await watchAwayGuardInput(
        (locked, failure) => {
          if (monitor !== watched) return;
          helperLocked = locked;
          if (failure) log.warn('away guard helper lock not confirmed', { reason: failure });
          monitor = null;
          failed(!locked && !failure);
        },
        (reason) => {
          log.info('away guard locking', { reason });
          if (currentWatch === watchGeneration && masks.active) {
            loweredForLockAttempt = true;
            masks.lowerForSystemPrompt(true);
          }
        },
        undefined,
        pointer,
      );
      monitor = watched;
      return watched;
    },
    {
      html: () => privacyScreenHtml(
        t('awayGuard.status'),
        t(process.platform === 'win32' ? 'awayGuard.hintWindows' : 'awayGuard.hint'),
        deps.appearance(),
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
  const instanceHostPolicy = {
    enabled: deps.enabled,
    awayAfterMs: currentAwayAfterMs,
    needsDisplay: deps.needsDisplay,
  };
  hostPolicy = instanceHostPolicy;
  keepAwakeController.setPrivacyScreen(privacyScreenEnabled());

  const instanceController = new AwayGuardController({
    enabled: () => supportsAwayGuard() && deps.enabled(),
    screenLocked: deps.screenLocked,
    msSinceOwnerInput: deps.msSinceOwnerInput,
    awayAfterMs: currentAwayAfterMs,
    needsDisplay: deps.needsDisplay,
    keepDisplayAwake: (requested) => {
      const awake = requested && !heldUntilLocked && !osLockDetected;
      if (awake && displayAwake === null) {
        displayAwake = powerSaveBlocker.start('prevent-display-sleep');
      } else if (!awake && displayAwake !== null) {
        powerSaveBlocker.stop(displayAwake);
        displayAwake = null;
      }
    },
    showMasks: async () => {
      if (!controller?.masked) return;
      const current = ++generation;
      if (osLockDetected && process.platform === 'darwin') {
        const probeLockTransition = lockTransition;
        const probeUnlockEpoch = unlockEpoch;
        const stillLocked = await readMacConsoleSessionLocked();
        if (disposed) throw new Error('DESKTOP_LEASE_EXPIRED');
        if (current !== generation || !controller?.masked) return;
        if (probeLockTransition !== lockTransition || probeUnlockEpoch !== unlockEpoch) {
          if (lockScreenUp || osLockDetected || deps.screenLocked()) {
            controller?.screenLockedNow();
            return;
          }
        } else {
          if (stillLocked !== false || deps.screenLocked()) {
            controller?.screenLockedNow();
            return;
          }
          osLockDetected = false;
          lockScreenUp = false;
        }
      }
      if (heldUntilLocked) {
        if (!deps.screenLocked()) throw new Error('DESKTOP_LOCK_PENDING');
        releaseHeld(true);
      }
      finishSettling();
      invalidateLockProbes();
      loweredForLockAttempt = false;
      coverLockTransition = lockTransition;
      restoreWindow = BrowserWindow.getFocusedWindow();
      try {
        await masks.set(true, () => current === generation && controller?.masked === true);
      } catch (error) {
        if (current === generation) {
          invalidateLockProbes();
          restoreFront();
        }
        if (osLockDetected || lockScreenUp) return;
        throw error;
      }
    },
    coverNewDisplays: () => masks.extend(),
    lockAndHideMasks: async () => {
      generation++;
      const transition = coverLockTransition;
      if (masks.active) {
        loweredForLockAttempt = true;
        masks.lowerForSystemPrompt(true);
      }
      const locked =
        transition !== lockTransition ||
        (monitor ? await monitor.lock() : false) ||
        transition !== lockTransition ||
        (await lockNow());
      if (!locked && transition === lockTransition) {
        holdUntilLocked();
        throw new Error('DESKTOP_LOCK_FAILED');
      }
      if (transition !== lockTransition && !lockScreenUp) {
        invalidateLockProbes();
        return masks.stop();
      }
      stopMasksUnderLockScreen();
    },
    hideMasks: () => {
      generation++;
      invalidateLockProbes();
      if (lockScreenUp || deps.screenLocked()) return stopMasksUnderLockScreen();
      masks.stop();
      restoreFront();
    },
    notifyFailure: deps.notifyFailure,
    now: Date.now,
    log: (event, detail) => log.info(event, detail ?? {}),
  });
  controller = instanceController;

  const coverNow = async (): Promise<void> => {
    const target = controller;
    if (!target || target.masked || deps.screenLocked()) return;
    if ((await prepareAwayGuardPermission()) !== 'granted') {
      deps.notifyFailure('permission');
      return;
    }
    try {
      await target.activate();
    } catch (error) {
      log.warn('manual away cover failed', error);
      deps.notifyFailure(awayGuardFailure(error));
    }
  };
  shortcut = installAwayGuardShortcut(() => supportsAwayGuard() && deps.enabled(), coverNow);

  lockKeys = installAwayGuardLockKeys(
    () => process.platform === 'darwin' && supportsAwayGuard() && deps.enabled(),
    (source) => {
      const target = controller;
      if (!target) return;
      return answerLockKey({
        screenLocked: deps.screenLocked,
        covered: () => target.masked,
        lockCover: () => target.lockCover('lock-key'),
        canCover: async () => (await readDesktopInputPermission()) !== 'missing',
        cover: () => target.activate(),
        lockScreen: lockNow,
      })
        .then((outcome) => {
          log.info('lock key answered', { source, outcome });
          return outcome;
        })
        .catch(async (error) => {
          log.warn('lock key answer failed; locking instead', error);
          return (await lockNow()) ? 'locked' : 'failed';
        });
    },
  );

  const pollMacScreenLock = () => {
    if (
      disposed ||
      process.platform !== 'darwin' ||
      lockProbeInFlight ||
      settleTimer !== null ||
      osLockDetected ||
      (!controller?.masked && !heldUntilLocked)
    ) {
      return;
    }
    lockProbeInFlight = true;
    const probeGeneration = lockProbeGeneration;
    const probeUnlockEpoch = unlockEpoch;
    void readMacConsoleSessionLocked()
      .then((locked) => {
        if (
          disposed ||
          locked !== true ||
          probeGeneration !== lockProbeGeneration ||
          probeUnlockEpoch !== unlockEpoch ||
          (!controller?.masked && !heldUntilLocked && !masks.active)
        ) {
          return;
        }
        handleScreenLocked('ioreg');
      })
      .finally(() => {
        lockProbeInFlight = false;
      });
  };

  const onDisplayAdded = () => {
    void controller?.displaysChanged();
  };
  screen.on('display-added', onDisplayAdded);
  const timer = setInterval(() => {
    void controller?.tick();
    pollMacScreenLock();
    shortcut?.sync();
    lockKeys?.sync();
  }, TICK_MS);
  timer.unref();
  onQuit('away-guard', () => {
    disposed = true;
    shortcut?.stop();
    shortcut = null;
    lockKeys?.stop();
    lockKeys = null;
    releaseHeldShortcut?.();
    releaseHeldShortcut = null;
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    clearInterval(timer);
    screen.removeListener('display-added', onDisplayAdded);
    stopUnlockScreen();
    stopLockScreen();
    monitor?.lockOnExit();
    if (displayAwake !== null) {
      powerSaveBlocker.stop(displayAwake);
      displayAwake = null;
    }
    if (controller === instanceController) controller = null;
    if (hostPolicy === instanceHostPolicy) hostPolicy = null;
    if (holdLockFailure === holdUntilLocked) holdLockFailure = null;
  });
}

interface AwayGuardSettings {
  enabled: boolean;
  delaySeconds: AwayGuardDelaySeconds | null;
  appearance: AwayGuardAppearance;
}

export async function readAwayGuardState(
  settings: AwayGuardSettings,
  knownPermission?: DesktopPermissionStatus,
): Promise<AwayGuardState> {
  if (!privacyScreenAvailable())
    return { available: false, enabled: false, delaySeconds: null, appearance: 'default', permission: 'unknown' };
  const status = knownPermission ?? await readDesktopInputPermission();
  return {
    available: true,
    enabled: settings.enabled,
    permissionAppPath: macPermissionAppPath(process.platform, process.execPath),
    backgroundFailure: settings.enabled ? controller?.backgroundFailure : undefined,
    delaySeconds: settings.delaySeconds,
    appearance: settings.appearance,
    permission:
      status === 'granted' || status === 'notRequired'
        ? 'granted'
        : status === 'missing'
          ? 'missing'
          : 'unknown',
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
  writeAppearance(appearance: AwayGuardAppearance): void;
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
    if (!next) {
      if (controller?.masked) {
        void controller
          .lockCover('disabled')
          .catch((error) => log.warn('privacy disable lock failed', error));
      } else if (process.platform === 'linux') {
        void linuxPrivacyLock?.().catch((error) =>
          log.warn('privacy disable lock failed', error),
        );
      }
    }
    void controller?.tick();
    shortcut?.sync();
    lockKeys?.sync();
    return readAwayGuardState(settings.read(), permission);
  });
  ipcMain.handle(AWAY_GUARD_SET_DELAY_CHANNEL, async (event, delaySeconds: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (delaySeconds !== null && !isAwayGuardDelaySeconds(delaySeconds))
      throwIpcError('INVALID_PARAMS', 'delaySeconds must be one of the offered choices or null');
    settings.writeDelay(delaySeconds);
    return readAwayGuardState(settings.read());
  });
  ipcMain.handle(AWAY_GUARD_SET_APPEARANCE_CHANNEL, async (event, appearance: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!isAwayGuardAppearance(appearance))
      throwIpcError('INVALID_PARAMS', 'appearance must be one of the offered choices');
    settings.writeAppearance(appearance);
    return readAwayGuardState(settings.read());
  });
  ipcMain.handle(AWAY_GUARD_PREVIEW_CHANNEL, async (event): Promise<AwayGuardPreviewResult> => {
    assertTrustedAppRendererEvent(event);
    if (!supportsAwayGuard() || !controller) return { ok: false, reason: 'unavailable' };
    const permission = await prepareAwayGuardPermission();
    if (permission === 'missing') return { ok: false, reason: 'permission' };
    if (permission === 'unknown') return { ok: false, reason: 'checkFailed' };
    const target = controller;
    try {
      return await target.preview() ? { ok: true } : { ok: false, reason: 'unavailable' };
    } catch (error) {
      log.warn('away guard preview failed', error);
      return { ok: false, reason: awayGuardFailure(error) };
    }
  });
  ipcMain.handle(AWAY_GUARD_ACTIVATE_CHANNEL, async (event): Promise<AwayGuardActivateResult> => {
    assertTrustedAppRendererEvent(event);
    return activateAwayGuardNow();
  });
}
