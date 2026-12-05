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

export const HOST_USAGE_CLAUDE_ACCOUNT_CHANGED = USAGE_CLAUDE_ACCOUNT_CHANGED;
export { parseOrganizationQuotaResponse };

export interface HostEnterpriseQuotaPorts {
  /** Whether the current signed-in session is a cloud org membership eligible for enterprise quota. */
  isOrgAccount(): boolean;
  /** Current Model Access base URL (empty/null disables fetching). */
  modelAccessApiBaseUrl(): string | null | undefined;
  /** Coexistence plan A: while a desktop holds this profile, avoid background network refreshes. */
  isProfileHeld(): boolean;
  /** Fetch GET /api/model-access/quota using Cindy session authentication (not gateway key). */
  fetchQuota(baseUrl: string): Promise<unknown>;
  /** Optional listener for attached local clients (`eventHub`); `tapWindowBroadcast` still runs for Device Link. */
  onChanged?(payload: ClaudeAccountUsageSnapshot | ClaudeQuotaClear | null): void;
  now?: () => number;
}

export interface HostEnterpriseQuotaReader {
  readSnapshot(): ClaudeAccountUsageSnapshot | null;
  readQuotaClear(): ClaudeQuotaClear | null;
  triggerRefresh(force?: boolean): Promise<void>;
  invalidate(): void;
}

/**
 * Node Host adapter over the shared `createOrganizationQuotaReader` core.
 * Injects Host owner+generation+endpoint identity, `profileHold` gating, and outbound fetch.
 */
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
    canRefresh: () => !ports.isProfileHeld(),
    throttleForceAfterFailure: true,
    now,
  });

  return {
    readSnapshot: () => reader.readSnapshot(),
    readQuotaClear: () => reader.readQuotaClear(),
    triggerRefresh: (force) => reader.triggerRefresh(force),
    invalidate: () => reader.invalidate(),
  };
}
