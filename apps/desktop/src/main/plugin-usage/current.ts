import os from 'node:os';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import {
  activeOwnerScopeKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
  onAppSessionStable,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { PluginUsageService } from './service.js';
import { createPluginUsageReporting, type PluginUsageReporting } from './reporting.js';
import { onAuthStateChange } from '../authManager.js';
import { onAnalyticsPermissionChange } from '../analyticsSettingsService.js';
import type { PluginUsageOperationFact } from '@cindy/plugin-protocol';
import type { PluginUsageIdentity } from '../../shared/pluginUsage.js';
import { createPluginEnabledDayMarks } from './dayMarks.js';
import { PluginUsageOperations } from './operations.js';

const log = createLogger('plugin-usage');
let current: { epoch: number; ownerKey: string; service: PluginUsageService } | null = null;
let closedEpoch: number | null = null;
let reportingListenersRegistered = false;
let quitting = false;
interface ReportingOwner {
  ownerKey: string;
  reporting: PluginUsageReporting;
  operations?: PluginUsageOperations;
  foregroundAdmitted?: boolean;
}
let reportingOwner: ReportingOwner | undefined;

function invalidateReporting(): void {
  current?.service.invalidateReporting();
  reportingOwner?.operations?.invalidate();
}

function registerReportingListeners(): void {
  if (reportingListenersRegistered) return;
  reportingListenersRegistered = true;
  onAnalyticsPermissionChange(allowed => {
    if (!allowed) {
      invalidateReporting();
      if (reportingOwner) reportingOwner.foregroundAdmitted = false;
    } else refreshForegroundAdmission();
  });
  onAppSessionInvalidated(invalidateReporting);
  onAppSessionStable(refreshForegroundAdmission);
  onAuthStateChange(() => {
    current?.service.captureReporting();
    refreshForegroundAdmission();
  });
}

function reportingForOwner(ownerKey: string, ownerId: string): ReportingOwner {
  if (reportingOwner?.ownerKey === ownerKey) return reportingOwner;
  reportingOwner?.operations?.invalidate();
  registerReportingListeners();
  const reporting = createPluginUsageReporting(ownerId);
  const owner: ReportingOwner = { ownerKey, reporting };
  if (reporting.operations) {
    owner.operations = new PluginUsageOperations({
      scope: () => !quitting && reportingOwner === owner && !isAppSessionBoundaryPending() &&
        activeOwnerScopeKey() === ownerKey ? reporting.scope() : null,
      target: reporting.target,
      now: Date.now,
      dayMarks: createPluginEnabledDayMarks(ownerScopedUserDataPath('plugin-usage', 'daily-acks.json')),
      ...reporting.operations,
    });
  }
  reportingOwner = owner;
  return owner;
}

function currentPluginUsageOperations(): PluginUsageOperations | undefined {
  const { mode, dataOwnerId } = getActiveAppSession();
  if (quitting || isAppSessionBoundaryPending() || mode !== 'cloud' || !dataOwnerId) return undefined;
  return reportingForOwner(activeOwnerScopeKey(), dataOwnerId).operations;
}

function refreshForegroundAdmission(): void {
  try {
    const operations = currentPluginUsageOperations();
    if (operations && reportingOwner) reportingOwner.foregroundAdmitted = operations.admit() != null;
  } catch { }
}

export function initializePluginUsageForegroundAdmission(): void {
  registerReportingListeners();
  refreshForegroundAdmission();
}

export function shouldSamplePluginUsageForegroundInput(): boolean {
  const owner = reportingOwner;
  return !quitting && !isAppSessionBoundaryPending() && owner?.foregroundAdmitted === true &&
    owner.ownerKey === activeOwnerScopeKey() && owner.operations?.needsEnabledSample() === true;
}

export function currentPluginUsageService(): PluginUsageService | null {
  const snapshot = getCurrentDbClientSnapshot();
  const ownerKey = activeOwnerScopeKey();
  if (
    !snapshot ||
    quitting ||
    snapshot.clientEpoch === closedEpoch ||
    isAppSessionBoundaryPending() ||
    snapshot.userId !== getActiveAppSession().dataOwnerId
  )
    return null;
  if (current?.epoch === snapshot.clientEpoch && current.ownerKey === ownerKey)
    return current.service;
  if (current) void current.service.close();
  const service = new PluginUsageService({
    client: snapshot.client,
    deviceName: os.hostname(),
    reporting: reportingForOwner(ownerKey, snapshot.userId).reporting,
    isCurrent: () => {
      const latest = getCurrentDbClientSnapshot();
      return (
        !isAppSessionBoundaryPending() &&
        latest?.client === snapshot.client &&
        latest.clientEpoch === snapshot.clientEpoch &&
        latest.userId === snapshot.userId &&
        activeOwnerScopeKey() === ownerKey
      );
    },
    warn: () => log.warn('plugin usage database operation unavailable'),
  });
  current = { epoch: snapshot.clientEpoch, ownerKey, service };
  return service;
}

export function capturePluginUsageOperationReporter() {
  try {
    const operations = currentPluginUsageOperations();
    const admission = operations?.admit();
    if (!operations || admission == null) return undefined;
    return (identity: PluginUsageIdentity, fact: PluginUsageOperationFact) => {
      try { operations.record(admission, identity, fact); }
      catch { }
    };
  } catch { return undefined; }
}

export function invalidatePluginUsageEnabledSample(): void {
  reportingOwner?.operations?.invalidateEnabledSample();
}

export function sampleEnabledPluginsOnForegroundInput(
  readEnabled: Parameters<PluginUsageOperations['observeForegroundInput']>[0],
): void {
  const operations = currentPluginUsageOperations();
  if (operations && reportingOwner) reportingOwner.foregroundAdmitted = operations.observeForegroundInput(readEnabled);
}

export async function flushPluginUsageLifecycle(options?: { quitting: true }): Promise<void> {
  if (options?.quitting) quitting = true;
  reportingOwner?.operations?.invalidate();
  if (quitting) reportingOwner = undefined;
  const closing = current;
  closedEpoch = getCurrentDbClientSnapshot()?.clientEpoch ?? null;
  current = null;
  await closing?.service.close();
}
