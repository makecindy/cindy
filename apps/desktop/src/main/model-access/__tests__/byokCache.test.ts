import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { BYOK_PLUGIN_ENGINES_CAPABILITY, BYOK_UPSTREAM_GUIDE_COPY_CAPABILITY, parseByokProvidersResponse } from '@cindy/model-providers';
import { ServerApiError } from '../../serverApiClient.js';
import { byokCacheKey, createByokCache, sha256Hex } from '../byokCache.js';
import { createByokSync } from '../byokSync.js';
const owner = { scope: 'generation-1', cacheScope: 'member-a:cn:org-a', organizationId: 'org-a' };
const provider = {
  id: 'byok-a',
  name: 'Enterprise',
  connectionRevision: 1,
  models: [
    {
      id: 'byok/a/chat',
      name: 'Chat',
      agents: ['pi'] as const,
      mode: 'chat',
      currency: 'CNY',
      contextWindow: 128000,
      perAgent: { pi: { wireProtocol: 'openai-completions' } },
    },
  ],
};
const directory = {
  schemaVersion: 1,
  organizationId: 'org-a',
  revision: '1',
  providers: [provider],
};
const credentials = {
  schemaVersion: 1,
  organizationId: 'org-a',
  credentials: [
    {
      providerId: 'byok-a',
      connectionRevision: 1,
      status: 'ready',
      endpoint: 'https://gateway.example.invalid/v1',
      apiKey: 'invalid-test-key',
    },
  ],
};
function fixture() {
  const values = new Map<string, string>();
  let now = 100000;
  const io = {
    read: (key: string) => values.get(key) ?? null,
    write: vi.fn((key: string, value: string) => {
      values.set(key, value);
      return true;
    }),
  };
  const cache = createByokCache(io, () => now);
  const fetch = vi.fn().mockResolvedValueOnce(directory).mockResolvedValueOnce(credentials);
  const sync = createByokSync({ fetch, replace: vi.fn(), cache });
  sync.setOwner(owner);
  return {
    values,
    io,
    cache,
    sync,
    advance: () => {
      now += 86400001;
    },
  };
}
describe('encrypted BYOK snapshot contract', () => {
  it('accepts a newly negotiated binding at the cached revision without granting authority from cache', async () => {
    const h = fixture();
    const oldFetch = vi.fn().mockRejectedValueOnce(new ServerApiError('INVALID_PARAMS', 400, 'old schema'))
      .mockResolvedValueOnce({ ...directory, schemaVersion: 2 }).mockResolvedValueOnce(credentials);
    const old = createByokSync({ cache: h.cache, fetch: oldFetch, replace: vi.fn() });
    old.setOwner(owner);
    await old.sync();
    expect(h.cache.load(owner)?.capabilities).toEqual([]);
    const binding = { market: 'organization', pluginId: 'c' + 'a'.repeat(24), ghostId: 'droid', name: 'Droid' };
    const replace = vi.fn();
    const fetch = vi.fn().mockResolvedValueOnce({ ...directory, schemaVersion: 3, capabilities: ['byok_plugin_engines'], providers: [{ ...provider, pluginEngine: binding }] })
      .mockResolvedValueOnce(credentials);
    const sync = createByokSync({ cache: h.cache, fetch, replace });
    sync.setOwner({ ...owner, scope: 'generation-2' });
    expect(replace.mock.lastCall?.[3]).toBe(false);
    await sync.sync();
    expect(fetch.mock.calls[0]?.[1].headers).toEqual({ 'X-Cindy-Model-Capabilities': 'byok_plugin_engines,byok_upstream_guide_copy' });
    expect(replace.mock.lastCall?.[2][0].pluginEngine).toEqual(binding);
    expect(replace.mock.lastCall?.[3]).toBe(true);
    expect(h.cache.load(owner)?.capabilities).toEqual([BYOK_PLUGIN_ENGINES_CAPABILITY, BYOK_UPSTREAM_GUIDE_COPY_CAPABILITY]);
    const restored = vi.fn();
    createByokSync({ cache: h.cache, fetch: vi.fn(), replace: restored }).setOwner({ ...owner, scope: 'generation-3' });
    expect(restored.mock.lastCall?.[2][0].pluginEngine).toEqual(binding);
    expect(restored.mock.lastCall?.[3]).toBe(false);
    fetch.mockRejectedValueOnce(new Error('offline'));
    await sync.sync();
    expect(replace.mock.lastCall?.[3]).toBe(true);
  });

  it.each(['cached', 'live'] as const)('keeps a %s binding through an old v3 response until an acknowledged unbind', async source => {
    const { cache } = fixture();
    const binding = { market: 'organization' as const, pluginId: 'c' + 'a'.repeat(24), ghostId: 'droid', name: 'Droid' };
    const pluginModel = { ...provider.models[0], id: 'byok/a/plugin', agents: [], perAgent: {},
      pluginEngine: { wireProtocol: 'anthropic-messages' as const } };
    const confirmed = { ...directory, schemaVersion: 3 as const, capabilities: ['byok_plugin_engines'],
      providers: [{ ...provider, pluginEngine: binding, models: [...provider.models, pluginModel] }] };
    const replace = vi.fn();
    const onDirectoryAccepted = vi.fn();
    const fetch = vi.fn();
    if (source === 'cached') {
      const seed = createByokSync({ cache, fetch: vi.fn().mockResolvedValueOnce(confirmed).mockResolvedValueOnce(credentials), replace: vi.fn() });
      seed.setOwner(owner);
      await seed.sync();
    }
    else fetch.mockResolvedValueOnce(confirmed).mockResolvedValueOnce(credentials);
    const runtime = createByokSync({ cache, fetch, replace, onDirectoryAccepted });
    runtime.setOwner(owner);
    if (source === 'live') await runtime.sync();
    onDirectoryAccepted.mockClear();
    fetch.mockResolvedValueOnce({ ...directory, schemaVersion: 3, providers: [{ ...provider, models: [{ ...provider.models[0], name: 'Updated chat' }] }] })
      .mockResolvedValueOnce(credentials);
    await runtime.sync();
    expect(replace.mock.lastCall?.slice(2)).toEqual([[
      expect.objectContaining({ pluginEngine: binding, models: [
        expect.objectContaining({ name: 'Updated chat' }), expect.objectContaining({ id: pluginModel.id, agents: [], pluginEngine: pluginModel.pluginEngine }),
      ] }),
    ], source === 'live', false, new Set()]);
    expect(onDirectoryAccepted).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce({ ...confirmed, revision: '2', providers: [] });
    await runtime.sync();
    expect(replace.mock.lastCall?.slice(2)).toEqual([[], true, true, new Set()]);
    expect(onDirectoryAccepted).toHaveBeenCalledOnce();
  });

  it.each(['v2', 'v3-empty', 'v3-copy-only'] as const)(
    'keeps the last confirmed binding without restoring its guide copy on %s', async legacy => {
      const { cache, values } = fixture();
      const plugin = BYOK_PLUGIN_ENGINES_CAPABILITY;
      const guide = BYOK_UPSTREAM_GUIDE_COPY_CAPABILITY;
      const capabilities = [plugin, guide];
      const pluginEngine = { market: 'organization', pluginId: 'c' + 'a'.repeat(24), ghostId: 'droid', name: 'Droid' };
      const upstreamAccess = { state: 'requires_application', reason: 'revoked' };
      const confirmed = { ...directory, schemaVersion: 3, capabilities,
        providers: [{ ...provider, pluginEngine, upstreamAccess, upstreamGuide: { hint: 'Previous guide' },
          models: [{ ...provider.models[0]!, agents: [], perAgent: {}, pluginEngine: { wireProtocol: 'anthropic-messages' } }],
        }],
      };
      const fetch = vi.fn().mockResolvedValueOnce(confirmed).mockResolvedValueOnce(credentials);
      const replace = vi.fn();
      const onDirectoryAccepted = vi.fn();
      const sync = createByokSync({ cache, fetch, replace, onDirectoryAccepted });
      sync.setOwner(owner);
      await expect(sync.sync()).resolves.toBe(true);
      const snapshot = JSON.parse(values.get(byokCacheKey(owner))!);
      expect(snapshot.catalog.providers[0].upstreamGuide).toEqual({ hint: 'Previous guide' });
      const oldReader = parseByokProvidersResponse(snapshot.catalog, [plugin], true);
      expect(oldReader).toMatchObject({ ok: true, value: { providers: [{ id: provider.id, pluginEngine, upstreamAccess }] } });
      if (oldReader.ok) expect(oldReader.value.providers[0]).not.toHaveProperty('upstreamGuide');
      onDirectoryAccepted.mockClear();
      if (legacy === 'v2') fetch.mockRejectedValueOnce(new ServerApiError('INVALID_PARAMS', 400, 'old schema'));
      const returned = legacy === 'v3-copy-only' ? [{ ...provider, upstreamAccess, upstreamGuide: { hint: 'Current guide' } }] : [];
      fetch.mockResolvedValueOnce({ ...directory, schemaVersion: legacy === 'v2' ? 2 : 3,
        capabilities: legacy === 'v3-copy-only' ? [guide] : [], providers: returned,
      }).mockResolvedValueOnce(credentials);
      await expect(sync.sync()).resolves.toBe(false);
      const projected = replace.mock.lastCall?.[2][0];
      expect(projected.pluginEngine).toEqual(pluginEngine);
      expect(projected.upstreamGuide).toEqual(legacy === 'v3-copy-only' ? { hint: 'Current guide' } : undefined);
      expect(projected.upstreamAccess).toEqual(legacy === 'v3-copy-only' ? upstreamAccess : undefined);
      expect(replace.mock.lastCall?.slice(3)).toEqual([true, false, new Set([provider.id])]);
      expect(onDirectoryAccepted).not.toHaveBeenCalled();
      const cached = cache.load(owner)!;
      expect(cached.catalog.capabilities).toEqual([plugin]);
      expect(cached.catalog.providers[0]).toMatchObject({ id: provider.id, pluginEngine });
      expect(cached.catalog.providers[0]).not.toHaveProperty('upstreamGuide');
      expect(JSON.parse(values.get(byokCacheKey(owner))!).savedAt).toBe(snapshot.savedAt);
    },
  );

  it('keeps the rotated connection revision when a legacy directory later omits the bound provider', async () => {
    const binding = { market: 'organization', pluginId: 'c' + 'a'.repeat(24), ghostId: 'droid', name: 'Droid' };
    const pluginModel = { ...provider.models[0]!, id: 'byok/a/plugin', agents: [], perAgent: {},
      pluginEngine: { wireProtocol: 'anthropic-messages' } };
    const confirmed = { ...directory, schemaVersion: 3, capabilities: ['byok_plugin_engines'],
      providers: [{ ...provider, pluginEngine: binding, models: [...provider.models, pluginModel] }] };
    const rotated = { ...credentials, credentials: [{ ...credentials.credentials[0]!, connectionRevision: 2 }] };
    const legacy = { ...directory, schemaVersion: 3, revision: '2', providers: [{ ...provider, connectionRevision: 2 }] };
    const fetch = vi.fn().mockResolvedValueOnce(confirmed).mockResolvedValueOnce(credentials)
      .mockResolvedValueOnce(legacy).mockResolvedValueOnce(rotated)
      .mockResolvedValueOnce({ ...legacy, revision: '3', providers: [] }).mockResolvedValueOnce(rotated)
      .mockResolvedValueOnce({ ...legacy, revision: '4', providers: [] }).mockResolvedValueOnce(credentials);
    const replace = vi.fn();
    const runtime = createByokSync({ fetch, replace });
    runtime.setOwner(owner);
    expect(await runtime.sync()).toBe(true);
    await runtime.sync();
    expect(replace.mock.lastCall?.[1][0].credential.connectionRevision).toBe(2);
    await runtime.sync();
    expect(replace.mock.lastCall?.[1]).toMatchObject([{
      provider: { connectionRevision: 2, pluginEngine: binding, models: [{ id: pluginModel.id, agents: [] }] },
      credential: { connectionRevision: 2 },
    }]);
    await runtime.sync();
    expect(replace.mock.lastCall?.[1]).toEqual([]);
  });

  it('keeps an incompatible plugin route paused across old replicas until a confirmed directory arrives', async () => {
    const binding = { market: 'organization', pluginId: 'c' + 'a'.repeat(24), ghostId: 'droid', name: 'Droid' };
    const route = { wireProtocol: 'anthropic-messages' };
    const model = { ...provider.models[0]!, nativeApi: 'anthropic-messages' };
    const sibling = { ...model, id: 'byok/a/sibling' };
    const other = { ...provider, id: 'byok-b', models: [model] };
    const first = { ...provider, pluginEngine: binding, models: [model, sibling].map(entry => ({ ...entry, pluginEngine: route })) };
    const confirmed = { ...directory, schemaVersion: 3, capabilities: ['byok_plugin_engines'],
      providers: [first, { ...other, pluginEngine: binding, models: [{ ...model, pluginEngine: route }] }] };
    const secondCredential = { ...credentials.credentials[0]!, providerId: other.id };
    const initialKeys = { ...credentials, credentials: [...credentials.credentials, secondCredential] };
    const rotated = { ...credentials, credentials: [{ ...credentials.credentials[0], connectionRevision: 2 }, secondCredential] };
    const legacy = (revision: string, models: (typeof model | Omit<typeof model, 'nativeApi'>)[]) =>
      ({ ...directory, schemaVersion: 3, revision, providers: [{ ...provider, connectionRevision: 2, models }, other] });
    const { nativeApi: _omitted, ...unknownApi } = model;
    const replace = vi.fn();
    const fetch = vi.fn().mockResolvedValueOnce(confirmed).mockResolvedValueOnce(initialKeys)
      .mockResolvedValueOnce(legacy('2', [model, sibling])).mockResolvedValueOnce(rotated)
      .mockResolvedValueOnce(legacy('3', [{ ...model, nativeApi: 'openai-completions' }, sibling])).mockResolvedValueOnce(rotated)
      .mockResolvedValueOnce(legacy('4', [model, sibling])).mockResolvedValueOnce(rotated)
      .mockResolvedValueOnce(legacy('5', [unknownApi, sibling])).mockResolvedValueOnce(rotated)
      .mockResolvedValueOnce(legacy('6', [sibling])).mockResolvedValueOnce(rotated)
      .mockResolvedValueOnce({ ...confirmed, revision: '7', providers: [
        { ...first, connectionRevision: 2 }, confirmed.providers[1],
      ] }).mockResolvedValueOnce(rotated)
      .mockResolvedValueOnce(legacy('8', [model, sibling])).mockResolvedValueOnce(rotated)
      .mockRejectedValueOnce(new Error('offline'));
    const runtime = createByokSync({ fetch, replace });
    runtime.setOwner(owner);
    await expect(runtime.sync()).resolves.toBe(true);
    await expect(runtime.sync()).resolves.toBe(false);
    expect(replace.mock.lastCall?.[1][0]).toMatchObject({
      credential: { connectionRevision: 2 },
      provider: { id: provider.id, pluginEngine: binding, models: [{ pluginEngine: route }, { pluginEngine: route }] },
    });
    for (const ordinaryModel of [
      { nativeApi: 'openai-completions', agents: ['pi'] },
      { nativeApi: 'anthropic-messages', agents: ['pi'] },
      { agents: ['pi'] },
      { agents: [], perAgent: {} },
    ]) {
      await expect(runtime.sync()).resolves.toBe(false);
      const [projected, otherProvider] = replace.mock.lastCall?.[2] ?? [];
      const paused = projected.models.find((entry: { id: string }) => entry.id === model.id);
      expect(paused).toMatchObject({ ...ordinaryModel, invalidPluginEngineModel: true });
      expect(paused).not.toHaveProperty('pluginEngine');
      expect(projected.models.find((entry: { id: string }) => entry.id === sibling.id)).toMatchObject({ pluginEngine: route });
      expect(otherProvider.models[0]).toMatchObject({ id: model.id, pluginEngine: route });
      expect(replace.mock.lastCall?.[1][0].credential).toMatchObject({ connectionRevision: 2 });
    }
    await expect(runtime.sync()).resolves.toBe(true);
    expect(replace.mock.lastCall?.[2][0].models[0]).toMatchObject({ pluginEngine: route });
    await expect(runtime.sync()).resolves.toBe(false);
    expect(replace.mock.lastCall?.[2][0].models[0]).toMatchObject({ pluginEngine: route });
    await expect(runtime.sync()).resolves.toBe(false);
    expect(replace.mock.lastCall?.[2][0].models[0]).toMatchObject({ pluginEngine: route });
  });

  it.each([
    { schemaVersion: 2, field: 'icon', value: '<svg/>' },
    {
      schemaVersion: 3,
      field: 'upstreamAccess',
      value: { state: 'requires_application', reason: 'not_listed', applyUrl: 'https://apply.example.test/22' },
    },
  ])('round-trips the v$schemaVersion $field and drops it after an authoritative update', async ({ schemaVersion, field, value }) => {
    const h = fixture();
    const current = { ...directory, schemaVersion };
    const replace = vi.fn();
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ...current, providers: [{ ...provider, [field]: value }] })
      .mockResolvedValueOnce(credentials)
      .mockResolvedValueOnce({ ...current, revision: '2' })
      .mockResolvedValueOnce(credentials);
    const runtime = createByokSync({ cache: h.cache, replace, fetch });
    runtime.setOwner(owner);
    await runtime.sync();
    expect(h.cache.load(owner)).toMatchObject({
      catalog: { schemaVersion, providers: [{ [field]: value }] },
      connections: [{ provider: { [field]: value } }],
    });
    const restoredReplace = vi.fn();
    createByokSync({ cache: h.cache, replace: restoredReplace, fetch: vi.fn() })
      .setOwner({ ...owner, scope: 'generation-2' });
    expect(restoredReplace.mock.lastCall?.[1][0]?.provider).toMatchObject({ [field]: value });
    await runtime.sync();
    expect(replace.mock.lastCall?.[1][0]?.provider).not.toHaveProperty(field);
    expect(h.cache.load(owner)?.connections[0]?.provider).not.toHaveProperty(field);
  });

  it('restores matching keys across process generations, but never across identities or regions', async () => {
    const h = fixture();
    await h.sync.sync();
    expect(h.cache.load({ ...owner, scope: 'generation-2' })?.connections).toHaveLength(1);
    expect(h.cache.load({ ...owner, cacheScope: 'member-b:cn:org-a' })).toBeNull();
    expect(h.cache.load({ ...owner, cacheScope: 'member-a:global:org-a' })).toBeNull();
    expect(h.cache.load({ ...owner, organizationId: 'org-b' })).toBeNull();
  });
  it('does not extend offline validity on restart', async () => {
    const h = fixture();
    await h.sync.sync();
    const writes = h.io.write.mock.calls.length;
    const runtime = createByokSync({
      cache: h.cache,
      replace: vi.fn(),
      fetch: vi.fn().mockRejectedValue(new Error('offline')),
    });
    runtime.setOwner({ ...owner, scope: 'generation-2' });
    expect(h.io.write).toHaveBeenCalledTimes(writes);
    h.advance();
    expect(h.cache.load(owner)).toBeNull();
  });
  it('ignores corrupt snapshots and removes cached routes after an authoritative empty directory', async () => {
    const h = fixture();
    await h.sync.sync();
    const runtime = createByokSync({
      cache: h.cache,
      replace: vi.fn(),
      fetch: vi.fn().mockResolvedValue({ ...directory, revision: '2', providers: [] }),
    });
    runtime.setOwner(owner);
    await runtime.sync();
    expect(h.cache.load(owner)?.catalog.providers).toEqual([]);
    for (const key of h.values.keys()) h.values.set(key, '{bad');
    expect(h.cache.load(owner)).toBeNull();
  });
});

describe('byok cache key digest', () => {
  const reference = (input: string) => createHash('sha256').update(input).digest('hex');
  it.each([
    { name: 'empty', input: '' },
    { name: 'ascii', input: 'member-a:cn:org-a' },
    { name: 'multibyte', input: '成员甲:中国:组织甲-😀-ünïcode' },
    { name: 'multi-block', input: '组织缓存键'.repeat(40) + 'emoji-🚀-tail'.repeat(3) },
  ])('matches node:crypto byte for byte for the $name input', ({ input }) => {
    expect(sha256Hex(input)).toBe(reference(input));
  });
  it('keeps cached keys byte-identical to the node:crypto digest', () => {
    expect(byokCacheKey(owner)).toBe(`byok_cache_${reference(JSON.stringify([owner.cacheScope, owner.organizationId]))}`);
    expect(byokCacheKey(owner)).toMatch(/^byok_cache_[a-f0-9]{64}$/);
  });
});
