import { beforeEach, expect, it, vi } from 'vitest';
import type { ProviderGroupConfig } from '../../../shared/providerGroup.js';

const h = vi.hoisted(() => ({
  writable: true,
  holdAt: null as null | 'strategy' | 'rename',
  strategies: {} as Record<string, string>,
  names: {} as Record<string, string>,
  pool: { accounts: [] as { id: string }[] },
}));
vi.mock('../../maker-host/active-catalog.js', () => ({ getActiveCatalog: () => ({ providers: [] }) }));
vi.mock('../../maker-host/nativeProviderAuthBinding.js', () => ({
  isNativeProviderAuthBound: () => false,
  isNativeProviderAuthSharedSystemCredential: () => false,
}));
vi.mock('../apiKeyMembers.js', () => ({
  apiKeyMemberForConnection: () => undefined,
  migratedLocalAccountGroup: () => false,
  pendingNativePoolImport: () => null,
  saveApiKeyPoolMembers: async (_providerId: string, _keys: unknown, assertCurrent: () => void) => { assertCurrent(); },
}));
vi.mock('../placement.js', () => ({
  accountProviderId: () => 'lab-key',
  providerAccounts: () => [],
  resolveSubscriptionPoolProvider: (id: string) => ({ kind: 'openai', providerId: id, ownAccount: `account-${id}`, created: id === 'lab-key' }),
  placeSubscriptionAccount: async (_kind: string, _ids: unknown, _providerId: string, assertCurrent?: () => void) => { assertCurrent?.(); },
  writeProviderStrategy: async (providerId: string, strategy: string, assertCurrent?: () => void) => {
    if (h.holdAt === 'strategy') h.writable = false;
    assertCurrent?.();
    h.strategies[providerId] = strategy;
  },
  renameCreatedSubscriptionProvider: async (providerId: string, name: string, options?: { assertCurrent?: () => void }) => {
    if (h.holdAt === 'rename') h.writable = false;
    options?.assertCurrent?.();
    h.names[providerId] = name;
  },
}));
vi.mock('../store.js', () => ({
  readPool: () => h.pool,
  updatePool: async (_kind: string, edit: (current: typeof h.pool) => typeof h.pool) => { h.pool = edit(h.pool); },
}));

import { createLegacyOpenAiPoolImport } from '../openAiPoolMergeCore.js';

const LEGACY: ProviderGroupConfig = {
  strategy: 'weighted', autoSwitch: true, localAccountIds: ['work-key'],
  members: [{ key: 'local', kind: 'local', agentDeviceId: null, providerId: 'lab-key', limit: 1, weight: 1, paused: false }],
};

function legacyImport() {
  return createLegacyOpenAiPoolImport({
    ownerKey: () => 'owner-a',
    captureScope: () => () => {},
    withMutation: task => task(),
    readStoredGroup: providerId => (providerId === 'lab-key' ? LEGACY : null),
    listBindings: () => ({}),
  });
}

const assertWritable = () => { if (!h.writable) throw new Error('Profile held'); };

beforeEach(() => {
  h.writable = true;
  h.holdAt = null;
  h.strategies = {};
  h.names = {};
  h.pool = { accounts: [] };
});

it('a hold that begins while the legacy pool import waits on the placement lock leaves the pool strategy and the provider name unwritten', async () => {
  h.holdAt = 'strategy';
  await expect(legacyImport().prepare('lab-key', assertWritable)).rejects.toThrow('Profile held');
  expect(h.strategies).toEqual({});
  expect(h.names).toEqual({});

  h.writable = true;
  h.holdAt = 'rename';
  await expect(legacyImport().prepare('lab-key', assertWritable)).rejects.toThrow('Profile held');
  expect(h.strategies).toEqual({ 'lab-key': 'weighted' });
  expect(h.names).toEqual({});

  h.writable = true;
  h.holdAt = null;
  await legacyImport().prepare('lab-key', assertWritable);
  expect(h.strategies).toEqual({ 'lab-key': 'weighted' });
  expect(h.names).toEqual({ 'lab-key': 'OpenAI' });
});
