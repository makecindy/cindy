import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  tokens: new Map<string, string>(),
  releasePersisted: null as null | ((value: unknown) => void),
  observe: vi.fn(),
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'scope',
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../maker-host/subscription-account-auth.js', () => ({ subscriptionAccountKind: () => 'xai' }));
vi.mock('../../maker-host/grok-oauth-login.desktop.js', () => ({
  hasGrokOAuthLogin: (id: string) => state.tokens.has(id),
  getGrokAccessToken: async (id: string) => state.tokens.get(id),
}));
vi.mock('../../maker-host/provider-route.js', () => ({ isProviderRouteMutationInProgress: () => false }));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ outboundFetch: vi.fn() }));
vi.mock('../../secrets/providerSecretStore.js', () => ({ addProviderSecretsClearedListener: vi.fn() }));
vi.mock('../xaiSubscriptionUsage.js', () => ({
  fetchXaiSubscriptionUsageSnapshot: vi.fn(async () => null),
  XaiSubscriptionUsageRateLimitedError: class extends Error {},
  XaiSubscriptionUsageUnauthorizedError: class extends Error {},
}));
vi.mock('../subscriptionCapacityQuota.js', () => ({
  clearXaiAccountCapacity: vi.fn(),
  observeXaiCapacityQuota: (...args: unknown[]) => state.observe(...args),
}));
vi.mock('../usageSnapshotPersistenceCore.js', () => ({
  usagePersistenceKey: () => 'key',
  writePersistedUsageSnapshot: vi.fn(async () => {}),
  readPersistedUsageSnapshot: () => new Promise((resolve) => { state.releasePersisted = resolve; }),
}));
import {
  readSubscriptionAccountUsage,
  setSubscriptionAccountUsageBroadcaster,
  syncSubscriptionAccountUsage,
} from '../subscriptionAccountUsage.js';

beforeEach(() => {
  state.tokens.clear();
  state.releasePersisted = null;
  state.observe.mockReset();
  setSubscriptionAccountUsageBroadcaster(() => {});
});

it('does not resurrect a persisted xai snapshot after credentials were cleared during hydration', async () => {
  const providerId = 'xai-race';
  state.tokens.set(providerId, 'test-token');
  const pendingRead = readSubscriptionAccountUsage(providerId);
  await vi.waitFor(() => expect(state.releasePersisted).not.toBeNull());

  state.tokens.delete(providerId);
  await syncSubscriptionAccountUsage(providerId);
  state.releasePersisted!({ data: { creditUsagePercent: 10, updatedAt: 1 }, savedAt: 1 });

  expect(await pendingRead).toBeNull();
  expect(state.observe).not.toHaveBeenCalled();
});
