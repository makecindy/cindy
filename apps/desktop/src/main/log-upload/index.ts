import { app, BrowserWindow, ipcMain, net } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CURRENT_CINDY_REGION } from '../../shared/brandRegion';
import { LEGAL_TERMS_VERSION } from '../../shared/legalTermsVersion';
import {
  LOG_UPLOAD_SETTINGS_CHANGE_CHANNEL,
  type LogUploadPreviewMeta,
  type LogUploadPreviewPayload,
  type LogUploadReason,
  type LogUploadResult,
  type LogUploadSettingsPayload,
} from '../../shared/logUpload';
import * as authManager from '../authManager';
import {
  isAnalyticsConsentRecordReadable,
  readAnalyticsConsentFromDisk,
  readAnalyticsSettings,
  refreshAnalyticsSettingsFromDisk,
} from '../analytics-settings-store';
import { isFatalShutdownReason, onFatalShutdown, onQuit } from '../lifecycle';
import { createLogger, getLogDir } from '../logger';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop';
import { getPreviousRunReports } from '../startup-diagnostics';
import { getActiveAttachedClientData, resolveAttachedServiceProfile } from '../attachedClientDataCore.js';
import { recoveryFailure } from '../handoverFailureCore.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { pinDirectory, replacePinnedSibling } from '../utils/pinnedDirectory.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { collectLogsFromDisk } from './collectRuntime';
import {
  crashAtFromMarker,
  selectBackfillGrouping,
  shouldBackfillForReportKind,
} from './crashTriggers';
import type { ConsentGateDeps, GateVerdict } from './consentGate';
import { evaluateGate } from './consentGate';
import { sendLogs } from './logSink';
import { resolveLogUploadTarget } from './logUploadTarget';
import {
  clearCrashAutoUploadOverride,
  isCrashAutoUploadCustomized,
  isCrashAutoUploadEnabled,
  isLogUploadSettingsReadable,
  refreshLogUploadSettingsFromDisk,
  setCrashAutoUploadEnabled,
} from './logUploadSettingsStore';
import { PendingMarkerStore, type MarkerFs } from './pendingMarkers';
import type { CollectResult, LogUploadMeta, LogUploadTarget } from './types';
import { generateUploadCode } from './uploadCode';
import { runUpload, type UploadOutcome } from './uploadRunner';
import { activeOwnerScopeKey } from '../appSessionState';
import type { TraceReport } from '../performance-trace/report';
import { submitPerformanceReport } from '../performance-trace/upload';
import { readAutoDiagnosticsDefaultForDisplay } from './autoDiagnosticsDefault';
import type { AutoDiagnosticsPolicy } from './structuredDiagnostics';
import {
  clearPendingOutcomeData,
  initDesktopOutcomeDiagnostics,
  noteOutcomeDiagnosticsAuthSettled,
  notifyOutcomeDiagnosticsOnline,
  previewDesktopOutcomeDiagnostics,
  refreshOutcomeDiagnosticsPolicy,
} from './outcomeDiagnosticsRuntime';
import {
  getDesktopStructuredDiagnostics,
  initDesktopStructuredDiagnostics,
  noteStructuredDiagnosticsAuthSettled as noteStructuredAuthSettled,
} from './structuredDiagnosticsRuntime';

export { createPendingReportId, isOutcomeDiagnosticsEnabledNow } from './outcomeDiagnosticsRuntime';

export function noteStructuredDiagnosticsAuthSettled(): void {
  noteStructuredAuthSettled();
  noteOutcomeDiagnosticsAuthSettled();
}

const log = createLogger('log-upload');

const STARTUP_BACKFILL_DELAY_MS = 15_000;
const MANUAL_PREVIEW_TTL_MS = 10 * 60 * 1000;
export const CRASH_BACKFILL_RETRY_DELAYS_MS: readonly number[] = [15_000, 60_000, 300_000];
export const CRASH_BACKFILL_MAX_RETRIES = 6;
const RETRYABLE_BACKFILL_OUTCOMES = new Set<CrashBackfillOutcome>([
  'offline',
  'failed',
  'error',
  'skipped-consent-unknown',
  'skipped-throttled',
]);

type CrashBackfillOutcome = UploadOutcome['kind'] | 'none' | 'offline';

interface CachedManualPreview {
  token: string;
  createdAtMs: number;
  meta: LogUploadPreviewMeta;
  collected: CollectResult;
}

let ipcRegistered = false;
let markerStore: PendingMarkerStore | null = null;
let manualUploadInFlight = false;
let startupBackfillTimer: ReturnType<typeof setTimeout> | null = null;
let crashBackfillRetryTimer: ReturnType<typeof setTimeout> | null = null;
let crashBackfillRunning = false;
let crashBackfillRetries = 0;
let crashBackfillAwaitingRetry = false;
let crashBackfillQuitting = false;
let cachedManualPreview: CachedManualPreview | null = null;
let manualPreviewExpiryTimer: ReturnType<typeof setTimeout> | null = null;
let manualPreviewGeneration = 0;

function markerDir(): string {
  return path.join(app.getPath('userData'), 'diagnostics', 'log-upload');
}

const markerFs: MarkerFs = {
  mkdirSync: (dir) => fs.mkdirSync(dir, { recursive: true }),
  readdirSync: (dir) => fs.readdirSync(dir),
  readFileSync: (file) => fs.readFileSync(file, 'utf-8'),
  writeFileSync: (file, data) => fs.writeFileSync(file, data),
  renameSync: (from, to) => fs.renameSync(from, to),
  unlinkSync: (file) => fs.unlinkSync(file),
  statMtimeMs: (file) => Number(fs.statSync(file, { bigint: true }).mtimeMs),
};

function ensureMarkerStore(): PendingMarkerStore {
  if (!markerStore) {
    markerStore = new PendingMarkerStore({
      dir: markerDir(),
      fs: markerFs,
      now: () => Date.now(),
      pid: process.pid,
      appVersion: app.getVersion(),
      randomToken: () => crypto.randomBytes(6).toString('hex'),
      joinPath: (...parts) => path.join(...parts),
      warn: (message, err) => log.warn(message, err),
    });
  }
  return markerStore;
}

function currentTarget(): LogUploadTarget | null {
  return resolveLogUploadTarget({ region: CURRENT_CINDY_REGION });
}

const gateDeps: ConsentGateDeps = {
  isTargetConfigured: () => currentTarget() !== null,
  refreshFromDisk: () => {
    refreshAnalyticsSettingsFromDisk();
    refreshLogUploadSettingsFromDisk();
  },
  readPrivacyConsentAccepted: () => {
    if (!isAnalyticsConsentRecordReadable()) {
      throw new Error('analytics settings record is present but unreadable');
    }
    return readAnalyticsSettings().privacyConsentAccepted;
  },
  readCrashAutoUploadEnabled: () => {
    if (!isLogUploadSettingsReadable()) {
      throw new Error('log-upload settings record is present but unreadable');
    }
    return isCrashAutoUploadEnabled();
  },
};

const MANUAL_CONSENT_FILE = 'manual-log-upload-consent.json';
const MAX_MANUAL_CONSENT_BYTES = 4096;

function manualConsentPath(): string {
  return path.join(resolveAttachedServiceProfile(app.getPath('userData')), MANUAL_CONSENT_FILE);
}

function parseManualConsent(content: string): boolean {
  const version: unknown = JSON.parse(content);
  if (typeof version !== 'string' || !version) throw new Error('invalid manual log upload consent');
  return version === LEGAL_TERMS_VERSION;
}

async function readManualConsent(): Promise<boolean | null> {
  try {
    const bytes = readBoundedFileNoFollowSync(manualConsentPath(), MAX_MANUAL_CONSENT_BYTES);
    if (bytes === null) return null;
    return parseManualConsent(bytes.toString('utf8'));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? false : null;
  }
}

async function evaluateManualConsent(): Promise<GateVerdict> {
  if (!currentTarget()) return { kind: 'denied', reason: 'not-configured' };
  const globalConsent = await readAnalyticsConsentFromDisk();
  const consent = globalConsent === false ? await readManualConsent() : globalConsent;
  if (consent === null) return { kind: 'unknown' };
  return consent ? { kind: 'allowed' } : { kind: 'denied', reason: 'no-consent' };
}

function directoryScopeDigest(dir: string, stat: fs.BigIntStats): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([dir, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]))
    .digest('hex');
}

async function persistManualConsent(version: string): Promise<void> {
  const file = manualConsentPath();
  const verifyTarget = () => {
    if (manualConsentPath() !== file) throw recoveryFailure('DIRECTORY');
  };
  const layout = getActiveAttachedClientData();
  if (layout) {
    const dir = path.dirname(file);
    const expected = fs.lstatSync(dir, { bigint: true });
    if (
      !expected.isDirectory()
      || expected.isSymbolicLink()
      || expected.ino === 0n
      || directoryScopeDigest(dir, expected) !== layout.scope
    ) {
      throw recoveryFailure('DIRECTORY');
    }
    const pinned = pinDirectory(dir, dir);
    const destination = path.join(pinned.path, MANUAL_CONSENT_FILE);
    const temp = `${destination}.${crypto.randomUUID()}.tmp`;
    const verifyPinnedTarget = () => {
      verifyTarget();
      if (
        !pinned.stat.isDirectory()
        || pinned.stat.ino === 0n
        || pinned.stat.dev !== expected.dev
        || pinned.stat.ino !== expected.ino
        || directoryScopeDigest(dir, pinned.stat) !== layout.scope
      ) {
        throw recoveryFailure('DIRECTORY');
      }
      const current = fs.lstatSync(dir, { bigint: true });
      if (
        !current.isDirectory()
        || current.isSymbolicLink()
        || current.ino === 0n
        || current.dev !== pinned.stat.dev
        || current.ino !== pinned.stat.ino
      ) {
        throw recoveryFailure('DIRECTORY');
      }
    };
    let tempCreated = false;
    try {
      verifyPinnedTarget();
      await fs.promises.writeFile(temp, JSON.stringify(version), { flag: 'wx', mode: 0o600 });
      tempCreated = true;
      const stat = fs.lstatSync(temp, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || !stat.ino) {
        throw recoveryFailure('DIRECTORY');
      }
      verifyPinnedTarget();
      await replacePinnedSibling(temp, destination, stat.ino, false);
      tempCreated = false;
    } catch (err) {
      if (tempCreated) {
        await fs.promises.rm(temp, { force: true }).catch(() => undefined);
      }
      throw err;
    } finally {
      pinned.close();
    }
    return;
  }
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    verifyTarget();
    await fs.promises.writeFile(temp, JSON.stringify(version), { flag: 'wx', mode: 0o600 });
    verifyTarget();
    await fs.promises.rename(temp, file);
  } catch (err) {
    await fs.promises.rm(temp, { force: true }).catch(() => undefined);
    throw err;
  }
}

function buildMeta(args: {
  uploadCode: string;
  reason: LogUploadReason;
  crashToken?: string;
  crashAtMs?: number;
}): LogUploadMeta {
  const authState = authManager.getAuthState();
  return {
    uploadCode: args.uploadCode,
    userId: authState.user?.id ?? '',
    deviceId: authManager.getDeviceId(),
    appVersion: app.getVersion(),
    region: CURRENT_CINDY_REGION,
    platform: process.platform,
    arch: process.arch,
    osVersion: os.release(),
    uiLanguage: app.getLocale(),
    reason: args.reason,
    crashToken: args.crashToken,
    crashAtMs: args.crashAtMs,
  };
}

function buildPreviewMeta(): LogUploadPreviewMeta {
  const full = buildMeta({ uploadCode: '', reason: 'manual' });
  return {
    userId: full.userId,
    deviceId: full.deviceId,
    appVersion: full.appVersion,
    region: full.region,
    platform: full.platform,
    arch: full.arch,
    osVersion: full.osVersion,
    uiLanguage: full.uiLanguage,
  };
}

function clearCachedManualPreview(): void {
  cachedManualPreview = null;
  if (manualPreviewExpiryTimer) {
    clearTimeout(manualPreviewExpiryTimer);
    manualPreviewExpiryTimer = null;
  }
}

function setCachedManualPreview(snapshot: CachedManualPreview | null): void {
  clearCachedManualPreview();
  if (!snapshot) return;
  cachedManualPreview = snapshot;
  const timer = setTimeout(() => {
    if (cachedManualPreview?.token === snapshot.token) {
      cachedManualPreview = null;
    }
    if (manualPreviewExpiryTimer === timer) {
      manualPreviewExpiryTimer = null;
    }
  }, MANUAL_PREVIEW_TTL_MS);
  timer.unref?.();
  manualPreviewExpiryTimer = timer;
}

function getValidManualPreview(token: string): CachedManualPreview | null {
  if (!cachedManualPreview) return null;
  if (Date.now() - cachedManualPreview.createdAtMs > MANUAL_PREVIEW_TTL_MS) {
    clearCachedManualPreview();
    return null;
  }
  if (cachedManualPreview.token !== token) return null;
  const currentUserId = authManager.getAuthState().user?.id ?? '';
  if (cachedManualPreview.meta.userId !== currentUserId) {
    clearCachedManualPreview();
    return null;
  }
  return cachedManualPreview;
}

function runnerDeps(evaluateManualConsent?: () => Promise<GateVerdict>) {
  return {
    gate: gateDeps,
    evaluateManualConsent,
    resolveTarget: currentTarget,
    collect: (request: { reason: LogUploadReason; anchors: number[] }) =>
      collectLogsFromDisk(request),
    send: (
      target: LogUploadTarget,
      meta: LogUploadMeta,
      records: Parameters<typeof sendLogs>[3],
      options?: Parameters<typeof sendLogs>[4],
    ) => sendLogs({ fetchImpl: outboundFetch }, target, meta, records, options),
    buildMeta,
    generateUploadCode: () => generateUploadCode((size) => crypto.randomBytes(size), CURRENT_CINDY_REGION),
    markers: ensureMarkerStore(),
    now: () => Date.now(),
    log: {
      info: (message: string, ...rest: unknown[]) => log.info(message, ...rest),
      warn: (message: string, ...rest: unknown[]) => log.warn(message, ...rest),
    },
  };
}

export async function uploadPerformanceTraceReport(
  report: TraceReport,
  note: string,
  artifacts: () => Promise<import('../performance-trace/artifacts').TraceArtifact[]>,
): Promise<void> {
  await submitPerformanceReport(
    {
      owner: activeOwnerScopeKey,
      gate: () => evaluateGate(gateDeps, 'manual'),
      target: currentTarget,
      meta: (uploadCode) => buildMeta({ uploadCode, reason: 'manual' }),
      fetch: outboundFetch,
      artifacts,
    },
    report,
    note,
  );
}

async function logUploadSettingsPayload(): Promise<LogUploadSettingsPayload> {
  refreshAnalyticsSettingsFromDisk();
  refreshLogUploadSettingsFromDisk();
  const targetConfigured = currentTarget() !== null;
  const privacyConsentAccepted = readAnalyticsSettings().privacyConsentAccepted;
  const privacyConsent = targetConfigured && !privacyConsentAccepted
    ? await readAnalyticsConsentFromDisk()
    : null;
  const manualConsent = privacyConsent === false ? await readManualConsent() : null;
  const channelDefault = readAutoDiagnosticsDefaultForDisplay();
  return {
    targetConfigured,
    privacyConsentAccepted,
    crashAutoUploadEnabled: isCrashAutoUploadEnabled(channelDefault),
    crashAutoUploadCustomized: isCrashAutoUploadCustomized(),
    autoDiagnosticsDefaultEnabled: channelDefault.enabled,
    autoDiagnosticsDefaultSource: channelDefault.source,
    manualUploadAvailable: targetConfigured &&
      (privacyConsentAccepted || privacyConsent === true || manualConsent === true),
    manualUploadConsentRequired: manualConsent === false,
  };
}

function broadcastSettingsChange(payload: LogUploadSettingsPayload): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(LOG_UPLOAD_SETTINGS_CHANGE_CHANNEL, payload);
    } catch (err) {
      log.warn(`broadcast '${LOG_UPLOAD_SETTINGS_CHANGE_CHANNEL}' failed (non-fatal)`, err);
    }
  }
}

function handleFatalShutdown(reason: string): void {
  try {
    const target = currentTarget();
    if (!target) return;
    const verdict = evaluateGate(gateDeps, 'crash-immediate');
    if (verdict.kind === 'denied') {
      ensureMarkerStore().clearAll();
      return;
    }
    const crashAtMs = Date.now();
    const marker = ensureMarkerStore().write('crash', crashAtMs);
    if (verdict.kind !== 'allowed') return;
    log.warn(`fatal shutdown (${reason}) — attempting immediate log upload (best effort)`);
    void runUpload(runnerDeps(), {
      reason: 'crash-immediate',
      anchors: [crashAtMs],
      claimed: [],
      crashToken: marker?.token,
      crashAtMs,
    }).catch(() => undefined);
  } catch (err) {
    log.warn('fatal-shutdown log upload hook failed (non-fatal)', err);
  }
}

function backfillMarkersFromPostmortem(): void {
  const store = ensureMarkerStore();
  for (const report of getPreviousRunReports()) {
    if (!shouldBackfillForReportKind(report.kind)) continue;
    const crashAtMs = crashAtFromMarker(report.marker) ?? Date.now();
    const written = store.write('native-crash', crashAtMs);
    log.warn(
      `postmortem kind=${report.kind} → pending log-upload marker ` +
        `${written ? `token=${written.token}` : '(write failed)'} crashAt=${new Date(crashAtMs).toISOString()}`,
    );
  }
}

async function runStartupBackfill(): Promise<CrashBackfillOutcome> {
  const store = ensureMarkerStore();
  const claimed = store.claimAll();
  if (claimed.length === 0) return 'none';
  const anchors = claimed.map((c) => c.marker.crashAtMs);
  log.info(`startup log-upload backfill: ${claimed.length} pending crash marker(s)`);
  const grouping = selectBackfillGrouping(claimed);
  const outcome = await runUpload(runnerDeps(), {
    reason: 'crash-backfill',
    anchors,
    claimed,
    crashToken: grouping.crashToken,
    crashAtMs: grouping.crashAtMs,
  });
  log.info(`startup log-upload backfill outcome=${outcome.kind}`);
  return outcome.kind;
}

function isNetworkOnline(): boolean {
  try {
    return net.isOnline();
  } catch {
    return true;
  }
}

function clearCrashBackfillRetry(): void {
  if (crashBackfillRetryTimer) {
    clearTimeout(crashBackfillRetryTimer);
    crashBackfillRetryTimer = null;
  }
  crashBackfillAwaitingRetry = false;
}

export function crashBackfillRetryDelayMs(retryIndex: number): number {
  return CRASH_BACKFILL_RETRY_DELAYS_MS[Math.min(retryIndex, CRASH_BACKFILL_RETRY_DELAYS_MS.length - 1)];
}

function scheduleCrashBackfillRetry(outcome: CrashBackfillOutcome): void {
  if (crashBackfillQuitting) {
    clearCrashBackfillRetry();
    return;
  }
  const waitingForNetwork = outcome === 'offline' || outcome === 'skipped-throttled';
  if (!waitingForNetwork && crashBackfillRetries >= CRASH_BACKFILL_MAX_RETRIES) {
    log.warn(`crash log backfill gave up after ${crashBackfillRetries} retries; markers stay for next launch`);
    clearCrashBackfillRetry();
    return;
  }
  const delay = waitingForNetwork
    ? CRASH_BACKFILL_RETRY_DELAYS_MS[CRASH_BACKFILL_RETRY_DELAYS_MS.length - 1]
    : crashBackfillRetryDelayMs(crashBackfillRetries);
  if (!waitingForNetwork) crashBackfillRetries += 1;
  crashBackfillAwaitingRetry = true;
  if (crashBackfillRetryTimer) clearTimeout(crashBackfillRetryTimer);
  crashBackfillRetryTimer = setTimeout(() => {
    crashBackfillRetryTimer = null;
    void attemptCrashBackfill('retry');
  }, delay);
  crashBackfillRetryTimer.unref?.();
}

async function attemptCrashBackfill(trigger: 'startup' | 'retry' | 'online'): Promise<CrashBackfillOutcome> {
  if (crashBackfillRunning) return 'none';
  crashBackfillRunning = true;
  crashBackfillAwaitingRetry = false;
  if (crashBackfillRetryTimer) {
    clearTimeout(crashBackfillRetryTimer);
    crashBackfillRetryTimer = null;
  }
  let outcome: CrashBackfillOutcome;
  try {
    outcome = isNetworkOnline() ? await runStartupBackfill() : 'offline';
  } catch (err) {
    log.warn('startup log-upload backfill failed (non-fatal)', err);
    outcome = 'error';
  } finally {
    crashBackfillRunning = false;
  }
  if (RETRYABLE_BACKFILL_OUTCOMES.has(outcome) && ensureMarkerStore().countPending() > 0) {
    log.info(`crash log backfill will retry trigger=${trigger} outcome=${outcome} retries=${crashBackfillRetries}`);
    scheduleCrashBackfillRetry(outcome);
  } else {
    clearCrashBackfillRetry();
    crashBackfillRetries = 0;
  }
  return outcome;
}

export function notifyCrashBackfillNetworkOnline(): void {
  notifyOutcomeDiagnosticsOnline();
  if (!crashBackfillAwaitingRetry || crashBackfillRunning) return;
  void attemptCrashBackfill('online');
}

export function scheduleStartupBackfill(): void {
  if (startupBackfillTimer) return;
  startupBackfillTimer = setTimeout(() => {
    startupBackfillTimer = null;
    try {
      backfillMarkersFromPostmortem();
    } catch (err) {
      log.warn('postmortem marker backfill failed (non-fatal)', err);
    }
    void attemptCrashBackfill('startup');
  }, STARTUP_BACKFILL_DELAY_MS);
  startupBackfillTimer.unref?.();
}

function evaluateAutoDiagnosticsPolicy(): AutoDiagnosticsPolicy {
  const verdict = evaluateGate(gateDeps, 'crash-backfill');
  if (verdict.kind === 'unknown') return 'unknown';
  return verdict.kind === 'allowed' ? 'on' : 'off';
}

function refreshStructuredDiagnosticsPolicy(): void {
  try {
    getDesktopStructuredDiagnostics()?.refreshPolicy();
  } catch (err) {
    log.warn('refresh structured diagnostics policy failed (non-fatal)', err);
  }
  refreshOutcomeDiagnosticsPolicy();
}

export function initStructuredDiagnosticsService(options?: { hostClientMode?: boolean }): void {
  try {
    initDesktopStructuredDiagnostics({
      evaluatePolicy: evaluateAutoDiagnosticsPolicy,
      evaluateManualConsent,
      resolveTarget: currentTarget,
      countPendingCrashMarkers: () => ensureMarkerStore().countPending(),
      onNetworkOnline: notifyCrashBackfillNetworkOnline,
      getExtraPreviewEvents: previewDesktopOutcomeDiagnostics,
    });
  } catch (err) {
    log.warn('structured diagnostics init failed (non-fatal)', err);
  }
  try {
    initDesktopOutcomeDiagnostics({
      evaluatePolicy: evaluateAutoDiagnosticsPolicy,
      resolveTarget: currentTarget,
      hostClientMode: options?.hostClientMode === true,
    });
  } catch (err) {
    log.warn('outcome diagnostics init failed (non-fatal)', err);
  }
}

function throwForOutcome(outcome: UploadOutcome): never {
  switch (outcome.kind) {
    case 'skipped-not-configured':
      return throwIpcError('LOG_UPLOAD_UNAVAILABLE', 'log upload target is not configured');
    case 'skipped-no-consent':
    case 'skipped-consent-unknown':
      return throwIpcError('PRIVACY_CONSENT_REQUIRED', 'privacy policy consent is required');
    case 'empty':
      return throwIpcError('LOG_UPLOAD_EMPTY', 'no uploadable log records were collected');
    case 'failed':
      return throwIpcError('LOG_UPLOAD_FAILED', `log upload failed with status ${outcome.status}`);
    default:
      return throwIpcError('LOG_UPLOAD_FAILED', `log upload failed (${outcome.kind})`);
  }
}

export function initLogUploadService(): void {
  if (ipcRegistered) {
    log.warn('initLogUploadService called twice, ignoring');
    return;
  }
  ipcRegistered = true;

  const target = currentTarget();
  log.info(
    `log upload ${target ? 'enabled' : 'DISABLED (no target configured for this build)'} ` +
      `region=${CURRENT_CINDY_REGION} packaged=${app.isPackaged === true}`,
  );

  onFatalShutdown(handleFatalShutdown);

  ipcMain.handle('log-upload:settings-get', (event) => {
    assertTrustedAppRendererEvent(event);
    return logUploadSettingsPayload();
  });

  ipcMain.handle('log-upload:set-crash-auto', async (event, rawEnabled: unknown) => {
    assertTrustedAppRendererEvent(event);
    const enabled = rawEnabled === true;
    try {
      setCrashAutoUploadEnabled(enabled);
    } catch (err) {
      log.error('write log-upload setting failed', err);
      return throwIpcError('INTERNAL', 'failed to persist log upload settings');
    }
    if (!enabled) {
      clearCrashBackfillRetry();
      clearPendingOutcomeData();
      const removed = ensureMarkerStore().clearAll();
      if (removed > 0) {
        log.info(`crash auto-upload disabled — cleared ${removed} pending marker(s)`);
      }
    }
    refreshStructuredDiagnosticsPolicy();
    const payload = await logUploadSettingsPayload();
    broadcastSettingsChange(payload);
    return payload;
  });

  ipcMain.handle('log-upload:reset-crash-auto', async (event) => {
    assertTrustedAppRendererEvent(event);
    try {
      clearCrashAutoUploadOverride();
    } catch (err) {
      log.error('clear log-upload override failed', err);
      return throwIpcError('INTERNAL', 'failed to reset log upload settings');
    }
    try {
      if (!isCrashAutoUploadEnabled()) {
        clearCrashBackfillRetry();
        clearPendingOutcomeData();
        ensureMarkerStore().clearAll();
      }
    } catch (err) {
      log.warn('reset log upload settings could not resolve the channel default', err);
      refreshStructuredDiagnosticsPolicy();
      return throwIpcError('INTERNAL', 'failed to read log upload settings');
    }
    refreshStructuredDiagnosticsPolicy();
    const payload = await logUploadSettingsPayload();
    broadcastSettingsChange(payload);
    return payload;
  });

  ipcMain.handle('log-upload:accept-manual-consent', async (event, policyVersion: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (policyVersion !== LEGAL_TERMS_VERSION) {
      return throwIpcError('PRIVACY_CONSENT_REQUIRED', 'current privacy policy consent is required');
    }
    const verdict = await evaluateManualConsent();
    if (verdict.kind === 'unknown') {
      return throwIpcError('PRIVACY_CONSENT_REQUIRED', 'privacy consent could not be verified');
    }
    if (verdict.kind === 'denied') {
      if (verdict.reason === 'not-configured') {
        return throwIpcError('LOG_UPLOAD_UNAVAILABLE', 'log upload is unavailable');
      }
      try {
        await persistManualConsent(policyVersion);
      } catch (err) {
        log.error('write manual log upload consent failed', err);
        return throwIpcError('INTERNAL', 'failed to persist manual log upload consent');
      }
    }
    const payload = await logUploadSettingsPayload();
    broadcastSettingsChange(payload);
    return payload;
  });

  ipcMain.handle('log-upload:preview-manual', async (event): Promise<LogUploadPreviewPayload> => {
    assertTrustedAppRendererEvent(event);
    const generation = ++manualPreviewGeneration;
    const collected = await collectLogsFromDisk({ reason: 'manual', anchors: [] });
    const meta = buildPreviewMeta();
    const generatedAtMs = Date.now();
    const isLatest = generation === manualPreviewGeneration;
    const previewToken = isLatest && collected.records.length > 0 ? crypto.randomUUID() : '';
    if (isLatest) {
      setCachedManualPreview(
        previewToken.length > 0
          ? { token: previewToken, createdAtMs: generatedAtMs, meta, collected }
          : null,
      );
    }
    return {
      previewToken,
      generatedAtMs,
      meta,
      stats: {
        kept: collected.stats.kept ?? collected.records.length,
        droppedBySource: collected.stats.droppedBySource ?? 0,
        droppedByCap: collected.stats.droppedByCap ?? 0,
        lookbackDays: collected.stats.lookbackDays ?? 0,
        filesRead: collected.stats.filesRead ?? 0,
      },
      records: collected.records.map((r) => ({
        ts: r.ts,
        level: r.level,
        src: r.src,
        scope: r.scope,
        msg: r.msg,
      })),
    };
  });

  ipcMain.handle('log-upload:upload-now', async (event, rawOptions?: unknown): Promise<LogUploadResult> => {
    assertTrustedAppRendererEvent(event);
    if (manualUploadInFlight) {
      return throwIpcError('LOG_UPLOAD_BUSY', 'a log upload is already in progress');
    }
    const previewToken =
      rawOptions &&
      typeof rawOptions === 'object' &&
      'previewToken' in rawOptions &&
      typeof (rawOptions as { previewToken?: unknown }).previewToken === 'string'
        ? (rawOptions as { previewToken: string }).previewToken
        : undefined;

    manualUploadInFlight = true;
    try {
      if (previewToken !== undefined) {
        let previewExpired = false;
        let resolvedSnapshot: CachedManualPreview | null = null;
        const deps = runnerDeps(evaluateManualConsent);
        const outcome = await runUpload(
          {
            ...deps,
            collect: async () => {
              const snapshot = getValidManualPreview(previewToken);
              if (!snapshot) {
                previewExpired = true;
                return {
                  records: [],
                  coveredAnchors: [],
                  stats: {
                    filesRead: 0,
                    kept: 0,
                    lookbackDays: 0,
                    bytesRead: 0,
                    linesScanned: 0,
                    droppedBySource: 0,
                    droppedByCap: 0,
                    filesSkippedLegacyFormat: 0,
                    mainFilesStoppedAtViolation: 0,
                  },
                };
              }
              resolvedSnapshot = snapshot;
              return snapshot.collected;
            },
            buildMeta: (args) => ({
              ...(resolvedSnapshot ? resolvedSnapshot.meta : buildPreviewMeta()),
              uploadCode: args.uploadCode,
              reason: args.reason,
              crashToken: args.crashToken,
              crashAtMs: args.crashAtMs,
            }),
          },
          {
            reason: 'manual',
            anchors: [],
            claimed: [],
          },
        );
        if (previewExpired) {
          return throwIpcError(
            'LOG_UPLOAD_PREVIEW_EXPIRED',
            'log upload preview has expired; refresh and review before uploading',
          );
        }
        if (outcome.kind !== 'uploaded') return throwForOutcome(outcome);
        if (cachedManualPreview?.token === previewToken) {
          clearCachedManualPreview();
        }
        return { uploadCode: outcome.uploadCode, recordCount: outcome.recordCount };
      }

      const outcome = await runUpload(runnerDeps(evaluateManualConsent), {
        reason: 'manual',
        anchors: [],
        claimed: [],
      });
      if (outcome.kind !== 'uploaded') return throwForOutcome(outcome);
      return { uploadCode: outcome.uploadCode, recordCount: outcome.recordCount };
    } finally {
      manualUploadInFlight = false;
    }
  });

  onQuit('log-upload', shutdownLogUpload);
}

function shutdownLogUpload(): void {
  ipcRegistered = false;
  clearCachedManualPreview();
  crashBackfillQuitting = true;
  clearCrashBackfillRetry();
  if (startupBackfillTimer) {
    clearTimeout(startupBackfillTimer);
    startupBackfillTimer = null;
  }
}

export const __testing = {
  handleFatalShutdown,
  backfillMarkersFromPostmortem,
  runStartupBackfill,
  attemptCrashBackfill,
  shutdownLogUpload,
  evaluateAutoDiagnosticsPolicy,
  isFatalShutdownReason,
  crashBackfillState(): { retries: number; awaitingRetry: boolean; timerArmed: boolean } {
    return {
      retries: crashBackfillRetries,
      awaitingRetry: crashBackfillAwaitingRetry,
      timerArmed: crashBackfillRetryTimer !== null,
    };
  },
  hasCachedManualPreviewForTests(): boolean {
    return cachedManualPreview !== null;
  },
  resetForTests(): void {
    ipcRegistered = false;
    markerStore = null;
    manualUploadInFlight = false;
    clearCachedManualPreview();
    manualPreviewGeneration = 0;
    clearCrashBackfillRetry();
    crashBackfillRetries = 0;
    crashBackfillRunning = false;
    crashBackfillQuitting = false;
    if (startupBackfillTimer) {
      clearTimeout(startupBackfillTimer);
      startupBackfillTimer = null;
    }
  },
};
