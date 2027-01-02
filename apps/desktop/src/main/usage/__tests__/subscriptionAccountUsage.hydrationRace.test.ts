import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  tokens: new Map<string, string>(),
  releasePersisted: null as null | ((value: unknown) => void),
  identities: new Map<string, string>(),
  store: null as null | Map<string, unknown>,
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
  getGrokOAuthCredentialGeneration: () => 1,
  isGrokRenewalPending: () => false,
  grokAccountIdentity: (id: string) => state.identities.get(id) ?? `identity-${id}`,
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
  usagePersistenceKey: (namespace: string, parts: unknown[]) => JSON.stringify([namespace, ...parts]),
  writePersistedUsageSnapshot: vi.fn(async () => {}),
  readPersistedUsageSnapshot: (key: string) => state.store
    ? Promise.resolve(state.store.get(key) ?? null)
    : new Promise((resolve) => { state.releasePersisted = resolve; }),
}));
import {
  readSubscriptionAccountUsage,
  setSubscriptionAccountUsageBroadcaster,
  syncSubscriptionAccountUsage,
} from '../subscriptionAccountUsage.js';

beforeEach(() => {
  state.tokens.clear();
  state.identities.clear();
  state.store = null;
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

it('hydrates a persisted xai snapshot only for the account identity that wrote it', async () => {
  const persisted = { data: { creditUsagePercent: 42, updatedAt: 1 }, savedAt: 1 };
  state.store = new Map([
    [JSON.stringify(['xai-account', 'xai-other-account', 'account-a']), persisted],
    [JSON.stringify(['xai-account', 'xai-same-account', 'account-a']), persisted],
  ]);
  state.tokens.set('xai-other-account', 'test-token');
  state.tokens.set('xai-same-account', 'test-token');

  state.identities.set('xai-other-account', 'account-b');
  expect(await readSubscriptionAccountUsage('xai-other-account')).toBeNull();
  expect(state.observe).not.toHaveBeenCalled();

  state.identities.set('xai-same-account', 'account-a');
  expect(await readSubscriptionAccountUsage('xai-same-account')).toMatchObject({ creditUsagePercent: 42 });
});
