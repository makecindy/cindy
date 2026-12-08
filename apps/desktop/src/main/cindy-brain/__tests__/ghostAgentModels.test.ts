import { describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import {
  createGhostAgentModelsCache,
  GHOST_AGENT_MODELS_CACHE_MAX_CATALOGS,
  projectGhostAgentModels,
  projectGhostModelGroups,
  withGhostModelDescriptions,
} from '../ghostAgentModels.js';
import type { ModelGroupRoute } from '../../../shared/modelGroups.js';

const provider = (id: string, efforts: string[]) =>
  ({
    id,
    name: id,
    source: 'user',
    connected: true,
    agents: ['codex'],
    routing: { codex: { enabled: true } },
    models: {
      codex: [
        { id: 'model', name: 'Model', mode: 'chat', efforts, defaultEffort: efforts[0] ?? null },
      ],
    },
    auth: { apiKey: 'secret' },
    endpoint: 'private',
    subscriptionAccount: { identity: 'private' },
  }) as unknown as ProviderView;

describe('plugin model projection', () => {
  it('keeps an in-flight share catalog when another computer loses access', async () => {
    const revisions = new Map<string, string>();
    const cache = createGhostAgentModelsCache({ accessRevision: id => revisions.get(id ?? 'directory') });
    let finish!: (views: ProviderView[]) => void;
    const read = vi.fn(() => new Promise<ProviderView[]>(resolve => { finish = resolve; }));
    const pending = cache.catalog('owner', 'share:s', read);
    await Promise.resolve();
    revisions.set('directory', '1');
    revisions.set('device-x', '1');
    finish([]);
    await expect(pending).resolves.toMatchObject({ ok: true, agentDeviceId: 'share:s' });
    await expect(cache.catalog('owner', 'share:s', read)).resolves.toMatchObject({ ok: true });
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('uses per-route user visibility before catalog defaults without removing hidden models', () => {
    const a = provider('a', ['high']);
    a.models.codex![0]!.defaultEnabled = false;
    const b = provider('b', ['high']);
    const result = projectGhostAgentModels([a,b], ['codex'], (_, id) => id === 'a' ? true : false);
    expect(result.ok && result.models.map(m => m.visible)).toEqual([true,false]);
    const defaults = projectGhostAgentModels([a,b], ['codex']);
    expect(defaults.ok && defaults.models.map(m => m.visible)).toEqual([false,true]);
  });
  it('preserves per-provider efforts and exposes only explicit metadata fields', () => {
    const result = projectGhostAgentModels([
      provider('a', ['low', 'high']),
      provider('b', ['medium']),
    ], ['codex']);
    expect(result).toEqual({
      ok: true,
      models: [
        {
          visible: true,
          id: 'model',
          name: 'Model',
          agent: 'codex',
          providerId: 'a',
          providerName: 'a',
          efforts: ['low', 'high'],
          defaultEffort: 'low',
          supportsFastMode: false,
        },
        {
          visible: true,
          id: 'model',
          name: 'Model',
          agent: 'codex',
          providerId: 'b',
          providerName: 'b',
          efforts: ['medium'],
          defaultEffort: 'medium',
          supportsFastMode: false,
        },
      ],
    });
  });
  it('adds optional picker display data from the catalog and omits what is missing', () => {
    const rich = provider('rich', ['high']);
    (rich as { logoKind?: string }).logoKind = 'openai';
    Object.assign(rich.models.codex![0]!, {
      icon: 'codex', group: 'gpt', contextWindow: 272_000, supportsFastMode: true, supportsUltrafastMode: true,
      effortDisplayNames: { high: 'Deep' }, description: 'raw catalog text is not the picker copy',
    });
    const plain = provider('plain', []);
    const projected = withGhostModelDescriptions(
      projectGhostAgentModels([rich, plain], ['codex']),
      (model) => model.group === 'gpt' ? `blurb:${model.id}` : undefined,
    );
    if (!projected.ok) throw new Error('projection failed');
    expect(projected.models[0]).toEqual({
      visible: true, id: 'model', name: 'Model', agent: 'codex', providerId: 'rich', providerName: 'rich',
      efforts: ['high'], defaultEffort: 'high', icon: 'codex', group: 'gpt', contextWindow: 272_000,
      supportsFastMode: true, supportsUltrafastMode: true, effortDisplayNames: { high: 'Deep' }, logoKind: 'openai',
      description: 'blurb:model',
    });
    expect(projected.models[1]).toEqual({
      visible: true, id: 'model', name: 'Model', agent: 'codex', providerId: 'plain', providerName: 'plain',
      efforts: [], defaultEffort: null, supportsFastMode: false,
    });
  });
  it('excludes disconnected, suspended, disabled, retired, paid-locked and non-chat routes', () => {
    const a = provider('a', []);
    a.models.codex!.push(
      ...['disabled', 'retired', 'locked', 'image'].map((id) => ({
        ...a.models.codex![0]!,
        id,
        disabled: id === 'disabled',
        status: id === 'retired' ? ('retired' as const) : undefined,
        availability: id === 'locked' ? ('requires_payment' as const) : undefined,
        mode: id === 'image' ? 'image' : 'chat',
      })),
    );
    const result = projectGhostAgentModels([
      a,
      { ...provider('offline', []), connected: false },
      { ...provider('paused', []), suspended: true },
    ], ['codex']);
    expect(result).toEqual({
      ok: true,
      models: [
        {
          visible: true,
          id: 'model',
          name: 'Model',
          agent: 'codex',
          providerId: 'a',
          providerName: 'a',
          efforts: [],
          defaultEffort: null,
          supportsFastMode: false,
        },
      ],
    });
  });
  it('only exposes registered runtimes, including registration after initial startup', () => {
    const p = provider('p', ['high']);
    p.agents = ['codex', 'pi'];
    p.routing.pi = p.routing.codex;
    p.models.pi = [...p.models.codex!];
    expect(projectGhostAgentModels([p], [])).toEqual({ ok: true, models: [] });
    const before = projectGhostAgentModels([p], ['codex']);
    expect(before.ok && before.models.map(m => m.agent)).toEqual(['codex']);
    const after = projectGhostAgentModels([p], ['codex', 'pi']);
    expect(after.ok && after.models.map(m => m.agent)).toEqual(['codex', 'pi']);
  });
  it('projects both custom and visible merged-provider model groups while excluding hidden routes', () => {
    const routes: ModelGroupRoute[] = [
      {
        id: 'custom-pr',
        name: 'PR Follow',
        note: 'Review pull requests',
        strategy: 'order',
        effort: 'high',
        candidates: [
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-sol' },
          { agentKind: 'codex', providerId: 'openai-b', model: 'gpt-6.2-sol', off: true },
        ],
      },
      {
        id: 'src:auto:openai:gpt-6.2-sol',
        name: 'GPT-6.2-Sol',
        strategy: 'expiring',
        parent: { id: 'auto:openai', name: 'OpenAI', model: 'gpt-6.2-sol' },
        candidates: [
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-sol' },
          { agentKind: 'codex', providerId: 'openai-b', model: 'gpt-6.2-sol' },
        ],
      },
      {
        id: 'src:auto:openai:hidden-model',
        name: 'Hidden Model',
        strategy: 'expiring',
        hidden: true,
        parent: { id: 'auto:openai', name: 'OpenAI', model: 'hidden-model' },
        candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'hidden-model' }],
      },
    ];
    expect(projectGhostModelGroups(routes)).toEqual([
      {
        id: 'custom-pr',
        name: 'PR Follow',
        note: 'Review pull requests',
        strategy: 'order',
        candidateCount: 1,
        effort: 'high',
      },
      {
        id: 'src:auto:openai:gpt-6.2-sol',
        name: 'GPT-6.2-Sol',
        strategy: 'expiring',
        candidateCount: 2,
        parent: { id: 'auto:openai', name: 'OpenAI' },
      },
    ]);
  });

  it('projects a remote location with catalog defaults and distinct provider rows', async () => {
    const anthropic = provider('anthropic', ['high']);
    const api = provider('anthropic-api', ['high']);
    anthropic.models.codex![0]!.defaultEnabled = false;
    const result = await createGhostAgentModelsCache().catalog('owner', 'claude', async () => [anthropic, api]);
    expect(result).toEqual({
      ok: true,
      agentDeviceId: 'claude',
      models: [
        {
          visible: false,
          id: 'model',
          name: 'Model',
          agent: 'codex',
          providerId: 'anthropic',
          providerName: 'anthropic',
          efforts: ['high'],
          defaultEffort: 'high',
          supportsFastMode: false,
        },
        {
          visible: true,
          id: 'model',
          name: 'Model',
          agent: 'codex',
          providerId: 'anthropic-api',
          providerName: 'anthropic-api',
          efforts: ['high'],
          defaultEffort: 'high',
          supportsFastMode: false,
        },
      ],
    });
  });

  it('shares an in-flight catalog read for the same owner and device, then retries after failure', async () => {
    const cache = createGhostAgentModelsCache();
    const read = vi.fn<() => Promise<ProviderView[]>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([provider('recovered', ['high'])]);

    const [first, second] = await Promise.all([
      cache.catalog('owner', 'device', read),
      cache.catalog('owner', 'device', read),
    ]);

    const unavailable = { ok: false, errorCode: 'NOT_AVAILABLE', message: 'Model catalog unavailable' };
    expect(first).toEqual(unavailable);
    expect(second).toEqual(unavailable);
    expect(read).toHaveBeenCalledTimes(1);

    await expect(cache.catalog('owner', 'device', read)).resolves.toMatchObject({
      ok: true,
      agentDeviceId: 'device',
      models: [{ providerId: 'recovered' }],
    });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('evicts expired catalogs before enforcing a bounded cache size', async () => {
    let now = 0;
    const cache = createGhostAgentModelsCache({ now: () => now, ttlMs: 60_000 });
    const readFor = (id: string) => vi.fn<() => Promise<ProviderView[]>>()
      .mockResolvedValue([provider(id, ['high'])]);
    const expiredReads = Array.from(
      { length: GHOST_AGENT_MODELS_CACHE_MAX_CATALOGS - 1 },
      (_, index) => readFor(`expired-${index}`),
    );

    for (const [index, read] of expiredReads.entries()) {
      await cache.catalog(`expired-owner-${index}`, `expired-device-${index}`, read);
    }

    now = 1_000;
    const freshRead = readFor('fresh');
    await cache.catalog('fresh-owner', 'fresh-device', freshRead);
    now = 2_000;
    for (const [index, read] of expiredReads.entries()) {
      await cache.catalog(`expired-owner-${index}`, `expired-device-${index}`, read);
    }

    now = 60_001;
    const newRead = readFor('new');
    await cache.catalog('new-owner', 'new-device', newRead);
    await cache.catalog('fresh-owner', 'fresh-device', freshRead);
    expect(freshRead).toHaveBeenCalledTimes(1);

    const bounded = createGhostAgentModelsCache({ now: () => 0, ttlMs: 60_000 });
    const capacityReads = Array.from(
      { length: GHOST_AGENT_MODELS_CACHE_MAX_CATALOGS + 1 },
      (_, index) => readFor(`capacity-${index}`),
    );
    for (const [index, read] of capacityReads.entries()) {
      await bounded.catalog(`capacity-owner-${index}`, `capacity-device-${index}`, read);
    }
    await bounded.catalog('capacity-owner-0', 'capacity-device-0', capacityReads[0]!);
    expect(capacityReads[0]).toHaveBeenCalledTimes(2);
  });
});
