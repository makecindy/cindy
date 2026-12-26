import {
  refreshQuotaCredentialOwner,
  cloudQuotaOwnerKey,
  quotaCredentialGeneration,
  onQuotaCredentialSourceChanged,
} from '../model-access/quotaCredentialState.js';
import type { ClaudeQuotaClear } from '../../shared/claudeQuotaState.js';
import { readOrganizationAccountUsage } from './organizationAccountUsage.js';
import {
  USAGE_CLAUDE_ACCOUNT_CHANGED,
  createOrganizationQuotaReader,
  type ClaudeAccountUsageSnapshot,
} from './organizationAccountUsageCore.js';
import { createOrganizationQuotaPersistence } from './usageSnapshotPersistenceCore.js';

import { BrowserWindow } from 'electron';
import { isProviderDisabled } from '@cindy/model-providers';

import { getAuthState } from '../authManager';
import { tapWindowBroadcast } from '../device-link/broadcast-tap.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';

export { USAGE_CLAUDE_ACCOUNT_CHANGED, type ClaudeAccountUsageSnapshot };

const IDLE_POLL_INTERVAL_MS = 5 * 60 * 1000;

let quotaSnapshotRevision = 0;
const quotaSnapshotListeners = new Set<() => void>();

function broadcast(payload: ClaudeAccountUsageSnapshot | null): void {
  quotaSnapshotRevision++;
  for (const listener of quotaSnapshotListeners) listener();

  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(USAGE_CLAUDE_ACCOUNT_CHANGED, payload);
    }
  }
  tapWindowBroadcast(USAGE_CLAUDE_ACCOUNT_CHANGED, payload);
}

function currentQuotaOwner(): { ownerKey: string } | null {
  if (isProviderDisabled(readModelDisableOverrides(), 'xd')) return null;
  const auth = getAuthState();
  if (auth.mode !== 'cloud' || auth.user?.membershipKind !== 'org' || !auth.dataOwnerId) return null;
  return { ownerKey: cloudQuotaOwnerKey(auth)! };
}

const reader = createOrganizationQuotaReader({
  currentOwner: currentQuotaOwner,
  readQuota: () => readOrganizationAccountUsage(),
  broadcast,
  persistence: createOrganizationQuotaPersistence(),
  readCredentialGeneration: quotaCredentialGeneration,
  beforeFetch: refreshQuotaCredentialOwner,
  idlePollIntervalMs: IDLE_POLL_INTERVAL_MS,
  queueOnOwnerMismatch: true,
});

export function __resetClaudeAccountUsageForTesting(): void {
  reader.reset();
  quotaSnapshotRevision = 0;
  quotaSnapshotListeners.clear();
}

export function triggerClaudeAccountUsageRefresh(force = false): Promise<void> {
  return reader.triggerRefresh(force);
}

export function readClaudeAccountUsageSnapshot(): ClaudeAccountUsageSnapshot | null {
  return reader.readSnapshot();
}

export function readClaudeAccountQuotaClear(): ClaudeQuotaClear | null {
  return reader.readQuotaClear();
}

export function readClaudeAccountUsageRevision(): number {
  return quotaSnapshotRevision;
}

export function observeClaudeAccountUsage(listener: () => void): () => void {
  quotaSnapshotListeners.add(listener);
  return () => { quotaSnapshotListeners.delete(listener); };
}

onQuotaCredentialSourceChanged((ownerKey) => {
  reader.invalidate({ expectedOwnerKey: ownerKey, refreshAfter: true });
});
