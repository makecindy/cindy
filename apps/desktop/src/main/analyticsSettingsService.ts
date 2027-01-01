import { createReporterHandoverCore, type ProductReporter, type ReporterAuthority } from './product-token-usage/reporterHandoverCore.js';
import { BrowserWindow, ipcMain } from 'electron';

import { createAnalyticsTransfer } from './product-token-usage/analyticsTransferCore.js';
import { createAnalyticsSettingsWriter, projectAnalyticsSettings } from './analyticsSettingsCore.js';
import * as authManager from './authManager';
import {
  acceptPrivacyConsent, acknowledgeConsent, applyHandedOffSetting,
  clearAnalyticsEnabledOverride,
  closeLegacyConsentMigration,
  isAnalyticsAllowed, isReportingBuild, isAnalyticsConsentRecordReadable,
  isAnalyticsEnabledCustomized,
  migrateExistingLoginAsConsented,
  readAnalyticsSettings, refreshAnalyticsSettingsFromDisk,
  setAnalyticsEnabled,
} from './analytics-settings-store';
import { createAnalyticsWindowReporter, type AnalyticsWindowAuthority } from './product-token-usage/analyticsWindowCore.js';
import type { captureConsent, ConsentInvoke, ConsentChannel } from './privacyConsentCore.js';
import { acknowledgeCurrentTerms, acceptCurrentLegalTerms, hasSavedLegalTerms, readLegalTermsConsentStatus, saveCurrentLegalTerms } from './legal-terms-store';
import { createLogger } from './logger';
import { onQuit } from './lifecycle';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer.js';
import { throwIpcError } from './utils/ipcValidate.js';
import {
  ANALYTICS_SETTINGS_CHANGE_CHANNEL,
  type AnalyticsSettingsPayload,
} from '../shared/analyticsSettings';

const log = createLogger('analytics-settings');

let suspended = false;
let native: ReturnType<typeof createAnalyticsTransfer> | undefined;
export function isAnalyticsPreferenceWritePending(): boolean {
  return native?.busy() === true;
}

export async function invokeAnalyticsPreference(...args: Parameters<ReturnType<typeof createAnalyticsTransfer>['write']>) {
  if (!native || suspended) throwIpcError('PRECONDITION_FAILED', 'Statistics service unavailable');
  return native.write(...args);
}

let permissionEpoch = 0;
let stopTimers: () => void;
let transfer: ReturnType<typeof createReporterHandoverCore> | undefined;
let consentAttached = false;
let accepting = false;

export function attachConsentWriter() {
  if (ipcRegistered || transfer || consentAttached) throw new Error('Statistics service already registered');
  consentAttached = true;
}

export async function invokeHostConsent(channel: ConsentChannel, send: ReturnType<typeof captureConsent>, invoke: ConsentInvoke) {
  if (!ipcRegistered || !consentAttached || transfer || accepting) throwIpcError('PRECONDITION_FAILED', 'Consent unavailable');
  localWriter();
  const epoch = permissionEpoch;
  const current = () => {
    localWriter();
    if (epoch !== permissionEpoch || !ipcRegistered) throwIpcError('OWNER_CHANGED', 'Consent authority changed');
  };
  const first = channel === 'analytics:consent-accept' && !readAnalyticsSettings().privacyConsentAccepted;
  accepting = true;
  native?.pauseReconcile();
  try {
    const check = await send(body => { current(); return invoke(body); });
    check();
    current();
    if (channel === 'analytics:consent-accept') acknowledgeConsent();
    acknowledgeCurrentTerms();
    if (first) applyPermissionChange();
    else broadcastSettingsChange();
    check();
    return analyticsSettingsPayload();
  } finally {
    accepting = false;
    native?.resumeReconcile();
  }
}

function localWriter() {
  if (suspended || native?.busy()) throwIpcError('PRECONDITION_FAILED', 'Statistics writer retired');
}

export function connectAnalyticsWindows(authority: AnalyticsWindowAuthority) {
  return createAnalyticsWindowReporter(authority, {
    connect: connectAnalyticsReporter, alreadySaved: hasSavedLegalTerms, save: saveCurrentLegalTerms, analyticsSettingsPayload,
  });
}

export function connectAnalyticsReporter(authority: ReporterAuthority) {
  const source = productTokens;
  if (!source || !ipcRegistered || transfer || native || consentAttached) throw new Error('Statistics reporter unavailable');
  const epoch = permissionEpoch;
  let valid = true;
  const core: ReturnType<typeof createReporterHandoverCore> = createReporterHandoverCore(authority, source, {
    active: () => valid && epoch === permissionEpoch && productTokens === source,
    suspend() { suspended = true; stopTimers(); },
    settings() { refreshAnalyticsSettingsFromDisk(); return analyticsSettingsPayload(); },
    apply: applyHandedOffSetting,
    permission(allowed, enabled, check) {
      for (const listener of permissionListeners) { check(); listener(allowed, enabled); }
    },
  });
  let stopped: Promise<void> | undefined;
  const handle: typeof core = { ...core, stopAndDrain(ticket: string) {
    if (!ticket || transfer && transfer !== handle) return Promise.reject(new Error('Stale statistics receipt'));
    valid = false;
    stopped ??= core.stopAndDrain(ticket).then(() => { if (transfer === handle) transfer = undefined; });
    return stopped.then(() => ticket);
  } };
  core.assertExclusive();
  transfer = handle;
  return handle;
}

let productTokens: ProductReporter | undefined;
let ipcRegistered = false;
let migrationEvaluated = false;
let unsubscribeAuthState: (() => void) | null = null;

function writeOrThrowIpcError(write: () => void, context: string): void {
  try {
    write();
  } catch (err) {
    log.error(context, err);
    throwIpcError('INTERNAL', 'failed to persist analytics settings');
  }
}

function isReportingAllowedNow(): boolean {
  return isAnalyticsAllowed() && !authManager.isLocalMode();
}

export function analyticsSettingsPayload(): AnalyticsSettingsPayload {
  return projectAnalyticsSettings(readAnalyticsSettings(), isAnalyticsEnabledCustomized(), isReportingAllowedNow(),
    () => readLegalTermsConsentStatus(), err => log.warn('read legal terms consent failed (non-fatal)', err));
}

function broadcastSettingsChange(): void {
  if (!native) productTokens?.prepare();
  const payload = analyticsSettingsPayload();
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(ANALYTICS_SETTINGS_CHANGE_CHANNEL, payload);
    } catch (err) {
      log.warn(`broadcast '${ANALYTICS_SETTINGS_CHANGE_CHANNEL}' failed (non-fatal)`, err);
    }
  }
}

type PermissionListener = (allowed: boolean, explicitEnabled?: boolean) => void;
const permissionListeners = new Set<PermissionListener>();
export function onAnalyticsPermissionChange(listener: PermissionListener): () => void {
  permissionListeners.add(listener);
  return () => { permissionListeners.delete(listener); };
}

export function applyPermissionChange(explicitEnabled?: boolean): void {
  permissionEpoch++;
  if (suspended) {
    void transfer?.stopAndDrain('permission');
    return;
  }
  broadcastSettingsChange();
  const allowed = isReportingAllowedNow();
  for (const listener of permissionListeners) {
    try {
      listener(allowed, explicitEnabled);
    } catch (err) {
      log.warn('Could not apply usage statistics preference to local reporting', err);
      if (explicitEnabled !== undefined) throwIpcError('INTERNAL', 'failed to apply analytics preference');
    }
  }
}

const writeAnalyticsSettings = createAnalyticsSettingsWriter({
  persist: writeOrThrowIpcError,
  revoke: () => productTokens?.revokeAll(),
  set: enabled => setAnalyticsEnabled(enabled),
  reset: () => clearAnalyticsEnabledOverride(),
  acceptPrivacy: () => acceptPrivacyConsent(),
  acceptTerms: () => acceptCurrentLegalTerms(),
  apply: applyPermissionChange,
  read: analyticsSettingsPayload,
});

function migrateOrLog(): void {
  if (suspended || native?.busy()) return;
  try {
    if (migrateExistingLoginAsConsented(true)) applyPermissionChange();
  } catch (err) {
    log.warn('existing-login consent migration failed (non-fatal)', err);
  }
}

function sealMigrationWindowOrLog(): void {
  if (suspended || native?.busy()) return;
  try {
    closeLegacyConsentMigration();
  } catch (err) {
    log.warn('closing legacy consent migration window failed (non-fatal)', err);
  }
}

function closeMigrationWindowOrLog(): void {
  try {
    if (!authManager.hasNoPersistedAuthCredentials()) {
      log.info('legacy consent migration window kept open — persisted credentials still present');
      return;
    }
  } catch (err) {
    log.warn('persisted credential probe failed; keeping migration window open', err);
    return;
  }
  sealMigrationWindowOrLog();
}

export function noteAuthColdStartState(
  state: { isAuthenticated: boolean },
  pendingCompletion: Promise<{ isAuthenticated: boolean }> | null,
): void {
  if (migrationEvaluated || suspended) return;

  const signedIn = state.isAuthenticated && !authManager.isLocalMode();
  if (signedIn) {
    migrationEvaluated = true;
    migrateOrLog();
    return;
  }

  if (pendingCompletion) {
    void pendingCompletion
      .then((finalState) => {
        if (migrationEvaluated || suspended) return;
        migrationEvaluated = true;
        const finalSignedIn = finalState.isAuthenticated && !authManager.isLocalMode();
        if (finalSignedIn) migrateOrLog();
        else closeMigrationWindowOrLog();
      })
      .catch(() => {
        migrationEvaluated = true;
      });
    return;
  }

  migrationEvaluated = true;
  closeMigrationWindowOrLog();
}

export function initAnalyticsSettingsService(reporter?: ProductReporter, attached = false): void {
  if (ipcRegistered) {
    log.warn('initAnalyticsSettingsService called twice, ignoring');
    return;
  }
  ipcRegistered = true;
  productTokens = reporter;
  suspended = false;
  if (attached) {
    const control = reporter?.report.control;
    if (!reporter || !control?.matches(reporter) || !control.attach || !control.dispatch || !control.resume)
      throw new Error('Statistics control unavailable');
    control.attach();
    native = createAnalyticsTransfer({
      account() {
        const auth = authManager.getAuthState();
        return auth.isAuthenticated ? auth.user?.id ?? null : null;
      },
      eligible: () => isReportingBuild() && !authManager.isLocalMode(),
      drain: control.stop, resume: control.resume, dispatch: control.dispatch,
      read() {
        refreshAnalyticsSettingsFromDisk();
        if (!isAnalyticsConsentRecordReadable()) throwIpcError('PRECONDITION_FAILED', 'Statistics consent unavailable');
        return analyticsSettingsPayload();
      },
      publish: applyPermissionChange,
      accepting: () => accepting,
      consent: {
        epoch: () => permissionEpoch,
        write: check => applyHandedOffSetting('accept', check),
        terms: () => writeOrThrowIpcError(() => acceptCurrentLegalTerms(), 'record legal terms consent failed'),
      },
    });
  } else reporter?.prepare();
  const tick = () => {
    if (!suspended) void (native ? native.tick() : reporter?.report());
  };
  const interval = reporter && setInterval(tick, (45 + Math.random()*30)*60_000);
  interval?.unref();
  const first = reporter && setTimeout(tick, (1 + Math.random()*4)*60_000);
  first?.unref();
  stopTimers = () => {
    if (interval) clearInterval(interval);
    if (first) clearTimeout(first);
  };

  unsubscribeAuthState = authManager.onAuthStateChange(() => {
    native?.retire();
    if (!suspended) productTokens?.interrupt();
    if (authManager.isLocalMode()) sealMigrationWindowOrLog();
    if (native) {
      try {
        refreshAnalyticsSettingsFromDisk();
      } catch (err) {
        log.warn('refresh analytics settings on auth change failed (non-fatal)', err);
      }
    }
    applyPermissionChange();
  });

  ipcMain.handle('analytics:settings-get', (event) => {
    assertTrustedAppRendererEvent(event);
    if (native) refreshAnalyticsSettingsFromDisk();
    return analyticsSettingsPayload();
  });

  if (!attached) ipcMain.handle('analytics:settings-set-enabled', (event, rawEnabled: unknown) => {
    assertTrustedAppRendererEvent(event);
    localWriter();
    if (accepting) throwIpcError('PRECONDITION_FAILED', 'Consent in progress');
    return writeAnalyticsSettings(rawEnabled === true);
  });

  if (!attached) ipcMain.handle('analytics:settings-reset-enabled', (event) => {
    assertTrustedAppRendererEvent(event);
    localWriter();
    if (accepting) throwIpcError('PRECONDITION_FAILED', 'Consent in progress');
    return writeAnalyticsSettings('reset');
  });

  if (!consentAttached) ipcMain.handle('analytics:consent-accept', (event) => {
    assertTrustedAppRendererEvent(event);
    localWriter();
    if (!native) return writeAnalyticsSettings('accept');
    return native.accept(() => { localWriter(); assertTrustedAppRendererEvent(event); });
  });

  if (!consentAttached) ipcMain.handle('analytics:legal-terms-accept', (event) => {
    assertTrustedAppRendererEvent(event);
    localWriter();
    writeOrThrowIpcError(() => acceptCurrentLegalTerms(), 'record legal terms consent failed');
    broadcastSettingsChange();
    return analyticsSettingsPayload();
  });

  let stopped: Promise<void> | void;
  onQuit('analytics-settings', () => {
    suspended = true;
    stopTimers();
    stopped = native ? native.close() : transfer ? transfer.stopAndDrain('quit').then(() => {})
      : reporter?.report.control?.stop() ?? reporter?.interrupt();
    native = undefined;
    productTokens = undefined;
    ipcRegistered = false;
    unsubscribeAuthState?.();
    unsubscribeAuthState = null;
  });
  onQuit('analytics-settings-drain', () => stopped, 'async');
}

export const __testing = {
  resetForTests(): void {
    ipcRegistered = false;
    migrationEvaluated = false;
    consentAttached = false;
    unsubscribeAuthState?.();
    unsubscribeAuthState = null;
  },
  broadcastSettingsChange,
};
