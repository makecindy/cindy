import { app, net, powerMonitor } from 'electron';
import crypto from 'node:crypto';

import type { SlsUploadTarget } from '@cindy/maker-shared/diagnostic-events';

import { CURRENT_CINDY_REGION } from '../../shared/brandRegion';
import type { StructuredDiagnosticPreviewEvent } from '../../shared/logUpload';
import * as authManager from '../authManager';
import { installedHandoverSwitch } from '../hostHandoverSwitchCore.js';
import { onQuit } from '../lifecycle';
import { createLogger } from '../logger';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop';
import { createDiagnosticQueueFileStorage } from './diagnosticQueueFile';
import {
  clearPendingUpdateLaunch,
  createOutcomeDiagnosticsReporter,
  createPendingReportId,
  isOutcomeDiagnosticsEnabledNow,
  outcomeQueuePath,
  pendingUpdateResultPath,
  resolvePendingUpdateLaunch,
  setOutcomeDiagnosticsPolicyReader,
  setOutcomeDiagnosticsSink,
  stagePendingUpdateLaunch as stagePendingUpdateLaunchFile,
  type ClassifiedOutcome,
  type OutcomeAutoPolicy,
  type OutcomeDiagnosticsReporter,
} from './outcomeDiagnosticsCore';
import { scopeForUserId } from './structuredDiagnosticsRuntime';

export { createPendingReportId, isOutcomeDiagnosticsEnabledNow };

const log = createLogger('outcome-diagnostics');

export interface DesktopOutcomeDiagnosticsOptions {
  evaluatePolicy(): OutcomeAutoPolicy;
  resolveTarget(): Omit<SlsUploadTarget, 'region'> | null;
  hostClientMode: boolean;
}

let reporter: OutcomeDiagnosticsReporter | null = null;
let policyEvaluator: (() => OutcomeAutoPolicy) | null = null;
let unsubscribeAuth: (() => void) | null = null;
let removeResumeListener: (() => void) | null = null;
let authSettled = false;
let lastScope: string | null | undefined;
let lastHostClientMode = false;

const isOnline = (): boolean => {
  try { return net.isOnline(); } catch { return true; }
};

const safePolicy = (): OutcomeAutoPolicy => {
  try { return policyEvaluator ? policyEvaluator() : 'unknown'; } catch { return 'unknown'; }
};

const currentUserId = (): string | null => {
  try { return authManager.getAuthState().user?.id ?? null; } catch { return null; }
};

const currentAuthScope = (): string | null | undefined => (
  authSettled ? scopeForUserId(currentUserId()) : undefined
);

const pendingFile = (): string => pendingUpdateResultPath(app.getPath('appData'), CURRENT_CINDY_REGION);
const queueFile = (): string => outcomeQueuePath(app.getPath('appData'), CURRENT_CINDY_REGION);

export function recordUpdateOutcome(outcome: ClassifiedOutcome | null): boolean {
  if (!outcome || !reporter) return false;
  try {
    return reporter.record({
      category: outcome.category,
      stage: outcome.stage,
      status: outcome.status,
      code: outcome.code,
      targetVersion: outcome.targetVersion,
      attemptId: outcome.dedupeKey,
    });
  } catch {
    return false;
  }
}

export function stagePendingUpdateLaunch(targetVersion: string | undefined): boolean {
  try {
    const policy = safePolicy();
    if (policy !== 'on' || !targetVersion) return false;
    return stagePendingUpdateLaunchFile(
      pendingFile(),
      {
        attemptId: createPendingReportId(),
        fromVersion: app.getVersion(),
        targetVersion,
        arch: process.arch,
        now: Date.now(),
        accountScope: currentAuthScope(),
      },
      policy,
    );
  } catch {
    return false;
  }
}

export function clearPendingOutcomeData(): void {
  try { reporter?.clear(); } catch { }
  try { clearPendingUpdateLaunch(pendingFile()); } catch { }
  try { installedHandoverSwitch()?.clearPendingReport(); } catch { }
}

export function refreshOutcomeDiagnosticsPolicy(): void {
  try {
    const policy = safePolicy();
    if (policy === 'off') {
      clearPendingOutcomeData();
      reporter?.refreshPolicy();
      return;
    }
    if (policy === 'on' && authSettled) settlePendingLaunchAndSwitch(lastHostClientMode);
    reporter?.refreshPolicy();
  } catch { }
}

function handleAuthStateChange(): void {
  if (!reporter || !authSettled) return;
  const next = scopeForUserId(currentUserId());
  if (next === lastScope) return;
  const previous = lastScope;
  lastScope = next;
  if (previous) {
    clearPendingOutcomeData();
    return;
  }
  reporter.notifyAuthScopeChanged();
}

export function noteOutcomeDiagnosticsAuthSettled(): void {
  if (authSettled) {
    handleAuthStateChange();
    return;
  }
  authSettled = true;
  lastScope = scopeForUserId(currentUserId());
  reporter?.notifyAuthScopeChanged();
  settlePendingLaunchAndSwitch(lastHostClientMode);
  if (safePolicy() === 'on') reporter?.notifyOnline();
}

export function notifyOutcomeDiagnosticsOnline(): void {
  try { reporter?.notifyOnline(); } catch { }
}

export function previewDesktopOutcomeDiagnostics(): StructuredDiagnosticPreviewEvent[] {
  if (!reporter) return [];
  try {
    const { pending, sent } = reporter.preview();
    const project = (items: typeof pending, delivery: 'pending' | 'sent'): StructuredDiagnosticPreviewEvent[] =>
      items.map((event) => ({
        ts: event.ts,
        level: event.level,
        category: event.category,
        code: event.code,
        message: event.code,
        route: null,
        repeatCount: 1,
        delivery,
        meta: {
          stage: event.stage,
          status: event.status,
          arch: event.arch,
          ...(event.targetVersion ? { targetVersion: event.targetVersion } : {}),
        },
      }));
    return [...project(sent, 'sent'), ...project(pending, 'pending')];
  } catch {
    return [];
  }
}

function settlePendingLaunchAndSwitch(hostClientMode: boolean): void {
  if (!reporter || !authSettled) return;
  const policy = safePolicy();
  if (policy === 'off') {
    clearPendingOutcomeData();
    return;
  }
  if (policy === 'unknown') return;

  try {
    const resolved = resolvePendingUpdateLaunch(
      pendingFile(),
      { currentVersion: app.getVersion(), arch: process.arch, now: Date.now(), accountScope: scopeForUserId(currentUserId()) },
      policy,
    );
    if (resolved) {
      reporter.record({ ...resolved.event, attemptId: resolved.attemptId });
    }
  } catch (err) {
    log.warn('resolve pending update launch failed (non-fatal)', err);
  }

  try {
    const sw = installedHandoverSwitch();
    const peeked = sw?.peekPendingReport();
    if (!peeked) return;
    if (hostClientMode) {
      const consumed = sw?.consumePendingReport();
      if (consumed) {
        reporter.record({ category: 'host-switch-result', stage: 'switch', status: 'ok', code: 'SWITCH_OK', attemptId: consumed.id });
      }
    } else if (peeked.failed || !peeked.enabled) {
      const consumed = sw?.consumePendingReport();
      if (consumed && (consumed.failed || consumed.code)) {
        reporter.record({
          category: 'host-switch-result',
          stage: consumed.failed ? 'rollback' : 'switch',
          status: 'failed',
          code: consumed.code ?? 'SWITCH_ROLLBACK_FAILED',
          attemptId: consumed.id,
        });
      }
    }
  } catch (err) {
    log.warn('resolve pending host switch report failed (non-fatal)', err);
  }
}

export function initDesktopOutcomeDiagnostics(options: DesktopOutcomeDiagnosticsOptions): OutcomeDiagnosticsReporter {
  if (reporter) return reporter;
  policyEvaluator = options.evaluatePolicy;
  setOutcomeDiagnosticsPolicyReader(options.evaluatePolicy);
  lastHostClientMode = options.hostClientMode;
  const created = createOutcomeDiagnosticsReporter({
    storage: createDiagnosticQueueFileStorage(queueFile()),
    region: CURRENT_CINDY_REGION,
    platform: `desktop-${process.platform}`,
    arch: process.arch,
    resolveTarget: options.resolveTarget,
    evaluatePolicy: options.evaluatePolicy,
    getAuthScope: currentAuthScope,
    onPolicyDenied: clearPendingOutcomeData,
    getDeviceId: () => {
      try { return authManager.getDeviceId() || null; } catch { return null; }
    },
    getOnline: isOnline,
    getAppVersion: () => app.getVersion(),
    fetch: (url, init) => outboundFetch(url, init),
    randomBytes: (size) => crypto.randomBytes(size),
    now: () => Date.now(),
    scheduleTimer: (callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return () => clearTimeout(timer);
    },
  });
  reporter = created;
  setOutcomeDiagnosticsSink({ recordOutcome: recordUpdateOutcome, stagePendingUpdate: stagePendingUpdateLaunch });
  unsubscribeAuth = authManager.onAuthStateChange(() => handleAuthStateChange());
  void created.start().catch((err) => log.warn('outcome diagnostics start failed (non-fatal)', err));
  if (authSettled) {
    lastScope = scopeForUserId(currentUserId());
    settlePendingLaunchAndSwitch(options.hostClientMode);
  }

  const onResume = () => notifyOutcomeDiagnosticsOnline();
  try {
    powerMonitor.on('resume', onResume);
    removeResumeListener = () => powerMonitor.removeListener('resume', onResume);
  } catch { }
  onQuit('outcome-diagnostics', disposeDesktopOutcomeDiagnostics);
  return created;
}

export function disposeDesktopOutcomeDiagnostics(): void {
  unsubscribeAuth?.();
  unsubscribeAuth = null;
  removeResumeListener?.();
  removeResumeListener = null;
  reporter?.dispose();
  reporter = null;
  policyEvaluator = null;
  setOutcomeDiagnosticsPolicyReader(null);
  setOutcomeDiagnosticsSink(null);
  authSettled = false;
  lastScope = undefined;
  lastHostClientMode = false;
}
