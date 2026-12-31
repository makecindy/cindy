import { holdSleepDecision, isSleepWorkHeld } from './sleepAware.js';
import { app, BrowserWindow, ipcMain, powerMonitor } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { isCindyPersonalRuntime } from './cindy-make/versionRuntimeIdentity.js';
import os from 'node:os';

import {
  acquirePiSubagentLaunchFence,
  hasActivePiSubagentRunsSync,
  requestStopAllPiSubagentRunsSync,
  stopAllPiSubagentRunsForExit,
} from '@cindy/maker-core/pi-subagent-runs';
import { BRAND_IDENTITY, brandExecutableName } from '@cindy/maker-shared/brand-identity';

import { supportsBetaUpdateChannel } from '../shared/updateChannelCapability';
import {
  fetchAppUpdateManifest,
  fetchManifest,
  getAppUpdateTargetArch,
  getBaseUrl,
  isDev,
  probeBetaManifest,
  clearCachedManifest,
} from './manifestService';
import { isRunningUnderArm64Translation } from './arm64Translation';
import type { Manifest, PlatformAsset } from './manifestService';
import { packageHasManagedHost } from './updateHostPackage';
import {
  preparedUpdateApp, rejectUpdateParts, removeOldUpdateParts, removeUpdatePackage, resolveUpdateParts,
  stageUpdateParts, updatePackageExists, verifyPreparedApp,
} from './updateParts';
import { download, DownloadError } from './downloader/index';
import { stageBetaRelease, verifyBetaRelease, type PreparedBetaRelease } from './betaRelease';
import { sameBetaBuild } from './betaBuildState';
import { ProgressNormalizer } from './updateProgressNormalizer';
import { createDownloadProgressReporter } from './downloader/progressReporter';
import type { DownloadProgress } from '../shared/downloadProgress';
import { compareAppUpdateVersions } from './updateVersionPolicy';
import { CURRENT_APP_ID } from '../shared/brandRegion';
import { syncWindowsVersionAfterUpdate, windowsInstallKey } from './windowsInstallationVersion';
import { writeStartupBinaryUpdateMarker } from './agent-binaries/startup-update';
import { hotUpdate as hotUpdateAgentBinary, isManagedCliDisabled } from './agent-binaries/index.js';
import { getVendorAsset } from './agent-binaries/manifest.js';

import {
  isHourInAutoUpdateWindow,
  parseAutoUpdateWindow,
  type AutoUpdateWindow,
} from '@cindy/device-link';
import { createLogger, maskPath } from './logger';
import {
  readAutoUpdateSettings,
  isIdleAutoUpdateCustomized,
  readAutoUpdateSettingsState,
  resetIdleAutoUpdateSettings,
  writeAutoRelaunchOnIdle,
  writeAutoUpdateSettings,
} from './auto-update-settings-store';
import {
  isEnableBetaUserCustomized,
  readUpdateChannelSettings,
  resetUpdateChannelSettings,
  tryEnableUncustomizedBetaAtomic,
  writeEnableBeta,
} from './updateChannelStore';
import {
  assertTrustedAppRendererEvent,
  guardTrustedAppRendererIpcOnEvent,
} from './security/trustedAppRenderer';
import {
  AUTO_UPDATE_IDLE_THRESHOLD_SECONDS,
  getAutoRelaunchBlockReason,
  type AutoRelaunchBlockReason,
} from './updateAutoRelaunchPolicy';
import { parseScheduledRelaunch, type ScheduledRelaunchSetting } from '../shared/scheduledRelaunch';
import {
  getScheduledRelaunchBlockReason,
  SCHEDULED_RELAUNCH_COUNTDOWN_MS,
  scheduledRelaunchSettingKey,
  stepScheduledRelaunch,
  sleptDuringScheduledRelaunchCountdown,
  type ScheduledRelaunchArm,
} from './updateScheduledRelaunch';
import { promptScheduledRelaunch } from './updateScheduledRelaunchPrompt';
import { throwIpcError } from './utils/ipcValidate';
import { noteExpectedExit } from './startup-diagnostics';
import { freezeSessionActiveTurnMarkers } from './localDb/sessionActiveTurn';
import { resolveBusinessUserDataDir } from './attachedClientDataCore.js';
import { requestStartupInterruptedResumeMarker } from './maker-host/startupInterruptedResume.js';
import { handoffMacOSUpdate, MacUpdateHandoffError } from './updateMacOSHandoff';
import { buildLinuxUpdateScript, linuxRelaunchDisplayArgs, normalizeLinuxDebSha256 } from './updateScriptLinux';
import {
  checkDebianManagedInstallation,
  findLinuxUserInstallation,
  hasLinuxPkexec,
  isLinuxPkexecPreauthorized,
  missingLinuxUserInstallTools,
  recognizeLinuxUserInstallation,
  type LinuxUserInstallation,
} from './linuxInstallation';
import { linuxPasswordStoreRelaunchArgs } from './linuxPasswordStore';
import { CURRENT_CINDY_REGION } from '../shared/brandRegion';
import { disposeAndroidAdb } from './mcp-integrations/android';
import { getGhostNodeRuntimeBroker } from './cindy-brain/index';
import { prepareRemoteDaemonForDesktopUpgrade } from './remote-daemon-bridge/index.desktop.js';
import { cleanOldUpdateFiles } from './updateArtifacts';
import { handOffCompletedUnread } from './agent-island/completedUnreadHandoff.js';
import { computeHash } from './downloader/integrity';
import { deleteMeta, partPath, readMeta } from './downloader/resume';
import {
  checkWindowsUpdaterPrerequisites,
  stageBundledWindowsUpdaterRuntime,
  WINDOWS_UPDATER_RUNTIME_FILES,
  WINDOWS_UPDATER_RUNTIME_MISSING_ERROR_CODE,
} from './windowsUpdaterPrerequisites';

const log = createLogger('updateService');
let cancelStartupBinaryUpdateCheck: (() => void) | undefined;
let cancelStartupInterruptedResume: (() => void) | undefined;
let readUpdateOwnerId: () => string | null = () => null;

function cancelStartupUpdateMarkers(): void {
  cancelStartupBinaryUpdateCheck?.();
  cancelStartupBinaryUpdateCheck = undefined;
  cancelStartupInterruptedResume?.();
  cancelStartupInterruptedResume = undefined;
}

type UpdateStatus = 'idle' | 'checking' | 'downloading' | 'ready' | 'superseding' | 'error';

interface UpdateStatusPayload {
  status: UpdateStatus;
  version?: string;
  downloadingVersion?: string;
  progress?: number;
  errorCode?: string;
}

type UpdateBusyProbe = (ignoredViewerDeviceId?: string) => boolean | Promise<boolean>;
type UpdateBusySource = 'task' | 'remote';

interface PatchInfo {
  version: string;
  fileName: string;
  sha256: string;
  requireRelogin?: boolean;
  applyAttempts?: number;
  enableBeta?: boolean;
  targetArch?: string;
}

function appUpdateRelation(version: unknown, targetArch: string | undefined) {
  const relation = compareAppUpdateVersions(version, app.getVersion());
  if (
    relation === 'same'
    && targetArch === 'arm64'
    && process.platform === 'darwin'
    && process.arch === 'x64'
    && isRunningUnderArm64Translation()
  ) {
    return 'newer' as const;
  }
  return relation;
}

const RELOGIN_FLAG_FILE = 'relogin-required.flag';

interface ReloginFlag {
  version: string;
}

function getReloginFlagPath(): string {
  return path.join(app.getPath('userData'), RELOGIN_FLAG_FILE);
}

function writeReloginFlag(targetVersion: string): void {
  try {
    const payload: ReloginFlag = { version: targetVersion };
    fs.writeFileSync(getReloginFlagPath(), JSON.stringify(payload));
    log.info('relogin flag written for v%s', targetVersion);
  } catch (err) {
    log.error('writeReloginFlag failed:', err);
  }
}

const FIRST_CHECK_DELAY_MS = 10_000;
const POLL_INTERVAL_MS = 30 * 60 * 1000;
const AUTO_RELAUNCH_POLL_INTERVAL_MS = 30_000;
const STARTUP_MANIFEST_TIMEOUT_MS = 8_000;

let currentStatus: UpdateStatus = 'idle';
let readyVersion: string | undefined;
let interruptedMacUpdate: { version: string; channelEpoch: number; applyAttempts: number } | undefined;
let downloadingVersion: string | undefined;
let lastDownloadProgress: DownloadProgress | undefined;
let readyFilePath: string | undefined;
let readyChannelEpoch: number | undefined;
let readyTargetArch: string | undefined;
let updateChannelEpoch = 0;
let observedEnableBeta = false;
let startedWithBeta = false;
let firstCheckTimer: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let autoRelaunchPollTimer: ReturnType<typeof setInterval> | null = null;
let isRelaunching = false;
let betaReleaseInProgress = false;
let preparedBetaRelease: PreparedBetaRelease | undefined;
let lastErrorCode: string | undefined;
let autoRelaunchInProgress = false;
let autoRelaunchDecisionDepth = 0;
let deferredStagedPatch: { path?: string; epoch?: number } | undefined;
let pendingChannelChangeHolds = 0;
let committedChannelChangeInvalidation = false;
let lastAutoRelaunchBlockReason: AutoRelaunchBlockReason | null = null;
let lastBusyAtMs: number | null = null;
let lastTaskBusyAtMs: number | null = null;
let lastResumeAtMs: number | null = null;
let startupUpdateCheckInProgress = false;
let resolvedRelaunchTheme: 'light' | 'dark' = 'dark';
let busyProbe: UpdateBusyProbe = () => false;
let scheduledRelaunchArm: ScheduledRelaunchArm | null = null;
let scheduledRelaunchPrompt: AbortController | null = null;
let scheduledRelaunchPromptKey: string | null = null;
let lastSuspendAtMs: number | null = null;
let getScheduledRelaunchPromptWindow: () => BrowserWindow | null = () => null;

function getUpdatesDir(): string {
  const dir = path.join(app.getPath('userData'), 'updates');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function broadcastStatus(payload: UpdateStatusPayload): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('update-status', payload);
    }
  }
}

function channelSettingsWire() {
  return {
    enableBeta: readObservedEnableBetaFromDisk(),
    isCustomized: isEnableBetaUserCustomized(),
  };
}

function broadcastChannelSettings(): void {
  const payload = channelSettingsWire();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('update-channel-settings', payload);
    }
  }
}

function setStatus(status: UpdateStatus, extra?: Partial<UpdateStatusPayload>): void {
  currentStatus = status;
  if (status !== 'downloading' && status !== 'superseding') {
    downloadingVersion = undefined;
    lastDownloadProgress = undefined;
  }
  lastErrorCode = extra?.errorCode;
  broadcastStatus({
    status,
    ...extra,
    ...(downloadingVersion ? { downloadingVersion } : {}),
  });
  if (status === 'ready' && !startupUpdateCheckInProgress && !extra?.errorCode) {
    void evaluateAutoRelaunch('status-ready');
  }
}

function formatLinuxProbeError(error: unknown, exePath: string): string {
  const details = error && typeof error === 'object'
    ? error as { code?: unknown; status?: unknown; signal?: unknown }
    : {};
  const code = typeof details.code === 'string' && /^[A-Za-z0-9_]+$/.test(details.code)
    ? details.code
    : null;
  const status = typeof details.status === 'number' && Number.isInteger(details.status)
    ? details.status
    : null;
  const signal = typeof details.signal === 'string' && /^[A-Za-z0-9]+$/.test(details.signal)
    ? details.signal
    : null;
  const reason = code === 'ETIMEDOUT' || (signal !== null && status === null)
    ? 'timeout'
    : code === 'ENOENT' || code === 'EACCES' || code === 'EPERM'
      ? 'not-executable'
      : 'query-failed';
  return JSON.stringify({
    reason,
    status,
    code,
    signal,
    path: maskPath(exePath),
  });
}

function blockWindowsUpdaterForMissingRuntime(missingFiles: readonly string[]): false {
  log.error(
    'Windows updater prerequisites missing (%s); keeping patch staged',
    missingFiles.join(', '),
  );
  isRelaunching = false;
  autoRelaunchInProgress = false;
  setStatus('ready', {
    version: readyVersion,
    errorCode: WINDOWS_UPDATER_RUNTIME_MISSING_ERROR_CODE,
  });
  return false;
}

function ensureWindowsUpdaterPrerequisites(): boolean {
  if (process.platform !== 'win32') return true;

  const result = checkWindowsUpdaterPrerequisites(undefined, process.resourcesPath);
  if (!result.satisfied) {
    return blockWindowsUpdaterForMissingRuntime(result.missingFiles);
  }
  if (lastErrorCode === WINDOWS_UPDATER_RUNTIME_MISSING_ERROR_CODE) {
    lastErrorCode = undefined;
  }
  return true;
}

const LINUX_INSTALLATION_UNSUPPORTED_ERROR_CODE = 'linux_installation_unsupported';

function systemDebSupportsUnattendedUpdate(exePath: string): boolean {
  return hasLinuxPkexec()
    && isLinuxPkexecPreauthorized(process.pid)
    && checkDebianManagedInstallation(exePath).status === 'managed';
}

function supportsUnattendedAppUpdate(): boolean {
  if (process.platform !== 'linux') return true;
  const exePath = app.getPath('exe');
  const installation = recognizeLinuxUserInstallation(exePath, os.homedir(), process.getuid?.() ?? -1);
  if (installation) return installation.region === CURRENT_CINDY_REGION;
  return systemDebSupportsUnattendedUpdate(exePath);
}

function canApplyUnattendedAppUpdateNow(): boolean {
  if (process.platform !== 'linux') return true;
  const exePath = app.getPath('exe');
  const uid = process.getuid?.() ?? -1;
  const installation = findLinuxUserInstallation(exePath, os.homedir(), uid);
  if (installation) {
    return installation.region === CURRENT_CINDY_REGION && missingLinuxUserInstallTools().length === 0;
  }
  if (recognizeLinuxUserInstallation(exePath, os.homedir(), uid)) return false;
  return systemDebSupportsUnattendedUpdate(exePath);
}

function getInterruptedMacApplyAttempts(version: string | undefined, channelEpoch: number | undefined): number | undefined {
  const interrupted = interruptedMacUpdate;
  return interrupted && interrupted.version === version && interrupted.channelEpoch === channelEpoch
    ? interrupted.applyAttempts
    : undefined;
}

function rememberInterruptedMacUpdate(version: string, channelEpoch: number, applyAttempts: number | undefined): void {
  const knownAttempts = getInterruptedMacApplyAttempts(version, channelEpoch) ?? 1;
  const recordedAttempts = applyAttempts !== undefined && Number.isSafeInteger(applyAttempts) ? applyAttempts : 1;
  interruptedMacUpdate = { version, channelEpoch, applyAttempts: Math.max(knownAttempts, recordedAttempts) };
}

function isInterruptedMacUpdateForReadyPatch(): boolean {
  return getInterruptedMacApplyAttempts(readyVersion, readyChannelEpoch) !== undefined;
}

function isInterruptedMacUpdateForPeerTarget(targetVersion?: string): boolean {
  return targetVersion === undefined || readyVersion === targetVersion
    ? isInterruptedMacUpdateForReadyPatch()
    : false;
}

function hasUserActionInstallBlocker(): boolean {
  return isInterruptedMacUpdateForReadyPatch()
    || lastErrorCode === WINDOWS_UPDATER_RUNTIME_MISSING_ERROR_CODE
    || lastErrorCode === LINUX_INSTALLATION_UNSUPPORTED_ERROR_CODE;
}

function readLocalTimeZone(): string | undefined {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === 'string' && tz.trim() ? tz.trim() : undefined;
  } catch {
    return undefined;
  }
}

function autoUpdateSettingsWire() {
  const state = readAutoUpdateSettingsState();
  const timeZone = readLocalTimeZone();
  return {
    autoRelaunchOnIdle: state.value.autoRelaunchOnIdle,
    autoUpdateWindow: state.value.autoUpdateWindow,
    isCustomized: isIdleAutoUpdateCustomized(state),
    defaultAutoRelaunchOnIdle: state.defaults.autoRelaunchOnIdle,
    defaultAutoUpdateWindow: state.defaults.autoUpdateWindow,
    scheduledRelaunch: parseScheduledRelaunch(state.value.scheduledRelaunch),
    unattendedInstallSupported: supportsUnattendedAppUpdate(),
    ...(timeZone ? { timeZone } : {}),
  };
}

function readSystemIdleState(): 'active' | 'idle' | 'locked' | 'unknown' {
  try {
    return powerMonitor.getSystemIdleState(AUTO_UPDATE_IDLE_THRESHOLD_SECONDS);
  } catch {
    return 'unknown';
  }
}

function readSystemIdleTimeSeconds(): number {
  try {
    return powerMonitor.getSystemIdleTime();
  } catch {
    return 0;
  }
}

async function hasBusyTasks(ignoredViewerDeviceId?: string): Promise<boolean> {
  try {
    return await busyProbe(ignoredViewerDeviceId);
  } catch (err) {
    log.warn('auto relaunch busy probe failed; treating app as busy', {
      error: err instanceof Error ? err.message : String(err),
    });
    return true;
  }
}

async function getAutoRelaunchBlockReasonForCurrentState(): Promise<AutoRelaunchBlockReason | null> {
  if (isSleepWorkHeld()) return 'busy';
  const initialSettings = readAutoUpdateSettings();
  if (!initialSettings.autoRelaunchOnIdle) return 'disabled';
  if (isDev()) return 'dev';
  if (currentStatus !== 'ready') return 'not-ready';
  if (isRelaunching || autoRelaunchInProgress) return 'relaunching';
  if (
    initialSettings.autoUpdateWindow
    && !isHourInAutoUpdateWindow(new Date().getHours(), initialSettings.autoUpdateWindow)
  ) {
    return 'outside-update-window';
  }
  const hasBusyTasksNow = await hasBusyTasks();
  if (isSleepWorkHeld()) return 'busy';

  const currentSettings = readAutoUpdateSettings();
  const enabled = currentSettings.autoRelaunchOnIdle;
  const dev = isDev();
  const status = currentStatus;
  const relaunching = isRelaunching || autoRelaunchInProgress;
  const nowMs = Date.now();
  if (hasBusyTasksNow) {
    lastBusyAtMs = nowMs;
    return 'busy';
  }
  if (!enabled) return 'disabled';
  if (dev) return 'dev';
  if (status !== 'ready') return 'not-ready';
  if (hasUserActionInstallBlocker()) return 'not-ready';
  if (relaunching) return 'relaunching';

  return getAutoRelaunchBlockReason({
    enabled,
    isDev: dev,
    status,
    isRelaunching: relaunching,
    hasBusyTasks: hasBusyTasksNow,
    idleTimeSeconds: readSystemIdleTimeSeconds(),
    idleState: readSystemIdleState(),
    nowMs,
    lastBusyAtMs,
    lastResumeAtMs,
    requiresInteractiveAuth: !supportsUnattendedAppUpdate(),
    autoUpdateWindow: currentSettings.autoUpdateWindow,
  });
}

export async function readIdleInstallBlockReasonForPeer(
  requesterDeviceId?: string,
  targetVersion?: string,
): Promise<AutoRelaunchBlockReason | null> {
  if (isSleepWorkHeld()) return 'busy';
  if (await hasBusyTasks(requesterDeviceId)) {
    lastTaskBusyAtMs = Date.now();
    return 'busy';
  }
  if (isSleepWorkHeld()) return 'busy';
  if (isInterruptedMacUpdateForPeerTarget(targetVersion)) return 'not-ready';
  return getAutoRelaunchBlockReason({
    enabled: true,
    isDev: false,
    status: 'ready',
    isRelaunching: false,
    hasBusyTasks: false,
    idleTimeSeconds: readSystemIdleTimeSeconds(),
    idleState: readSystemIdleState(),
    nowMs: Date.now(),
    lastBusyAtMs: lastTaskBusyAtMs,
    lastResumeAtMs,
    requiresInteractiveAuth: !supportsUnattendedAppUpdate(),
  });
}

function readScheduledRelaunch(): ScheduledRelaunchSetting | null {
  return parseScheduledRelaunch(readAutoUpdateSettings().scheduledRelaunch);
}

function getScheduledRelaunchBlockReasonForCurrentState(): AutoRelaunchBlockReason | null {
  return getScheduledRelaunchBlockReason({
    enabled: readScheduledRelaunch() !== null,
    isDev: isDev(),
    status: currentStatus,
    hasUserActionInstallBlocker: hasUserActionInstallBlocker(),
    isRelaunching: isRelaunching || autoRelaunchInProgress,
    requiresInteractiveAuth: !canApplyUnattendedAppUpdateNow(),
  });
}

async function getStartupRelaunchBlockReason(): Promise<AutoRelaunchBlockReason | null> {
  if (isSleepWorkHeld()) return 'busy';
  if (isDev()) return 'dev';
  if (currentStatus !== 'ready') return 'not-ready';
  if (hasUserActionInstallBlocker()) return 'not-ready';
  if (isRelaunching || autoRelaunchInProgress) return 'relaunching';
  if (!canApplyUnattendedAppUpdateNow()) return 'interactive-auth';
  return null;
}

async function buildStartupReadyReply(version: string | undefined): Promise<{
  hasUpdate: true;
  action: 'relaunch' | 'none';
  version: string | undefined;
}> {
  if (!ensureWindowsUpdaterPrerequisites()) {
    return { hasUpdate: true, action: 'none', version };
  }
  const blockReason = await getStartupRelaunchBlockReason();
  if (blockReason) {
    lastAutoRelaunchBlockReason = blockReason;
    log.info(
      'startup update relaunch deferred (%s); patch v%s remains ready',
      blockReason,
      version ?? '<unknown>',
    );
    return { hasUpdate: true, action: 'none', version };
  }
  return { hasUpdate: true, action: 'relaunch', version };
}

interface AutoRelaunchRequestResult {
  accepted: boolean;
  blockReason?: AutoRelaunchBlockReason;
}

type AutoRelaunchPolicy = 'idle' | 'startup' | 'scheduled';

function holdScheduledRelaunchForSleep(stage: 'due' | 'request' | 'apply'): boolean {
  return holdSleepDecision('would-hold', { source: 'scheduled-relaunch', stage });
}

async function readAutoRelaunchBlockReason(policy: AutoRelaunchPolicy): Promise<AutoRelaunchBlockReason | null> {
  if (policy === 'startup') return getStartupRelaunchBlockReason();
  if (policy === 'scheduled') {
    if (holdScheduledRelaunchForSleep('request')) return 'busy';
    return getScheduledRelaunchBlockReasonForCurrentState();
  }
  return getAutoRelaunchBlockReasonForCurrentState();
}

async function requestAutoRelaunch(
  reason: string,
  theme: 'light' | 'dark',
  policy: AutoRelaunchPolicy = 'idle',
): Promise<AutoRelaunchRequestResult> {
  if (betaReleaseInProgress) return { accepted: false, blockReason: 'busy' };
  autoRelaunchDecisionDepth += 1;
  try {
    const blockReason = await readAutoRelaunchBlockReason(policy);
    if (blockReason && policy === 'scheduled') {
      log.info('scheduled relaunch blocked (%s)', blockReason);
      return { accepted: false, blockReason };
    }
    if (blockReason) {
      if (blockReason !== lastAutoRelaunchBlockReason) {
        lastAutoRelaunchBlockReason = blockReason;
        if (readAutoUpdateSettings().autoRelaunchOnIdle && currentStatus === 'ready') {
          log.info('auto relaunch blocked (%s)', blockReason);
        }
      }
      return { accepted: false, blockReason };
    }

    if (syncObservedUpdateChannel()) {
      log.info('auto relaunch aborted — shared update channel changed');
      markCommittedChannelChangeInvalidation();
      return { accepted: false, blockReason: 'not-ready' };
    }

    if (shouldAbortStagedPatchApply()) {
      log.info('auto relaunch aborted — update channel changed during eligibility check');
      return { accepted: false, blockReason: 'not-ready' };
    }

    if (!readyFilePath || !updatePackageExists(readyFilePath)) {
      log.info('auto relaunch aborted — staged patch disappeared during eligibility check');
      return { accepted: false, blockReason: 'not-ready' };
    }

    if (isSleepWorkHeld()) return { accepted: false, blockReason: 'busy' };
    if (hasUserActionInstallBlocker()) return { accepted: false, blockReason: 'not-ready' };
    lastAutoRelaunchBlockReason = null;
    autoRelaunchInProgress = true;
    log.info('auto relaunch conditions met (%s), applying update v%s', reason, readyVersion ?? '<unknown>');
    void executeRelaunch(theme, { autoPolicy: policy });
    return { accepted: true };
  } finally {
    autoRelaunchDecisionDepth = Math.max(0, autoRelaunchDecisionDepth - 1);
    if (autoRelaunchDecisionDepth === 0 && !isRelaunching && !autoRelaunchInProgress) {
      flushDeferredStagedPatchClear();
    }
  }
}

async function evaluateAutoRelaunch(reason: string): Promise<void> {
  await requestAutoRelaunch(reason, resolvedRelaunchTheme);
}

function markRecentResume(): void {
  lastResumeAtMs = Date.now();
}

function markRecentBusyActivity(source: UpdateBusySource = 'task'): void {
  lastBusyAtMs = Date.now();
  if (source === 'task') lastTaskBusyAtMs = lastBusyAtMs;
}

function handlePowerMonitorActivity(): void {
  markRecentResume();
  void evaluateAutoRelaunch('power-activity');
}

function cancelScheduledRelaunchPrompt(): void {
  scheduledRelaunchPrompt?.abort();
  scheduledRelaunchPrompt = null;
  scheduledRelaunchPromptKey = null;
}

function currentScheduledRelaunchKey(): string | null {
  const setting = readScheduledRelaunch();
  return setting ? scheduledRelaunchSettingKey(setting) : null;
}

function handlePowerMonitorSuspend(): void {
  lastSuspendAtMs = Date.now();
  if (scheduledRelaunchPrompt) log.info('scheduled relaunch countdown cancelled because the computer is going to sleep');
  cancelScheduledRelaunchPrompt();
}

async function runScheduledRelaunch(): Promise<void> {
  if (scheduledRelaunchPrompt) return;
  const blockReason = getScheduledRelaunchBlockReasonForCurrentState();
  if (blockReason) {
    log.info('scheduled relaunch skipped for today (%s)', blockReason);
    return;
  }
  const controller = new AbortController();
  const startedKey = currentScheduledRelaunchKey();
  scheduledRelaunchPrompt = controller;
  scheduledRelaunchPromptKey = startedKey;
  try {
    log.info('scheduled relaunch countdown started for update v%s', readyVersion ?? '<unknown>');
    const countdownStartedAtMs = Date.now();
    const outcome = await promptScheduledRelaunch({
      window: getScheduledRelaunchPromptWindow(),
      countdownMs: SCHEDULED_RELAUNCH_COUNTDOWN_MS,
      signal: controller.signal,
    });
    if (outcome === 'skip-today' || outcome === 'aborted') {
      log.info('scheduled relaunch not applied today (%s)', outcome);
      return;
    }
    if (outcome === 'countdown-elapsed' && sleptDuringScheduledRelaunchCountdown(countdownStartedAtMs, Date.now())) {
      log.info('scheduled relaunch not applied today — the computer slept during the countdown');
      return;
    }
    if (currentScheduledRelaunchKey() !== startedKey) {
      log.info('scheduled relaunch not applied — the schedule changed during the countdown');
      return;
    }
    await requestAutoRelaunch(`scheduled-${outcome}`, resolvedRelaunchTheme, 'scheduled');
  } catch (err) {
    log.warn('scheduled relaunch failed', { error: err instanceof Error ? err.message : String(err) });
  } finally {
    if (scheduledRelaunchPrompt === controller) {
      scheduledRelaunchPrompt = null;
      scheduledRelaunchPromptKey = null;
    }
  }
}

function evaluateScheduledRelaunch(nowMs = Date.now()): void {
  const previousArm = scheduledRelaunchArm;
  const step = stepScheduledRelaunch(previousArm, readScheduledRelaunch(), nowMs, { suspendedAtMs: lastSuspendAtMs });
  scheduledRelaunchArm = step.arm;
  if (step.arm && step.arm.dueAtMs !== previousArm?.dueAtMs) {
    log.info('scheduled relaunch armed for %s', new Date(step.arm.dueAtMs).toString());
  }
  if (step.decision === 'missed' || (step.decision === 'fire' && holdScheduledRelaunchForSleep('due'))) {
    log.info('scheduled relaunch time passed while the computer was asleep or Cindy was not checking; waiting for the next selected day');
  } else if (step.decision === 'fire') {
    void runScheduledRelaunch();
  }
}

function syncScheduledRelaunchSetting(): void {
  if (scheduledRelaunchPrompt && currentScheduledRelaunchKey() !== scheduledRelaunchPromptKey) {
    log.info('scheduled relaunch countdown cancelled because the schedule changed');
    cancelScheduledRelaunchPrompt();
  }
  if (autoRelaunchPollTimer) evaluateScheduledRelaunch();
}

function startAutoRelaunchPoller(): void {
  if (autoRelaunchPollTimer || isDev()) return;
  evaluateScheduledRelaunch();
  autoRelaunchPollTimer = setInterval(() => {
    void evaluateAutoRelaunch('poll');
    evaluateScheduledRelaunch();
  }, AUTO_RELAUNCH_POLL_INTERVAL_MS);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

interface UpdateProgressPayload {
  progress: number;
  received: number;
  total: number;
  speed?: string;
  failed?: boolean;
  error?: string;
  download?: DownloadProgress;
}

function createUpdateProgressBroadcaster() {
  let lastProgress: number | undefined;
  let lastPhase: DownloadProgress['phase'] | undefined;
  return (payload: UpdateProgressPayload) => {
    const phase = payload.failed ? 'failed' : payload.download?.phase;
    if (payload.progress !== lastProgress || phase !== lastPhase) {
      lastProgress = payload.progress;
      lastPhase = phase;
      log.info(
        '[diag] broadcastUpdateProgress p=%d recv=%d total=%d failed=%s',
        payload.progress,
        payload.received,
        payload.total,
        payload.failed === true ? 'yes' : 'no',
      );
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send('app-update-progress', payload);
      }
    }
  };
}

const PATCH_INFO_FILE = 'patch-info.json';
const UPDATE_LOCK_FILE = '.updating';

export function getUpdateStatus(): UpdateStatus {
  return currentStatus;
}

export function isUpdateRelaunchImminent(): boolean {
  return isRelaunching || autoRelaunchInProgress;
}

export function setUpdateAutoRelaunchBusyProbe(probe: UpdateBusyProbe): void {
  busyProbe = probe;
  void evaluateAutoRelaunch('busy-probe-installed');
}

export function notifyUpdateAutoRelaunchBusyStateChanged(source?: UpdateBusySource): void {
  markRecentBusyActivity(source);
}

export function getUpdateLockPath(): string {
  return path.join(getUpdatesDir(), UPDATE_LOCK_FILE);
}

export function readReloginFlag(): ReloginFlag | null {
  const flagPath = getReloginFlagPath();
  try {
    if (!fs.existsSync(flagPath)) return null;
    const raw = fs.readFileSync(flagPath, 'utf-8');
    const parsed = JSON.parse(raw) as ReloginFlag;
    if (parsed && typeof parsed.version === 'string' && parsed.version) {
      return parsed;
    }
  } catch (err) {
    log.error('readReloginFlag failed:', err);
  }
  return null;
}

export function clearReloginFlag(): void {
  try {
    fs.unlinkSync(getReloginFlagPath());
  } catch {
  }
}

function readPatchInfo(updatesDir: string): PatchInfo | undefined {
  try {
    const raw = fs.readFileSync(path.join(updatesDir, PATCH_INFO_FILE), 'utf-8');
    const patchInfo = JSON.parse(raw) as PatchInfo | null;
    if (
      typeof patchInfo?.version !== 'string' ||
      !patchInfo.version ||
      typeof patchInfo.fileName !== 'string' ||
      !patchInfo.fileName
    ) {
      return undefined;
    }
    return patchInfo;
  } catch {
    return undefined;
  }
}

function readInterruptedMacPatch(): { version: string; fileName: string; applyAttempts: number } | undefined {
  const patchInfo = readPatchInfo(path.join(app.getPath('userData'), 'updates'));
  const applyAttempts = patchInfo?.applyAttempts;
  if (!patchInfo || patchInfo.enableBeta !== observedEnableBeta
    || typeof applyAttempts !== 'number' || !Number.isSafeInteger(applyAttempts) || applyAttempts <= 0
    || appUpdateRelation(patchInfo.version, patchInfo.targetArch) !== 'newer') return undefined;
  return { version: patchInfo.version, fileName: patchInfo.fileName, applyAttempts };
}

function isInterruptedMacArchiveSetAside(archivePath: string): boolean {
  return process.platform === 'darwin'
    && fs.existsSync(partPath(archivePath))
    && readInterruptedMacPatch()?.fileName === path.basename(archivePath);
}

function setAsideMacArchive(archivePath: string): boolean {
  try {
    deleteMeta(archivePath);
    fs.renameSync(archivePath, partPath(archivePath));
  } catch (err) {
    log.warn('could not set aside the update archive (code=%s)', (err as NodeJS.ErrnoException)?.code ?? 'unknown');
  }
  return !fs.existsSync(archivePath);
}

async function reclaimMacArchive(archivePath: string, sha256: string): Promise<void> {
  const setAside = partPath(archivePath);
  if (process.platform !== 'darwin' || fs.existsSync(archivePath)
    || !fs.existsSync(setAside) || readMeta(archivePath)) return;
  try {
    if (await computeHash(setAside) === sha256) fs.renameSync(setAside, archivePath);
  } catch (err) {
    log.warn('could not reclaim the update archive (code=%s)', (err as NodeJS.ErrnoException)?.code ?? 'unknown');
  }
}

function restoreInterruptedMacUpdate(): void {
  const patchInfo = readInterruptedMacPatch();
  if (!patchInfo) return;

  rememberInterruptedMacUpdate(patchInfo.version, updateChannelEpoch, patchInfo.applyAttempts);
  log.warn('macOS update v%s incomplete, waiting for explicit installation', patchInfo.version);
}

function checkExistingPatch(): {
  action: 'relaunch' | 'check' | 'none';
  version?: string;
  targetArch?: string;
} {
  if (isCindyPersonalRuntime()) return { action: 'none' };
  const updatesDir = getUpdatesDir();
  const patchInfo = readPatchInfo(updatesDir);
  if (!patchInfo) return { action: 'check' };

  const patchFilePath = path.join(updatesDir, patchInfo.fileName);
  if (!updatePackageExists(patchFilePath)) {
    if (!isInterruptedMacArchiveSetAside(patchFilePath)) removePatchInfo();
    return { action: 'check' };
  }

  const currentEnableBeta = readObservedEnableBetaFromDisk();
  if (typeof patchInfo.enableBeta === 'boolean' && patchInfo.enableBeta !== currentEnableBeta) {
    log.info(
      'discarding staged patch v%s from another update channel (patch=%s current=%s)',
      patchInfo.version,
      patchInfo.enableBeta ? 'beta' : 'release',
      currentEnableBeta ? 'beta' : 'release',
    );
    discardExistingPatch(patchInfo, patchFilePath, true);
    return { action: 'check' };
  }

  const currentVersion = app.getVersion();
  const versionRelation = appUpdateRelation(patchInfo.version, patchInfo.targetArch);
  if (versionRelation === 'same') {
    discardExistingPatch(patchInfo, patchFilePath, false);
    return { action: 'check' };
  }
  if (versionRelation !== 'newer') {
    log.warn(
      'discarding non-upgrade staged patch: current=%s patch=%s relation=%s',
      currentVersion,
      patchInfo.version,
      versionRelation,
    );
    discardExistingPatch(patchInfo, patchFilePath, true);
    return { action: 'check' };
  }

  const attempts = patchInfo.applyAttempts ?? 0;
  if (process.platform === 'darwin' && attempts > 0) {
    rememberInterruptedMacUpdate(patchInfo.version, updateChannelEpoch, attempts);
    log.warn('macOS update v%s incomplete, waiting for explicit installation', patchInfo.version);
  } else if (attempts >= 3) {
    log.error(
      'Patch v%s failed to apply %d times — giving up, clearing patch',
      patchInfo.version, attempts,
    );
    removeUpdatePackage(patchFilePath);
    removePatchInfo();
    return { action: 'check' };
  }

  readyVersion = patchInfo.version;
  readyFilePath = patchFilePath;
  readyChannelEpoch = updateChannelEpoch;
  readyTargetArch = patchInfo.targetArch;
  return { action: 'relaunch', version: patchInfo.version, targetArch: patchInfo.targetArch };
}

function writePatchInfo(info: PatchInfo): void {
  try {
    fs.writeFileSync(
      path.join(getUpdatesDir(), PATCH_INFO_FILE),
      JSON.stringify(info),
    );
  } catch (err) {
    log.error('writePatchInfo failed:', err);
  }
}

function removePatchInfo(): void {
  try { fs.unlinkSync(path.join(getUpdatesDir(), PATCH_INFO_FILE)); } catch { }
}

function discardExistingPatch(
  patchInfo: PatchInfo,
  patchFilePath: string,
  clearMatchingReloginFlag: boolean,
): void {
  removeUpdatePackage(patchFilePath);
  removePatchInfo();
  if (!clearMatchingReloginFlag) return;
  const flag = readReloginFlag();
  if (flag?.version === patchInfo.version) {
    clearReloginFlag();
  }
}

function isUpdateApplyCommitted(): boolean {
  return isRelaunching || autoRelaunchInProgress;
}

function invalidateInFlightChannelDownloads(): void {
  updateChannelEpoch += 1;
  clearCachedManifest();
}

function readObservedEnableBetaFromDisk(): boolean {
  return (
    supportsBetaUpdateChannel(process.platform, process.arch) &&
    readUpdateChannelSettings().enableBeta
  );
}

function restoreObservedEnableBetaFromDisk(): boolean {
  const enableBeta = readObservedEnableBetaFromDisk();
  const changed = enableBeta !== observedEnableBeta;
  observedEnableBeta = enableBeta;
  return changed;
}

function syncObservedUpdateChannel(): boolean {
  if (pendingChannelChangeHolds > 0) return false;
  const enableBeta = readObservedEnableBetaFromDisk();
  if (enableBeta === observedEnableBeta) return false;
  observedEnableBeta = enableBeta;
  invalidateInFlightChannelDownloads();
  return true;
}

function shouldAbortStagedPatchApply(): boolean {
  if (pendingChannelChangeHolds > 0) return true;
  if (!deferredStagedPatch) return false;
  return !isCurrentPatchNewerThanDeferred(deferredStagedPatch);
}

function rememberDeferredStagedPatch(): void {
  deferredStagedPatch = {
    path: readyFilePath ?? deferredStagedPatch?.path,
    epoch: readyChannelEpoch ?? deferredStagedPatch?.epoch,
  };
}

function markCommittedChannelChangeInvalidation(): void {
  committedChannelChangeInvalidation = true;
  rememberDeferredStagedPatch();
}

function clearChannelChangeInvalidation(): void {
  pendingChannelChangeHolds = 0;
  committedChannelChangeInvalidation = false;
  deferredStagedPatch = undefined;
}

function holdStagedPatchForPendingChannelChange(): void {
  pendingChannelChangeHolds += 1;
  rememberDeferredStagedPatch();
}

function releasePendingChannelChangeHold(): void {
  pendingChannelChangeHolds = Math.max(0, pendingChannelChangeHolds - 1);
  if (pendingChannelChangeHolds === 0 && !committedChannelChangeInvalidation) {
    deferredStagedPatch = undefined;
  }
}

function abandonPendingChannelChangeHold(): void {
  if (restoreObservedEnableBetaFromDisk()) {
    commitPendingChannelChange();
    return;
  }
  releasePendingChannelChangeHold();
}

function commitPendingChannelChange(): void {
  pendingChannelChangeHolds = Math.max(0, pendingChannelChangeHolds - 1);
  markCommittedChannelChangeInvalidation();
}

function isCurrentPatchNewerThanDeferred(
  stale: { path?: string; epoch?: number },
): boolean {
  if (readyChannelEpoch != null && stale.epoch != null) {
    return readyChannelEpoch > stale.epoch;
  }
  return Boolean(readyFilePath && readyFilePath !== stale.path);
}

function discardStagedPatchFiles(): void {
  if (isUpdateApplyCommitted()) {
    log.info('skipping staged patch discard — update apply already in flight');
    return;
  }
  if (autoRelaunchDecisionDepth > 0) {
    rememberDeferredStagedPatch();
    removePatchInfo();
    log.info('deferring staged patch discard until auto-relaunch eligibility settles');
    return;
  }
  const discardedVersion = readyVersion;
  if (readyFilePath) removeUpdatePackage(readyFilePath);
  readyVersion = undefined;
  readyFilePath = undefined;
  readyChannelEpoch = undefined;
  readyTargetArch = undefined;
  linuxStagedDebSha256 = null;
  linuxStagedDebSize = null;
  removePatchInfo();
  const flag = discardedVersion ? readReloginFlag() : null;
  if (flag?.version === discardedVersion) {
    clearReloginFlag();
  }
  if (
    currentStatus === 'ready' ||
    currentStatus === 'superseding' ||
    currentStatus === 'downloading'
  ) {
    setStatus('idle');
  }
}

function flushDeferredStagedPatchClear(): void {
  if (!deferredStagedPatch) return;
  if (isUpdateApplyCommitted() || autoRelaunchDecisionDepth > 0) return;
  if (pendingChannelChangeHolds > 0) return;
  const stale = deferredStagedPatch;
  if (currentStatus === 'downloading' || currentStatus === 'superseding') {
    if (readyChannelEpoch === stale.epoch) {
      readyVersion = undefined;
      readyFilePath = undefined;
      readyChannelEpoch = undefined;
      readyTargetArch = undefined;
    }
    return;
  }
  clearChannelChangeInvalidation();
  if (isCurrentPatchNewerThanDeferred(stale)) {
    log.info('keeping newer staged patch after deferred channel-change clear');
    if (stale.path && stale.path !== readyFilePath) removeUpdatePackage(stale.path);
    return;
  }
  discardStagedPatchFiles();
}

function discardUnappliedStagedPatchForChannelRelaunch(): void {
  if (isUpdateApplyCommitted()) return;
  clearChannelChangeInvalidation();
  discardStagedPatchFiles();
}

function clearStagedPatch(): void {
  if (isUpdateApplyCommitted()) {
    log.info('skipping staged patch clear — update apply already in flight');
    return;
  }
  if (autoRelaunchDecisionDepth > 0) {
    rememberDeferredStagedPatch();
    invalidateInFlightChannelDownloads();
    removePatchInfo();
    log.info('deferring staged patch clear until auto-relaunch eligibility settles');
    return;
  }
  invalidateInFlightChannelDownloads();
  discardStagedPatchFiles();
}

function incrementApplyAttempts(): number | undefined {
  const infoPath = path.join(getUpdatesDir(), PATCH_INFO_FILE);
  let applyAttempts: number | undefined;
  try {
    const raw = fs.readFileSync(infoPath, 'utf-8');
    const info = JSON.parse(raw) as PatchInfo;
    applyAttempts = (info.applyAttempts ?? 0) + 1;
    info.applyAttempts = applyAttempts;
    fs.writeFileSync(infoPath, JSON.stringify(info));
    log.info('applyAttempts incremented to %d for v%s', applyAttempts, info.version);
  } catch (err) {
    log.error('incrementApplyAttempts failed:', err);
  }
  return applyAttempts;
}

function sweepStaleUpdateTempDirs(): void {
  const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
  const tmp = os.tmpdir();
  const now = Date.now();
  let swept = 0;
  let entries: string[];
  try {
    entries = fs.readdirSync(tmp);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith('cindy-update') && !name.startsWith('xdt-update')) continue;
    const full = path.join(tmp, name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    const ageMs = now - stat.mtimeMs;
    if (ageMs < MAX_AGE_MS) continue;
    try {
      if (stat.isDirectory()) {
        fs.rmSync(full, { recursive: true, force: true });
      } else {
        fs.unlinkSync(full);
      }
      swept++;
      log.info(
        'sweep removed stale %s (age %dd)',
        maskPath(full),
        Math.floor(ageMs / (24 * 60 * 60 * 1000)),
      );
    } catch {
    }
  }
  if (swept > 0) {
    log.info('sweep cleaned %d stale temp entries', swept);
  }
}

function cleanOldFiles(keepFileName: string): void {
  try {
    cleanOldUpdateFiles(getUpdatesDir(), keepFileName, [PATCH_INFO_FILE, UPDATE_LOCK_FILE]);
    if (process.platform === 'darwin') removeOldUpdateParts(getUpdatesDir(), keepFileName);
  } catch { }
}

function isMacAppTranslocated(): boolean {
  return !isDev() && process.platform === 'darwin' && !app.isInApplicationsFolder();
}

let requiresManagedHost = false;
const hostlessPackageHashes = new Set<string>();

function resolveUpdateAsset(manifest: Manifest): PlatformAsset | undefined {
  const asset = resolveManifestAsset(manifest);
  if (!asset || !requiresManagedHost) return asset;
  if (asset.managedHost === true && !hostlessPackageHashes.has(asset.sha256.toLowerCase())) return asset;
  log.warn('ignoring update %s: this computer needs a package with the managed Host', asset.file);
  return undefined;
}

function resolveManifestAsset(manifest: Manifest): PlatformAsset | undefined {
  if (process.platform === 'linux') {
    const installer = manifest.app.installer;
    if (!installer?.file || !installer.sha256) return undefined;
    if (!installer.file.toLowerCase().endsWith('.deb')) {
      log.error('Linux installer is not a .deb, refusing in-app update: %s', installer.file);
      return undefined;
    }
    return installer;
  }
  return manifest.app.hotfix;
}

export type CheckForUpdateResult =
  | 'ready'
  | 'manifest_failed'
  | 'download_failed'
  | 'manual_download'
  | 'idle';

let inFlightCheck: Promise<CheckForUpdateResult> | null = null;

export async function checkForUpdate(
  manifestOverride?: Manifest | null,
): Promise<CheckForUpdateResult> {
  if (betaReleaseInProgress) return 'idle';
  if (inFlightCheck) {
    log.info('checkForUpdate() in-flight — reusing existing promise');
    return inFlightCheck;
  }
  inFlightCheck = doCheckForUpdate(manifestOverride);
  try {
    return await inFlightCheck;
  } finally {
    inFlightCheck = null;
  }
}

export function isVersionlessAppVersion(version: string): boolean {
  return version === '0.0.0' || version.startsWith('0.0.0-');
}

async function doCheckForUpdate(manifestOverride?: Manifest | null): Promise<CheckForUpdateResult> {
  if (isCindyPersonalRuntime()) return 'idle';
  log.info('checkForUpdate() called, currentStatus=%s', currentStatus);
  if (syncObservedUpdateChannel()) {
    log.info('shared update channel changed — discarding staged patch before check');
    clearStagedPatch();
    return 'idle';
  }
  const channelEpochAtStart = updateChannelEpoch;
  const channelEnableBetaAtStart = observedEnableBeta;

  if (isVersionlessAppVersion(app.getVersion())) {
    log.info('Versionless build (placeholder %s) — in-app update disabled', app.getVersion());
    currentStatus = 'idle';
    return 'idle';
  }

  const wasReady = currentStatus === 'ready';
  const previousReadyVersion = wasReady ? readyVersion : undefined;
  const previousReadyFilePath = wasReady ? readyFilePath : undefined;
  const previousReadyChannelEpoch = wasReady ? readyChannelEpoch : undefined;
  const previousReadyTargetArch = wasReady ? readyTargetArch : undefined;

  if (!wasReady) {
    setStatus('checking');
  }

  const manifest = manifestOverride ?? await fetchAppUpdateManifest();
  if (
    wasReady && (
      currentStatus !== 'ready' || readyVersion !== previousReadyVersion
      || readyFilePath !== previousReadyFilePath || readyChannelEpoch !== previousReadyChannelEpoch
    )
  ) {
    log.info('staged patch changed while checking for updates — abandoning stale check result');
    return 'idle';
  }
  if (!manifest) {
    log.info('Manifest fetch failed');
    if (!wasReady) currentStatus = 'idle';
    return 'manifest_failed';
  }

  const latestVersion = manifest.app.version;
  const currentVersion = app.getVersion();
  log.info('Version check: current=%s, latest=%s, ready=%s', currentVersion, latestVersion, previousReadyVersion ?? '<none>');

  const targetArch = getAppUpdateTargetArch(manifest);
  if (targetArch) log.info('Rosetta-translated x64 build: checking the %s native package', targetArch);
  const versionRelation = appUpdateRelation(latestVersion, targetArch);
  if (versionRelation === 'invalid') {
    log.error(
      'Refusing app update because version comparison is invalid: current=%s latest=%s',
      currentVersion,
      latestVersion,
    );
    if (wasReady) {
      discardStagedPatchFiles();
    } else {
      currentStatus = 'idle';
    }
    return 'manifest_failed';
  }
  if (versionRelation === 'same') {
    log.info('Versions match, no update needed');
    if (wasReady) {
      log.info('Discarding staged patch because the current manifest no longer advertises an upgrade');
      discardStagedPatchFiles();
    } else {
      currentStatus = 'idle';
    }
    return 'idle';
  }
  if (versionRelation === 'older') {
    log.warn(
      'Skipping app downgrade from %s to %s',
      currentVersion,
      latestVersion,
    );
    if (wasReady) {
      discardStagedPatchFiles();
    } else {
      currentStatus = 'idle';
    }
    return 'idle';
  }

  const asset = resolveUpdateAsset(manifest);
  if (!asset) {
    log.info(process.platform === 'linux' ? 'No installer in Linux manifest' : 'No hotfix in manifest');
    if (wasReady) {
      discardStagedPatchFiles();
    } else {
      currentStatus = 'idle';
    }
    return 'idle';
  }

  if (wasReady && latestVersion === previousReadyVersion && targetArch === previousReadyTargetArch) {
    log.info('Ready patch v%s still matches latest — no superseding needed', previousReadyVersion);
    return 'ready';
  }

  log.info('Update available: %s → %s (wasReady=%s)', currentVersion, latestVersion, wasReady);

  const updateParts = process.platform === 'darwin' && !targetArch
    && getInterruptedMacApplyAttempts(latestVersion, channelEpochAtStart) === undefined
    ? resolveUpdateParts(asset) : undefined;
  const fullFileName = path.basename(asset.file);
  let fileName = updateParts?.packageName ?? fullFileName;

  downloadingVersion = latestVersion;
  lastDownloadProgress = undefined;
  if (!wasReady) {
    cleanOldFiles(fileName);
    setStatus('downloading', { version: latestVersion, progress: 0 });
  } else {
    setStatus('superseding', { version: previousReadyVersion });
  }

  let lastReceived = 0;
  let lastTotal = !updateParts && typeof asset.size === 'number' ? asset.size : 0;
  let lastSpeed: string | undefined;
  let lastBar = 0;
  const broadcastUpdateProgress = createUpdateProgressBroadcaster();
  let pendingBytes = false;
  const pushProgress = (download: DownloadProgress, speed?: string) => {
    pendingBytes = false;
    broadcastUpdateProgress({
      progress: lastBar,
      received: lastReceived,
      total: lastTotal,
      speed,
      download,
    });
  };
  const reporter = createDownloadProgressReporter({
    initialPhase: 'downloading',
    total: lastTotal > 0 ? lastTotal : null,
    emit: (download) => {
      lastDownloadProgress = download;
      if (download.phase === 'downloading') pendingBytes = true;
      else if (download.phase !== 'completed') pushProgress(download);
    },
  });
  lastDownloadProgress = reporter.snapshot();

  if (!wasReady) {
    broadcastUpdateProgress({
      progress: 0,
      received: 0,
      total: lastTotal,
      download: reporter.snapshot(),
    });
  }

  const normalizer = new ProgressNormalizer({
    onIpc: (progress) => {
      if (!wasReady) {
        broadcastStatus({
          status: 'downloading',
          version: latestVersion,
          downloadingVersion: latestVersion,
          progress,
        });
      }
      lastBar = progress;
      pushProgress(reporter.snapshot(), lastSpeed);
    },
  });

  let finishedBytes = 0;
  let wantedBytes = updateParts ? 0 : undefined;
  const downloadFile = (file: { file: string; sha256: string; size?: number }, targetPath: string) =>
    download({
      url: `${getBaseUrl()}/${file.file}`,
      targetPath,
      sha256: file.sha256.toLowerCase(),
      expectedSize: typeof file.size === 'number' ? file.size : undefined,
      onProgress: (event) => {
        if (wantedBytes === 0) return;
        const loaded = finishedBytes + event.loaded;
        const e = wantedBytes === undefined
          ? event
          : { ...event, loaded, total: wantedBytes, percent: loaded / wantedBytes * 100 };
        lastReceived = e.loaded;
        if (e.total !== null) lastTotal = e.total;
        lastSpeed = e.speedBps > 0 ? `${formatBytes(e.speedBps)}/s` : undefined;
        reporter.callbacks.onProgress(e);
        lastDownloadProgress = reporter.snapshot();
        normalizer.handle(e);
        if (pendingBytes) pushProgress(lastDownloadProgress, lastSpeed);
      },
      onRetry: (e) => {
        log.warn(
          'downloader retry attempt %d in %dms (%s)',
          e.attempt, e.delayMs, e.cause.message,
        );
        reporter.callbacks.onRetry(e);
      },
      onVerifying: wantedBytes === undefined ? reporter.callbacks.onVerifying : undefined,
      onResume: (e) => {
        log.info(
          'downloader resume from %d / %s bytes',
          e.fromBytes, e.totalBytes ?? '?',
        );
      },
      logger: {
        debug: (m, meta) => { void meta; void m; },
        info: (m, meta) => log.info(m, meta ?? ''),
        warn: (m, meta) => log.warn(m, meta ?? ''),
        error: (m, meta) => log.error(m, meta ?? ''),
      },
    });

  try {
    const small = updateParts && await stageUpdateParts({
      parts: updateParts,
      fullSize: asset.size,
      updatesDirectory: getUpdatesDir(),
      installedApp: installedMacAppPath(),
      version: latestVersion,
      needsManagedHost: requiresManagedHost,
      download: async (part, targetPath) => {
        await downloadFile({ ...part, file: `${updateParts.directory}/${part.file}` }, targetPath);
        finishedBytes += part.size;
      },
      onTotal: (bytes) => { wantedBytes = bytes; },
      onVerifying: reporter.callbacks.onVerifying,
    });
    if (updateParts && !small) {
      fileName = fullFileName;
      finishedBytes = 0;
      wantedBytes = undefined;
      lastReceived = 0;
      lastTotal = asset.size;
      lastBar = 0;
      normalizer.reset();
      reporter.reset('downloading', asset.size);
    }
    const destPath = path.join(getUpdatesDir(), fileName);
    if (!small) await reclaimMacArchive(destPath, asset.sha256.toLowerCase());
    const result = small ?? await downloadFile(asset, destPath);

    normalizer.flush();
    reporter.setPhase('completed');
    broadcastUpdateProgress({
      progress: 100,
      received: result.size,
      total: result.size,
      download: reporter.snapshot(),
    });

    if (wasReady) {
      cleanOldFiles(fileName);
    }

    if (channelEpochAtStart !== updateChannelEpoch) {
      log.info('update channel changed during download — discarding patch v%s', latestVersion);
      removeUpdatePackage(destPath);
      setStatus('idle');
      return 'idle';
    }

    const requireRelogin = manifest.app.requireRelogin === true
      && compareAppUpdateVersions(latestVersion, currentVersion) === 'newer';
    const applyAttempts = getInterruptedMacApplyAttempts(latestVersion, channelEpochAtStart);
    writePatchInfo({
      version: latestVersion,
      fileName,
      sha256: small?.sha256 ?? asset.sha256.toLowerCase(),
      requireRelogin,
      enableBeta: channelEnableBetaAtStart,
      ...(applyAttempts === undefined ? {} : { applyAttempts }),
      ...(targetArch ? { targetArch } : {}),
    });
    if (requireRelogin) {
      writeReloginFlag(latestVersion);
    }
    readyVersion = latestVersion;
    readyFilePath = result.path;
    readyChannelEpoch = updateChannelEpoch;
    readyTargetArch = targetArch;
    linuxStagedDebSha256 = normalizeLinuxDebSha256(asset.sha256 ?? '');
    linuxStagedDebSize = typeof asset.size === 'number' && asset.size > 0 ? asset.size : null;
    setStatus('ready', { version: latestVersion });
    return 'ready';
  } catch (err) {
    if (err instanceof DownloadError) {
      log.warn(
        'download failed: code=%s message=%s',
        err.code, err.message,
      );
    } else {
      log.error('unexpected download error:', err);
    }

    if (wasReady) {
      const staleChannelPatch =
        channelEpochAtStart !== updateChannelEpoch ||
        (previousReadyChannelEpoch != null && previousReadyChannelEpoch !== updateChannelEpoch);
      if (staleChannelPatch) {
        log.info('update channel changed during superseding download — not restoring stale patch');
        if (previousReadyFilePath) removeUpdatePackage(previousReadyFilePath);
        readyVersion = undefined;
        readyFilePath = undefined;
        readyChannelEpoch = undefined;
        readyTargetArch = undefined;
        removePatchInfo();
        setStatus('idle');
        return 'idle';
      }
      log.info('Superseding download failed — rolling back to ready v%s', previousReadyVersion);
      readyVersion = previousReadyVersion;
      readyFilePath = previousReadyFilePath;
      readyChannelEpoch = previousReadyChannelEpoch;
      readyTargetArch = previousReadyTargetArch;
      setStatus('ready', { version: previousReadyVersion });
      return 'ready';
    }

    lastDownloadProgress = undefined;
    downloadingVersion = undefined;
    broadcastUpdateProgress({
      progress: normalizer.getCurrent(),
      received: lastReceived,
      total: lastTotal,
      failed: true,
      error: err instanceof DownloadError ? err.code : 'UNKNOWN',
    });
    currentStatus = 'error';
    return 'download_failed';
  }
}

function keepsInterruptedMacRecord(reason: string): boolean {
  if (process.platform !== 'darwin' || reason !== 'subagent_reclaim_unconfirmed'
    || !readyFilePath || getInterruptedMacApplyAttempts(readyVersion, readyChannelEpoch) === undefined) return false;
  const superseding = currentStatus === 'superseding';
  if (inFlightCheck !== null && currentStatus !== 'ready' && !superseding) return false;
  const patchInfo = readInterruptedMacPatch();
  return patchInfo?.version === readyVersion
    && patchInfo?.fileName === path.basename(readyFilePath)
    && (superseding || setAsideMacArchive(readyFilePath));
}

function handleApplyFailure(reason: string): void {
  cancelStartupUpdateMarkers();
  log.error('Update apply failed (reason=%s), notifying renderer', reason);
  if (!reason.startsWith('mac_handoff_') && !keepsInterruptedMacRecord(reason)) removePatchInfo();
  readyVersion = undefined;
  readyFilePath = undefined;
  readyChannelEpoch = undefined;
  readyTargetArch = undefined;
  isRelaunching = false;
  autoRelaunchInProgress = false;
  void clearSubagentLaunchFence().catch((err: unknown) => {
    log.error('clearing the Subagent launch fence after a failed apply failed: %s', String(err));
  });
  setStatus('error', { errorCode: 'updater_spawn_failed' });
}

type StartUpdater = () => ChildProcess;

function prepareWindowsUpdate(zipPath: string, theme: 'light' | 'dark'):
  StartUpdater | 'updater_missing' | 'runtime_missing' | 'workdir_setup_failed' {
  const appExePath = app.getPath('exe');
  const appDir = path.dirname(appExePath);
  const exeName = path.basename(appExePath);
  const ts = Date.now();
  const lockFilePath = getUpdateLockPath();
  const logDir = path.join(app.getPath('userData'), 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, 'cindy-update.log');
  const pid = process.pid;

  log.info('Windows relaunch: exe=%s, zip=%s, pid=%d', maskPath(appExePath), maskPath(zipPath), pid);
  try {
    const exeStat = fs.statSync(appExePath);
    const zipStat = fs.statSync(zipPath);
    log.info(
      'pre-update stat: exe size=%d mtime=%s, zip size=%d',
      exeStat.size, exeStat.mtime.toISOString(), zipStat.size,
    );
  } catch (err) {
    log.error('pre-update stat failed:', err);
  }

  const updaterSrc = path.join(process.resourcesPath, `${BRAND_IDENTITY.updaterName}.exe`);
  const workDir = path.join(os.tmpdir(), `cindy-update-${ts}`);
  const updaterRun = path.join(workDir, `${BRAND_IDENTITY.updaterName}-${ts}.exe`);
  if (!fs.existsSync(updaterSrc) || fs.statSync(updaterSrc).size === 0) {
    log.error('updater binary missing at %s — cannot apply update', maskPath(updaterSrc));
    return 'updater_missing';
  }
  try {
    fs.mkdirSync(workDir, { recursive: true });
    fs.copyFileSync(updaterSrc, updaterRun);
    const runtimeStageResult = stageBundledWindowsUpdaterRuntime(
      process.resourcesPath,
      workDir,
    );
    if (runtimeStageResult === 'blocked') {
      log.error(
        'Windows updater app-local Runtime could not be staged or safely removed; keeping patch staged',
      );
      return 'runtime_missing';
    }
    if (
      runtimeStageResult === 'fallback-safe'
      && !checkWindowsUpdaterPrerequisites(undefined, '').satisfied
    ) {
      log.error(
        'Windows updater Runtime became unavailable while preparing the updater; keeping patch staged',
      );
      return 'runtime_missing';
    }
    log.info(
      'Windows updater runtime source: %s',
      runtimeStageResult === 'staged' ? 'bundled app-local DLLs' : 'System32 fallback',
    );
  } catch (err) {
    log.error('failed to set up updater workdir at %s:', maskPath(workDir), err);
    return 'workdir_setup_failed';
  }

  const args = [
    '--zip', zipPath,
    '--app-dir', appDir,
    '--exe-name', exeName,
    '--pid', String(pid),
    '--log', logPath,
    '--lock', lockFilePath,
    '--theme', theme,
    '--workdir', workDir,
  ];
  log.info('Spawning updater: %s', maskPath(updaterRun));
  log.info('  args: %s', JSON.stringify(args));

  return () => spawn(updaterRun, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
    env: { ...process.env, CINDY_VERSION_SYNC_KEY: windowsInstallKey(CURRENT_APP_ID) },
  });
}

function executeUpdateWindows(zipPath: string, theme: 'light' | 'dark'): void {
  const start = prepareWindowsUpdate(zipPath, theme);
  if (start === 'runtime_missing') {
    blockWindowsUpdaterForMissingRuntime(WINDOWS_UPDATER_RUNTIME_FILES);
    return;
  }
  if (typeof start !== 'function') return handleApplyFailure(start);
  incrementApplyAttempts();
  const child = start();
  let settled = false;
  const terminateUpdater = (): void => {
    try { child.kill?.(); } catch { }
  };
  const spawnTimeout = setTimeout(() => {
    if (settled) return;
    settled = true;
    log.error('updater spawn timed out after 5 s');
    terminateUpdater();
    handleApplyFailure('spawn_timeout');
  }, 5_000);

  child.on('spawn', () => {
    if (settled) {
      terminateUpdater();
      return;
    }
    settled = true;
    clearTimeout(spawnTimeout);
    child.unref();
    forceQuit();
  });

  child.on('error', (err: NodeJS.ErrnoException) => {
    if (settled) return;
    settled = true;
    clearTimeout(spawnTimeout);
    log.error('updater spawn failed: %s (code=%s)', err.message, err.code);
    handleApplyFailure(err.code ?? 'unknown');
  });
}

function forceQuit(): void {
  log.info('forceQuit() — destroying windows and exiting');
  noteExpectedExit('update-relaunch');
  freezeSessionActiveTurnMarkers();
  disposeAndroidAdb();
  requestStopAllPiSubagentRunsSync(path.join(app.getPath('userData'), 'pi-agent-home'), {
    hostPid: process.pid,
  });
  try { getGhostNodeRuntimeBroker().destroyAll(); } catch { }
  try { handOffCompletedUnread(); } catch { }
  for (const win of BrowserWindow.getAllWindows()) {
    try { if (!win.isDestroyed()) win.destroy(); } catch { }
  }
  process.exit(0);
}

function installedMacAppPath(): string {
  return path.dirname(path.dirname(path.dirname(app.getAppPath())));
}

function prepareMacOSUpdate(zipPath: string): () => Promise<void> {
  const appPath = installedMacAppPath();
  const appName = path.basename(appPath, '.app');
  const lockFilePath = getUpdateLockPath();
  const logDir = path.join(app.getPath('userData'), 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, 'cindy-update.log');
  const pid = process.pid;

  log.info('macOS relaunch: app=%s, zip=%s, pid=%d', maskPath(appPath), maskPath(zipPath), pid);
  try {
    const appStat = fs.statSync(appPath);
    const zipStat = fs.statSync(zipPath);
    log.info(
      'pre-update stat: app mtime=%s, zip size=%d',
      appStat.mtime.toISOString(), zipStat.size,
    );
  } catch (err) {
    log.error('pre-update stat failed:', err);
  }

  const preparedApp = preparedUpdateApp(zipPath);
  return () => handoffMacOSUpdate({ pid, appPath, appName, zipPath, lockFilePath, logPath, ...(preparedApp ? { preparedApp } : {}) });
}

async function executeUpdateMacOS(zipPath: string, applyAttempts: number | undefined): Promise<void> {
  const version = readyVersion;
  const channelEpoch = readyChannelEpoch;
  try {
    await prepareMacOSUpdate(zipPath)();
  } catch (err) {
    if (version !== undefined && channelEpoch !== undefined) {
      rememberInterruptedMacUpdate(version, channelEpoch, applyAttempts);
    }
    handleApplyFailure(`mac_handoff_${err instanceof MacUpdateHandoffError ? err.stage : 'prepare'}`);
    return;
  }
  prepareRemoteDaemonForDesktopUpgrade(readyVersion ?? app.getVersion());
  forceQuit();
}

let releaseSubagentLaunchFence: (() => Promise<void>) | null = null;

async function clearSubagentLaunchFence(): Promise<void> {
  const release = releaseSubagentLaunchFence;
  releaseSubagentLaunchFence = null;
  if (release) await release().catch(() => undefined);
}

const SUBAGENT_RECLAIM_TOTAL_MS = 6_000;
const SUBAGENT_RECLAIM_MAX_ROUNDS = 3;

async function reclaimSubagentRunnersOnce(agentHome: string): Promise<boolean> {
  try {
    return await Promise.race([
      stopAllPiSubagentRunsForExit(agentHome, 2_000, {
        hostPid: process.pid,
        killUnresponsiveRunners: true,
        killBudgetMs: 1_500,
      }),
      new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), 4_000); }),
    ]);
  } catch (err) {
    log.error('Subagent reclaim before update relaunch failed: %s', String(err));
    return false;
  }
}

type SubagentRelaunchGateResult = 'reclaimed' | 'deferred' | 'unconfirmed';

async function reclaimSubagentRunnersForRelaunch(
  options: { deferIfActive?: boolean } = {},
): Promise<SubagentRelaunchGateResult> {
  const agentHome = path.join(app.getPath('userData'), 'pi-agent-home');
  releaseSubagentLaunchFence = await acquirePiSubagentLaunchFence(agentHome).catch((err) => {
    log.error('Could not raise the Subagent launch fence: %s', String(err));
    return null;
  });
  if (!releaseSubagentLaunchFence) return 'unconfirmed';
  if (options.deferIfActive) {
    let activeAfterFence: boolean;
    try {
      activeAfterFence = hasActivePiSubagentRunsSync(agentHome, { hostPid: process.pid });
    } catch (err) {
      log.warn(
        'Subagent activity re-check after launch fence failed; deferring unattended relaunch: %s',
        String(err),
      );
      return 'deferred';
    }
    if (activeAfterFence) return 'deferred';
  }
  const deadline = Date.now() + SUBAGENT_RECLAIM_TOTAL_MS;
  for (let round = 1; round <= SUBAGENT_RECLAIM_MAX_ROUNDS; round += 1) {
    if (!await reclaimSubagentRunnersOnce(agentHome)) return 'unconfirmed';
    let stillActive: boolean;
    try {
      stillActive = hasActivePiSubagentRunsSync(agentHome, { hostPid: process.pid });
    } catch (err) {
      log.error('Subagent stability re-check failed: %s', String(err));
      return 'unconfirmed';
    }
    if (!stillActive) return 'reclaimed';
    if (options.deferIfActive) return 'deferred';
    log.warn('A durable Subagent run appeared after reclaim round %d; retrying', round);
    if (Date.now() >= deadline) break;
  }
  return 'unconfirmed';
}

let linuxStagedDebSha256: string | null = null;
let linuxStagedDebSize: number | null = null;

function readStagedLinuxDebSha256(debPath: string): string | null {
  if (!linuxStagedDebSha256 || linuxStagedDebSize === null) {
    log.error('no trusted Linux installer digest/size in process state — refusing to install');
    return null;
  }
  try {
    const raw = fs.readFileSync(path.join(getUpdatesDir(), PATCH_INFO_FILE), 'utf-8');
    const info = JSON.parse(raw) as PatchInfo;
    if (info.fileName && path.basename(debPath) !== info.fileName) return null;
  } catch {
    return null;
  }
  return linuxStagedDebSha256;
}

function prepareLinuxUpdate(
  debPath: string,
  installation: LinuxUserInstallation | null,
  version: string | undefined,
  sha256: string | null,
  sizeBytes: number | null,
): StartUpdater | 'linux_deb_missing' | 'linux_deb_unverified' | 'linux_script_build_failed' | 'linux_ownership_unknown' {
  const exePath = app.getPath('exe');
  const lockFilePath = getUpdateLockPath();
  const logDir = path.join(app.getPath('userData'), 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, 'cindy-update.log');
  const pid = process.pid;

  if (!debPath.toLowerCase().endsWith('.deb') || !fs.existsSync(debPath)) {
    log.error('Linux update file is missing or not a .deb: %s', maskPath(debPath));
    return 'linux_deb_missing';
  }

  if (!sha256) {
    log.error('Linux staged .deb is missing a trusted sha256: %s', maskPath(debPath));
    return 'linux_deb_unverified';
  }

  log.info('Linux relaunch: exe=%s, deb=%s, pid=%d', maskPath(exePath), maskPath(debPath), pid);
  try {
    const exeStat = fs.statSync(exePath);
    const debStat = fs.statSync(debPath);
    log.info(
      'pre-update stat: exe size=%d mtime=%s, deb size=%d',
      exeStat.size, exeStat.mtime.toISOString(), debStat.size,
    );
  } catch (err) {
    log.error('pre-update stat failed:', err);
  }

  if (sizeBytes === null) {
    log.error('Linux staged .deb is missing a trusted size: %s', maskPath(debPath));
    return 'linux_deb_unverified';
  }

  let script: string;
  try {
    const now = findLinuxUserInstallation(exePath, os.homedir(), process.getuid?.() ?? -1);
    const debianCheck = installation ? null : checkDebianManagedInstallation(exePath);
    if (debianCheck?.status === 'error') {
      log.error('Linux Debian ownership recheck failed: %s', formatLinuxProbeError(debianCheck.error, exePath));
      return 'linux_ownership_unknown';
    }
    if (installation
      ? !now || now.prefix !== installation.prefix || now.current !== installation.current
        || now.region !== installation.region || !version
      : now !== null || debianCheck?.status !== 'managed') {
      throw new Error('Linux installation changed after preflight');
    }
    script = buildLinuxUpdateScript({
      pid, debPath, sha256, sizeBytes, exePath, lockFilePath, logPath,
      userInstallation: installation ? { ...installation, version: version! } : undefined,
      relaunchArgs: [
        ...linuxRelaunchDisplayArgs(process.argv),
        ...linuxPasswordStoreRelaunchArgs(app.commandLine?.getSwitchValue('password-store') ?? ''),
      ],
    });
  } catch (err) {
    log.error('failed to build Linux update script:', err);
    return 'linux_script_build_failed';
  }

  return () => {
    fs.writeFileSync(lockFilePath, `updating ${process.pid}\n`, { flag: 'wx' });
    try {
      return spawn('/bin/bash', ['-c', script, 'cindy-linux-update'], {
        detached: true,
        stdio: 'ignore',
      });
    } catch (err) {
      try { fs.unlinkSync(lockFilePath); } catch { }
      throw err;
    }
  };
}

function executeUpdateLinux(debPath: string, installation: LinuxUserInstallation | null): void {
  const start = prepareLinuxUpdate(
    debPath, installation, readyVersion, readStagedLinuxDebSha256(debPath), linuxStagedDebSize,
  );
  if (start === 'linux_ownership_unknown') {
    isRelaunching = false;
    autoRelaunchInProgress = false;
    setStatus('ready', { version: readyVersion ?? undefined });
    return;
  }
  if (typeof start !== 'function') return handleApplyFailure(start);
  incrementApplyAttempts();
  const lockFilePath = getUpdateLockPath();

  let child: ChildProcess;
  try {
    child = start();
  } catch (err) {
    log.error('failed to start Linux updater:', err);
    handleApplyFailure('linux_lock_create_failed');
    return;
  }

  let settled = false;
  const clearPrecreatedLock = (): void => {
    try { fs.unlinkSync(lockFilePath); } catch { }
  };
  const spawnTimeout = setTimeout(() => {
    if (settled) return;
    settled = true;
    log.error('Linux update script spawn timed out after 5 s');
    if (child.pid !== undefined) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { }
    }
    clearPrecreatedLock();
    handleApplyFailure('spawn_timeout');
  }, 5_000);

  child.on('spawn', () => {
    if (settled) return;
    settled = true;
    clearTimeout(spawnTimeout);
    child.unref();
    forceQuit();
  });

  child.on('error', (err: NodeJS.ErrnoException) => {
    if (settled) return;
    settled = true;
    clearTimeout(spawnTimeout);
    log.error('Linux update script spawn failed: %s (code=%s)', err.message, err.code);
    clearPrecreatedLock();
    handleApplyFailure(err.code ?? 'unknown');
  });
}

interface RelaunchOptions {
  shouldProceed?: () => boolean;
  autoPolicy?: AutoRelaunchPolicy;
  isUnattended?: () => boolean;
}

async function executeRelaunch(theme: 'light' | 'dark', options?: RelaunchOptions): Promise<void> {
  if (isCindyPersonalRuntime() || betaReleaseInProgress) return;
  try {
    await executeRelaunchUnguarded(theme, options);
  } catch (err) {
    log.error('executeRelaunch() failed: %s', err instanceof Error ? err.stack ?? err.message : String(err));
    try {
      handleApplyFailure('relaunch_failed');
    } catch (cleanupErr) {
      log.error('executeRelaunch() failure cleanup also failed: %s', String(cleanupErr));
    }
  } finally {
    if (!isRelaunching) {
      cancelStartupUpdateMarkers();
      await clearSubagentLaunchFence();
      if (autoRelaunchDecisionDepth === 0 && !autoRelaunchInProgress) {
        flushDeferredStagedPatchClear();
      }
    }
  }
}

async function executeRelaunchUnguarded(
  theme: 'light' | 'dark',
  options?: RelaunchOptions,
): Promise<void> {
  if (isRelaunching) {
    log.info('executeRelaunch() skipped — already in progress');
    return;
  }
  isRelaunching = true;

  if (isMacAppTranslocated()) {
    log.error('macOS App Translocation detected — update cannot be applied from read-only path');
    isRelaunching = false;
    autoRelaunchInProgress = false;
    setStatus('error', { errorCode: 'translocated' });
    return;
  }

  if (syncObservedUpdateChannel() || shouldAbortStagedPatchApply()) {
    const pendingHold = pendingChannelChangeHolds > 0;
    log.info(
      pendingHold || shouldAbortStagedPatchApply()
        ? 'executeRelaunch() aborted — update channel changed during eligibility check'
        : 'executeRelaunch() aborted — shared update channel changed',
    );
    isRelaunching = false;
    autoRelaunchInProgress = false;
    if (
      pendingHold
      || (deferredStagedPatch && isCurrentPatchNewerThanDeferred(deferredStagedPatch))
    ) {
      return;
    }
    clearStagedPatch();
    return;
  }

  log.info('executeRelaunch() called, theme=%s, readyFilePath=%s', theme, maskPath(readyFilePath));
  if (!readyFilePath || !updatePackageExists(readyFilePath)) {
    log.error('No ready update file to apply');
    handleApplyFailure('no_ready_file');
    return;
  }

  const currentVersion = app.getVersion();
  const versionRelation = appUpdateRelation(readyVersion, readyTargetArch);
  if (versionRelation !== 'newer') {
    log.error(
      'executeRelaunch() refused non-upgrade patch: current=%s patch=%s relation=%s',
      currentVersion,
      readyVersion ?? '<unknown>',
      versionRelation,
    );
    isRelaunching = false;
    autoRelaunchInProgress = false;
    discardStagedPatchFiles();
    return;
  }

  const stagedPackage = () => {
    const info = readPatchInfo(getUpdatesDir());
    return {
      file: readyFilePath,
      sha256: readyFilePath && info?.fileName === path.basename(readyFilePath) ? info.sha256?.toLowerCase() : undefined,
    };
  };
  const sameStagedPackage = (other: ReturnType<typeof stagedPackage>): boolean => {
    const current = stagedPackage();
    return current.file === other.file && current.sha256 === other.sha256;
  };
  const preparedApp = preparedUpdateApp(readyFilePath);
  const checkedPackage = requiresManagedHost || preparedApp ? stagedPackage() : undefined;
  if (checkedPackage?.file && !(await (preparedApp
    ? verifyPreparedApp(preparedApp, {
      installedApp: installedMacAppPath(), version: readyVersion!, needsManagedHost: requiresManagedHost,
    }).then(() => true, () => false)
    : packageHasManagedHost(checkedPackage.file, process.platform, brandExecutableName(CURRENT_CINDY_REGION))
  ))) {
    log.error('executeRelaunch() refused staged package that does not match this computer: %s', maskPath(checkedPackage.file));
    if (checkedPackage.sha256 && fs.existsSync(checkedPackage.file)) hostlessPackageHashes.add(checkedPackage.sha256);
    rejectUpdateParts(checkedPackage.file);
    isRelaunching = false;
    autoRelaunchInProgress = false;
    if (sameStagedPackage(checkedPackage)) discardStagedPatchFiles();
    return;
  }

  if (!ensureWindowsUpdaterPrerequisites()) return;

  let linuxInstallation: LinuxUserInstallation | null = null;
  if (process.platform === 'linux') {
    const exePath = app.getPath('exe');
    const installation = findLinuxUserInstallation(exePath, os.homedir(), process.getuid?.() ?? -1);
    linuxInstallation = installation;
    const debianCheck = installation ? null : checkDebianManagedInstallation(exePath);
    if (debianCheck?.status === 'error') {
      log.error('Linux Debian ownership check failed: %s', formatLinuxProbeError(debianCheck.error, exePath));
      isRelaunching = false;
      autoRelaunchInProgress = false;
      setStatus('ready', { version: readyVersion ?? undefined });
      return;
    }
    const supported = installation
      ? installation.region === CURRENT_CINDY_REGION && missingLinuxUserInstallTools().length === 0
      : debianCheck?.status === 'managed' && hasLinuxPkexec();
    if (!supported) {
      log.error(
        debianCheck?.status === 'managed'
          ? 'Linux system .deb update needs pkexec, which is not installed'
          : 'Linux installation cannot self-update; use the installation guide or its package manager',
      );
      isRelaunching = false;
      autoRelaunchInProgress = false;
      setStatus('ready', { version: readyVersion ?? undefined, errorCode: LINUX_INSTALLATION_UNSUPPORTED_ERROR_CODE });
      return;
    }
    if (lastErrorCode === LINUX_INSTALLATION_UNSUPPORTED_ERROR_CODE) {
      lastErrorCode = undefined;
    }
  }

  const isUnattendedAutoRelaunch = (): boolean =>
    options?.autoPolicy !== undefined && (options.isUnattended?.() ?? true);

  if (isUnattendedAutoRelaunch() && isInterruptedMacUpdateForReadyPatch()) {
    log.info('executeRelaunch() cancelled — staged update requires manual installation');
    isRelaunching = false;
    autoRelaunchInProgress = false;
    return;
  }

  const subagentGate = await reclaimSubagentRunnersForRelaunch({
    deferIfActive: options?.autoPolicy === 'idle',
  });
  if (subagentGate === 'deferred') {
    log.info(
      'executeRelaunch() deferred — active PI Subagent run detected after launch fence; patch remains staged',
    );
    isRelaunching = false;
    autoRelaunchInProgress = false;
    lastAutoRelaunchBlockReason = 'busy';
    markRecentBusyActivity();
    return;
  }
  if (subagentGate !== 'reclaimed') {
    log.error(
      'executeRelaunch() cancelled — PI Subagent runners could not be confirmed stopped; '
      + 'update relaunch aborted rather than leaving them running unsupervised',
    );
    handleApplyFailure('subagent_reclaim_unconfirmed');
    return;
  }

  const autoPolicy = options?.autoPolicy;
  const sleepHeld = autoPolicy === 'scheduled'
    ? holdScheduledRelaunchForSleep('apply')
    : autoPolicy !== undefined && isSleepWorkHeld();
  if (
    sleepHeld
    || (isUnattendedAutoRelaunch() && isInterruptedMacUpdateForReadyPatch())
    || (options?.shouldProceed && !options.shouldProceed())
  ) {
    log.info('executeRelaunch() cancelled by caller condition; patch remains staged');
    isRelaunching = false;
    autoRelaunchInProgress = false;
    return;
  }

  if (checkedPackage && !sameStagedPackage(checkedPackage)) {
    log.info('executeRelaunch() cancelled — the staged package changed after the managed Host check');
    isRelaunching = false;
    autoRelaunchInProgress = false;
    return;
  }

  log.info(
    'Executing relaunch with file: %s (%s bytes)',
    maskPath(readyFilePath), fs.statSync(readyFilePath).size,
  );

  cancelStartupInterruptedResume = requestStartupInterruptedResumeMarker(
    resolveBusinessUserDataDir(app.getPath('userData')),
    { version: readyVersion, ownerId: readUpdateOwnerId() },
  );
  if (!cancelStartupInterruptedResume) {
    log.warn('could not write startup interrupted-task resume marker');
  }

  if (readyVersion) {
    cancelStartupBinaryUpdateCheck = writeStartupBinaryUpdateMarker(app.getPath('userData'), readyVersion);
  }
  if (process.platform !== 'darwin') prepareRemoteDaemonForDesktopUpgrade(readyVersion ?? app.getVersion());

  switch (process.platform) {
    case 'win32':
      executeUpdateWindows(readyFilePath, theme);
      break;
    case 'darwin': {
      const applyAttempts = incrementApplyAttempts();
      await executeUpdateMacOS(readyFilePath, applyAttempts);
      break;
    }
    case 'linux':
      executeUpdateLinux(readyFilePath, linuxInstallation);
      break;
    default:
      log.error(`Unsupported platform: ${process.platform}`);
      handleApplyFailure('unsupported_platform');
  }
}

function agentUpdateApplyBlockReason(): string | null {
  if (process.platform !== 'win32' && process.platform !== 'darwin' && process.platform !== 'linux') {
    return '当前平台不支持应用内更新。';
  }
  if (isMacAppTranslocated()) return '请先将 Cindy 移入「应用程序」文件夹，再安装更新。';
  if (process.platform === 'win32' && !checkWindowsUpdaterPrerequisites(undefined, process.resourcesPath).satisfied) {
    return 'Windows 更新器运行环境不可用；已下载的更新将保留。';
  }
  if (process.platform === 'linux') {
    const exePath = app.getPath('exe');
    const installation = findLinuxUserInstallation(exePath, os.homedir(), process.getuid?.() ?? -1);
    if (installation) {
      if (installation.region !== CURRENT_CINDY_REGION || missingLinuxUserInstallTools().length > 0) {
        return '当前 Linux 用户安装环境不支持应用内更新。';
      }
    } else {
      const debianCheck = checkDebianManagedInstallation(exePath);
      if (debianCheck.status !== 'managed') {
        return debianCheck.status === 'error'
          ? '暂时无法验证 Linux 安装来源，请稍后重试。'
          : '当前 Linux 安装方式不支持应用内更新；请使用安装说明或系统包管理器。';
      }
      if (!hasLinuxPkexec()) {
        return '这台电脑缺少系统授权组件 pkexec，无法安装系统 .deb 更新；请改用 Linux 用户目录安装，或用系统包管理器更新。';
      }
    }
  }
  return null;
}

function agentUpdateUnsupportedReason(): string | null {
  if (!app.isPackaged || isDev() || isCindyPersonalRuntime() || isVersionlessAppVersion(app.getVersion())) {
    return '此构建不支持应用内更新。';
  }
  return agentUpdateApplyBlockReason();
}

function beginBetaRelease(): void {
  if (betaReleaseInProgress || isUpdateApplyCommitted() || inFlightCheck || startupUpdateCheckInProgress
    || autoRelaunchDecisionDepth > 0 || pendingChannelChangeHolds > 0 || isSleepWorkHeld()
    || fs.existsSync(getUpdateLockPath())) throw new Error('update_busy');
  if (agentUpdateUnsupportedReason()
    || (!startedWithBeta && !readObservedEnableBetaFromDisk() && !/-beta(?:\.|$)/i.test(app.getVersion())
      && !sameBetaBuild(app.getPath('userData'), app.getVersion()))) {
    throw new Error('release_unsupported');
  }
  betaReleaseInProgress = true;
}

export async function prepareBetaRelease(): Promise<{ version: string; schema: number }> {
  beginBetaRelease();
  preparedBetaRelease = undefined;
  try {
    const release = await stageBetaRelease(getUpdatesDir());
    preparedBetaRelease = release;
    return { version: release.version, schema: release.schema };
  } finally {
    betaReleaseInProgress = false;
  }
}

function prepareReleaseUpdater(release: PreparedBetaRelease): () => Promise<void> {
  if (process.platform === 'darwin') return prepareMacOSUpdate(release.file);
  if (process.platform === 'win32') {
    const start = prepareWindowsUpdate(release.file, resolvedRelaunchTheme);
    if (typeof start !== 'function') throw new Error(start);
    return () => startReleaseUpdater(start);
  }
  if (process.platform === 'linux') {
    const installation = findLinuxUserInstallation(app.getPath('exe'), os.homedir(), process.getuid?.() ?? -1);
    if (installation ? installation.region !== CURRENT_CINDY_REGION || missingLinuxUserInstallTools().length > 0
      : !hasLinuxPkexec()) throw new Error('release_unsupported');
    const start = prepareLinuxUpdate(release.file, installation, release.version, release.sha256, release.size);
    if (typeof start !== 'function') throw new Error(start);
    return () => startReleaseUpdater(start);
  }
  throw new Error('release_unsupported');
}

function startReleaseUpdater(start: StartUpdater): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = start();
    let settled = false;
    const fail = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (process.platform === 'linux') {
        try { fs.unlinkSync(getUpdateLockPath()); } catch { }
      }
      reject(new Error('updater_spawn_failed'));
    };
    const timeout = setTimeout(() => {
      if (settled) return;
      try { child.kill('SIGKILL'); } catch { }
      fail();
    }, 5_000);
    child.on('error', fail);
    child.on('spawn', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      child.unref();
      resolve();
    });
  });
}

async function assertReleaseIdle(): Promise<void> {
  if (await hasBusyTasks() || isSleepWorkHeld() || fs.existsSync(getUpdateLockPath())) {
    throw new Error('update_busy');
  }
}

function discardBetaPatchAfterHandoff(): void {
  try {
    const dir = getUpdatesDir();
    const info = JSON.parse(fs.readFileSync(path.join(dir, PATCH_INFO_FILE), 'utf8')) as PatchInfo;
    if (info.enableBeta === false) return;
    if (typeof info.fileName === 'string' && /^[a-z0-9][a-z0-9._+-]*\.(zip|deb)$/i.test(info.fileName)) {
      discardExistingPatch(info, path.join(dir, info.fileName), true);
    } else {
      removePatchInfo();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') log.warn('beta_patch_cleanup_failed');
  }
}

export async function installBetaRelease(
  version: string,
  schema: number,
  beforeInstall: () => Promise<void>,
): Promise<void> {
  beginBetaRelease();
  const release = preparedBetaRelease;
  try {
    if (!release || release.version !== version || release.schema !== schema) throw new Error('release_target_changed');
    await assertReleaseIdle();
    const assertUnchanged = await verifyBetaRelease(release);
    const gate = await reclaimSubagentRunnersForRelaunch({ deferIfActive: true });
    if (gate !== 'reclaimed') throw new Error('update_busy');
    await assertReleaseIdle();
    if (agentUpdateUnsupportedReason()) throw new Error('release_unsupported');
    const start = prepareReleaseUpdater(release);
    assertUnchanged();
    await beforeInstall();
    await assertReleaseIdle();
    assertUnchanged();
    isRelaunching = true;
    if (process.platform !== 'darwin') prepareRemoteDaemonForDesktopUpgrade(version);
    await start();
    if (process.platform === 'darwin') prepareRemoteDaemonForDesktopUpgrade(version);
  } catch (err) {
    isRelaunching = false;
    await clearSubagentLaunchFence();
    betaReleaseInProgress = false;
    throw err;
  }
  preparedBetaRelease = undefined;
  discardBetaPatchAfterHandoff();
  forceQuit();
}

type AgentChannelEvaluation =
  | { kind: 'manifest_failed'; reason: string }
  | { kind: 'manual_download'; targetVersion: string }
  | { kind: 'no_installable_update' }
  | { kind: 'installable'; targetVersion: string; targetArch: string | undefined };

function readStagedPatchForAgent(
  currentVersion: string,
): { version: string; targetArch: string | undefined } | null {
  if (
    currentStatus !== 'ready'
    || !readyVersion
    || shouldAbortStagedPatchApply()
    || readyChannelEpoch !== updateChannelEpoch
    || readObservedEnableBetaFromDisk() !== observedEnableBeta
    || compareAppUpdateVersions(readyVersion, currentVersion) !== 'newer'
  ) {
    return null;
  }
  return { version: readyVersion, targetArch: readyTargetArch };
}

function evaluateManifestForAgent(manifest: Manifest | null, currentVersion: string): AgentChannelEvaluation {
  if (!manifest) {
    return { kind: 'manifest_failed', reason: '无法读取当前渠道的更新信息。' };
  }
  const relation = compareAppUpdateVersions(manifest.app?.version, currentVersion);
  if (relation === 'invalid') {
    return { kind: 'manifest_failed', reason: '当前渠道的更新版本信息无效。' };
  }
  if (relation === 'newer') {
    if (resolveUpdateAsset(manifest)) {
      return {
        kind: 'installable',
        targetVersion: manifest.app.version,
        targetArch: getAppUpdateTargetArch(manifest),
      };
    }
    if (requiresManagedHost) return { kind: 'no_installable_update' };
    return { kind: 'manual_download', targetVersion: manifest.app.version };
  }
  return { kind: 'no_installable_update' };
}

export async function checkAppUpdateForAgent(options: { refreshChannel?: boolean } = {}): Promise<{
  status: string;
  currentVersion: string;
  targetVersion?: string;
  reason?: string;
  channelChecked?: boolean;
}> {
  const currentVersion = app.getVersion();
  const unsupported = agentUpdateUnsupportedReason();
  if (unsupported) return { status: 'unsupported', currentVersion, reason: unsupported };
  const advancesVersion = (version: string | undefined) =>
    compareAppUpdateVersions(version, currentVersion) === 'newer';
  if (
    (currentStatus === 'downloading' || currentStatus === 'superseding')
    && advancesVersion(downloadingVersion)
  ) {
    return { status: 'downloading', currentVersion, targetVersion: downloadingVersion };
  }
  const stagedBeforeFetch = readStagedPatchForAgent(currentVersion);
  if (stagedBeforeFetch && !options.refreshChannel) {
    return { status: 'ready', currentVersion, targetVersion: stagedBeforeFetch.version };
  }
  const channelEpochAtStart = updateChannelEpoch;
  const enableBetaAtStart = readObservedEnableBetaFromDisk();
  const evaluation = evaluateManifestForAgent(await fetchAppUpdateManifest(), currentVersion);
  if (evaluation.kind === 'manifest_failed') {
    return { status: 'manifest_failed', currentVersion, reason: evaluation.reason };
  }
  if (evaluation.kind === 'installable') {
    const channelUnchanged = updateChannelEpoch === channelEpochAtStart
      && readObservedEnableBetaFromDisk() === enableBetaAtStart;
    const stagedAfterFetch = channelUnchanged ? readStagedPatchForAgent(currentVersion) : null;
    if (
      stagedAfterFetch
      && stagedAfterFetch.version === evaluation.targetVersion
      && stagedAfterFetch.targetArch === evaluation.targetArch
    ) {
      return { status: 'ready', currentVersion, targetVersion: stagedAfterFetch.version, channelChecked: true };
    }
    return { status: 'available', currentVersion, targetVersion: evaluation.targetVersion, channelChecked: true };
  }
  if (evaluation.kind === 'manual_download' && options.refreshChannel) {
    return { status: 'manual_download', currentVersion, targetVersion: evaluation.targetVersion };
  }
  return {
    status: 'no_installable_update',
    currentVersion,
    channelChecked: evaluation.kind === 'no_installable_update',
    reason: '当前渠道没有适用于这台设备的可安装更新；也可能已是最新版本。',
  };
}

const AGENT_RELAUNCH_SETTLE_MS = 10_000;

const AGENT_UPDATE_FAILURE_REASONS: Record<Exclude<CheckForUpdateResult, 'ready'>, string> = {
  manifest_failed: '无法读取当前渠道的更新信息。',
  download_failed: '下载更新失败，请稍后重试。',
  manual_download: '当前安装需要手动下载新版本。',
  idle: '当前渠道没有适用于这台设备的可安装更新。',
};

export type AgentConfirmedAppUpdateResult =
  | { status: 'relaunching'; targetVersion?: string }
  | { status: 'failed'; reason: string; errorCode?: string; stagedVersion?: string };

export async function applyConfirmedAppUpdateForAgent(options: {
  expectedVersion?: string;
  unattended?: boolean;
  isUnattended?: () => boolean;
  beforeRelaunch: () => Promise<boolean>;
  beforeSpawn?: () => boolean;
}): Promise<AgentConfirmedAppUpdateResult> {
  const isUnattended = (): boolean => options.isUnattended?.() ?? Boolean(options.unattended);
  const currentVersion = app.getVersion();
  const targetVersionChanged = (
    actualVersion: string | undefined,
    expectedVersion: string,
  ): AgentConfirmedAppUpdateResult => ({
    status: 'failed',
    reason: `当前渠道的新版本是 ${actualVersion ?? '未知版本'}，与确认的 ${expectedVersion} 不同，本次没有安装；请重新发起更新。`,
    errorCode: 'version_changed',
    ...(actualVersion ? { stagedVersion: actualVersion } : {}),
  });
  const versionChanged = (): AgentConfirmedAppUpdateResult | null => {
    if (!options.expectedVersion) return null;
    const isDownloading = currentStatus === 'downloading' || currentStatus === 'superseding';
    const current = isDownloading ? downloadingVersion : readyVersion;
    if (current === options.expectedVersion && !isDownloading) return null;
    return targetVersionChanged(current, options.expectedVersion);
  };
  const relaunchCancelled: AgentConfirmedAppUpdateResult = {
    status: 'failed', reason: '更新已下载，但本次没有重启。', errorCode: 'relaunch_cancelled',
  };
  const targetNotReady: AgentConfirmedAppUpdateResult = {
    status: 'failed', reason: '已下载的更新不再可用，请重新检查更新。', errorCode: 'not_ready',
  };
  const awaitRelaunchOutcome = async (
    targetVersion: string | undefined,
    timeoutMs: number,
  ): Promise<AgentConfirmedAppUpdateResult> => {
    const deadline = Date.now() + timeoutMs;
    while ((isRelaunching || autoRelaunchInProgress) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (isRelaunching || autoRelaunchInProgress) return { status: 'relaunching', targetVersion };
    return {
      status: 'failed',
      reason: '更新器没有启动，Cindy 未重启。',
      errorCode: lastErrorCode ?? 'relaunch_not_started',
    };
  };
  const relaunchInProgress: AgentConfirmedAppUpdateResult = {
    status: 'failed',
    reason: 'Cindy 已经在通过设置页或空闲自动安装重启更新，本次请求没有另外安装。',
    errorCode: 'relaunch_in_progress',
  };
  const unsupported = agentUpdateUnsupportedReason();
  if (unsupported) return { status: 'failed', reason: unsupported, errorCode: 'unsupported' };
  if (betaReleaseInProgress || isRelaunching || autoRelaunchInProgress) return relaunchInProgress;
  const channelEpochAtStart = updateChannelEpoch;
  const enableBetaAtStart = readObservedEnableBetaFromDisk();
  const evaluation = evaluateManifestForAgent(await fetchAppUpdateManifest(), currentVersion);
  if (evaluation.kind === 'manifest_failed') {
    return { status: 'failed', reason: AGENT_UPDATE_FAILURE_REASONS.manifest_failed, errorCode: 'manifest_failed' };
  }
  if (evaluation.kind === 'manual_download') {
    return { status: 'failed', reason: AGENT_UPDATE_FAILURE_REASONS.manual_download, errorCode: 'manual_download' };
  }
  if (evaluation.kind === 'no_installable_update') {
    return { status: 'failed', reason: AGENT_UPDATE_FAILURE_REASONS.idle, errorCode: 'idle' };
  }
  const channelUnchanged = updateChannelEpoch === channelEpochAtStart
    && readObservedEnableBetaFromDisk() === enableBetaAtStart;
  if (!channelUnchanged || shouldAbortStagedPatchApply()) {
    return { status: 'failed', reason: AGENT_UPDATE_FAILURE_REASONS.idle, errorCode: 'idle' };
  }
  const confirmedTargetVersion = options.expectedVersion ?? evaluation.targetVersion;
  if (
    (currentStatus === 'downloading' || currentStatus === 'superseding')
    && downloadingVersion
    && (
      compareAppUpdateVersions(downloadingVersion, evaluation.targetVersion) === 'newer'
      || (options.expectedVersion && downloadingVersion !== options.expectedVersion)
    )
  ) {
    return targetVersionChanged(downloadingVersion, confirmedTargetVersion);
  }
  const stagedBeforeCheck = readStagedPatchForAgent(currentVersion);
  if (
    stagedBeforeCheck
    && compareAppUpdateVersions(stagedBeforeCheck.version, evaluation.targetVersion) === 'newer'
  ) {
    return targetVersionChanged(stagedBeforeCheck.version, confirmedTargetVersion);
  }
  const stagedTargetMatches = (): boolean => {
    const staged = readStagedPatchForAgent(currentVersion);
    return staged !== null
      && staged.version === evaluation.targetVersion
      && staged.targetArch === evaluation.targetArch;
  };
  const stagedMatches = stagedTargetMatches()
    && (!options.expectedVersion || evaluation.targetVersion === options.expectedVersion);
  if (!stagedMatches) {
    const result = await checkForUpdate();
    if (result !== 'ready') {
      return { status: 'failed', reason: AGENT_UPDATE_FAILURE_REASONS[result], errorCode: result };
    }
  }
  const changedAfterDownload = versionChanged();
  if (changedAfterDownload) return changedAfterDownload;
  if (!stagedTargetMatches()) {
    const stagedAfterCheck = readStagedPatchForAgent(currentVersion);
    if (stagedAfterCheck && stagedAfterCheck.version !== confirmedTargetVersion) {
      return targetVersionChanged(stagedAfterCheck.version, confirmedTargetVersion);
    }
    if (options.expectedVersion && evaluation.targetVersion !== options.expectedVersion) {
      return targetVersionChanged(evaluation.targetVersion, options.expectedVersion);
    }
    if (currentStatus === 'ready' && readyVersion === evaluation.targetVersion && readyTargetArch !== evaluation.targetArch) {
      return { status: 'failed', reason: AGENT_UPDATE_FAILURE_REASONS.download_failed, errorCode: 'download_failed' };
    }
    return targetNotReady;
  }
  const userActionRequired: AgentConfirmedAppUpdateResult = {
    status: 'failed', reason: '已下载的更新需要手动确认重启后才能安装。', errorCode: 'relaunch_not_started',
  };
  if (isUnattended() && isInterruptedMacUpdateForReadyPatch()) return userActionRequired;
  if (!await options.beforeRelaunch()) return relaunchCancelled;
  if (betaReleaseInProgress || isRelaunching || autoRelaunchInProgress) return relaunchInProgress;
  const changedBeforeRelaunch = versionChanged();
  if (changedBeforeRelaunch) return changedBeforeRelaunch;
  if (!stagedTargetMatches() || !readyVersion) {
    return targetNotReady;
  }
  if (isUnattended() && isInterruptedMacUpdateForReadyPatch()) return userActionRequired;
  const targetVersion = readyVersion;
  let cancelledBeforeSpawn: AgentConfirmedAppUpdateResult | null = null;
  await executeRelaunch(resolvedRelaunchTheme, {
    ...(isUnattended() ? { autoPolicy: 'idle' as const, isUnattended } : {}),
    shouldProceed: () => {
      cancelledBeforeSpawn = versionChanged()
        ?? (!stagedTargetMatches() ? targetNotReady : null)
        ?? (options.beforeSpawn?.() === false ? relaunchCancelled : null);
      return cancelledBeforeSpawn === null;
    },
  });
  if (cancelledBeforeSpawn) return cancelledBeforeSpawn;
  if (process.platform === 'darwin') {
    return isRelaunching
      ? { status: 'relaunching', targetVersion }
      : { status: 'failed', reason: '更新器没有启动，Cindy 未重启。', errorCode: lastErrorCode ?? 'relaunch_not_started' };
  }
  return awaitRelaunchOutcome(targetVersion, AGENT_RELAUNCH_SETTLE_MS);
}

export function supportsUnattendedAppUpdateForAgent(): boolean {
  return supportsUnattendedAppUpdate();
}

export function readAutoRelaunchOnIdleForAgent(): boolean {
  return readAutoUpdateSettings().autoRelaunchOnIdle;
}

export function setAutoRelaunchOnIdleForAgent(enabled: boolean): boolean {
  writeAutoRelaunchOnIdle(enabled);
  void evaluateAutoRelaunch('agent-settings-set');
  return readAutoUpdateSettings().autoRelaunchOnIdle;
}

export function readAutoUpdatePolicyForPeer(): {
  autoRelaunchOnIdle: boolean;
  autoUpdateWindow: AutoUpdateWindow | null;
  unattendedInstallSupported: boolean;
  timeZone?: string;
} {
  const settings = readAutoUpdateSettings();
  const timeZone = readLocalTimeZone();
  return {
    autoRelaunchOnIdle: settings.autoRelaunchOnIdle,
    autoUpdateWindow: settings.autoUpdateWindow,
    unattendedInstallSupported: supportsUnattendedAppUpdate(),
    ...(timeZone ? { timeZone } : {}),
  };
}

export function writeAutoUpdatePolicyForPeer(patch: {
  autoRelaunchOnIdle?: boolean;
  autoUpdateWindow?: AutoUpdateWindow | null;
}): void {
  writeAutoUpdateSettings(patch);
  void evaluateAutoRelaunch('peer-settings-set');
}

export function initUpdateService({
  hostClientMode = false,
  requiresManagedHost: needsManagedHost = false,
  getMainWindow,
  currentOwnerId,
}: {
  hostClientMode?: boolean; requiresManagedHost?: boolean;
  getMainWindow?: () => BrowserWindow | null; currentOwnerId?: () => string | null;
} = {}): void {
  requiresManagedHost = needsManagedHost;
  if (currentOwnerId) readUpdateOwnerId = currentOwnerId;
  if (getMainWindow) getScheduledRelaunchPromptWindow = getMainWindow;
  if (process.platform === 'win32' && app.isPackaged && !isDev() && !isCindyPersonalRuntime()) {
    void syncWindowsVersionAfterUpdate({
      platform: process.platform,
      packaged: true,
      version: app.getVersion(),
      appId: CURRENT_APP_ID,
      exePath: app.getPath('exe'),
      resourcesPath: process.resourcesPath,
      patchInfoPath: path.join(getUpdatesDir(), PATCH_INFO_FILE),
      warn: (message) => log.warn(message),
    });
  }
  if (!isCindyPersonalRuntime()) sweepStaleUpdateTempDirs();

  ipcMain.on('update-relaunch', (event, theme: 'light' | 'dark') => {
    if (!guardTrustedAppRendererIpcOnEvent(event, 'update-relaunch')) return;
    const resolved = theme === 'light' || theme === 'dark' ? theme : 'dark';
    resolvedRelaunchTheme = resolved;
    void executeRelaunch(resolved);
  });

  ipcMain.handle(
    'update-relaunch-auto',
    async (_event, theme: 'light' | 'dark'): Promise<AutoRelaunchRequestResult> => {
      const resolved = theme === 'light' || theme === 'dark' ? theme : 'dark';
      resolvedRelaunchTheme = resolved;
      const result = await requestAutoRelaunch('startup-apply-boundary', resolved, 'startup');
      if (!result.accepted) {
        log.info(
          'startup automatic relaunch deferred at apply boundary (%s)',
          result.blockReason ?? 'unknown',
        );
      }
      return result;
    },
  );

  ipcMain.handle('update-get-status', () => {
    const downloading = currentStatus === 'downloading' || currentStatus === 'superseding';
    return {
      status: currentStatus,
      version: readyVersion,
      errorCode: lastErrorCode,
      ...(downloading && downloadingVersion ? { downloadingVersion } : {}),
      ...(downloading && lastDownloadProgress ? { download: { ...lastDownloadProgress } } : {}),
    };
  });

  ipcMain.handle('update-auto-settings-get', () => {
    return autoUpdateSettingsWire();
  });

  ipcMain.handle('update-auto-settings-set', (event, payload: unknown) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throwIpcError('INVALID_PARAMS', 'auto update settings payload required');
    }
    const raw = payload as Record<string, unknown>;
    const hasAutoRelaunch = Object.prototype.hasOwnProperty.call(raw, 'autoRelaunchOnIdle');
    const hasWindow = Object.prototype.hasOwnProperty.call(raw, 'autoUpdateWindow');
    const hasScheduled = Object.prototype.hasOwnProperty.call(raw, 'scheduledRelaunch');
    if (!hasAutoRelaunch && !hasWindow && !hasScheduled) {
      throwIpcError('INVALID_PARAMS', 'autoRelaunchOnIdle, autoUpdateWindow or scheduledRelaunch required');
    }
    const patch: {
      autoRelaunchOnIdle?: boolean;
      autoUpdateWindow?: AutoUpdateWindow | null;
      scheduledRelaunch?: ScheduledRelaunchSetting | null;
    } = {};
    if (hasScheduled) {
      assertTrustedAppRendererEvent(event);
      const scheduled = parseScheduledRelaunch(raw.scheduledRelaunch);
      if (raw.scheduledRelaunch !== null && scheduled === null) {
        throwIpcError(
          'INVALID_PARAMS',
          'scheduledRelaunch must be null or { hour: 0-23, weekdays: non-empty list of 0-6 }',
        );
      }
      patch.scheduledRelaunch = scheduled;
    }
    if (hasAutoRelaunch) {
      if (typeof raw.autoRelaunchOnIdle !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'autoRelaunchOnIdle required (boolean)');
      }
      patch.autoRelaunchOnIdle = raw.autoRelaunchOnIdle;
    }
    if (hasWindow) {
      if (raw.autoUpdateWindow === null) {
        patch.autoUpdateWindow = null;
      } else {
        const parsed = parseAutoUpdateWindow(raw.autoUpdateWindow);
        if (!parsed) {
          throwIpcError('INVALID_PARAMS', 'autoUpdateWindow must be null or { startHour, durationHours }');
        }
        patch.autoUpdateWindow = parsed;
      }
    }
    writeAutoUpdateSettings(patch);
    void evaluateAutoRelaunch('settings-set');
    if (hasScheduled) syncScheduledRelaunchSetting();
    return autoUpdateSettingsWire();
  });

  ipcMain.handle('update-auto-settings-reset', () => {
    resetIdleAutoUpdateSettings();
    void evaluateAutoRelaunch('settings-reset');
    return autoUpdateSettingsWire();
  });

  ipcMain.handle('update-channel-settings-get', (event) => {
    assertTrustedAppRendererEvent(event);
    return channelSettingsWire();
  });

  ipcMain.handle('update-channel-settings-set', async (event, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (betaReleaseInProgress) throwIpcError('PRECONDITION_FAILED', 'Release recovery in progress');
    if (!supportsBetaUpdateChannel(process.platform, process.arch)) {
      throwIpcError('INVALID_PARAMS', 'This build does not support the beta update channel');
    }
    if (!payload || typeof payload !== 'object') {
      throwIpcError('INVALID_PARAMS', 'update channel settings payload required');
    }
    const next = (payload as { enableBeta?: unknown }).enableBeta;
    if (typeof next !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'enableBeta required (boolean)');
    }
    const wasBeta = readUpdateChannelSettings().enableBeta;
    if (wasBeta !== next) {
      holdStagedPatchForPendingChannelChange();
    }
    try {
      await writeEnableBeta(next);
    } catch (err) {
      if (wasBeta !== next) {
        abandonPendingChannelChangeHold();
      }
      log.error('writeEnableBeta failed:', err);
      throwIpcError('INTERNAL', 'failed to write update channel settings');
    }
    if (wasBeta !== next) {
      observedEnableBeta = next;
      commitPendingChannelChange();
      clearStagedPatch();
    }
    return channelSettingsWire();
  });

  ipcMain.handle('update-channel-settings-reset', async (event) => {
    assertTrustedAppRendererEvent(event);
    if (betaReleaseInProgress) throwIpcError('PRECONDITION_FAILED', 'Release recovery in progress');
    const wasBeta = readUpdateChannelSettings().enableBeta;
    if (wasBeta) {
      holdStagedPatchForPendingChannelChange();
    }
    try {
      await resetUpdateChannelSettings();
    } catch (err) {
      if (wasBeta) {
        abandonPendingChannelChangeHold();
      }
      log.error('resetUpdateChannelSettings failed:', err);
      throwIpcError('INTERNAL', 'failed to reset update channel settings');
    }
    if (wasBeta) {
      observedEnableBeta = false;
      commitPendingChannelChange();
      clearStagedPatch();
    }
    return channelSettingsWire();
  });

  ipcMain.handle('update-channel-probe-beta', async (event) => {
    assertTrustedAppRendererEvent(event);
    const available = await probeBetaManifest();
    return { available };
  });

  ipcMain.handle('update-channel-relaunch', (event) => {
    assertTrustedAppRendererEvent(event);
    if (betaReleaseInProgress) throwIpcError('PRECONDITION_FAILED', 'Release recovery in progress');
    log.info('relaunch requested for update channel change');
    discardUnappliedStagedPatchForChannelRelaunch();
    app.relaunch({ args: process.argv.slice(1) });
    app.quit();
  });

  const preparedHarnessVersions = new Map<'claude-code' | 'codex', string>();
  ipcMain.handle('update-harness-prepare', async (event, kind: unknown, expectedVersion: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (hostClientMode) throwIpcError('PRECONDITION_FAILED', 'Harness updates are managed by the Host');
    if ((kind !== 'claude-code' && kind !== 'codex') || typeof expectedVersion !== 'string'
      || expectedVersion.length === 0 || expectedVersion.length > 128) {
      throwIpcError('INVALID_PARAMS', 'kind and expectedVersion required');
    }
    if (isManagedCliDisabled(kind)) {
      preparedHarnessVersions.delete(kind);
      throwIpcError('PRECONDITION_FAILED', 'Harness is uninstalled');
    }
    preparedHarnessVersions.delete(kind);
    const signal = AbortSignal.timeout(180_000);
    const manifest = await fetchManifest(undefined, signal);
    const asset = manifest && getVendorAsset(manifest, kind === 'claude-code' ? 'claudeCode' : 'codexPackage');
    if (!manifest || !asset || asset.version !== expectedVersion) {
      throwIpcError('INTERNAL', 'harness update changed or is unavailable; check again');
    }
    const result = await hotUpdateAgentBinary(kind, { manifest, signal });
    if (result.applied) {
      return { ready: true, applied: true };
    }
    if (!result.ready) {
      throwIpcError('INTERNAL', 'could not prepare harness update; retry later');
    }
    preparedHarnessVersions.set(kind, expectedVersion);
    return { ready: true, applied: false };
  });

  ipcMain.handle('update-harness-relaunch', (event, kind: unknown, preparedVersion?: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (betaReleaseInProgress) throwIpcError('PRECONDITION_FAILED', 'Release recovery in progress');
    if (hostClientMode) throwIpcError('PRECONDITION_FAILED', 'Harness updates are managed by the Host');
    if (kind !== 'claude-code' && kind !== 'codex') {
      throwIpcError('INVALID_PARAMS', 'kind required (claude-code | codex)');
    }
    if (isManagedCliDisabled(kind)) {
      preparedHarnessVersions.delete(kind);
      throwIpcError('PRECONDITION_FAILED', 'Harness is uninstalled');
    }
    if (preparedVersion !== undefined) {
      if (typeof preparedVersion !== 'string' || preparedHarnessVersions.get(kind) !== preparedVersion) {
        throwIpcError('INVALID_PARAMS', 'prepare the requested harness version before restarting');
      }
    } else {
      const cancelMarker = writeStartupBinaryUpdateMarker(app.getPath('userData'), app.getVersion(), [kind]);
      if (!cancelMarker) {
        throwIpcError('INTERNAL', 'failed to schedule harness update');
      }
    }
    log.info(`harness update relaunch requested: ${kind}`);
    app.relaunch({ args: process.argv.slice(1) });
    app.quit();
    return { accepted: true };
  });

  ipcMain.on('update-set-relaunch-theme', (_event, theme: 'light' | 'dark') => {
    if (theme === 'light' || theme === 'dark') {
      resolvedRelaunchTheme = theme;
    }
  });

  ipcMain.handle('update-move-to-applications', () => {
    if (process.platform !== 'darwin') return { moved: false };
    if (app.isInApplicationsFolder()) return { moved: false };
    try {
      app.moveToApplicationsFolder();
      return { moved: true };
    } catch (err) {
      log.error('moveToApplicationsFolder failed:', err);
      return { moved: false };
    }
  });

  ipcMain.handle('update-check-now', async (): Promise<{ result: CheckForUpdateResult | 'downloading' }> => {
    if (currentStatus === 'downloading') return { result: 'downloading' };
    if (currentStatus === 'superseding') return { result: 'downloading' };
    if (betaReleaseInProgress || isRelaunching || autoRelaunchInProgress) {
      return { result: currentStatus === 'ready' ? 'ready' : 'idle' };
    }
    const result = await checkForUpdate();
    return { result };
  });

  ipcMain.handle('update-check-startup', async () => {
    if (betaReleaseInProgress) return { hasUpdate: false, action: 'none' as const };
    log.info('update-check-startup called');
    startupUpdateCheckInProgress = true;
    try {
      if (isDev() || isCindyPersonalRuntime()) {
        return { hasUpdate: false, action: 'none' as const };
      }

      if (isVersionlessAppVersion(app.getVersion())) {
        log.info('Versionless build (placeholder %s) — skipping startup update flow', app.getVersion());
        return { hasUpdate: false, action: 'none' as const };
      }

      const manifest = await fetchAppUpdateManifest(STARTUP_MANIFEST_TIMEOUT_MS);

      if (!manifest) {
        log.info('Manifest fetch failed, falling back to local patch');
        const patchResult = checkExistingPatch();
        if (patchResult.action === 'relaunch' && process.platform !== 'linux') {
          currentStatus = 'ready';
          return await buildStartupReadyReply(patchResult.version);
        }
        if (patchResult.action === 'relaunch' && process.platform === 'linux') {
          log.info('Linux: manifest unavailable — refusing to stage local patch without a trusted digest');
          discardStagedPatchFiles();
        }
        return { hasUpdate: false, action: 'none' as const, error: 'manifest_failed' as const };
      }

      const latestVersion = manifest.app.version;
      const currentVersion = app.getVersion();
      log.info('Startup: current=%s, latest=%s', currentVersion, latestVersion);

      const startupTargetArch = getAppUpdateTargetArch(manifest);
      const startupVersionRelation = appUpdateRelation(latestVersion, startupTargetArch);
      if (startupVersionRelation !== 'newer') {
        const patchResult = checkExistingPatch();
        if (patchResult.action === 'relaunch') {
          log.info(
            'Discarding unadvertised local patch v%s (manifest relation=%s)',
            patchResult.version,
            startupVersionRelation,
          );
          discardStagedPatchFiles();
        }
        if (startupVersionRelation === 'invalid') {
          log.info('[diag] update-check-startup returning error=manifest_failed');
          return { hasUpdate: false, action: 'none' as const, error: 'manifest_failed' as const };
        }
        return { hasUpdate: false, action: 'none' as const };
      }

      if (!resolveUpdateAsset(manifest)) {
        const patchResult = checkExistingPatch();
        if (patchResult.action === 'relaunch') {
          log.info('Discarding local patch v%s because the manifest has no update asset', patchResult.version);
          discardStagedPatchFiles();
        }
        return { hasUpdate: false, action: 'none' as const };
      }

      const patchResult = checkExistingPatch();
      if (
        patchResult.action === 'relaunch'
        && patchResult.version === latestVersion
        && patchResult.targetArch === startupTargetArch
      ) {
        log.info('Local patch v%s matches latest, requesting relaunch', patchResult.version);
        if (process.platform === 'linux') {
          const installer = manifest.app.installer;
          linuxStagedDebSha256 = installer?.sha256
            ? normalizeLinuxDebSha256(installer.sha256)
            : null;
          linuxStagedDebSize = typeof installer?.size === 'number' && installer.size > 0
            ? installer.size
            : null;
          if (!linuxStagedDebSha256 || linuxStagedDebSize === null) {
            log.info('Linux: manifest has no installer digest/size — discarding local patch');
            discardStagedPatchFiles();
            return { hasUpdate: false, action: 'none' as const };
          }
        }
        currentStatus = 'ready';
        return await buildStartupReadyReply(patchResult.version);
      }

      if (patchResult.action === 'relaunch') {
        log.info(
          'Stale patch v%s (latest is v%s), will re-download',
          patchResult.version, latestVersion,
        );
        readyVersion = undefined;
        readyFilePath = undefined;
        readyChannelEpoch = undefined;
        readyTargetArch = undefined;
        linuxStagedDebSha256 = null;
        linuxStagedDebSize = null;
      }

      const result = await checkForUpdate(manifest);
      log.info('Startup download result: %s', result);

      if (result === 'manifest_failed') {
        log.info('[diag] update-check-startup returning error=manifest_failed');
        return { hasUpdate: false, action: 'none' as const, error: 'manifest_failed' as const };
      }
      if (result === 'download_failed') {
        log.info('[diag] update-check-startup returning error=download_failed');
        return { hasUpdate: true, action: 'none' as const, error: 'download_failed' as const };
      }
      const reply =
        currentStatus === 'ready'
          ? await buildStartupReadyReply(readyVersion)
          : { hasUpdate: false, action: 'none' as const, version: readyVersion };
      log.info(
        '[diag] update-check-startup returning hasUpdate=%s action=%s version=%s',
        reply.hasUpdate,
        reply.action,
        reply.version ?? '<none>',
      );
      return reply;
    } finally {
      startupUpdateCheckInProgress = false;
    }
  });

  if (isDev() || isCindyPersonalRuntime()) {
    log.info('Dev mode — skipping background polling');
    return;
  }

  observedEnableBeta = readObservedEnableBetaFromDisk();
  startedWithBeta ||= observedEnableBeta;
  if (process.platform === 'darwin' && app.isPackaged) restoreInterruptedMacUpdate();

  startAutoRelaunchPoller();
  powerMonitor.on('suspend', handlePowerMonitorSuspend);
  powerMonitor.on('resume', handlePowerMonitorActivity);
  powerMonitor.on('unlock-screen', handlePowerMonitorActivity);
  powerMonitor.on('user-did-become-active', handlePowerMonitorActivity);

  firstCheckTimer = setTimeout(() => {
    firstCheckTimer = null;
    log.info('First background check fires');
    checkForUpdate().catch((err) => {
      log.error('Background check threw:', err);
    });

    pollTimer = setInterval(() => {
      log.info('Poll timer fires');
      checkForUpdate().catch((err) => {
        log.error('Poll check threw:', err);
      });
    }, POLL_INTERVAL_MS);
  }, FIRST_CHECK_DELAY_MS);

  log.info('Initialized — first check in 10s, polling every 30min');
}

export async function enableUncustomizedBetaChannel(
  shouldWrite: () => boolean = () => true,
): Promise<boolean> {
  if (betaReleaseInProgress) return false;
  if (!supportsBetaUpdateChannel(process.platform, process.arch)) return false;
  const wasBeta = readUpdateChannelSettings().enableBeta;
  if (!wasBeta) {
    holdStagedPatchForPendingChannelChange();
  }
  try {
    const wrote = await tryEnableUncustomizedBetaAtomic(shouldWrite);
    if (wrote && !wasBeta) {
      observedEnableBeta = true;
      commitPendingChannelChange();
      clearStagedPatch();
      broadcastChannelSettings();
      return wrote;
    }
    if (!wasBeta) {
      abandonPendingChannelChangeHold();
    }
    return wrote;
  } catch (err) {
    if (!wasBeta) {
      abandonPendingChannelChangeHold();
    }
    throw err;
  }
}

export function stopUpdateService(): void {
  if (firstCheckTimer) {
    clearTimeout(firstCheckTimer);
    firstCheckTimer = null;
  }
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (autoRelaunchPollTimer) {
    clearInterval(autoRelaunchPollTimer);
    autoRelaunchPollTimer = null;
  }
  cancelScheduledRelaunchPrompt();
  scheduledRelaunchArm = null;
  lastSuspendAtMs = null;
  powerMonitor.removeListener('suspend', handlePowerMonitorSuspend);
  powerMonitor.removeListener('resume', handlePowerMonitorActivity);
  powerMonitor.removeListener('unlock-screen', handlePowerMonitorActivity);
  powerMonitor.removeListener('user-did-become-active', handlePowerMonitorActivity);
}
