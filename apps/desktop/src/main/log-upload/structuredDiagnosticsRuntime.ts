import { app, BrowserWindow, ipcMain, net, powerMonitor } from 'electron';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import { CURRENT_CINDY_REGION } from '../../shared/brandRegion';
import {
  STRUCTURED_DIAGNOSTICS_STATUS_CHANGE_CHANNEL,
  type CrashSummaryUploadResult,
  type StructuredDiagnosticPreviewEvent,
  type StructuredDiagnosticsPreviewPayload,
  type StructuredDiagnosticsReceipt,
  type StructuredDiagnosticsStatusPayload,
} from '../../shared/logUpload';
import * as authManager from '../authManager';
import { onQuit } from '../lifecycle';
import { createLogger } from '../logger';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { GateVerdict } from './consentGate';
import { createDiagnosticQueueFileStorage } from './diagnosticQueueFile';
import { setStructuredDiagnosticRecorder } from './diagnosticSink';
import {
  DiagnosticsUnavailableError,
  PREVIEW_EVENT_LIMIT,
  STRUCTURED_DIAGNOSTICS_FILE_NAME,
  createStructuredDiagnosticsService,
  type AutoDiagnosticsPolicy,
  type StructuredDiagnosticsService,
} from './structuredDiagnostics';
import type { LogUploadTarget } from './types';

const log = createLogger('structured-diagnostics');

export interface DesktopStructuredDiagnosticsOptions {
  evaluatePolicy(): AutoDiagnosticsPolicy;
  evaluateManualConsent(): Promise<GateVerdict>;
  resolveTarget(): LogUploadTarget | null;
  countPendingCrashMarkers(): number;
  onNetworkOnline(): void;
  getExtraPreviewEvents?(): StructuredDiagnosticPreviewEvent[];
  onSignOut?(): void;
}

let service: StructuredDiagnosticsService | null = null;
let activeOptions: DesktopStructuredDiagnosticsOptions | null = null;
let authSettled = false;
let lastScope: string | null | undefined;
let unsubscribeAuth: (() => void) | null = null;
let unsubscribeStatus: (() => void) | null = null;
let removeResumeListener: (() => void) | null = null;

export function scopeForUserId(userId: string | null | undefined): string | null {
  if (!userId) return null;
  return `acct-${crypto.createHash('sha256').update(`cindy-diag:${CURRENT_CINDY_REGION}:${userId}`).digest('hex').slice(0, 32)}`;
}

function currentUserId(): string | null {
  try {
    return authManager.getAuthState().user?.id ?? null;
  } catch {
    return null;
  }
}

function isOnline(): boolean {
  try {
    return net.isOnline();
  } catch {
    return true;
  }
}

function broadcastStatus(status: StructuredDiagnosticsStatusPayload): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(STRUCTURED_DIAGNOSTICS_STATUS_CHANGE_CHANNEL, status);
    } catch (err) {
      log.warn('broadcast structured diagnostics status failed (non-fatal)', err);
    }
  }
}

function snapshotCounters(options: DesktopStructuredDiagnosticsOptions) {
  return {
    crashMarkerCount: safeCount(() => options.countPendingCrashMarkers()),
    windowCount: safeCount(() => BrowserWindow.getAllWindows().length),
    uptimeMs: Math.round(process.uptime() * 1000),
    online: isOnline(),
    platform: process.platform,
    arch: process.arch,
    osMajor: os.release().split('.')[0] ?? '',
  };
}

function safeCount(read: () => number): number {
  try {
    const value = read();
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

function handleAuthStateChange(): void {
  if (!service || !authSettled) return;
  const next = scopeForUserId(currentUserId());
  if (next === lastScope) return;
  const previous = lastScope;
  lastScope = next;
  if (previous) {
    log.info('account changed — cleared pending structured diagnostics');
    service.clearOnSignOut();
    try {
      activeOptions?.onSignOut?.();
    } catch (err) {
      log.warn('clear extra diagnostics on sign-out failed (non-fatal)', err);
    }
    return;
  }
  service.notifyAuthScopeChanged();
}

export function noteStructuredDiagnosticsAuthSettled(): void {
  if (authSettled) {
    handleAuthStateChange();
    return;
  }
  authSettled = true;
  lastScope = scopeForUserId(currentUserId());
  service?.notifyAuthScopeChanged();
}

function rethrowUnavailable(err: unknown): never {
  if (err instanceof DiagnosticsUnavailableError) {
    switch (err.reason) {
      case 'not-configured':
        return throwIpcError('LOG_UPLOAD_UNAVAILABLE', 'diagnostics upload is unavailable');
      case 'consent-required':
        return throwIpcError('PRIVACY_CONSENT_REQUIRED', 'privacy policy consent is required');
      case 'busy':
        return throwIpcError('LOG_UPLOAD_BUSY', 'a diagnostics upload is already in progress');
      case 'invalid':
        return throwIpcError('INVALID_PARAMS', 'invalid diagnostics summary');
      default:
        return throwIpcError('LOG_UPLOAD_FAILED', `diagnostics upload failed (${err.reason})`);
    }
  }
  return throwIpcError('LOG_UPLOAD_FAILED', 'diagnostics upload failed');
}

function registerIpc(options: DesktopStructuredDiagnosticsOptions): void {
  ipcMain.handle('log-upload:diagnostics-status', (event): StructuredDiagnosticsStatusPayload | null => {
    assertTrustedAppRendererEvent(event);
    if (!service) return null;
    service.refreshPolicy();
    return service.status();
  });

  ipcMain.handle('log-upload:diagnostics-record', (event, raw: unknown): boolean => {
    assertTrustedAppRendererEvent(event);
    return service?.recordRenderer(raw) ?? false;
  });

  ipcMain.handle('log-upload:diagnostics-report-crash', async (event, raw: unknown): Promise<StructuredDiagnosticsReceipt> => {
    assertTrustedAppRendererEvent(event);
    if (!service) return { state: 'unavailable' };
    return service.reportCrash(raw);
  });

  ipcMain.handle('log-upload:diagnostics-snapshot', async (event): Promise<StructuredDiagnosticsReceipt> => {
    assertTrustedAppRendererEvent(event);
    if (!service) return { state: 'unavailable' };
    return service.sendSnapshot(snapshotCounters(options));
  });

  ipcMain.handle('log-upload:diagnostics-preview', (event): StructuredDiagnosticsPreviewPayload | null => {
    assertTrustedAppRendererEvent(event);
    if (!service) return null;
    const base = service.preview();
    const extra = options.getExtraPreviewEvents?.() ?? [];
    if (extra.length === 0) return base;
    return {
      ...base,
      events: [...base.events, ...extra]
        .sort((left, right) => right.ts - left.ts)
        .slice(0, PREVIEW_EVENT_LIMIT),
    };
  });

  ipcMain.handle('log-upload:diagnostics-send-crash-summary', async (event, raw: unknown): Promise<CrashSummaryUploadResult> => {
    assertTrustedAppRendererEvent(event);
    if (!service) return throwIpcError('LOG_UPLOAD_UNAVAILABLE', 'diagnostics upload is unavailable');
    try {
      return await service.sendCrashSummaryOnce(raw);
    } catch (err) {
      return rethrowUnavailable(err);
    }
  });

  ipcMain.handle('log-upload:network-online', (event): void => {
    assertTrustedAppRendererEvent(event);
    notifyNetworkOnline(options);
  });
}

function notifyNetworkOnline(options: DesktopStructuredDiagnosticsOptions): void {
  service?.notifyOnline();
  try {
    options.onNetworkOnline();
  } catch (err) {
    log.warn('network-online crash backfill trigger failed (non-fatal)', err);
  }
}

export function initDesktopStructuredDiagnostics(options: DesktopStructuredDiagnosticsOptions): StructuredDiagnosticsService {
  if (service) return service;
  activeOptions = options;
  const file = path.join(app.getPath('userData'), 'diagnostics', STRUCTURED_DIAGNOSTICS_FILE_NAME);
  const created = createStructuredDiagnosticsService({
    storage: createDiagnosticQueueFileStorage(file),
    region: CURRENT_CINDY_REGION,
    platform: `desktop-${process.platform}`,
    resolveTarget: options.resolveTarget,
    evaluatePolicy: options.evaluatePolicy,
    evaluateManualConsent: options.evaluateManualConsent,
    getAuthScope: () => (authSettled ? scopeForUserId(currentUserId()) : undefined),
    getUserIdForScope: (scope) => {
      const userId = currentUserId();
      return userId && scopeForUserId(userId) === scope ? userId : null;
    },
    getDeviceId: () => {
      try {
        return authManager.getDeviceId() || null;
      } catch {
        return null;
      }
    },
    getOnline: isOnline,
    getAppVersion: () => app.getVersion(),
    getOsVersion: () => os.release(),
    getLocale: () => app.getLocale(),
    getPlatformMeta: () => ({ platform: process.platform, arch: process.arch, osMajor: os.release().split('.')[0] ?? '' }),
    fetch: (url, init) => outboundFetch(url, init),
    randomBytes: (size) => crypto.randomBytes(size),
    now: () => Date.now(),
    scheduleTimer: (callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return () => clearTimeout(timer);
    },
    warn: (message, ...rest) => log.warn(message, ...rest),
  });
  service = created;
  setStructuredDiagnosticRecorder((input) => {
    created.record(input, input.level === 'error' ? { flushImmediately: true } : {});
  });
  unsubscribeStatus = created.subscribe(broadcastStatus);
  unsubscribeAuth = authManager.onAuthStateChange(() => handleAuthStateChange());
  const onResume = () => notifyNetworkOnline(options);
  try {
    powerMonitor.on('resume', onResume);
    removeResumeListener = () => powerMonitor.removeListener('resume', onResume);
  } catch (err) {
    log.warn('power monitor unavailable for diagnostics resume trigger (non-fatal)', err);
  }
  registerIpc(options);
  void created.start().catch((err) => log.warn('structured diagnostics start failed (non-fatal)', err));
  onQuit('structured-diagnostics', disposeDesktopStructuredDiagnostics);
  return created;
}

export function getDesktopStructuredDiagnostics(): StructuredDiagnosticsService | null {
  return service;
}

export function disposeDesktopStructuredDiagnostics(): void {
  setStructuredDiagnosticRecorder(null);
  unsubscribeAuth?.();
  unsubscribeAuth = null;
  unsubscribeStatus?.();
  unsubscribeStatus = null;
  removeResumeListener?.();
  removeResumeListener = null;
  service?.dispose();
  service = null;
  activeOptions = null;
  authSettled = false;
  lastScope = undefined;
}
