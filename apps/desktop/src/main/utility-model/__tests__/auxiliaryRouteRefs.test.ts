import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AuxiliaryModelOption } from '../../../shared/auxiliaryModelSettings.js';
import type { ModelGroupsConfig, ModelGroupResolveResult } from '../../../shared/modelGroups.js';

const h = vi.hoisted(() => ({
  models: [] as string[],
  config: { routes: [] } as ModelGroupsConfig,
  resolve: vi.fn(),
}));

vi.mock('../auxiliary-model-settings-store.js', () => ({
  readAuxiliaryModelSettings: () => ({ models: h.models }),
  isAuxiliaryModelCustomized: () => h.models.length > 0,
}));
vi.mock('../../model-groups/store.js', () => ({ readModelGroupsConfig: () => h.config, readModelGroupsConfigForSelected: () => h.config }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'owner' }));
vi.mock('../../model-groups/startBridge.js', () => ({ getModelGroupStartBridge: () => ({ resolve: h.resolve }) }));

import { encodeCatalogModelPin } from '../../../shared/catalogModelPin.js';
import { buildAuxiliaryRouteOptions } from '../auxiliaryRouteRefs.js';
import { getEffectiveAuxiliaryModelChain } from '../resolveAuxiliaryModelChain.js';

const pin = (providerId: string, model: string, agentKind: AuxiliaryModelOption['agentKind'] = 'codex') => encodeCatalogModelPin({ providerId, agentKind, model });

const MERGED = {
  id: 'src:auto:openai:luna', name: 'GPT-6 Luna', strategy: 'expiring' as const,
  parent: { id: 'auto:openai', name: 'OpenAI' },
  candidates: [
    { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-6-luna' },
    { agentKind: 'codex' as const, providerId: 'byok-1', model: 'byok-codex/gpt-6-luna' },
    { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-6-luna', agentDeviceId: 'share:dash' },
    { agentKind: 'codex' as const, providerId: 'byok-2', model: 'gpt-6-luna', off: true },
  ],
};
const MINE = {
  id: 'r1', name: '省钱', strategy: 'order' as const,
  candidates: [{ agentKind: 'cc' as const, providerId: 'anthropic', model: 'haiku' }],
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('auxiliary models that point at a smart route', () => {
  beforeEach(() => {
    h.config = { routes: [MERGED, MINE] };
    h.resolve.mockReset();
    h.resolve.mockResolvedValue({ outcome: 'unavailable', groupName: '', trace: [] } satisfies ModelGroupResolveResult);
  });

  it('expands a route into its enabled local members, the route’s current pick first', async () => {
    h.models = ['route:src:auto:openai:luna', pin('xd', 'tencent/hy3')];
    expect(getEffectiveAuxiliaryModelChain()).toEqual({
      source: 'custom',
      refs: [pin('openai', 'gpt-6-luna'), pin('byok-1', 'byok-codex/gpt-6-luna'), pin('xd', 'tencent/hy3')],
    });
    await flush();
    expect(h.resolve).toHaveBeenCalledWith(expect.objectContaining({
      selection: { type: 'route', id: 'src:auto:openai:luna' }, dryRun: true, location: { agentDeviceId: null },
    }));

    h.resolve.mockResolvedValue({
      outcome: 'routed', groupName: 'OpenAI', modelName: 'GPT-6 Luna', sourceName: 'OpenAI-Codex', why: 'only', trace: [],
      route: { agentKind: 'codex', providerId: 'byok-1', model: 'byok-codex/gpt-6-luna' },
    } as unknown as ModelGroupResolveResult);
    h.config = { routes: [{ ...MERGED, id: 'src:auto:openai:luna2' }, MINE] };
    h.models = ['route:src:auto:openai:luna2'];
    getEffectiveAuxiliaryModelChain();
    await flush();
    await flush();
    expect(getEffectiveAuxiliaryModelChain().refs).toEqual([pin('byok-1', 'byok-codex/gpt-6-luna'), pin('openai', 'gpt-6-luna')]);
  });

  it('follows a time-of-day exception to the route it currently uses', () => {
    h.config = { routes: [MERGED, { ...MINE, id: 'r-hours', exceptions: [{ when: { type: 'hours', from: 0, to: 24 }, use: { type: 'route', routeId: MERGED.id } }] }] };
    h.models = ['route:r-hours'];
    expect(getEffectiveAuxiliaryModelChain().refs).toEqual([pin('openai', 'gpt-6-luna'), pin('byok-1', 'byok-codex/gpt-6-luna')]);
  });

  it('waits out the refresh interval after a failed or unavailable resolve', async () => {
    h.config = { routes: [{ ...MERGED, id: 'src:auto:openai:luna3' }, MINE] };
    h.models = ['route:src:auto:openai:luna3'];
    h.resolve.mockRejectedValueOnce(new Error('catalog unavailable'));
    getEffectiveAuxiliaryModelChain();
    await flush();
    getEffectiveAuxiliaryModelChain();
    getEffectiveAuxiliaryModelChain();
    await flush();
    expect(h.resolve).toHaveBeenCalledTimes(1);
  });

  it('drops a deleted route from the chain and offers it as an unavailable, nameless entry', () => {
    h.models = ['route:gone', pin('xd', 'tencent/hy3')];
    expect(getEffectiveAuxiliaryModelChain().refs).toEqual([pin('xd', 'tencent/hy3')]);

    const usable = new Map<string, AuxiliaryModelOption>([
      [pin('openai', 'gpt-6-luna'), { id: pin('openai', 'gpt-6-luna'), modelName: 'GPT-6 Luna', subscription: true } as AuxiliaryModelOption],
    ]);
    const options = buildAuxiliaryRouteOptions(usable, h.models);
    expect(options.map((option) => [option.id, option.providerId, option.available, option.route])).toEqual([
      ['route:src:auto:openai:luna', 'sroute:auto:openai', true, { kind: 'merged', name: 'OpenAI', members: 2 }],
      ['route:r1', 'sroute:mine', false, { kind: 'route', name: '省钱', members: 1 }],
      ['route:gone', 'sroute:mine', false, { kind: 'route', name: '', members: 0 }],
    ]);
    expect(options[0]).toMatchObject({ modelName: 'GPT-6 Luna', subscription: true, modelId: 'gpt-6-luna' });
  });

  it('uses one eligible member for auxiliary engine and model metadata', () => {
    const api = { agentKind: 'pi' as const, providerId: 'api', model: 'api/haiku' };
    const candidates = [...MINE.candidates, api];
    h.config = { routes: [{ ...MERGED, candidates }, { ...MINE, candidates }] };
    const routing = { pi: { upstream: 'https://api.example', authStrategy: 'api-key-header', wireProtocol: 'anthropic-messages' } } as const;
    const usable = new Map([[pin(api.providerId, api.model, 'pi'), {
      modelName: 'Haiku', subscription: false, agentSuffix: 'Pi', routing,
    }]]);

    const [merged, custom] = buildAuxiliaryRouteOptions(usable, []);
    const source = { agentKind: 'pi', agentSuffix: 'Pi', subscription: false, available: true };
    expect(merged).toMatchObject({ ...source, modelName: 'Haiku', modelId: api.model, routing });
    expect(custom).toMatchObject({ ...source, modelId: MINE.id, modelName: MINE.name });
    expect(custom).not.toHaveProperty('routing');

    usable.clear();
    for (const option of buildAuxiliaryRouteOptions(usable, [])) {
      expect(option).toMatchObject({ agentKind: 'claude-code', agentSuffix: '', available: false });
      expect(option).not.toHaveProperty('routing');
    }
  });

  it('uses the default chain when every slot is a route that is gone', () => {
    h.models = ['route:gone'];
    const chain = getEffectiveAuxiliaryModelChain();
    expect(chain.source).not.toBe('custom');
    expect(chain.refs.length).toBeGreaterThan(0);
  });

  it('filters plugin engine (acp) candidates out of auxiliary chains and route options', () => {
    const mixed = {
      id: 'r-mixed-acp',
      name: '混合路由',
      strategy: 'order' as const,
      candidates: [
        { agentKind: 'acp' as const, providerId: 'acp-plugin:dsh:dsh', model: 'deepseek-v4' },
        { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-6-luna' },
      ],
    };
    const acpOnly = {
      id: 'r-acp-only',
      name: '仅插件',
      strategy: 'order' as const,
      candidates: [
        { agentKind: 'acp' as const, providerId: 'acp-plugin:dsh:dsh', model: 'deepseek-v4' },
      ],
    };
    h.config = { routes: [mixed, acpOnly] };
    h.models = ['route:r-mixed-acp', 'route:r-acp-only'];
    expect(getEffectiveAuxiliaryModelChain().refs).toEqual([pin('openai', 'gpt-6-luna')]);

    const usable = new Map<string, AuxiliaryModelOption>([
      [pin('openai', 'gpt-6-luna'), { id: pin('openai', 'gpt-6-luna'), modelName: 'GPT-6 Luna', subscription: true } as AuxiliaryModelOption],
    ]);
    const options = buildAuxiliaryRouteOptions(usable, h.models);
    expect(options.find((o) => o.id === 'route:r-mixed-acp')).toMatchObject({
      available: true,
      route: { kind: 'route', name: '混合路由', members: 1 },
    });
    expect(options.find((o) => o.id === 'route:r-acp-only')).toMatchObject({
      available: false,
      route: { kind: 'route', name: '仅插件', members: 0 },
    });
  });
});
