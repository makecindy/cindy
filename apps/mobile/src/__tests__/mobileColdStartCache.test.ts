import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { accountVaultKey } from '@cindy/auth-client';
import type { DeviceProvidersPayload } from '@/device-link/deviceProvidersCache';
import { clearAllDeviceProviders, fetchDeviceProviders, fetchDeviceProvidersFresh, getCachedDeviceProviders } from '@/device-link/deviceProvidersCache';
import { buildAgentCapabilitiesCacheKey, commitAgentCapabilities, getAgentCapabilitiesGeneration, getCachedAgentCapabilities, resetAgentCapabilitiesCache } from '@/session/agentCapabilitiesCache';
import { cacheNewSessionHostDefaults, clearNewSessionHostDefaults, getNewSessionHostDefaults } from '@/session/newSessionHostDefaultsCache';
import { cachedHostModelGroupsPayload, clearHostModelGroupsCache, readHostModelGroups } from '@/session/hostModelGroups';
import { withMobileSourceRouteProviders } from '@/session/sourceRouteProviders';
import { activateColdStartScope, clearColdStartAccount, coldStartRelayKey, flushColdStartCache, getColdStartValue, installColdStartStorage, LAST_SESSION_WINDOW_MS, putColdStartValue } from '@/session/mobileColdStartCache';

const entries = new Map<string, string>();
const store = {
  getItem: vi.fn(async (key: string) => entries.get(key) ?? null),
  setItem: vi.fn(async (key: string, value: string) => { entries.set(key, value); }),
  removeItem: vi.fn(async (key: string) => { entries.delete(key); }),
  getAllKeys: async () => [...entries.keys()],
};
const owner = accountVaultKey('global', 'member');
const other = accountVaultKey('cn', 'member');
const device = 'studio';
const agent = 'codex';
const capabilitiesKey = buildAgentCapabilitiesCacheKey(device, agent);
const hidden = 'sensitive-fixture-value';
const secretUrl = 'https://private.fixture.invalid';
const model = { id: 'model-a', label: 'Model A', name: 'Model A', efforts: ['high'] as ['high'],
  defaultEffort: 'high' as const, supportsFastMode: true, effortDisplayNames: {}, contextWindow: 1024 };
const payload = { providers: [{ id: 'source', name: 'Studio', source: 'user', agents: [agent], connected: true,
  auth: { method: 'apiKey', apiKey: hidden }, subscriptionAccountKeys: [hidden], customIcon: secretUrl,
  routing: { codex: { url: secretUrl } }, models: { codex: [{ ...model, description: hidden, route: { url: secretUrl } }] } }],
  modelVisibilityOverrides: { 'codex:source:model-a': false, [secretUrl]: true }, providerContinuity: { stale: true, remainingMs: 1200 },
} as unknown as DeviceProvidersPayload;

async function start(account = owner, relay = 'official') {
  setMobileAuthOwner(account ? 'member' : null, account === other ? 'cn' : 'global');
  await activateColdStartScope('', '');
  clearAllDeviceProviders(); resetAgentCapabilitiesCache(); clearNewSessionHostDefaults();
  await activateColdStartScope(account, relay);
}
beforeEach(async () => {
  entries.clear(); vi.clearAllMocks(); vi.useFakeTimers();
  installColdStartStorage(store);
  await start();
});
afterEach(async () => {
  await activateColdStartScope('', '');
  clearAllDeviceProviders(); resetAgentCapabilitiesCache(); clearNewSessionHostDefaults(); vi.useRealTimers();
});

it('restores both channels of the only usable ninth provider before a successful host refresh', async () => {
  const providers = Array.from({ length: 9 }, (_, i) => ({
    id: `p${i}`, name: `P${i}`, source: 'builtin', agents: ['codex'], connected: true, routing: { codex: {} },
    models: { codex: ['first/gpt', 'second/gpt'].map(id => ({ id, name: 'GPT', efforts: [], disabled: i < 8 })) },
  })) as unknown as DeviceProvidersPayload['providers'];
  const candidates = providers.flatMap(provider => provider.models.codex!.map(({ id }) => ({
    agentKind: 'codex', providerId: provider.id, model: id,
  })));
  const catalog = {
    routes: [],
    sourceRoutes: [{ id: 'many', name: 'Many', sources: providers.map(({ id }) => ({ providerId: id })) }],
    expandedRoutes: [{ id: 'src:many', name: 'GPT', parent: { id: 'many', name: 'Many', model: 'gpt' }, candidates }],
  };
  expect(await readHostModelGroups(device, { listModelGroups: async () => catalog })).toBe(true);
  expect(cachedHostModelGroupsPayload(device)?.expandedRoutes[0].candidates).toHaveLength(18);
  await flushColdStartCache();
  clearHostModelGroupsCache();
  await start();
  expect(await readHostModelGroups(device, { listModelGroups: async () => { throw new Error('offline'); } })).toBe(false);
  const restored = cachedHostModelGroupsPayload(device);
  expect(restored?.expandedRoutes[0].candidates).toEqual(candidates);
  const listed = withMobileSourceRouteProviders(providers, restored);
  expect(listed.providers.find(p => p.id === 'sroute:many')?.models.codex?.map(m => m.id)).toEqual(['first/gpt']);
  for (const id of ['first/gpt', 'second/gpt']) {
    expect(listed.mergedOf('p8', id)).toEqual({ providerId: 'sroute:many', modelId: 'first/gpt' });
  }
});

it('caps cached expanded candidates at 512 and ordinary route candidates at 16', async () => {
  const candidates = Array.from({ length: 513 }, (_, i) => ({ agentKind: 'codex', providerId: 'p', model: `c${i}/gpt` }));
  putColdStartValue('modelGroups', device, {
    groups: [], sourceRoutes: [],
    expandedRoutes: [{ id: 'src:many', name: 'GPT', parent: { id: 'many', name: 'Many' }, candidates }],
    userRoutes: [{ id: 'custom', name: 'Custom', candidates }],
  });
  await flushColdStartCache();
  await start();
  const restored = getColdStartValue('modelGroups', device);
  expect(restored?.userRoutes?.[0].candidates).toHaveLength(16);
  expect(restored?.expandedRoutes[0].candidates).toHaveLength(512);
  expect(restored?.expandedRoutes[0].candidates[511].model).toBe('c511/gpt');
});

it('opens the picker from scrubbed disk rows, still requires fresh submit, and inherits the host deadline', async () => {
  await fetchDeviceProviders(device, async () => payload);
  commitAgentCapabilities(device, agent, getAgentCapabilitiesGeneration(device), {
    availableModels: [{ ...model, description: hidden }], effortLevels: [], permissionModes: [], hasFastMode: true, planModeSupported: true,
  }, payload);
  cacheNewSessionHostDefaults({ deviceId: device, byAgent: { codex: { agentKind: agent, model: model.id, providerId: 'source', effort: 'high' } } }, null);
  putColdStartValue('directories', device, [
    { workingDir: '/work/mobile', title: 'mobile', lastActivityAt: '2026-01-02', sessionCount: 2, apiKey: hidden },
    { workingDir: secretUrl, title: 'private', lastActivityAt: '2026-01-02', sessionCount: 1 },
  ]);
  expect(store.setItem).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(400);
  expect(store.setItem).toHaveBeenCalledTimes(1);
  const raw = [...entries.values()][0];
  for (const forbidden of [hidden, secretUrl, '"auth"', '"routing"', '"apiKey"', '"description"']) expect(raw).not.toContain(forbidden);
  await start();
  expect(getCachedDeviceProviders(device)).toBeUndefined();
  expect(getCachedDeviceProviders(device, { allowRetainedDisplay: true })?.providers[0].models.codex?.[0].id).toBe(model.id);
  expect(getCachedAgentCapabilities(capabilitiesKey)?.availableModels[0].label).toBe('Model A');
  expect(getNewSessionHostDefaults(device)?.byAgent.codex?.model).toBe(model.id);
  expect(getColdStartValue('directories', device)?.map(d => d.workingDir)).toEqual(['/work/mobile']);
  await vi.advanceTimersByTimeAsync(801);
  expect(getCachedDeviceProviders(device, { allowRetainedDisplay: true })).toBeUndefined();
  expect(getCachedAgentCapabilities(capabilitiesKey)).toBeNull();
  const refresh = vi.fn(async () => ({ providers: [] }));
  await fetchDeviceProvidersFresh(device, refresh);
  expect(refresh).toHaveBeenCalledOnce();
  expect(getCachedDeviceProviders(device)?.providers).toEqual([]);
});

it('keeps choices and display rows across long restarts without extending access or automatic navigation', async () => {
  const runtime = { agentKind: agent, model: model.id, providerId: 'source', effort: 'high' } as const;
  const favorite = { uid: 'one', agent, providerId: 'source', modelId: model.id };
  cacheNewSessionHostDefaults({ deviceId: device, byAgent: { codex: runtime } }, null);
  putColdStartValue('favorites', device, [favorite]);
  putColdStartValue('directories', device, [
    { workingDir: '/repo', title: 'Project', lastActivityAt: '2026-01-02', sessionCount: 1 },
  ]);
  putColdStartValue('route', 'last', { accountKey: owner, deviceId: device, sessionId: 's', viewedAt: Date.now() }, Date.now() + LAST_SESSION_WINDOW_MS);
  putColdStartValue('modelMeta', device, { apiKeyStatus: 'present' });
  await flushColdStartCache();
  await vi.advanceTimersByTimeAsync(LAST_SESSION_WINDOW_MS + 500);
  await flushColdStartCache();
  vi.setSystemTime(Date.now() + 365 * LAST_SESSION_WINDOW_MS);
  await start();
  const display = { allowRetainedDisplay: true };
  expect(getNewSessionHostDefaults(device)?.byAgent.codex).toEqual(runtime);
  expect(getColdStartValue('directories', device)).toBeNull();
  expect(getColdStartValue('directories', device, display)?.[0].workingDir).toBe('/repo');
  expect(getColdStartValue('favorites', device, display)).toEqual([favorite]);
  expect(getColdStartValue('route', 'last', display)).toBeNull();
  expect(getColdStartValue('modelMeta', device, display)).toBeNull();
  expect(getNewSessionHostDefaults('other')).toBeNull();
  await start(owner, 'different-relay');
  expect(getNewSessionHostDefaults(device)).toBeNull();
  await start(other);
  expect(getNewSessionHostDefaults(device)).toBeNull();
  await start();
  cacheNewSessionHostDefaults({ deviceId: device, byAgent: { codex: null } }, getNewSessionHostDefaults(device));
  await flushColdStartCache();
  await start();
  expect(getNewSessionHostDefaults(device)?.byAgent.codex).toBeNull();
});

it('merges a late disk snapshot per engine without overriding a live clear or a later refresh', async () => {
  const codex = { agentKind: agent, model: model.id, providerId: 'source', effort: 'high' } as const;
  cacheNewSessionHostDefaults({ deviceId: device, byAgent: { codex, pi: { ...codex, agentKind: 'pi' } },
    selectedModelGroup: { type: 'route', id: 'saved' } }, null);
  await flushColdStartCache();
  await activateColdStartScope('', '');
  clearNewSessionHostDefaults();
  const reading = activateColdStartScope(owner, 'official');
  cacheNewSessionHostDefaults({ deviceId: device, byAgent: { pi: null }, selectedModelGroup: null }, null);
  await reading;
  expect(getNewSessionHostDefaults(device)).toEqual({ deviceId: device, byAgent: { codex, pi: null }, selectedModelGroup: null });
  cacheNewSessionHostDefaults({ deviceId: device, byAgent: { codex: { ...codex, model: 'fresh' } } }, null);
  await flushColdStartCache();
  await start();
  expect(getNewSessionHostDefaults(device)?.byAgent).toEqual({ codex: { ...codex, model: 'fresh' }, pi: null });
});

it('keeps the saved model route when memory was written before hydration without one', async () => {
  const codex = { agentKind: agent, model: model.id, providerId: 'source', effort: 'high' } as const;
  cacheNewSessionHostDefaults({ deviceId: device, byAgent: { codex }, selectedModelGroup: { type: 'route', id: 'saved' } }, null);
  await flushColdStartCache();
  await activateColdStartScope('', '');
  clearNewSessionHostDefaults();
  const reading = activateColdStartScope(owner, 'official');
  cacheNewSessionHostDefaults({ deviceId: device, byAgent: { pi: null } }, null);
  await reading;
  const expected = getNewSessionHostDefaults(device);
  expect(expected?.selectedModelGroup).toEqual({ type: 'route', id: 'saved' });
  const refreshed = cacheNewSessionHostDefaults({ deviceId: device, byAgent: { codex } }, expected);
  expect(refreshed.selectedModelGroup).toEqual({ type: 'route', id: 'saved' });
  await flushColdStartCache();
  await start();
  expect(getNewSessionHostDefaults(device)?.selectedModelGroup).toEqual({ type: 'route', id: 'saved' });
});

it('does not serve or write persisted capabilities while no account is signed in', async () => {
  const caps = { availableModels: [model], effortLevels: [], permissionModes: [], hasFastMode: true, planModeSupported: true };
  commitAgentCapabilities(device, agent, getAgentCapabilitiesGeneration(device), caps, payload);
  await flushColdStartCache();
  await start();
  expect(getCachedAgentCapabilities(capabilitiesKey)?.availableModels[0].id).toBe(model.id);
  resetAgentCapabilitiesCache();
  setMobileAuthOwner(null);
  expect(getCachedAgentCapabilities(capabilitiesKey)).toBeNull();
});

it('recovers the latest snapshot at the next flush after a temporary storage failure', async () => {
  const route = { accountKey: owner, deviceId: device, sessionId: 'last-task', viewedAt: Date.now() };
  store.setItem.mockRejectedValueOnce(new Error('temporary disk failure'));
  putColdStartValue('route', 'last', route, route.viewedAt + LAST_SESSION_WINDOW_MS);
  await flushColdStartCache();
  expect(entries.size).toBe(0);
  await flushColdStartCache();
  await start();
  expect(getColdStartValue('route', 'last')).toEqual(route);

  store.removeItem.mockRejectedValueOnce(new Error('temporary disk failure'));
  putColdStartValue('route', 'last', null);
  await flushColdStartCache();
  expect(entries.size).toBe(1);
  await flushColdStartCache();
  await start();
  expect(getColdStartValue('route', 'last')).toBeNull();
  expect(entries.size).toBe(0);
});

it('persists host directory paths with UNC separators or URL-like filename characters', async () => {
  const paths = ['/work/customer#1?', 'C:\\repos\\a#b', '\\\\Server\\Share\\project', '//server/share/project'];
  const option = { title: 'Project', sessionCount: 1, lastActivityAt: new Date().toISOString() };
  putColdStartValue('directories', device, [...paths, secretUrl, '//member:secret@host/share'].map(workingDir => ({ ...option, workingDir })));
  await flushColdStartCache();
  await start();
  expect(getColdStartValue('directories', device)?.map(item => item.workingDir)).toEqual(paths);
});

it('isolates realm and relay, physically purges all previous-account scopes and fences a late read', async () => {
  const relay = coldStartRelayKey({ relayId: 'private', baseUrl: secretUrl });
  await start(owner, relay);
  await fetchDeviceProviders(device, async () => payload);
  await flushColdStartCache();
  expect([...entries.keys()].join()).not.toContain(secretUrl);
  await start(other, relay);
  expect(getCachedDeviceProviders(device, { allowRetainedDisplay: true })).toBeUndefined();
  await start();
  expect(getCachedDeviceProviders(device, { allowRetainedDisplay: true })).toBeUndefined();
  const raw = [...entries.values()][0];
  let resolve!: (value: string) => void;
  store.getItem.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const oldRead = activateColdStartScope(owner, relay);
  await Promise.resolve();
  const cleanup = clearColdStartAccount(owner);
  const newRead = activateColdStartScope(other, relay);
  resolve(raw);
  await Promise.all([oldRead, cleanup, newRead]);
  expect(getColdStartValue('providers', device)).toBeNull();
  expect(entries.size).toBe(0);
});

it('discards corrupt, oversized or wrong-owner data, and keeps the live answer when disk arrives last', async () => {
  await fetchDeviceProviders(device, async () => payload);
  await flushColdStartCache();
  const [key, raw] = [...entries][0];
  for (const bad of ['{', JSON.stringify({ ...JSON.parse(raw), owner: 'other' }), '中'.repeat(180_000)]) {
    entries.set(key, bad);
    await start();
    expect(getColdStartValue('providers', device)).toBeNull();
    await flushColdStartCache();
    expect(entries.has(key)).toBe(false);
  }
  await activateColdStartScope('', '');
  entries.set(key, raw);
  const loading = activateColdStartScope(owner, 'official');
  putColdStartValue('providers', device, { providers: [] });
  await loading;
  expect(getColdStartValue('providers', device)?.providers).toEqual([]);
  const huge = { ...payload.providers[0], models: { codex: Array.from({ length: 4000 }, (_, i) => ({ ...model, id: 'm' + i })) } };
  putColdStartValue('providers', device, { providers: [huge] });
  for (let i = 0; i < 55; i++) putColdStartValue('defaults', 'device-' + i, { codex: null });
  await flushColdStartCache();
  expect(getColdStartValue('providers', device)).toBeNull();
  expect(JSON.parse(entries.get(key)!).rows).toHaveLength(48);
});
