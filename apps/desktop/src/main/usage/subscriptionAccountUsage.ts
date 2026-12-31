import { captureScheduledBillingRecovery } from '../scheduler-host/billingHolds.js';
import { addProviderSecretsClearedListener } from '../secrets/providerSecretStore.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { subscriptionAccountKind } from '../maker-host/subscription-account-auth.js';
import { getGrokAccessToken, getGrokOAuthCredentialGeneration, grokAccountIdentity, hasGrokOAuthLogin, isGrokRenewalPending } from '../maker-host/grok-oauth-login.desktop.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { isProviderRouteMutationInProgress } from '../maker-host/provider-route.js';
import { createXaiSubscriptionUsageReader, readXaiUsageCredentials } from './xaiSubscriptionUsageRefresh.js';
import {
  fetchXaiSubscriptionUsageSnapshot,
  XaiSubscriptionUsageRateLimitedError,
  XaiSubscriptionUsageUnauthorizedError,
} from './xaiSubscriptionUsage.js';
import type { ClaudeSubscriptionUsageSnapshot } from '../../shared/claudeSubscriptionUsage.js';
import type { XaiSubscriptionUsageSnapshot } from '../../shared/xaiSubscriptionUsage.js';
import {
  clearXaiAccountCapacity,
  observeXaiCapacityQuota,
} from './subscriptionCapacityQuota.js';
import {
  readPersistedUsageSnapshot,
  usagePersistenceKey,
  writePersistedUsageSnapshot,
} from './usageSnapshotPersistenceCore.js';

type Snapshot = ClaudeSubscriptionUsageSnapshot | XaiSubscriptionUsageSnapshot;
let broadcast: (providerId: string, snapshot: Snapshot | null) => void = () => {};
let clearInstantUsage: (providerId: string) => void = () => {};
export function setSubscriptionAccountUsageBroadcaster(
  handler: typeof broadcast,
  clear?: typeof clearInstantUsage,
): void {
  broadcast = handler;
  clearInstantUsage = clear ?? (() => {});
}

const readers = new Map<string, ReturnType<typeof createReader>>();
addProviderSecretsClearedListener(() => readers.clear());
function isFiniteOrNullish(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'number' && Number.isFinite(value));
}

function isPersistedXaiSnapshot(value: unknown): value is XaiSubscriptionUsageSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return isFiniteOrNullish(row.creditUsagePercent)
    && isFiniteOrNullish(row.resetsAt)
    && isFiniteOrNullish(row.prepaidBalance)
    && isFiniteOrNullish(row.updatedAt)
    && (row.productUsage === undefined || Array.isArray(row.productUsage));
}

function createReader(providerId: string) {
  const scope = activeOwnerScopeKey();
  const current = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === scope;
  const persistKey = () => usagePersistenceKey('xai-account', [providerId, grokAccountIdentity(providerId) ?? null]);
  let snapshot: Snapshot | null = null;
  let hydrated = false;
  let cachedIdentity: string | undefined;
  let recordSeq = 0;
  const record = async (value: Snapshot | null) => {
    if (!current()) return;
    recordSeq += 1;
    snapshot = value;
    hydrated = true;
    cachedIdentity = value === null ? undefined : grokAccountIdentity(providerId);
    if (value && 'creditUsagePercent' in value) {
      observeXaiCapacityQuota(providerId, value, value.updatedAt ?? Date.now());
    } else if (value === null) {
      clearXaiAccountCapacity(providerId);
    }
    void writePersistedUsageSnapshot(persistKey(), value, { isCurrent: current });
    broadcast(providerId, value);
  };
  const common = {
    now: Date.now,
    clearSnapshot: () => record(null),
    recordSnapshot: record,
    onRefreshError: () => {},
  };
  return createXaiSubscriptionUsageReader({
    captureBillingRecovery: () => captureScheduledBillingRecovery(providerId),
    ...common,
    hasCredentials: () => current() && hasGrokOAuthLogin(providerId),
    loginGeneration: () => current() ? getGrokOAuthCredentialGeneration(providerId) : null,
    readCredentials: async (options) => {
      if (!current() || !hasGrokOAuthLogin(providerId)) return null;
      const credentials = await readXaiUsageCredentials(
        { getGrokAccessToken, getGrokOAuthCredentialGeneration, isGrokRenewalPending }, providerId, options,
      );
      return current() ? credentials : null;
    },
    fetchSnapshot: (credentials) =>
      isProviderRouteMutationInProgress(providerId)
        ? Promise.resolve(null)
        : fetchXaiSubscriptionUsageSnapshot({
            accessToken: credentials.accessToken,
            fetchFn: outboundFetch,
          }),
    readCachedSnapshot: async () => {
      if (!current()) return null;
      const identity = grokAccountIdentity(providerId);
      if (cachedIdentity !== undefined && identity !== cachedIdentity) {
        snapshot = null;
        hydrated = false;
        cachedIdentity = undefined;
      }
      if (snapshot !== null || hydrated) return snapshot as XaiSubscriptionUsageSnapshot | null;
      hydrated = true;
      if (!hasGrokOAuthLogin(providerId) || !identity) return null;
      const hydrateSeq = recordSeq;
      const persisted = await readPersistedUsageSnapshot<XaiSubscriptionUsageSnapshot>(persistKey(), {
        validate: (value) => (isPersistedXaiSnapshot(value) ? value : null),
      });
      if (!current() || grokAccountIdentity(providerId) !== identity) return null;
      if (snapshot === null && recordSeq === hydrateSeq && persisted) {
        snapshot = persisted.data;
        cachedIdentity = identity;
        if ('creditUsagePercent' in persisted.data) {
          observeXaiCapacityQuota(providerId, persisted.data, persisted.data.updatedAt ?? persisted.savedAt);
        }
      }
      return snapshot as XaiSubscriptionUsageSnapshot | null;
    },
    isUnauthorizedError: (error) => error instanceof XaiSubscriptionUsageUnauthorizedError,
    isRateLimitedError: (error) => error instanceof XaiSubscriptionUsageRateLimitedError,
  });
}
function reader(providerId: string) {
  if (subscriptionAccountKind(providerId) !== 'xai') return null;
  const key = `${activeOwnerScopeKey()}:${providerId}`;
  let value = readers.get(key);
  if (!value) {
    value = createReader(providerId);
    readers.set(key, value);
  }
  return value;
}
export function readSubscriptionAccountUsage(
  providerId: string,
  options?: { cacheOnly?: boolean },
) {
  if (isProviderRouteMutationInProgress(providerId))
    throw new Error('Provider credentials are being updated');
  return reader(providerId)?.read(options) ?? Promise.resolve(null);
}
export function triggerSubscriptionAccountUsage(
  providerId: string,
  options?: { source?: 'turn' | 'poll' | 'manual' },
): void {
  if (!isProviderRouteMutationInProgress(providerId)) {
    const source = options?.source ?? 'turn';
    reader(providerId)?.triggerRefresh(
      source === 'manual' ? { manual: true } : { activity: source === 'turn' },
    );
  }
}
export async function syncSubscriptionAccountUsage(providerId: string): Promise<void> {
  if (subscriptionAccountKind(providerId) === 'xai') clearInstantUsage(providerId);
  await reader(providerId)?.syncForCredentialChange();
}
