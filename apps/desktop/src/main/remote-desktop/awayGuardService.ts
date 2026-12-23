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
  resolveDesktopInputBinary,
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
  AWAY_GUARD_GET_STATE_CHANNEL,
  AWAY_GUARD_PREVIEW_CHANNEL,
  AWAY_GUARD_SET_DELAY_CHANNEL,
  AWAY_GUARD_SET_ENABLED_CHANNEL,
  AWAY_GUARD_SET_EXTERNAL_REMOTE_CHANNEL,
  isAwayGuardDelaySeconds,
  isAwayGuardSupportedPlatform,
  type AwayGuardDelaySeconds,
  type AwayGuardFailure,
  type AwayGuardPreviewResult,
  type AwayGuardState,
  type ExternalRemoteProviderId,
} from '../../shared/awayGuard';
import {
  ExternalRemoteSessionWatcher,
  probeMacExternalRemoteSessions,
} from './externalRemoteDetector';

const log = createLogger('remote-desktop:away-guard');
const exec = promisify(execFile);
const TICK_MS = 2_000;
const ACTIVE_REMOTE_POLL_MS = 250;
const DEFAULT_AWAY_MS = 10 * 60_000;
const DISPLAY_SLEEP_REFRESH_MS = 60_000;
const LOCK_SCREEN_SETTLE_MS = 1500;

export interface AwayGuardServiceDeps {
  excludedWindows(ids: number[]): void;
  notifyFailure(reason: AwayGuardFailure): void;
  enabled(): boolean;
  delaySeconds(): AwayGuardDelaySeconds | null;
  externalRemoteEnabled(): boolean;
  cindyRemoteActive(): boolean;
  screenLocked(): boolean;
  seedScreenLocked(locked: boolean): void;
  msSinceOwnerInput(): number | null;
  needsDisplay(): boolean;
  probeHidIdleMs?: () => Promise<number | null>;
  probeExternalRemote?: () => Promise<readonly ExternalRemoteProviderId[]>;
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

export function supportsExternalRemotePrivacy(): boolean {
  return process.platform === 'darwin' && supportsAwayGuard();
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
let externalWatcher: ExternalRemoteSessionWatcher | null = null;
let lastExternalFailure: AwayGuardFailure | undefined;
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
    if (!window || window.isDestroyed() || deps.screenLocked()) return;
    window.show();
    window.focus();
    app.focus({ steal: true });
  };
  let lockScreenUp = false;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  const stopMasksUnderLockScreen = () => {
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
    lockScreenUp = false;
    releaseHeld();
    finishSettling();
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
  let releaseHeldShortcut: (() => void) | null = null;
  let verifying = false;
  const verifyOwnerOrRetry = async () => {
    if (verifying || !heldUntilLocked) return;
    verifying = true;
    try {
      await masks.releaseInput();
      masks.lowerForSystemPrompt(true);
      const result = await verifyDesktopOwner(t('awayGuard.verifyReason'), masks.nativeWindowHandle());
      masks.lowerForSystemPrompt(false);
      if (!heldUntilLocked) return;
      log.info('away guard owner verification', { result });
      if (result === 'verified') {
        heldUntilLocked = false;
        releaseHeldShortcut?.();
        releaseHeldShortcut = null;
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
  const releaseHeld = () => {
    lockTransition++;
    releaseHeldShortcut?.();
    releaseHeldShortcut = null;
    if (!heldUntilLocked) return;
    heldUntilLocked = false;
    stopMasksUnderLockScreen();
  };
  const stopLockScreen = onPowerMonitorEvent('lock-screen', () => {
    lockScreenUp = true;
    releaseHeld();
    controller?.screenLockedNow();
    externalWatcher?.screenLockedNow();
  });
  holdLockFailure = holdUntilLocked;

  const masks = new PrivacyScreen(
    deps.excludedWindows,
    async (): Promise<false | void> => {
      const current = generation;
      const transition = coverLockTransition;
      const locked = helperLocked || transition !== lockTransition || (await lockNow());
      if (current !== generation) return false;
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
          if (monitor !== watched) return;
          helperLocked = locked;
          if (failure) log.warn('away guard helper lock not confirmed', { reason: failure });
          monitor = null;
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
        t(process.platform === 'win32' ? 'awayGuard.hintWindows' : 'awayGuard.hint'),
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
    needsDisplay: deps.needsDisplay,
    keepDisplayAwake: (requested) => {
      const awake = requested && !heldUntilLocked;
      if (awake && displayAwake === null) {
        displayAwake = powerSaveBlocker.start('prevent-display-sleep');
      } else if (!awake && displayAwake !== null) {
        powerSaveBlocker.stop(displayAwake);
        displayAwake = null;
      }
    },
    showMasks: async () => {
      if (heldUntilLocked) {
        if (!deps.screenLocked()) throw new Error('DESKTOP_LOCK_PENDING');
        releaseHeld();
      }
      finishSettling();
      const current = ++generation;
      coverLockTransition = lockTransition;
      restoreWindow = BrowserWindow.getFocusedWindow();
      try {
        await masks.set(true, () => current === generation);
        lastExternalFailure = undefined;
      } catch (error) {
        restoreFront();
        throw error;
      }
    },
    coverNewDisplays: () => masks.extend(),
    lockAndHideMasks: async () => {
      generation++;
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
      if (lockScreenUp || deps.screenLocked()) return stopMasksUnderLockScreen();
      masks.stop();
      restoreFront();
    },
    notifyFailure: deps.notifyFailure,
    now: Date.now,
    log: (event, detail) => log.info(event, detail ?? {}),
  });

  externalWatcher = supportsExternalRemotePrivacy()
    ? new ExternalRemoteSessionWatcher({
        protectImmediately: true,
        lockOnFailure: (current) => lockDesktopScreen(current, AbortSignal.timeout(9000)),
        enabled: () => supportsExternalRemotePrivacy() && deps.enabled() && deps.externalRemoteEnabled(),
        screenLocked: deps.screenLocked,
        cindyRemoteActive: deps.cindyRemoteActive,
        msSinceOwnerInput: deps.msSinceOwnerInput,
        msSinceHidInput: deps.probeHidIdleMs ?? (async () => {
          const { stdout } = await exec(await resolveDesktopInputBinary(), ['--hid-idle-ms'], {
            timeout: 1_000,
            maxBuffer: 128,
          });
          return stdout.trim() ? Number(stdout.trim()) : null;
        }),
        probe: deps.probeExternalRemote ?? probeMacExternalRemoteSessions,
        cover: async () => {
          if (!controller) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
          await controller.coverRemoteExit();
          lastExternalFailure = undefined;
        },
        onCoverFailure: (error) => {
          const reason = awayGuardFailure(error);
          if (
            deps.enabled() &&
            deps.externalRemoteEnabled() &&
            !deps.screenLocked() &&
            reason !== lastExternalFailure
          ) {
            lastExternalFailure = reason;
            deps.notifyFailure(reason);
          }
        },
        now: () => performance.now(),
        log: (event, detail) => log.info(event, detail ?? {}),
      })
    : null;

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

  const watcher = externalWatcher;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const checkExternal = async () => {
    if (stopped || !watcher) return;
    await watcher.tick();
    if (stopped || !watcher.tracking || poll) return;
    poll = setTimeout(() => {
      poll = undefined;
      if (watcher.tracking) void checkExternal();
    }, ACTIVE_REMOTE_POLL_MS);
    poll.unref();
  };
  const displayAdded = () => {
    void controller?.displaysChanged();
    if (!watcher?.tracking) void checkExternal();
  };
  const displayRemoved = () => void watcher?.displaysChanged();
  screen.on('display-added', displayAdded);
  screen.on('display-removed', displayRemoved);
  const timer = setInterval(() => {
    void controller?.tick();
    if (!poll) void checkExternal();
    shortcut?.sync();
    lockKeys?.sync();
  }, TICK_MS);
  timer.unref();
  onQuit('away-guard', () => {
    stopped = true;
    clearTimeout(poll);
    screen.removeListener('display-added', displayAdded);
    screen.removeListener('display-removed', displayRemoved);
    shortcut?.stop();
    shortcut = null;
    lockKeys?.stop();
    lockKeys = null;
    releaseHeldShortcut?.();
    releaseHeldShortcut = null;
    clearInterval(timer);
    stopUnlockScreen();
    stopLockScreen();
    externalWatcher?.reset();
    monitor?.lockOnExit();
  });
}

interface AwayGuardSettings {
  enabled: boolean;
  delaySeconds: AwayGuardDelaySeconds | null;
  externalRemoteEnabled: boolean;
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
      externalRemoteAvailable: false,
      externalRemoteEnabled: false,
      permission: 'unknown',
    };
  const status = knownPermission ?? await readDesktopInputPermission();
  const externalRemoteAvailable = supportsExternalRemotePrivacy();
  return {
    available: true,
    enabled: settings.enabled,
    permissionAppPath: macPermissionAppPath(process.platform, process.execPath),
    backgroundFailure: settings.enabled ? (controller?.backgroundFailure ?? lastExternalFailure) : undefined,
    delaySeconds: settings.delaySeconds,
    externalRemoteAvailable,
    externalRemoteEnabled: externalRemoteAvailable && settings.externalRemoteEnabled,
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
  writeExternalRemote(enabled: boolean): void;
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
    if (!next) {
      lastExternalFailure = undefined;
      externalWatcher?.reset();
    }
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
    void externalWatcher?.tick();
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
  ipcMain.handle(AWAY_GUARD_SET_EXTERNAL_REMOTE_CHANNEL, async (event, enabled: unknown) => {
    assertTrustedAppRendererEvent(event);
    const next = requireBoolean(enabled, 'enabled');
    if (!supportsExternalRemotePrivacy()) return readAwayGuardState(settings.read());
    const permission = next ? await prepareAwayGuardPermission() : undefined;
    if (!next) {
      lastExternalFailure = undefined;
      externalWatcher?.reset();
    }
    settings.writeExternalRemote(next);
    void externalWatcher?.tick();
    return readAwayGuardState(settings.read(), permission);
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
}
