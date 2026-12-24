import { describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import type { BotModelRoute } from '../../../shared/botModelChain';
import type { ModelGroupsConfig } from '../../../shared/modelGroups.js';
import { createBotModelChainStore } from '../../maker-host/bot-model-chain-settingsCore.js';
import { modelGroupCandidateRoute } from '../../model-groups/botRoutes.js';
import * as botRoutes from '../../model-groups/botRoutes.js';
import { createModelGroupResolver } from '../../model-groups/resolver.js';
import { createBotModelRouteReconciler } from '../botModelRouteReconciler';

const SOURCE = 'src:auto:demo|gpt';
const CUSTOM = 'custom';
const FULL = ['low', 'medium', 'high', 'max'];
const LIMITED = ['low', 'medium', 'high'];

function setup(options: { efforts?: string[]; routeEffort?: string; defaultEffort?: string } = {}) {
  const view = (id: string, efforts: string[]) => ({
    id, name: id, source: 'user', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
    models: { codex: [{ id: 'gpt', name: 'Demo', mode: 'chat', efforts, defaultEffort: options.defaultEffort ?? 'medium' }] },
  }) as unknown as ProviderView;
  const candidates = ['a', 'b'].map((providerId) => ({ agentKind: 'codex' as const, providerId, model: 'gpt' }));
  const config: ModelGroupsConfig = { routes: [
    { id: SOURCE, name: 'Demo', strategy: 'expiring', candidates,
      ...(options.routeEffort ? { effort: options.routeEffort } : {}),
      parent: { id: 'auto:demo', name: 'Demo provider', model: 'gpt' } },
    { id: CUSTOM, name: 'Custom', strategy: 'order', effort: 'medium', candidates },
  ] };
  const resolver = createModelGroupResolver({
    config: () => config, views: async () => [view('a', options.efforts ?? FULL), view('b', FULL)], agents: () => ['codex'],
    harnessInstalled: async () => true, quotaWindows: async () => new Map(), scope: () => 'owner', now: () => 1_800_000_000_000,
  });
  const contexts: unknown[] = [];
  const pick = async (id: string, limits: { dryRun: boolean; context?: { effort?: string } }) => {
    contexts.push(limits.context);
    const result = await resolver.resolve({ selection: { type: 'route', id }, dryRun: limits.dryRun,
      ...(limits.context ? { context: limits.context } : {}) });
    return result.outcome === 'routed' ? result.route : null;
  };
  return { pick, contexts };
}

const saved = (modelGroup: string, effort = 'max'): BotModelRoute =>
  ({ harness: 'codex', model: 'gpt', providerId: 'a', effort, fastMode: false, modelGroup });

function store(pick: ReturnType<typeof setup>['pick']) {
  const chainStore = createBotModelChainStore({
    legacyUserDataDir: () => '/unused', readProviders: async () => [], availableAgents: () => new Set(),
    modelVisibilityOverride: () => undefined, log: { info: vi.fn(), warn: vi.fn() },
  });
  chainStore.setBotModelGroupPreview(async (groupId, options) => {
    const route = await pick(groupId, botRoutes.botModelGroupPreviewOptions(options));
    return route && modelGroupCandidateRoute(route, groupId, route.effort);
  });
  return chainStore;
}

async function firstTurn(route: BotModelRoute, currentEffort: string | null, pick: ReturnType<typeof setup>['pick']) {
  const apply = vi.fn<Parameters<typeof createBotModelRouteReconciler>[0]['apply']>(async () => undefined);
  const current = { agentKind: 'codex' as const, model: 'gpt', providerId: 'old', effort: currentEffort, fastMode: false };
  await createBotModelRouteReconciler({
    ownerEpoch: () => 'owner', apply,
    read: async () => ({ chain: [route], current, hasRuntimeOverride: false, modelGroupsSignature: 'rules' }),
    pickModelGroup: async (groupId, _saved, options) => {
      const picked = await pick(groupId, options);
      return picked && { commit: () => {}, route: { agentKind: 'codex', model: picked.model, providerId: picked.providerId,
        effort: picked.effort ?? null, fastMode: false } };
    },
  })('session');
  return apply.mock.calls[0]?.[1];
}

describe('saved companion effort on provider source routes', () => {
  it('starts a new conversation on the saved effort without changing the picked source', async () => {
    const source = setup();
    const route = await store(source.pick).readEffectiveBotPrimaryRoute({ modelChainOverride: [saved(SOURCE)] });
    expect(route).toMatchObject({ providerId: 'a', effort: 'max', modelGroup: SOURCE });
    expect(source.contexts).toEqual([{ effort: 'max' }]);
  });

  it('keeps the existing pick and effort when the picked source does not support the saved effort', async () => {
    const source = setup({ efforts: LIMITED });
    expect(await store(source.pick).readEffectiveBotPrimaryRoute({ modelChainOverride: [saved(SOURCE)] }))
      .toMatchObject({ providerId: 'a', effort: '' });
    expect(await firstTurn(saved(SOURCE), 'max', source.pick)).toMatchObject({ providerId: 'a', effort: null });
  });

  it('keeps the effort set on the provider route ahead of the saved one', async () => {
    const source = setup({ routeEffort: 'high' });
    expect(await store(source.pick).readEffectiveBotPrimaryRoute({ modelChainOverride: [saved(SOURCE)] }))
      .toMatchObject({ effort: 'high' });
  });

  it('leaves custom routes and callers that opt out unchanged', async () => {
    const source = setup();
    const chainStore = store(source.pick);
    expect(await chainStore.readEffectiveBotPrimaryRoute({ modelChainOverride: [saved(CUSTOM)] })).toMatchObject({ effort: 'medium' });
    expect(await chainStore.readEffectiveBotPrimaryRoute({ modelChainOverride: [saved(SOURCE)] }, undefined, { ignoreSavedEffort: true }))
      .toMatchObject({ effort: '' });
    expect(await firstTurn(saved(CUSTOM), 'max', source.pick)).toMatchObject({ effort: 'medium' });
    expect(source.contexts).toEqual([undefined, undefined, undefined]);
  });

  it('keeps the saved effort through the first reconciliation of a new conversation', async () => {
    const source = setup();
    expect(await firstTurn(saved(SOURCE), 'max', source.pick)).toMatchObject({ providerId: 'a', effort: 'max' });
    expect(source.contexts).toEqual([{ effort: 'max' }]);
  });

  it.each(['medium', 'low', null])('does not raise a conversation already on %s', async (effort) => {
    const source = setup();
    expect(await firstTurn(saved(SOURCE), effort, source.pick)).toMatchObject({ effort });
    expect(source.contexts).toEqual([effort ? { effort } : undefined]);
  });

  it('keeps the current session effort when the model default is higher than the saved route', async () => {
    const source = setup({ defaultEffort: 'high' });
    expect(await firstTurn(saved(SOURCE), 'medium', source.pick)).toMatchObject({ effort: 'medium' });
    expect(source.contexts).toEqual([{ effort: 'medium' }]);
  });
});
