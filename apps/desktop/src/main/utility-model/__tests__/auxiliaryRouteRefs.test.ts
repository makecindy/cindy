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
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'owner', isAppSessionBoundaryPending: () => false }));
vi.mock('../../maker-host/model-disable-store.js', () => ({ readModelDisableOverrides: () => ({ disabledModels: {}, disabledProviders: {} }) }));
vi.mock('../../model-groups/startBridge.js', () => ({ getModelGroupStartBridge: () => ({ resolve: h.resolve }) }));

import { encodeCatalogModelPin } from '../../../shared/catalogModelPin.js';
import { buildAuxiliaryRouteOptions, createAuxiliaryRouteRefs } from '../auxiliaryRouteRefsCore.js';
import { createAuxiliaryModelChainResolver } from '../resolveAuxiliaryModelChainCore.js';
import { createAuxiliaryModelRouteHealth } from '../auxiliaryModelRouteHealthCore.js';
import { createOneShotCandidates } from '../oneShotCandidatesCore.js';
import { createAuxiliaryTitleOneShotCore } from '../../maker-host/auxiliaryTitleOneShotCore.js';
import { getEffectiveAuxiliaryModelChain, getEffectiveAuxiliaryModelChainSnapshot } from '../resolveAuxiliaryModelChain.js';
import type { Catalog } from '@cindy/model-providers';
import type { Maker } from '@cindy/maker-core';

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

  describe('route refresh preferred reorder stability', () => {
    function buildInflightRouteHarness(
      onFirstFetch: (resolveRoute: (result: ModelGroupResolveResult) => void) => Promise<void> | void,
      firstUrl = 'prov-a',
    ) {
      const route = {
        id: 'route-inflight',
        name: 'Inflight Route',
        strategy: 'expiring' as const,
        candidates: [
          { agentKind: 'codex' as const, providerId: 'prov-a', model: 'model-a' },
          { agentKind: 'codex' as const, providerId: 'prov-b', model: 'model-b' },
        ],
      };
      const catalog: Catalog = {
        providers: [
          {
            id: 'prov-a',
            name: 'Prov A',
            source: 'user',
            agents: ['codex'],
            auth: { kind: 'api-key' },
            routing: {
              codex: {
                upstream: 'https://prov-a.example/v1',
                wireProtocol: 'openai-chat',
                authStrategy: 'api-key-header',
              },
            },
            models: { codex: [{ id: 'model-a', name: 'Model A', defaultEnabled: true }] },
          },
          {
            id: 'prov-b',
            name: 'Prov B',
            source: 'user',
            agents: ['codex'],
            auth: { kind: 'api-key' },
            routing: {
              codex: {
                upstream: 'https://prov-b.example/v1',
                wireProtocol: 'openai-chat',
                authStrategy: 'api-key-header',
              },
            },
            models: { codex: [{ id: 'model-b', name: 'Model B', defaultEnabled: true }] },
          },
        ],
      } as unknown as Catalog;

      let resolveRoute!: (result: ModelGroupResolveResult) => void;
      const routeRefs = createAuxiliaryRouteRefs({
        scope: () => 'owner',
        resolveLocalRoute: () => new Promise<ModelGroupResolveResult>((resolve) => {
          resolveRoute = resolve;
        }),
      });
      h.config = { routes: [route] };
      h.models = [`route:${route.id}`];

      let read: ((models: readonly string[]) => void) | undefined;
      const chainResolver = createAuxiliaryModelChainResolver({
        readAuxiliaryModelSettings: () => {
          read?.(h.models);
          return { models: h.models };
        },
        expandRouteRef: routeRefs.expandAuxiliaryRouteRef,
        expandRouteRefStable: routeRefs.expandAuxiliaryRouteRefStable,
      });
      const health = createAuxiliaryModelRouteHealth({
        ownerScopeKey: () => 'owner',
        ownerPushStamp: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
        isSessionBoundaryPending: () => false,
        getEffectiveChain: chainResolver.getEffectiveAuxiliaryModelChain,
        onSettingsRead: listener => { read = listener; },
      });
      health.observeAuxiliarySettingsReads();

      const urls: string[] = [];
      const undiciFetch = vi.fn(async (url: unknown) => {
        urls.push(String(url));
        if (String(url).includes(firstUrl)) {
          await onFirstFetch(resolveRoute);
          return new Response('Upstream error', { status: 502 });
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '稳定标题' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const oneShot = createOneShotCandidates({
        captureAuxiliaryHealthObserver: health.captureAuxiliaryHealthObserver,
        getCatalog: () => catalog,
        readClaudeApiKey: () => null,
        getChatgptBridgeAuth: async () => { throw new Error('unused'); },
        getChatgptBridgeAuthForDispatch: async () => { throw new Error('unused'); },
        getGrokAccessToken: async () => { throw new Error('unused'); },
        getGrokOAuthCredentialGeneration: () => 0,
        readCachedGenericOAuthAccessToken: () => null,
        readGenericOAuthAccessToken: async () => null,
        getGenericOAuthLoginGeneration: () => 0,
        undiciFetch: undiciFetch as never,
        claudeUpstreamEndpoint: () => '',
        reportCindyGatewayKeyRejected: () => {},
        readCustomProviderKey: (providerId) => `${providerId}-secret`,
        ensureManagedOllamaReadyForSession: async () => {},
        getUtilityModelChainProfiles: () => [],
        getEffectiveAuxiliaryModelChain: () => chainResolver.getEffectiveAuxiliaryModelChain(),
        getEffectiveAuxiliaryModelChainSnapshot: () => chainResolver.getEffectiveAuxiliaryModelChainSnapshot(),
      });
      const maker = { oneShot: vi.fn(async () => '') } as unknown as Maker;
      const titleCore = createAuxiliaryTitleOneShotCore({
        readModels: () => h.models,
        readOwnerScope: () => 'owner',
        getEffectiveAuxiliaryModelChain: () => chainResolver.getEffectiveAuxiliaryModelChain(),
        getEffectiveAuxiliaryModelChainSnapshot: () => chainResolver.getEffectiveAuxiliaryModelChainSnapshot(),
        agentSupportsOneShot: () => false,
        isAgentOneShotRouteDisabled: async () => false,
        getMaker: () => maker,
        requestText: (prompt, opts) => oneShot.requestUtilityText(maker, prompt, opts),
      });
      return {
        route,
        urls,
        health,
        chainResolver,
        oneShot,
        titleCore,
        maker,
        resolveRoute: (result: ModelGroupResolveResult) => resolveRoute(result),
      };
    }

    it('keeps the chain snapshot stable when route refresh promotes a preferred member, while preserving pick order', async () => {
      const route = { ...MERGED, id: 'src:auto:openai:stable-snap' };
      h.config = { routes: [route, MINE] };
      h.models = [`route:${route.id}`];
      h.resolve.mockResolvedValue({
        outcome: 'routed',
        groupName: 'OpenAI',
        modelName: 'GPT-6 Luna',
        sourceName: 'BYOK-1',
        why: 'quota',
        trace: [],
        route: { agentKind: 'codex', providerId: 'byok-1', model: 'byok-codex/gpt-6-luna' },
      } as unknown as ModelGroupResolveResult);

      const snapshotBefore = getEffectiveAuxiliaryModelChainSnapshot();
      expect(getEffectiveAuxiliaryModelChain().refs).toEqual([
        pin('openai', 'gpt-6-luna'),
        pin('byok-1', 'byok-codex/gpt-6-luna'),
      ]);
      await flush();
      await flush();

      expect(getEffectiveAuxiliaryModelChain().refs).toEqual([
        pin('byok-1', 'byok-codex/gpt-6-luna'),
        pin('openai', 'gpt-6-luna'),
      ]);
      expect(getEffectiveAuxiliaryModelChainSnapshot()).toBe(snapshotBefore);
    });

    it('still changes the snapshot on manual reorder, route config reorder, route membership edits, or source switches', () => {
      const route = { ...MERGED, id: 'src:auto:openai:manual-edit' };
      const extraPin = pin('xd', 'tencent/hy3');
      h.config = { routes: [route, MINE] };

      h.models = [pin('openai', 'gpt-6-luna'), extraPin];
      const manualOrderA = getEffectiveAuxiliaryModelChainSnapshot();
      h.models = [extraPin, pin('openai', 'gpt-6-luna')];
      expect(getEffectiveAuxiliaryModelChainSnapshot()).not.toBe(manualOrderA);

      h.models = [`route:${route.id}`, extraPin];
      const slotOrderA = getEffectiveAuxiliaryModelChainSnapshot();
      h.models = [extraPin, `route:${route.id}`];
      expect(getEffectiveAuxiliaryModelChainSnapshot()).not.toBe(slotOrderA);

      h.models = [`route:${route.id}`];
      const memberBase = getEffectiveAuxiliaryModelChainSnapshot();
      h.config = {
        routes: [
          {
            ...route,
            candidates: [route.candidates[1]!, route.candidates[0]!],
          },
          MINE,
        ],
      };
      expect(getEffectiveAuxiliaryModelChainSnapshot()).not.toBe(memberBase);

      h.config = {
        routes: [
          {
            ...route,
            candidates: [
              ...route.candidates,
              { agentKind: 'codex' as const, providerId: 'byok-3', model: 'byok-codex/gpt-6-luna-3' },
            ],
          },
          MINE,
        ],
      };
      expect(getEffectiveAuxiliaryModelChainSnapshot()).not.toBe(memberBase);

      h.config = { routes: [MINE] };
      expect(getEffectiveAuxiliaryModelChainSnapshot()).not.toBe(memberBase);
    });

    it('does not cancel an in-flight title request when route refresh swaps member order', async () => {
      const { urls, chainResolver, titleCore, health } = buildInflightRouteHarness(async (resolveRoute) => {
        resolveRoute({
          outcome: 'routed',
          groupName: 'Inflight Route',
          modelName: 'Model B',
          sourceName: 'Prov B',
          why: 'quota',
          trace: [],
          route: { agentKind: 'codex', providerId: 'prov-b', model: 'model-b' },
        } as unknown as ModelGroupResolveResult);
        await flush();
        await flush();
      });

      const auxiliaryRef = pin('prov-b', 'model-b');
      health.recordAuxiliaryModelResult({
        ok: false, reason: 'all_candidates_failed',
        attempts: [{ providerId: 'prov-b', model: 'model-b', auxiliaryRef, transport: 'codex-responses',
          status: 'failed', reason: 'http_error', httpStatus: 403 }],
      });
      expect(health.getAuxiliaryModelHealthSnapshot()).toMatchObject([{ status: 'isolated' }]);
      await expect(titleCore.generateTitleWithAuxiliaryModel({
        sessionId: 'sess-148',
        agentKind: 'pi',
        prompt: '起个标题',
      })).resolves.toBe('稳定标题');
      expect(urls).toEqual([
        'https://prov-a.example/v1/chat/completions',
        'https://prov-b.example/v1/chat/completions',
      ]);
      expect(chainResolver.getEffectiveAuxiliaryModelChain().refs).toEqual([
        pin('prov-b', 'model-b'),
        pin('prov-a', 'model-a'),
      ]);
      expect(health.getAuxiliaryModelHealthSnapshot().find(row => row.auxiliaryRef === auxiliaryRef)?.status).toBe('recovered');
    });

    it.each(['add', 'remove', 'member order', 'slot order', 'source'])(
      'ignores late health results after a change to %s', (change) => {
        const { health, route, chainResolver } = buildInflightRouteHarness(() => {});
        const a = pin('prov-a', 'model-a');
        if (change === 'slot order') h.models.push(a);
        const late = health.captureAuxiliaryHealthObserver();
        if (change === 'source') h.models = [];
        if (change === 'slot order') h.models.reverse();
        if (change === 'member order') route.candidates.reverse();
        if (change === 'remove') route.candidates.pop();
        if (change === 'add') route.candidates.push({ agentKind: 'codex', providerId: 'prov-c', model: 'model-c' });
        chainResolver.getEffectiveAuxiliaryModelChainSnapshot();
        late({
          ok: false, reason: 'all_candidates_failed',
          attempts: [{ providerId: 'prov-a', model: 'model-a', auxiliaryRef: a, transport: 'codex-responses',
            status: 'failed', reason: 'http_error', httpStatus: 403 }],
        });
        expect(health.getAuxiliaryModelHealthSnapshot()).toEqual([]);
      },
    );

    it('still cancels an in-flight request when route members, manual order, or source change', async () => {
      const memberEdit = buildInflightRouteHarness(() => {
        h.config = {
          routes: [
            {
              ...memberEdit.route,
              candidates: [
                ...memberEdit.route.candidates,
                { agentKind: 'codex' as const, providerId: 'prov-c', model: 'model-c' },
              ],
            },
          ],
        };
      });
      await expect(memberEdit.titleCore.generateTitleWithAuxiliaryModel({
        sessionId: 'sess-148-member',
        agentKind: 'pi',
        prompt: '起个标题',
      })).resolves.toBeNull();
      expect(memberEdit.urls).toEqual(['https://prov-a.example/v1/chat/completions']);

      const manualReorder = buildInflightRouteHarness(() => {
        h.models = [pin('prov-b', 'model-b'), `route:${manualReorder.route.id}`];
      });
      await expect(manualReorder.titleCore.generateTitleWithAuxiliaryModel({
        sessionId: 'sess-148-reorder',
        agentKind: 'pi',
        prompt: '起个标题',
      })).resolves.toBeNull();
      expect(manualReorder.urls).toEqual(['https://prov-a.example/v1/chat/completions']);

      const sourceSwitch = buildInflightRouteHarness(() => {
        h.models = [];
      });
      await expect(sourceSwitch.titleCore.generateTitleWithAuxiliaryModel({
        sessionId: 'sess-148-source',
        agentKind: 'pi',
        prompt: '起个标题',
      })).resolves.toBeNull();
      expect(sourceSwitch.urls).toEqual(['https://prov-a.example/v1/chat/completions']);
    });

    it('keeps custom auto-review fallback running across route refresh reorder, while cancelling on real changes', async () => {
      const stable = buildInflightRouteHarness(async (resolveRoute) => {
        resolveRoute({
          outcome: 'routed',
          groupName: 'Inflight Route',
          modelName: 'Model B',
          sourceName: 'Prov B',
          why: 'quota',
          trace: [],
          route: { agentKind: 'codex', providerId: 'prov-b', model: 'model-b' },
        } as unknown as ModelGroupResolveResult);
        await flush();
        await flush();
      });
      const fallback = stable.oneShot.createCustomAutoReviewFallback();
      expect(fallback).toBeDefined();
      const okResult = await fallback!('review\n<review_input>\ncheck', {
        timeoutMs: 5000,
        validateResponse: () => true,
      });
      expect(okResult).toMatchObject({ ok: true, text: '稳定标题', providerId: 'prov-b' });
      expect(stable.urls).toEqual([
        'https://prov-a.example/v1/chat/completions',
        'https://prov-b.example/v1/chat/completions',
      ]);

      const edited = buildInflightRouteHarness(() => {
        h.models = [];
      });
      const cancelledFallback = edited.oneShot.createCustomAutoReviewFallback();
      expect(cancelledFallback).toBeDefined();
      const cancelledResult = await cancelledFallback!('review\n<review_input>\ncheck', {
        timeoutMs: 5000,
        validateResponse: () => true,
      });
      expect(cancelledResult.ok).toBe(false);
      expect(edited.urls).toEqual(['https://prov-a.example/v1/chat/completions']);
    });

    const promotedRouteResult = {
      outcome: 'routed',
      groupName: 'Inflight Route',
      modelName: 'Model B',
      sourceName: 'Prov B',
      why: 'quota',
      trace: [],
      route: { agentKind: 'codex', providerId: 'prov-b', model: 'model-b' },
    } as unknown as ModelGroupResolveResult;

    async function buildPromotedRouteHarness(
      onFirstFetch: () => Promise<void> | void,
    ) {
      const harness = buildInflightRouteHarness(onFirstFetch, 'prov-b');
      harness.chainResolver.getEffectiveAuxiliaryModelChain();
      harness.resolveRoute(promotedRouteResult);
      await flush();
      await flush();
      h.models = [`route:${harness.route.id}`, pin('prov-a', 'model-a')];
      return harness;
    }

    it('keeps the snapshot stable across route refresh while distinguishing swapped pinned-member slots', async () => {
      const harness = buildInflightRouteHarness(() => {}, 'prov-b');
      h.models = [`route:${harness.route.id}`, pin('prov-a', 'model-a')];
      const beforeRefresh = harness.chainResolver.getEffectiveAuxiliaryModelChainSnapshot();
      harness.chainResolver.getEffectiveAuxiliaryModelChain();
      harness.resolveRoute(promotedRouteResult);
      await flush();
      await flush();
      expect(harness.chainResolver.getEffectiveAuxiliaryModelChain().refs).toEqual([
        pin('prov-b', 'model-b'),
        pin('prov-a', 'model-a'),
      ]);
      expect(harness.chainResolver.getEffectiveAuxiliaryModelChainSnapshot()).toBe(beforeRefresh);

      h.models = [pin('prov-a', 'model-a'), `route:${harness.route.id}`];
      expect(harness.chainResolver.getEffectiveAuxiliaryModelChainSnapshot()).not.toBe(beforeRefresh);
    });

    it('cancels an in-flight default utility request when swapping a route slot with one of its pinned members', async () => {
      let routeId = '';
      const harness = await buildPromotedRouteHarness(() => {
        h.models = [pin('prov-a', 'model-a'), `route:${routeId}`];
      });
      routeId = harness.route.id;
      const beforeSwap = harness.chainResolver.getEffectiveAuxiliaryModelChainSnapshot();
      const result = await harness.oneShot.requestUtilityText(harness.maker, '起个标题', { sessionId: 'sess-148-default-slot-swap' });
      expect(result.ok).toBe(false);
      expect(harness.urls).toEqual(['https://prov-b.example/v1/chat/completions']);
      expect(harness.chainResolver.getEffectiveAuxiliaryModelChainSnapshot()).not.toBe(beforeSwap);
    });

    it('cancels an in-flight custom auto-review fallback when swapping a route slot with one of its pinned members', async () => {
      let routeId = '';
      const harness = await buildPromotedRouteHarness(() => {
        h.models = [pin('prov-a', 'model-a'), `route:${routeId}`];
      });
      routeId = harness.route.id;
      const beforeSwap = harness.chainResolver.getEffectiveAuxiliaryModelChainSnapshot();
      const fallback = harness.oneShot.createCustomAutoReviewFallback();
      expect(fallback).toBeDefined();
      const result = await fallback!('review\n<review_input>\ncheck', {
        timeoutMs: 5000,
        validateResponse: () => true,
      });
      expect(result.ok).toBe(false);
      expect(harness.urls).toEqual(['https://prov-b.example/v1/chat/completions']);
      expect(harness.chainResolver.getEffectiveAuxiliaryModelChainSnapshot()).not.toBe(beforeSwap);
    });
  });
});
