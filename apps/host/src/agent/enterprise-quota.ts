import { isProviderDisabled } from '@cindy/model-providers';
import type { ClaudeQuotaClear } from '../../../desktop/src/shared/claudeQuotaState.js';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { tapWindowBroadcast } from '../../../desktop/src/main/device-link/broadcast-tap.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import type { ClaudeAccountUsageSnapshot } from '../../../desktop/src/main/usage/claudeAccountUsage.js';

export const HOST_USAGE_CLAUDE_ACCOUNT_CHANGED = 'usage:claude-account-changed';

const THROTTLE_MS = 10_000;

export interface HostEnterpriseQuotaPorts {
  /** Whether the current signed-in session is a cloud org membership eligible for enterprise quota. */
  isOrgAccount(): boolean;
  /** Current Model Access base URL (empty/null disables fetching). */
  modelAccessApiBaseUrl(): string | null | undefined;
  /** Coexistence plan A: while a desktop holds this profile, avoid background network refreshes. */
  isProfileHeld(): boolean;
  /** Fetch GET /api/model-access/quota using Cindy session authentication (not gateway key). */
  fetchQuota(baseUrl: string): Promise<unknown>;
  now?: () => number;
}

export interface HostEnterpriseQuotaReader {
  readSnapshot(): ClaudeAccountUsageSnapshot | null;
  readQuotaClear(): ClaudeQuotaClear | null;
  triggerRefresh(force?: boolean): Promise<void>;
  invalidate(): void;
}

/**
 * Pure parser for Model Access `GET /api/model-access/quota`, matching
 * `apps/desktop/src/main/usage/organizationAccountUsage.ts` and
 * `docs/dev-rules/protocol-compatibility/cindy-ai-enterprise-period-quota.md`.
 */
export function parseOrganizationQuotaResponse(
  data: unknown,
  nowMs: number = Date.now(),
): ClaudeAccountUsageSnapshot | 'unlimited' | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const row = data as Record<string, unknown>;
  if (
    typeof row.spend !== 'number' || !Number.isFinite(row.spend) || row.spend < 0
    || (row.maxBudget !== null && (typeof row.maxBudget !== 'number' || !Number.isFinite(row.maxBudget) || row.maxBudget <= 0))
    || (row.currency !== 'CNY' && row.currency !== 'USD')
    || (row.budgetResetAt !== null && (typeof row.budgetResetAt !== 'string' || !Number.isFinite(Date.parse(row.budgetResetAt))))
  ) {
    return null;
  }
  if (row.maxBudget === null) return 'unlimited';
  const dailyLimitEnabled = row.dailyLimitEnabled === true;
  const todaySpend = dailyLimitEnabled
    && typeof row.todaySpend === 'number'
    && Number.isFinite(row.todaySpend)
    && row.todaySpend >= 0
    ? row.todaySpend
    : null;
  return {
    spend: row.spend,
    maxBudget: row.maxBudget,
    currency: row.currency,
    budgetResetAt: row.budgetResetAt,
    todaySpend,
    dailyLimitEnabled,
    fetchedAt: nowMs,
  };
}

/**
 * Electron-free enterprise period quota reader for the Node Host.
 * Preserves Desktop's owner+generation+endpoint isolation, 10s throttle,
 * in-flight deduplication, and authoritative `unlimited` vs `invalidated` clear states.
 */
export function createHostEnterpriseQuotaReader(ports: HostEnterpriseQuotaPorts): HostEnterpriseQuotaReader {
  const now = ports.now ?? Date.now;
  let snapshot: ClaudeAccountUsageSnapshot | null = null;
  let snapshotOwnerKey: string | null = null;
  let snapshotEndpoint: string | null = null;
  let clearReason: ClaudeQuotaClear['quotaState'] = 'unlimited';
  let fetchInFlight = false;
  let fetchPromise: Promise<void> | null = null;
  let fetchIdentity: string | null = null;
  let lastFetchAt = 0;
  let lastFetchIdentity: string | null = null;
  let lastAttemptFailed = false;
  let generationCounter = 0;

  function currentOwner(): { ownerKey: string; endpoint: string; identity: string } | null {
    if (isAppSessionBoundaryPending()) return null;
    if (!ports.isOrgAccount()) return null;
    if (isProviderDisabled(readModelDisableOverrides(), 'xd')) return null;
    const endpoint = ports.modelAccessApiBaseUrl()?.trim() ?? '';
    if (!endpoint) return null;
    const session = getActiveAppSession();
    const ownerKey = `${activeOwnerScopeKey()}:gen=${session.generation}`;
    return { ownerKey, endpoint, identity: `${ownerKey}|${endpoint}` };
  }

  function maybeInvalidateForEndpointChange(owner: { ownerKey: string; endpoint: string }): void {
    if (snapshotOwnerKey === owner.ownerKey && snapshotEndpoint !== null && snapshotEndpoint !== owner.endpoint) {
      generationCounter += 1;
      snapshot = null;
      snapshotEndpoint = owner.endpoint;
      clearReason = 'invalidated';
      lastFetchAt = 0;
      lastAttemptFailed = false;
      tapWindowBroadcast(HOST_USAGE_CLAUDE_ACCOUNT_CHANGED, null);
    }
  }

  function invalidate(): void {
    const owner = currentOwner();
    generationCounter += 1;
    lastFetchAt = 0;
    lastFetchIdentity = null;
    lastAttemptFailed = false;
    if (owner) {
      snapshot = null;
      snapshotOwnerKey = owner.ownerKey;
      snapshotEndpoint = owner.endpoint;
      clearReason = 'invalidated';
      tapWindowBroadcast(HOST_USAGE_CLAUDE_ACCOUNT_CHANGED, null);
    } else {
      snapshot = null;
      snapshotOwnerKey = null;
      snapshotEndpoint = null;
    }
  }

  async function triggerRefresh(force = false): Promise<void> {
    const owner = currentOwner();
    if (!owner) return;
    maybeInvalidateForEndpointChange(owner);
    if (ports.isProfileHeld()) return;

    if (fetchInFlight) {
      if (fetchIdentity === owner.identity && fetchPromise) {
        await fetchPromise;
      }
      return;
    }
    const withinCooldown = lastFetchIdentity === owner.identity && now() - lastFetchAt < THROTTLE_MS;
    // After a failed initial fetch (404/429/5xx/invalid response), honor the 10s cooldown even
    // when warm-start callers pass force=true because snapshot is still null.
    if (withinCooldown && (!force || lastAttemptFailed)) return;

    fetchInFlight = true;
    fetchIdentity = owner.identity;
    lastFetchAt = now();
    lastFetchIdentity = owner.identity;
    lastAttemptFailed = true;
    const myGen = generationCounter;

    const pending = (async () => {
      try {
        let raw: unknown;
        try {
          raw = await ports.fetchQuota(owner.endpoint);
        } catch {
          return;
        }
        if (myGen !== generationCounter) return;
        const latest = currentOwner();
        if (!latest || latest.identity !== owner.identity) return;
        if (ports.isProfileHeld()) return;
        const parsed = parseOrganizationQuotaResponse(raw, now());
        if (parsed === 'unlimited') {
          lastAttemptFailed = false;
          const changed = snapshotOwnerKey !== owner.ownerKey
            || snapshotEndpoint !== owner.endpoint
            || snapshot !== null
            || clearReason !== 'unlimited';
          clearReason = 'unlimited';
          snapshot = null;
          snapshotOwnerKey = owner.ownerKey;
          snapshotEndpoint = owner.endpoint;
          if (changed) tapWindowBroadcast(HOST_USAGE_CLAUDE_ACCOUNT_CHANGED, null);
          return;
        }
        if (!parsed) return;
        lastAttemptFailed = false;
        snapshot = parsed;
        snapshotOwnerKey = owner.ownerKey;
        snapshotEndpoint = owner.endpoint;
        tapWindowBroadcast(HOST_USAGE_CLAUDE_ACCOUNT_CHANGED, parsed);
      } finally {
        fetchInFlight = false;
        fetchPromise = null;
        fetchIdentity = null;
      }
    })();

    fetchPromise = pending;
    await pending;
  }

  function readSnapshot(): ClaudeAccountUsageSnapshot | null {
    const owner = currentOwner();
    if (!owner) return null;
    maybeInvalidateForEndpointChange(owner);
    return snapshotOwnerKey === owner.ownerKey && snapshotEndpoint === owner.endpoint ? snapshot : null;
  }

  function readQuotaClear(): ClaudeQuotaClear | null {
    const owner = currentOwner();
    if (!owner) return null;
    maybeInvalidateForEndpointChange(owner);
    return snapshotOwnerKey === owner.ownerKey && snapshotEndpoint === owner.endpoint && snapshot === null
      ? { quotaState: clearReason }
      : null;
  }

  return { readSnapshot, readQuotaClear, triggerRefresh, invalidate };
}
