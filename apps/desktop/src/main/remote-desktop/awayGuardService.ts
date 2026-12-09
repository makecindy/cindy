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
import { installAwayGuardShortcut } from './awayGuardShortcut';
import { privacyScreenHtml } from './privacyScreenHtml';
import { macPermissionAppPath } from '../../shared/macControlPermission';
import {
  AWAY_GUARD_GET_STATE_CHANNEL,
  AWAY_GUARD_PREVIEW_CHANNEL,
  AWAY_GUARD_PREVIEW_DELAY_MS,
  AWAY_GUARD_SET_DELAY_CHANNEL,
  AWAY_GUARD_SET_ENABLED_CHANNEL,
  isAwayGuardDelaySeconds,
  isAwayGuardSupportedPlatform,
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

const pendingOwnerPromptHelpers = new Set<Promise<void>>();

export function ownerPromptTeardownSettled(): Promise<void> {
  if (pendingOwnerPromptHelpers.size === 0) return Promise.resolve();
  return Promise.allSettled([...pendingOwnerPromptHelpers]).then(() => undefined);
}

let biometryName = 'Touch ID';
let biometryAsked = false;
const loadBiometryName = () => {
  if (biometryAsked) return;
  biometryAsked = true;
  void readDesktopBiometry().then((type) => {
    biometryName = biometryLabel(type);
  });
};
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
  let ownerPrompt: OwnerPrompt | null = null;
  let ownerPromptBusy = false;
  let ownerPromptAnswered = false;
  let ownerPromptGeneration = 0;
  let ownerPromptStart: AbortController | null = null;
  let coverWindowIds: number[] = [];
  const ownerPromptPanelIds = new Map<Promise<void>, number>();
  const ownerPromptHelpers = pendingOwnerPromptHelpers;
  const publishExcludedWindows = () =>
    deps.excludedWindows([...coverWindowIds, ...ownerPromptPanelIds.values()]);
  let displayRequested = false;
  const disarmOwnerPrompt = () => {
    ownerPromptGeneration++;
    const prompt = ownerPrompt;
    const start = ownerPromptStart;
    ownerPrompt = null;
    ownerPromptStart = null;
    start?.abort();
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
    if (controller?.inputShielded !== true || deps.screenLocked()) return;
    ownerPromptBusy = true;
    const generation = ++ownerPromptGeneration;
    const start = new AbortController();
    ownerPromptStart = start;
    let closedHelper: Promise<void> | null = null;
    let spawnTicket = 0;
    const spawn = (embedded: boolean) => {
      let abandoned = false;
      const ticket = ++spawnTicket;
      ownerPromptStart = start;
      ownerPromptBusy = true;
      const watch = embedded ? watchEmbeddedOwnerPrompt : watchOwnerPrompt;
      void watch(
        (answer) => {
          if (generation !== ownerPromptGeneration) return;
          if (answer === 'fallback') {
            abandoned = true;
            ownerPrompt = null;
            log.info('away guard embedded prompt unavailable, using the system sheet');
            spawn(false);
            return;
          }
          ownerPrompt = null;
          ownerPromptStart = null;
          ownerPromptGeneration++;
          ownerPromptAnswered = answer !== 'verified';
          if (answer !== 'verified') return;
          log.info('away guard owner verified');
          controller?.ownerPresent();
        },
        t('awayGuard.verifyReason'),
        undefined,
        start.signal,
        (windowId) => {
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
          ownerPrompt = prompt;
          disarmOwnerPrompt();
        })
        .catch(() => {
          if (ticket === spawnTicket) ownerPromptStart = null;
          if (generation !== ownerPromptGeneration) return;
          if (embedded) {
            abandoned = true;
            log.info('away guard embedded prompt failed to start, using the system sheet');
            spawn(false);
            return;
          }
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
    if (awake && !deps.computerInUse() && !deps.remoteInUse()) armOwnerPrompt();
    else disarmOwnerPrompt();
  };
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
      syncOwnerPrompt(awake);
    },
    showMasks: async () => {
      if (heldUntilLocked) {
        if (!deps.screenLocked()) throw new Error('DESKTOP_LOCK_PENDING');
        releaseHeld();
      }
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

  let shortcutTimer: ReturnType<typeof setTimeout> | null = null;
  const stopShortcut = installAwayGuardShortcut(async () => {
    if (shortcutTimer || controller?.masked || deps.screenLocked()) return;
    await prepareAwayGuardPermission();
    if ((await readDesktopInputPermission()) !== 'granted') {
      deps.notifyFailure('permission');
      return;
    }
    shortcutTimer = setTimeout(() => {
      shortcutTimer = null;
      void controller?.activate().catch((error) => {
        log.warn('manual away cover failed', error);
        deps.notifyFailure(awayGuardFailure(error));
      });
    }, AWAY_GUARD_PREVIEW_DELAY_MS);
  });

  screen.on('display-added', () => void controller?.displaysChanged());
  const timer = setInterval(() => void controller?.tick(), TICK_MS);
  timer.unref();
  onQuit('away-guard', () => {
    stopShortcut();
    if (shortcutTimer) clearTimeout(shortcutTimer);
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
