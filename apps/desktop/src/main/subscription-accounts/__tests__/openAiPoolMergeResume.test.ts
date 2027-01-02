import { beforeEach, expect, it, vi } from 'vitest';
import type { ProviderGroupConfig } from '../../../shared/providerGroup.js';

type Account = { id: string; weight: number; limit?: number; limitSet?: boolean; paused?: boolean };
type Pool = { accounts: Account[] };
const h = vi.hoisted(() => ({
  files: new Map<string, unknown>(),
  writes: vi.fn(),
  pool: { accounts: [] } as Pool,
  interrupt: '' as '' | 'before' | 'after',
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'fixture',
  isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: (name: string) => name,
}));
vi.mock('../../maker-host/logger-adapter.js', () => ({ desktopMakerLogger: {} }));
vi.mock('../../maker-host/provider-order-store.js', () => ({ stageProviderOrderClear: vi.fn() }));
vi.mock('../../maker-host/active-catalog.js', () => ({
  getActiveCatalog: () => ({ providers: [{ id: 'fixture-key', source: 'user', auth: { method: 'apiKey' },
    routing: { codex: { authStrategy: 'api-key-header', upstream: 'https://api.openai.com/v1' } } }] }),
}));
vi.mock('../../maker-host/nativeProviderAuthBinding.js', () => ({
  isNativeProviderAuthBound: () => false,
  isNativeProviderAuthSharedSystemCredential: () => false,
}));
vi.mock('../store.js', () => ({
  accountIdValid: (id: string) => id === 'default' || id.startsWith('cindy-'),
  readPool: () => h.pool,
  readLegacyCodexAccountId: () => undefined,
  updatePool: async (_kind: string, edit: (pool: Pool) => Pool) => { h.writes(); h.pool = edit(h.pool); },
}));
vi.mock('../../maker-host/override-settings-file.js', () => ({
  createOverrideSettingsFile: <T extends object>({ label, normalize }: { label: string; normalize: (value: unknown) => T }) => {
    const read = () => normalize(structuredClone(h.files.get(label) ?? {}));
    return {
      read,
      invalidateIfChanged: () => {},
      updateAtomic: async (edit: (current: { value: T }) => Partial<T>) => {
        h.writes();
        const value = read();
        const next = normalize({ ...value, ...edit({ value }) });
        const stop = label === 'subscription-account-placement' ? h.interrupt : '';
        if (stop === 'before') throw new Error('interrupted');
        h.files.set(label, structuredClone(next));
        if (stop === 'after') throw new Error('interrupted');
      },
    };
  },
}));

import { apiKeyPoolMembers, migratedLocalAccountGroup, pendingNativePoolImport, poolDispatchOrder } from '../apiKeyMembers.js';
import { createLegacyOpenAiPoolImport } from '../openAiPoolMergeCore.js';
import { providerAccounts } from '../placement.js';
import * as placementStore from '../placement.js';

const first = 'cindy-0123456789ab-12345678-1234-4abc-b123-0123456789ab';
const second = 'cindy-0123456789ab-87654321-4321-4abc-b123-0123456789ab';
const source = 'openai-sub-1234abcd';
const other = 'openai-sub-1234abce';
const placement = 'subscription-account-placement';
const membership = 'subscription-api-key-members';
const group: ProviderGroupConfig = {
  strategy: 'weighted', autoSwitch: true, localAccountIds: [source, 'fixture-key'],
  members: [{ key: 'local', kind: 'local', agentDeviceId: null, providerId: 'openai', weight: 1, limit: 1, paused: false }],
};

function resume(providerId = 'openai', previous = group) {
  return createLegacyOpenAiPoolImport({
    ownerKey: () => 'fixture',
    captureScope: () => () => {},
    withMutation: task => task(),
    readStoredGroup: () => previous,
    listBindings: () => ({}),
  }).prepare(providerId);
}

function setProgress(ids: string[]) {
  h.files.set(membership, { pendingNativeImports: { openai: { openai: ['default'], [source]: ids } } });
}

beforeEach(() => {
  h.files.clear();
  h.writes.mockClear();
  group.localAccountIds = [source, 'fixture-key'];
  group.localAccountSettings = { weights: { [source]: 3 }, limits: { [source]: 2 }, paused: [source] };
  h.interrupt = '';
  h.pool = { accounts: ['default', first, second].map(id => ({ id, weight: 1 })) };
  h.files.set(placement, {
    accounts: { ['openai:' + first]: source, ['openai:' + second]: source },
    providers: {
      [source]: { account: first, name: 'Fixture', kind: 'openai' },
      [other]: { account: second, name: 'Other', kind: 'openai' },
    },
  });
});

function expectComplete() {
  expect(migratedLocalAccountGroup('openai')).toBe(true);
  expect(pendingNativePoolImport('openai')).toBeUndefined();
  const accounts = providerAccounts('openai', h.pool.accounts);
  expect(accounts.map(account => account.id)).toEqual(['default', first, second]);
  const keys = apiKeyPoolMembers('openai');
  expect(keys.map(key => key.connectionId)).toEqual(['fixture-key']);
  expect(poolDispatchOrder('openai', [...keys, ...accounts]).map(member => member.id))
    .toEqual(['default', first, second, keys[0]!.id]);
}

it.each(['before', 'after'] as const)('resumes once after interruption %s placement publication', async stop => {
  h.interrupt = stop;
  await expect(resume()).rejects.toThrow('interrupted');
  expect(pendingNativePoolImport('openai')).toEqual({ openai: ['default'], [source]: [first, second] });
  const keyId = apiKeyPoolMembers('openai')[0]!.id;
  h.interrupt = '';
  await resume();
  await resume();
  expectComplete();
  expect(apiKeyPoolMembers('openai')[0]!.id).toBe(keyId);
});

it('recovers an empty legacy source list and completes on the next startup', async () => {
  setProgress([]);
  await resume();
  await resume();
  expectComplete();
});

it('accepts a recorded member already placed at the destination, without adding it twice', async () => {
  setProgress([first, second]);
  const data = h.files.get(placement) as { accounts: Record<string, string> };
  data.accounts['openai:' + first] = 'openai';
  await resume();
  expectComplete();
});

it('preserves edited settings when only the completion marker was missing', async () => {
  setProgress([]);
  const data = h.files.get(placement) as { accounts: Record<string, string> };
  data.accounts = {};
  const edited = { id: first, weight: 19, limit: 8, limitSet: true, paused: false };
  h.pool.accounts[1] = { ...edited };
  h.interrupt = 'before';
  await expect(resume()).rejects.toThrow('interrupted');
  expect(h.pool.accounts[1]).toEqual(edited);
  h.interrupt = '';
  await resume();
  expectComplete();
  expect(h.pool.accounts[1]).toEqual(edited);
  const done = structuredClone([h.files, h.pool]);
  await resume();
  expect([h.files, h.pool]).toEqual(done);
});

it.each(['fixture-key only', 'another subscription'] as const)(
  'recovers the destination own account settings from empty progress with %s',
  async mode => {
    const mixed = mode === 'another subscription';
    const previous: ProviderGroupConfig = {
      ...group,
      members: [{ ...group.members[0]!, providerId: source }],
      localAccountIds: mixed ? [other, 'fixture-key'] : ['fixture-key'],
      localAccountSettings: { weights: { [source]: 7 }, limits: { [source]: 4 }, paused: [source] },
    };
    const data = h.files.get(placement) as { accounts: Record<string, string> };
    data.accounts['openai:' + second] = mixed ? source : other;
    if (mixed) data.accounts['openai:default'] = source;
    const edited = { id: second, weight: 19, limit: 8, limitSet: true, paused: false };
    h.pool.accounts[2] = { ...edited };
    h.files.set(membership, {
      members: { 'fixture-key': { providerId: source, weight: 1 } },
      pendingNativeImports: { [source]: { [source]: [], ...(mixed ? { [other]: ['default'] } : {}) } },
    });
    const keyId = apiKeyPoolMembers(source)[0]!.id;
    const expected = { id: first, weight: 7, limit: 4, limitSet: true, paused: true };

    h.interrupt = 'before';
    await expect(resume(source, previous)).rejects.toThrow('interrupted');
    expect(migratedLocalAccountGroup(source)).toBe(false);
    expect(pendingNativePoolImport(source)).toBeDefined();
    expect(h.pool.accounts[1]).toEqual(expected);
    expect(h.pool.accounts[2]).toEqual(edited);

    h.interrupt = '';
    await resume(source, previous);
    expect(migratedLocalAccountGroup(source)).toBe(true);
    expect(pendingNativePoolImport(source)).toBeUndefined();
    expect(h.pool.accounts[1]).toEqual(expected);
    expect(h.pool.accounts[2]).toEqual(edited);
    expect(apiKeyPoolMembers(source)[0]!.id).toBe(keyId);
    const done = structuredClone([h.files, h.pool]);
    await resume(source, previous);
    expect([h.files, h.pool]).toEqual(done);
  },
);

it.each([
  ['before', [], []],
  ['after', [], []],
  ['before', [first], [second]],
  ['before', [], [second]],
  ['before', [first], []],
] as const)('preserves an unclaimed account %s placement with progress %j and %j', async (stop, a, b) => {
  const third = 'cindy-0123456789ab-44444444-4321-4abc-b123-0123456789ab';
  const previous: ProviderGroupConfig = {
    ...group,
    members: [{ ...group.members[0]!, providerId: source }],
    localAccountIds: [other, 'fixture-key'],
    localAccountSettings: { weights: { [source]: 7, [other]: 5 }, limits: { [source]: 4, [other]: 3 }, paused: [source] },
  };
  const data = h.files.get(placement) as { accounts: Record<string, string> };
  data.accounts['openai:' + second] = source;
  data.accounts['openai:' + third] = source;
  const edited = { id: third, weight: 19, limit: 8, limitSet: true, paused: false };
  h.pool.accounts.push({ ...edited });
  h.files.set(membership, {
    members: { 'fixture-key': { providerId: source, weight: 1 } },
    pendingNativeImports: { [source]: { [source]: a, [other]: b } },
  });
  const keyId = apiKeyPoolMembers(source)[0]!.id;

  h.interrupt = stop;
  await expect(resume(source, previous)).rejects.toThrow('interrupted');
  const progress = pendingNativePoolImport(source)!;
  const interrupted = structuredClone(h.pool.accounts[3]);
  h.interrupt = '';
  await resume(source, previous);
  const retried = structuredClone(h.pool.accounts[3]);
  expect(migratedLocalAccountGroup(source)).toBe(true);
  expect(pendingNativePoolImport(source)).toBeUndefined();
  const done = structuredClone([h.files, h.pool]);
  await resume(source, previous);

  expect([interrupted, retried, h.pool.accounts[3]]).toEqual([edited, edited, edited]);
  expect(Object.values(progress).flat()).not.toContain(third);
  expect(h.pool.accounts[1]).toEqual({ id: first, weight: 7, limit: 4, limitSet: true, paused: true });
  expect(h.pool.accounts[2]).toEqual({ id: second, weight: 1 });
  const members = [...apiKeyPoolMembers(source), ...providerAccounts('openai', h.pool.accounts, source)];
  expect(poolDispatchOrder(source, members).map(member => member.id))
    .toEqual(a.length && !b.length ? [first, second, third, keyId] : [first, third, second, keyId]);
  expect([h.files, h.pool]).toEqual(done);
});

it('adds missing UUIDs to default-only progress before placement', async () => {
  const data = h.files.get(placement) as { accounts: Record<string, string> };
  data.accounts = { 'openai:default': source, ['openai:' + second]: source };
  h.files.set(membership, { pendingNativeImports: { openai: { openai: [first], [source]: ['default'] } } });
  await resume();
  await resume();
  expect(providerAccounts('openai', h.pool.accounts, source)).toEqual([]);
  expect(poolDispatchOrder('openai', h.pool.accounts).map(account => account.id)).toEqual([first, 'default', second]);
  expect(h.pool.accounts[2]?.weight).toBe(3);
  expect(migratedLocalAccountGroup('openai')).toBe(true);
});

function twoPlacedSources() {
  group.localAccountIds = [source, other, 'fixture-key'];
  const data = h.files.get(placement) as { accounts: Record<string, string> };
  data.accounts = {};
  h.files.set(membership, {
    members: { 'fixture-key': { providerId: 'openai', weight: 9 } },
    pendingNativeImports: { openai: { openai: ['default'], [source]: [], [other]: [] } },
  });
}

it('restores both placed sources from their own accounts without mixing settings', async () => {
  twoPlacedSources();
  group.localAccountSettings = { weights: { [source]: 3, [other]: 5 }, limits: { [source]: 2, [other]: 4 }, paused: [source] };
  const expected = [
    { id: first, weight: 7, limit: 6, limitSet: true, paused: false },
    { id: second, weight: 11, limit: 8, limitSet: true, paused: true },
  ];
  h.pool.accounts.splice(1, 2, ...structuredClone(expected));
  await resume();
  expectComplete();
  expect(h.pool.accounts.slice(1)).toEqual(expected);
  const done = structuredClone([h.files, h.pool]);
  await resume();
  expect([h.files, h.pool]).toEqual(done);
});

it('rejects two unidentifiable sources without writing when neither has an own account', async () => {
  twoPlacedSources();
  const resolve = placementStore.resolveSubscriptionPoolProvider;
  const lookup = vi.spyOn(placementStore, 'resolveSubscriptionPoolProvider').mockImplementation(id =>
    id === source || id === other ? { kind: 'openai', providerId: id } : resolve(id));
  try {
    const before = structuredClone([h.files, h.pool]);
    await expect(resume()).rejects.toThrow('Subscription account not available');
    expect(h.writes).not.toHaveBeenCalled();
    expect([h.files, h.pool]).toEqual(before);
  } finally {
    lookup.mockRestore();
  }
});

it('rejects a recorded account moved to a third group before any write', async () => {
  setProgress([first, second]);
  const data = h.files.get(placement) as { accounts: Record<string, string> };
  data.accounts['openai:' + first] = other;
  const before = structuredClone([h.files, h.pool]);
  await expect(resume()).rejects.toThrow('Subscription account changed during import');
  expect([h.files, h.pool]).toEqual(before);
});

it('does not mark an import complete if a recorded account disappeared', async () => {
  setProgress([first, second]);
  h.pool.accounts.pop();
  await expect(resume()).rejects.toThrow('Subscription account changed during import');
  expect(migratedLocalAccountGroup('openai')).toBe(false);
});

it('rejects an empty source with no available account', async () => {
  setProgress([]);
  h.pool.accounts = h.pool.accounts.slice(0, 1);
  await expect(resume()).rejects.toThrow('Subscription account not available');
  expect(migratedLocalAccountGroup('openai')).toBe(false);
});

it('keeps only default and exact lowercase UUID account IDs in native progress', () => {
  setProgress(['default', first, first.toUpperCase(), first.slice(1), first + '0',
    first.replace('12345678-', '1234567-8'), first.replace('12345678-', '12345678.'),
    first.replace('12345678-', '12345678/'), first.replace('12345678-', '12345678\\'),
    'cindy-0123456789ab-' + '0'.repeat(36)]);
  expect(pendingNativePoolImport('openai')?.[source]).toEqual(['default', first]);
});

it.each(['full', 'second account', 'default-only'] as const)('keeps user edits after placement and another interruption (%s)', async mode => {
  if (mode === 'default-only') {
    const data = h.files.get(placement) as { accounts: Record<string, string> };
    data.accounts = { 'openai:default': source, ['openai:' + second]: source };
  }
  h.interrupt = 'after';
  await expect(resume()).rejects.toThrow('interrupted');
  expect(providerAccounts('openai', h.pool.accounts, source)).toEqual([]);
  if (mode === 'default-only') {
    h.files.set(membership, { ...h.files.get(membership) as object,
      pendingNativeImports: { openai: { openai: [], [source]: ['default'] } } });
  }
  const index = mode === 'default-only' ? 0 : mode === 'full' ? 1 : 2;
  const edited = { id: h.pool.accounts[index]!.id, weight: 19, limit: 8, limitSet: true, paused: false };
  h.pool.accounts[index] = { ...edited };
  h.interrupt = 'before';
  await expect(resume()).rejects.toThrow('interrupted');
  const afterRetry = { ...h.pool.accounts[index] };
  h.interrupt = '';
  await resume();
  expect(migratedLocalAccountGroup('openai')).toBe(true);
  expect([afterRetry, h.pool.accounts[index]]).toEqual([edited, edited]);
});

it('applies legacy settings only to the account still at its source when resuming', async () => {
  setProgress([first, second]);
  const data = h.files.get(placement) as { accounts: Record<string, string> };
  data.accounts['openai:' + second] = 'openai';
  const edited = { id: second, weight: 19, limit: 8, limitSet: true, paused: false };
  h.pool.accounts[2] = { ...edited };
  await resume();
  expectComplete();
  expect(h.pool.accounts[1]).toEqual({ id: first, weight: 3, limit: 2, limitSet: true, paused: true });
  expect(h.pool.accounts[2]).toEqual(edited);
});
