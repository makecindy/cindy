import { isProviderDisabled } from '@cindy/model-providers';
import type { ClaudeQuotaClear } from '../../../desktop/src/shared/claudeQuotaState.js';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { tapWindowBroadcast } from '../../../desktop/src/main/device-link/broadcast-tap.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import {
  USAGE_CLAUDE_ACCOUNT_CHANGED,
  createOrganizationQuotaReader,
  parseOrganizationQuotaResponse,
  type ClaudeAccountUsageSnapshot,
} from '../../../desktop/src/main/usage/organizationAccountUsageCore.js';
import { createOrganizationQuotaPersistence } from '../../../desktop/src/main/usage/usageSnapshotPersistenceCore.js';

export const HOST_USAGE_CLAUDE_ACCOUNT_CHANGED = USAGE_CLAUDE_ACCOUNT_CHANGED;
export { parseOrganizationQuotaResponse };

export interface HostEnterpriseQuotaPorts {
  isOrgAccount(): boolean;
  modelAccessApiBaseUrl(): string | null | undefined;
  isProfileHeld(): boolean;
  fetchQuota(baseUrl: string): Promise<unknown>;
  onChanged?(payload: ClaudeAccountUsageSnapshot | ClaudeQuotaClear | null): void;
  now?: () => number;
}

export interface HostEnterpriseQuotaReader {
  readSnapshot(): ClaudeAccountUsageSnapshot | null;
  peekSnapshot(): ClaudeAccountUsageSnapshot | null;
  readQuotaClear(): ClaudeQuotaClear | null;
  triggerRefresh(force?: boolean): Promise<void>;
  invalidate(): void;
}

export function createHostEnterpriseQuotaReader(ports: HostEnterpriseQuotaPorts): HostEnterpriseQuotaReader {
  const now = () => (ports.now ? ports.now() : Date.now());
  const reader = createOrganizationQuotaReader({
    currentOwner() {
      if (isAppSessionBoundaryPending()) return null;
      if (!ports.isOrgAccount()) return null;
      if (isProviderDisabled(readModelDisableOverrides(), 'xd')) return null;
      const endpoint = ports.modelAccessApiBaseUrl()?.trim() ?? '';
      if (!endpoint) return null;
      const session = getActiveAppSession();
      const ownerKey = `${activeOwnerScopeKey()}:gen=${session.generation}`;
      return { ownerKey, sourceKey: endpoint };
    },
    async readQuota(owner) {
      const raw = await ports.fetchQuota(owner.sourceKey!);
      return parseOrganizationQuotaResponse(raw, now());
    },
    broadcast(payload) {
      tapWindowBroadcast(HOST_USAGE_CLAUDE_ACCOUNT_CHANGED, payload);
      ports.onChanged?.(payload);
    },
    persistence: createOrganizationQuotaPersistence(() => !ports.isProfileHeld()),
    canRefresh: () => !ports.isProfileHeld(),
    throttleForceAfterFailure: true,
    now,
  });

  return {
    readSnapshot: () => reader.readSnapshot(),
    peekSnapshot: () => reader.peekSnapshot(),
    readQuotaClear: () => reader.readQuotaClear(),
    triggerRefresh: (force) => reader.triggerRefresh(force),
    invalidate: () => reader.invalidate(),
  };
}
