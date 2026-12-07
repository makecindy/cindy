import os from 'node:os';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import {
  activeOwnerScopeKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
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
}
let reportingOwner: ReportingOwner | undefined;

function invalidateReporting(): void {
  current?.service.invalidateReporting();
  reportingOwner?.operations?.invalidate();
}

function reportingForOwner(ownerKey: string, ownerId: string): ReportingOwner {
  if (reportingOwner?.ownerKey === ownerKey) return reportingOwner;
  reportingOwner?.operations?.invalidate();
  if (!reportingListenersRegistered) {
    onAnalyticsPermissionChange(allowed => { if (!allowed) invalidateReporting(); });
    onAppSessionInvalidated(invalidateReporting);
    onAuthStateChange(() => {
      current?.service.captureReporting();
      reportingOwner?.operations?.admit();
    });
    reportingListenersRegistered = true;
  }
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

/** Default installs can commit before the renderer has attached this owner's SQLite client. */
function currentPluginUsageOperations(): PluginUsageOperations | undefined {
  const { mode, dataOwnerId } = getActiveAppSession();
  if (quitting || isAppSessionBoundaryPending() || mode !== 'cloud' || !dataOwnerId) return undefined;
  return reportingForOwner(activeOwnerScopeKey(), dataOwnerId).operations;
}

/** A retained DbClient may use global rawDB; epoch checks cannot be replaced by reference capture. */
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

/** Capture admission before the mutation. The returned callback only records a committed fact. */
export function capturePluginUsageOperationReporter() {
  try {
    const operations = currentPluginUsageOperations();
    const admission = operations?.admit();
    if (!operations || admission == null) return undefined;
    return (identity: PluginUsageIdentity, fact: PluginUsageOperationFact) => {
      try { operations.record(admission, identity, fact); }
      catch { /* Managed telemetry is best effort. */ }
    };
  } catch { return undefined; }
}

export function invalidatePluginUsageEnabledSample(): void {
  reportingOwner?.operations?.invalidateEnabledSample();
}

export function sampleEnabledPluginsOnForegroundInput(
  readEnabled: Parameters<PluginUsageOperations['observeForegroundInput']>[0],
): void {
  currentPluginUsageOperations()?.observeForegroundInput(readEnabled);
}

export async function flushPluginUsageLifecycle(options?: { quitting: true }): Promise<void> {
  if (options?.quitting) quitting = true;
  reportingOwner?.operations?.invalidate();
  reportingOwner = undefined;
  const closing = current;
  closedEpoch = getCurrentDbClientSnapshot()?.clientEpoch ?? null;
  current = null;
  await closing?.service.close();
}
