import { providerShareGuestPeer } from '@cindy/device-link';
import { remoteProviderDisableKey, type ProviderView } from '@cindy/model-providers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  modelGroupCandidateKey,
  type ModelGroupCandidate,
  type ModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupStrategy,
} from '../../../shared/modelGroups.js';
import {
  describeModelGroupTurnSwitchCause,
  runModelGroupBeforeSend,
  type RunModelGroupBeforeSendPorts,
} from '../applyTurnRouting.js';
import { ScheduledModelSelectionBusyError } from '../../maker-ipc/modelSelectionBusyError.js';
import { createMainI18n } from '../../i18n.js';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import type { ModelGroupCandidateFacts } from '../pick.js';
import { modelGroupCustomProviderDeletionVersion, modelGroupSourceStatus, readModelGroupCustomProviderDeletions, recordModelGroupCustomProviderDeletion } from '../sourceStatus.js';
import { createModelGroupResolver } from '../resolver.js';
import {
  evaluateModelGroupBeforeSend,
  type ModelGroupTurnCurrentRoute,
  type ModelGroupTurnDecision,
  type ModelGroupTurnDecisionSwitch,
  type ModelGroupTurnRoutingDeps,
} from '../turnRouting.js';

const bindingState = vi.hoisted(() => ({
  binding: null as { selection: { type: 'route'; id: string }; pickedKey: string; at: number } | null,
}));

vi.mock('../sessionBindings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../sessionBindings.js')>();
  return {
    ...actual,
    bindModelGroupSession: vi.fn((_sid, selection, pickedKey) => {
      bindingState.binding = { selection, pickedKey, at: NOW };
      return true;
    }),
    readModelGroupBindingForDispatch: vi.fn(async () => bindingState.binding),
    readModelGroupSessionBinding: vi.fn(() => bindingState.binding),
    isModelGroupSessionDetachedForDispatch: vi.fn(async () => false),
  };
});

const NOW = 1_700_000_000_000;
const EXHAUSTED_WINDOW = { usedPercent: 100, resetAtMs: NOW + 3_600_000, windowMs: 7 * 24 * 3_600_000 };
const ROUTE_ID = 'src:openai-gpt';
const SELECTION = { type: 'route' as const, id: ROUTE_ID };

const LOCAL_A: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai-a', model: 'gpt' };
const LOCAL_B: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai-b', model: 'gpt' };
const SHARE: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai', model: 'gpt', agentDeviceId: 'share:peer' };
const OTHER_ENGINE: ModelGroupCandidate = { agentKind: 'cc', providerId: 'claude', model: 'gpt' };

const CURRENT: ModelGroupTurnCurrentRoute = { source: 'user', agentKind: 'codex', providerId: 'openai-a', model: 'gpt' };

function autoRoute(
  strategy: ModelGroupStrategy,
  candidates: ModelGroupCandidate[],
  extra: Partial<ModelGroupRoute> = {},
): ModelGroupRoute {
  return {
    id: ROUTE_ID,
    name: 'GPT',
    strategy,
    candidates,
    parent: { id: 'auto:openai', name: 'OpenAI Auto', model: 'gpt' },
    ...extra,
  };
}

function fact(candidate: ModelGroupCandidate, extra: Partial<ModelGroupCandidateFacts> = {}): ModelGroupCandidateFacts {
  return {
    available: true,
    modelName: 'GPT',
    sourceName: candidate.agentDeviceId ? `${candidate.providerId}@${candidate.agentDeviceId}` : candidate.providerId,
    windows: null,
    ...extra,
  };
}

function setup(
  route: ModelGroupRoute,
  options: {
    facts?: (candidate: ModelGroupCandidate) => Partial<ModelGroupCandidateFacts>;
    routes?: ModelGroupRoute[];
    sourceRoutes?: ModelGroupsConfig['sourceRoutes'];
  } = {},
) {
  const config: ModelGroupsConfig = { routes: [route, ...(options.routes ?? [])], sourceRoutes: options.sourceRoutes };
  const recordDecision = vi.fn();
  const onCommitPick = vi.fn();
  const resolver = createModelGroupResolver({
    config: () => config,
    recordDecision,
    onCommitPick,
    views: async () => [],
    agents: () => ['codex', 'claude-code'],
    harnessInstalled: async () => true,
    quotaWindows: async () => new Map(),
    scope: () => 'owner',
    now: () => NOW,
  });
  const deps = (pickedKey: string): ModelGroupTurnRoutingDeps => ({
    readBinding: () => ({ selection: { type: 'route', id: route.id }, pickedKey, at: NOW - 1_000 }),
    config: () => config,
    candidateFacts: async (target) => target.candidates.map((candidate) => fact(candidate, options.facts?.(candidate))),
    pickWithRouteState: (input) => resolver.pickWithRouteState(input),
    now: () => NOW,
  });
  return { resolver, recordDecision, onCommitPick, deps };
}

function asSwitch(decision: ModelGroupTurnDecision): ModelGroupTurnDecisionSwitch {
  if (decision.action !== 'switch') throw new Error(`expected a switch, got ${JSON.stringify(decision)}`);
  return decision;
}

const targetKey = (decision: ModelGroupTurnDecisionSwitch) => modelGroupCandidateKey({
  ...decision.target,
  agentDeviceId: decision.target.agentDeviceId ?? undefined,
});

const hardStatus: NonNullable<ModelGroupTurnRoutingDeps['sourceStatus']> = source =>
  source.providerId === LOCAL_A.providerId && !source.agentDeviceId
    ? { kind: 'disabled', reason: 'suspended', sourceName: 'Previously selected' }
    : { kind: 'unknown' };

describe('explicitly disabled bound sources', () => {

  it.each((['order', 'expiring', 'weighted', 'rotate'] as const).flatMap(strategy =>
    [true, false].map(autoSwitch => ({ strategy, autoSwitch }))))(
    'switches a confirmed stop for $strategy with auto-switch=$autoSwitch', async ({ strategy, autoSwitch }) => {
      const route = autoRoute(strategy, [{ ...LOCAL_A, accountId: 'other-account' }, LOCAL_B], { autoSwitch: autoSwitch ? undefined : false });
      const routing = setup(route).deps(modelGroupCandidateKey(LOCAL_A));
      routing.sourceStatus = hardStatus;
      await expect(evaluateModelGroupBeforeSend(routing, 's1', CURRENT)).resolves.toMatchObject({
        action: 'switch', cause: 'source-disabled', fromSource: 'Previously selected', target: { providerId: LOCAL_B.providerId },
      });
    },
  );

  it('keeps manual selections, unknown sources, and scoped read-only or SSH tasks', async () => {
    const routing = setup(autoRoute('weighted', [LOCAL_B], { autoSwitch: false })).deps(modelGroupCandidateKey(LOCAL_A));
    await expect(evaluateModelGroupBeforeSend(routing, 's1', CURRENT)).resolves.toMatchObject({ action: 'keep' });
    routing.sourceStatus = hardStatus;
    for (const current of [{ ...CURRENT, readOnlyLocal: true }, { ...CURRENT, remoteHostId: 'demo-ssh' }]) {
      await expect(evaluateModelGroupBeforeSend(routing, 's1', current)).resolves.toMatchObject({ action: 'keep' });
    }
    routing.readBinding = () => null;
    await expect(evaluateModelGroupBeforeSend(routing, 's1', CURRENT)).resolves.toEqual({ action: 'keep', reason: 'unbound' });
  });

  it('skips an undersized remote source and preserves the no-alternative outcome', async () => {
    const remote = { ...LOCAL_B, agentDeviceId: 'demo-remote' };
    const route = autoRoute('weighted', [remote, LOCAL_B], { autoSwitch: false });
    const routing = setup(route, { facts: candidate => ({
      contextWindow: candidate.agentDeviceId ? 2_000 : 100_000,
    }) }).deps(modelGroupCandidateKey(LOCAL_A));
    routing.sourceStatus = hardStatus;
    const current = { ...CURRENT, contextTokens: 4_000 };
    await expect(evaluateModelGroupBeforeSend(routing, 's1', current)).resolves.toMatchObject({
      action: 'switch', target: { providerId: LOCAL_B.providerId, agentDeviceId: null },
    });
    await expect(evaluateModelGroupBeforeSend(routing, 's1', current, {
      excludedCandidateKeys: new Set([modelGroupCandidateKey(LOCAL_B)]),
    })).resolves.toEqual({ action: 'keep', reason: 'no-alternative' });
  });

  it('requires an explicit plugin stop for that engine or model', () => {
    const source = { ...LOCAL_A, agentKind: 'acp' as const, providerId: 'acp-plugin:demo:engine' };
    const engine = {
      providerId: source.providerId, name: 'Demo engine', models: [],
      availability: { state: 'unavailable' },
      disabledModels: [{ id: 'blocked', displayName: 'Blocked' }],
    } as unknown as PluginEngineView;
    expect(modelGroupSourceStatus(source, [], [engine], {})).toEqual({ kind: 'unknown' });
    expect(modelGroupSourceStatus({ ...source, model: 'blocked' }, [], [engine], {}))
      .toEqual({ kind: 'disabled', reason: 'model-disabled', sourceName: 'Demo engine', modelName: 'Blocked' });
    expect(modelGroupSourceStatus(source, [], [{ ...engine, suspended: true }], {}))
      .toEqual({ kind: 'disabled', reason: 'suspended', sourceName: 'Demo engine' });
  });

  it('matches rewritten model IDs and recognises a disabled ACP default', () => {
    const view = {
      id: LOCAL_A.providerId, name: 'Demo', agents: ['codex'], source: 'user',
      models: { codex: [{ id: 'gpt', name: 'Demo GPT', disabled: true }] },
      routing: { codex: { modelIdRewrite: { stripPrefix: 'demo/' } } },
    } as unknown as ProviderView;
    expect(modelGroupSourceStatus({ ...LOCAL_A, model: 'demo/gpt' }, [view], [], {}))
      .toMatchObject({ kind: 'disabled', reason: 'model-disabled', modelName: 'Demo GPT' });
    const engine = { providerId: 'acp-plugin:demo:engine', name: 'Demo engine', models: [], defaultModelAllowed: false };
    expect(modelGroupSourceStatus({ agentKind: 'acp', providerId: engine.providerId, model: 'default' }, [], [engine], {}))
      .toMatchObject({ kind: 'disabled', reason: 'model-disabled' });
  });

  it('invalidates an in-memory deletion when the authoritative provider view reappears', () => {
    const scope = 'recreated-owner';
    const view = {
      id: LOCAL_A.providerId, name: 'Recreated', agents: ['codex'], source: 'user',
      models: { codex: [{ id: LOCAL_A.model }] },
    } as unknown as ProviderView;
    const staleVersion = modelGroupCustomProviderDeletionVersion(scope);
    recordModelGroupCustomProviderDeletion(scope, view.id, 'Deleted', ['codex']);
    expect(readModelGroupCustomProviderDeletions(scope, { views: [view], deletionVersion: staleVersion }).has(view.id)).toBe(true);
    expect(modelGroupSourceStatus(LOCAL_A, [], [], {}, readModelGroupCustomProviderDeletions(scope)))
      .toMatchObject({ kind: 'disabled', reason: 'removed' });
    expect(modelGroupSourceStatus(LOCAL_A, [view], [], {}, readModelGroupCustomProviderDeletions(scope, {
      views: [view], deletionVersion: modelGroupCustomProviderDeletionVersion(scope),
    })))
      .toEqual({ kind: 'normal' });
    expect(readModelGroupCustomProviderDeletions(scope).size).toBe(0);
  });

  it('uses scheduled candidate facts when recovering a disabled baseline', async () => {
    const held = { ...LOCAL_B, providerId: 'held-provider' };
    const shared = { agentKind: 'acp' as const, providerId: 'acp-plugin:demo:engine', model: 'demo',
      agentDeviceId: providerShareGuestPeer('share-1', 'member-1', 'peer-1') };
    const route = autoRoute('order', [held, shared, LOCAL_B], { autoSwitch: false });
    const eligibleView = (providerId: string) => ({
      id: providerId, name: providerId, source: 'user', type: 'openai', connected: true, agents: ['codex'],
      routing: { codex: { authStrategy: 'api-key-header' } },
      models: { codex: [{ id: 'gpt', name: 'GPT', mode: 'chat' }] },
    }) as unknown as ProviderView;
    const routing = setup(route).deps(modelGroupCandidateKey(LOCAL_A));
    routing.sourceStatus = hardStatus;
    const engine = {
      key: 'demo:engine', providerId: shared.providerId, ghostId: 'demo', harnessId: 'engine', name: 'Demo',
      availability: { state: 'available' }, models: [{ id: shared.model, displayName: 'Demo' }],
      permissionModes: [], defaultPermissionMode: 'default', remoteUse: { supported: true, enabled: true },
    } satisfies PluginEngineView;
    const resolver = createModelGroupResolver({
      config: () => ({ routes: [route] }), views: async () => [eligibleView(held.providerId), eligibleView(LOCAL_B.providerId)],
      agents: () => ['codex'], harnessInstalled: async () => true, quotaWindows: async () => new Map(),
      locations: async () => ({ status: 'complete', locations: [{ agentDeviceId: shared.agentDeviceId }] }),
      remotePluginEngines: async () => [engine], billingUnavailable: id => id === held.providerId, scope: () => 'test', now: () => NOW,
    });
    const seen = vi.fn(routing.candidateFacts);
    routing.candidateFacts = async (candidateRoute, context, opts) => {
      await seen(candidateRoute, context, opts);
      const facts = await resolver.candidateFacts(candidateRoute, context, opts);
      expect(facts.slice(0, 2).map(item => item.available)).toEqual([false, false]);
      return facts;
    };
    await expect(evaluateModelGroupBeforeSend(routing, 's1', CURRENT, {
      scheduled: true, hardDisabledOnly: true,
    })).resolves.toMatchObject({ action: 'switch', target: { providerId: LOCAL_B.providerId } });
    expect(seen).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ scheduled: true }), expect.anything());
  });

  it('uses a fitting external source when no enabled merged peer fits the context', async () => {
    const via = { key: 'merged-row', strategy: 'order' as const, name: 'Combined' };
    const current = { ...LOCAL_A, off: true, via };
    const peer = { ...LOCAL_B, via };
    const external = { ...LOCAL_B, providerId: 'large-window' };
    const route = autoRoute('weighted', [current, peer, external], { autoSwitch: false });
    const routing = setup(route, {
      facts: candidate => ({ contextWindow: candidate.providerId === external.providerId ? 16_000 : 2_000 }),
    }).deps(modelGroupCandidateKey(LOCAL_A));
    routing.sourceStatus = hardStatus;
    await expect(evaluateModelGroupBeforeSend(routing, 's1', { ...CURRENT, contextTokens: 4_000 }))
      .resolves.toMatchObject({ action: 'switch', target: { providerId: external.providerId } });
  });

  it('requires a positive scoped flag rather than a missing provider or a disconnection', () => {
    const view = {
      id: LOCAL_A.providerId, name: 'Original label', agents: ['codex'], connected: false,
      hidden: true, models: { codex: [{ id: 'other', disabled: true }] },
    } as unknown as ProviderView;
    expect(modelGroupSourceStatus(LOCAL_A, [], [], {})).toEqual({ kind: 'unknown' });
    expect(modelGroupSourceStatus(LOCAL_A, [view], [], {})).toEqual({ kind: 'unknown' });
    expect(modelGroupSourceStatus({ ...LOCAL_A, model: 'other' }, [view], [], {}))
      .toEqual({ kind: 'disabled', reason: 'model-disabled', sourceName: 'Original label', modelName: 'other' });
    expect(modelGroupSourceStatus(LOCAL_A, [{ ...view, removed: true }], [], {}))
      .toEqual({ kind: 'disabled', reason: 'removed', sourceName: 'Original label' });
    const access = { disabledProviders: { [remoteProviderDisableKey('demo-remote', LOCAL_A.providerId)]: true } };
    expect(modelGroupSourceStatus({ ...LOCAL_A, agentDeviceId: 'demo-remote' }, [], [], access))
      .toMatchObject({ kind: 'disabled', reason: 'suspended' });
    expect(modelGroupSourceStatus(LOCAL_A, [], [], access)).toEqual({ kind: 'unknown' });
    expect(modelGroupSourceStatus({ ...LOCAL_A, agentDeviceId: 'share:peer' }, [{ ...view, suspended: true }], [], access))
      .toEqual({ kind: 'unknown' });
  });
});

describe('a disabled source remains available to its existing local tasks until alignment', () => {
  it.each(['weighted', 'rotate'] as const)('keeps the healthy source for %s, including with automatic switching on', async strategy => {
    const { deps } = setup(autoRoute(strategy, [{ ...LOCAL_A, off: true }, LOCAL_B]));
    const result = await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', CURRENT);
    expect(result).toEqual({ action: 'keep', reason: 'current-optimal' });
  });

  it.each(['another-mac', 'share:peer'])('keeps a closed source at %s while usable and falls back when its quota is exhausted', async agentDeviceId => {
    const remote = { ...LOCAL_A, agentDeviceId };
    const current = { ...CURRENT, agentDeviceId };
    const route = autoRoute('weighted', [{ ...remote, off: true }, LOCAL_B]);
    const healthy = setup(route).deps(modelGroupCandidateKey(remote));
    const candidateFacts = vi.spyOn(healthy, 'candidateFacts');
    await expect(evaluateModelGroupBeforeSend(healthy, 's1', current)).resolves.toEqual({ action: 'keep', reason: 'current-optimal' });
    expect(candidateFacts).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
      continuingSourceKey: modelGroupCandidateKey(remote),
    }));
    const exhausted = setup(route, { facts: candidate => candidate.agentDeviceId ? { windows: [EXHAUSTED_WINDOW] } : {} });
    expect(asSwitch(await evaluateModelGroupBeforeSend(exhausted.deps(modelGroupCandidateKey(remote)), 's1', current)))
      .toMatchObject({ cause: 'source-disabled', crossLocation: true, target: { providerId: LOCAL_B.providerId, agentDeviceId: null } });
  });

  it.each([
    { name: 'quota exhausted', facts: { contextWindow: 128_000, windows: [EXHAUSTED_WINDOW] } },
    { name: 'context too small', facts: { contextWindow: 1_000 } },
    { name: 'older peer has no context window', facts: {} },
    { name: 'different engine', facts: { contextWindow: 128_000 }, agentKind: 'cc' as const },
  ])('rechecks a pending shared destination before dispatch: $name', async ({ facts, agentKind }) => {
    const shared = { ...SHARE, agentKind: agentKind ?? SHARE.agentKind };
    const route = autoRoute('weighted', [LOCAL_A, shared]);
    const deps = setup(route, { facts: candidate => candidate.agentDeviceId ? facts : { contextWindow: 128_000 } })
      .deps(modelGroupCandidateKey(LOCAL_A));
    deps.readBinding = () => ({
      selection: SELECTION, pickedKey: modelGroupCandidateKey(LOCAL_A), at: NOW - 1,
      alignment: { id: 'a'.repeat(64), routeId: route.id, targetKey: modelGroupCandidateKey(shared), expiresAt: NOW + 1_000 },
    });
    deps.clearAlignment = vi.fn();
    await expect(evaluateModelGroupBeforeSend(deps, 's1', { ...CURRENT, contextTokens: 2_000, contextWindow: 128_000 }))
      .resolves.toMatchObject({ action: 'keep' });
    expect(deps.clearAlignment).toHaveBeenCalledOnce();
  });

  it.each([
    { rowOff: false, peerAvailable: true, expected: LOCAL_B.providerId },
    { rowOff: false, peerAvailable: false, expected: 'openai-c' },
    { rowOff: true, peerAvailable: true, expected: null },
  ])('uses the merged row only if it still has a usable member: %j', async ({ rowOff, peerAvailable, expected }) => {
    const parent = { id: 'combined', name: 'Combined', model: LOCAL_A.model };
    const merged = { ...LOCAL_A, merged: { id: parent.id, model: parent.model }, off: rowOff };
    const external = { ...LOCAL_B, providerId: 'openai-c' };
    const route: ModelGroupRoute = { id: ROUTE_ID, name: 'Weighted', strategy: 'weighted', candidates: [external, merged] };
    const { deps } = setup(route, {
      routes: [{ id: 'combined-gpt', name: 'Combined GPT', parent, strategy: 'order', candidates: [{ ...LOCAL_A, off: true }, LOCAL_B] }],
      sourceRoutes: [{ ...parent, strategy: 'order', sources: [{ providerId: LOCAL_A.providerId, off: true }, { providerId: LOCAL_B.providerId }] }],
      facts: candidate => ({ available: candidate.providerId !== LOCAL_B.providerId || peerAvailable }),
    });
    const decision = await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', CURRENT);
    if (expected) {
      expect(decision).toMatchObject({ action: 'switch', cause: 'source-disabled', target: { providerId: expected } });
    } else {
      expect(decision).toEqual({ action: 'keep', reason: 'current-optimal' });
    }
  });

  it.each(['disconnected', 'quota'] as const)('still switches an existing task when the source is %s', async reason => {
    const { deps } = setup(autoRoute('weighted', [{ ...LOCAL_A, off: true }, LOCAL_B]), {
      facts: candidate => candidate.providerId === LOCAL_A.providerId
        ? reason === 'quota' ? { windows: [EXHAUSTED_WINDOW] } : { available: false }
        : {},
    });
    expect(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', CURRENT))
      .toMatchObject({ action: 'switch', cause: 'source-disabled', target: { providerId: LOCAL_B.providerId } });
  });

  it.each([false, true])('respects the reserve on a disabled source with credits=%s', async credits => {
    const route = autoRoute('weighted', [{ ...LOCAL_A, off: true, ...(credits ? { allowCredits: true as const } : {}) }, LOCAL_B], {
      reservePercent: 10,
    });
    const { deps } = setup(route, {
      facts: candidate => candidate.providerId === LOCAL_A.providerId
        ? { windows: [{ ...EXHAUSTED_WINDOW, usedPercent: 95 }], ...(credits ? { credits: true as const } : {}) }
        : {},
    });
    expect(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', CURRENT))
      .toMatchObject({ action: 'switch', cause: 'source-disabled', currentBelowReserve: true, target: { providerId: LOCAL_B.providerId } });
  });

  it('applies a confirmed alignment even while the disabled source is healthy', async () => {
    const { deps } = setup(autoRoute('weighted', [{ ...LOCAL_A, off: true }, LOCAL_B]));
    const ports = deps(modelGroupCandidateKey(LOCAL_A));
    const selection = { ...SELECTION };
    const id = 'a'.repeat(64);
    const alignment = { id, routeId: ROUTE_ID, targetKey: modelGroupCandidateKey(LOCAL_B) };
    const result = await evaluateModelGroupBeforeSend({
      ...ports,
      readBinding: () => ({ selection, pickedKey: modelGroupCandidateKey(LOCAL_A), at: NOW, alignment }),
    }, 's1', { ...CURRENT, contextTokens: 100 });
    expect(result).toMatchObject({ action: 'switch', cause: 'alignment', alignment, target: { providerId: LOCAL_B.providerId } });
  });
});

describe('auto merged route: a source turned off moves its open tasks on the next message', () => {
  it.each([true, false])('preserves speed preference on disabled source replacement (stateful=%s)', async stateful => {
    const fast = { ...LOCAL_B, providerId: 'openai-fast' };
    const { deps } = setup(autoRoute('expiring', [{ ...LOCAL_A, off: true }, LOCAL_B, fast]), {
      facts: candidate => candidate.providerId === fast.providerId ? { fastMode: 'ultrafast' } : {},
    });
    const ports = deps(modelGroupCandidateKey(LOCAL_A));
    if (!stateful) delete ports.pickWithRouteState;
    const decision = asSwitch(await evaluateModelGroupBeforeSend(ports, 's1', { ...CURRENT, fastMode: 'ultrafast' }));
    expect(decision.target).toMatchObject({ providerId: fast.providerId, fastMode: 'ultrafast' });
  });

  it.each([true, false])('checks retained history before ranking automatic tiers (disabled=%s)', async disabled => {
    const backup = { ...LOCAL_B, providerId: 'backup', tier: 'secondary' as const };
    const fallback = { ...LOCAL_B, providerId: 'fallback', tier: 'fallback' as const };
    const { deps } = setup(autoRoute('expiring', [{ ...LOCAL_A, off: disabled }, fallback, backup, LOCAL_B]), {
      facts: candidate => ({
        available: candidate.providerId !== LOCAL_A.providerId,
        contextWindow: candidate.providerId === LOCAL_B.providerId ? 24_000 : 128_000,
      }),
    });
    const routing = deps(modelGroupCandidateKey(LOCAL_A));
    const retained = { ...CURRENT, sdkSessionId: 'history', lastTurnEndedAt: NOW - 1_000, contextTokens: 0 };
    expect(asSwitch(await evaluateModelGroupBeforeSend(routing, 'existing', retained)).target.providerId).toBe(backup.providerId);
    expect(asSwitch(await evaluateModelGroupBeforeSend(routing, 'new', CURRENT)).target.providerId).toBe(LOCAL_B.providerId);
  });

  it.each(([0, null, undefined] as const).flatMap(contextTokens => (['order', 'rotate'] as const)
    .map(strategy => ({ strategy, contextTokens }))))(
    'does not send retained history to a smaller source with $strategy and usage $contextTokens', async ({ strategy, contextTokens }) => {
      const { deps, recordDecision } = setup(autoRoute(strategy, [{ ...LOCAL_A, off: true }, LOCAL_B]), {
        facts: candidate => {
          const isCurrent = candidate.providerId === LOCAL_A.providerId;
          return { contextWindow: isCurrent ? 128_000 : 24_000, available: !isCurrent || strategy === 'order' };
        },
      });
      const routing = deps(modelGroupCandidateKey(LOCAL_A));
      await expect(evaluateModelGroupBeforeSend(routing, 's1', {
        ...CURRENT, sdkSessionId: 'native-history', lastTurnEndedAt: NOW - 1_000, contextTokens,
      })).resolves.toEqual({ action: 'keep', reason: 'no-alternative' });
      expect(recordDecision).not.toHaveBeenCalled();
      expect(asSwitch(await evaluateModelGroupBeforeSend(routing, 'new', {
        ...CURRENT, contextTokens,
      })).target.providerId).toBe(LOCAL_B.providerId);
      expect(asSwitch(await evaluateModelGroupBeforeSend(routing, 'known', {
        ...CURRENT, sdkSessionId: 'native-history', lastTurnEndedAt: NOW - 1_000, contextTokens: 75_000,
      }))).toMatchObject({ target: { providerId: LOCAL_B.providerId }, requiresHandoffForWindow: true });
  });

  it('can fail over to a verified non-smaller window with missing usage', async () => {
    const wide = { ...LOCAL_B, providerId: 'wide' };
    const { deps } = setup(autoRoute('order', [LOCAL_A, LOCAL_B, wide]), {
      facts: candidate => ({
        available: candidate.providerId !== LOCAL_A.providerId,
        contextWindow: candidate.providerId === LOCAL_B.providerId ? 24_000 : 128_000,
      }),
    });
    const decision = await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', {
      ...CURRENT, sdkSessionId: 'native-history', lastTurnEndedAt: NOW - 1_000, contextTokens: 0,
    });
    expect(decision).toMatchObject({
      action: 'switch', cause: 'preflight-unavailable', target: { providerId: wide.providerId },
    });
  });

  it.each([
    [0, { action: 'keep', reason: 'no-alternative' }],
    [128_000, { action: 'switch', cause: 'source-disabled', target: { providerId: LOCAL_B.providerId } }],
  ])('checks a zero-usage task using its effective window of %s', async (contextWindow, expected) => {
    const { deps } = setup(autoRoute('order', [{ ...LOCAL_A, off: true }, LOCAL_B]), {
      facts: candidate => ({ contextWindow: candidate.providerId === LOCAL_A.providerId ? 1_000_000 : 128_000 }),
    });
    const decision = await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', {
      ...CURRENT, sdkSessionId: 'native-history', lastTurnEndedAt: NOW - 1_000, contextTokens: 0, contextWindow,
    });
    expect(decision).toMatchObject(expected);
  });

  it('switches away even when automatic switching is off', async () => {
    const { deps } = setup(autoRoute('order', [{ ...LOCAL_A, off: true }, LOCAL_B], { autoSwitch: false }));
    const decision = asSwitch(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', CURRENT));
    expect(decision).toMatchObject({
      cause: 'source-disabled',
      selection: SELECTION,
      fromLabel: 'GPT · openai-a',
      toLabel: 'GPT · openai-b',
      target: { agentKind: 'codex', providerId: 'openai-b', agentDeviceId: null },
    });
    expect(decision.decisionId).toEqual(expect.any(String));
  });

  it('names the turned-off source by its display name, without the model', async () => {
    const { deps } = setup(autoRoute('order', [{ ...LOCAL_A, off: true }, LOCAL_B], { autoSwitch: false }), {
      facts: (candidate) => (candidate.providerId === 'openai-a' ? { sourceName: 'OpenAI-Codex' } : {}),
    });
    const decision = asSwitch(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', CURRENT));
    expect(decision.fromSource).toBe('OpenAI-Codex');
  });

  it('names the source group instead of a raw provider id when the source has no display name', async () => {
    const { deps } = setup(autoRoute('order', [{ ...LOCAL_A, off: true }, LOCAL_B], { autoSwitch: false }));
    const decision = asSwitch(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', CURRENT));
    expect(decision.fromSource).toBe('OpenAI Auto');
  });

  it('follows the route strategy strictly instead of preferring this computer', async () => {
    const { deps } = setup(autoRoute('weighted', [{ ...LOCAL_A, off: true }, LOCAL_B, { ...SHARE, weight: 3 }]));
    const decision = asSwitch(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', CURRENT, { forceCurrentUnavailable: true }));
    expect(decision.cause).toBe('source-disabled');
    expect(decision.target).toMatchObject({ providerId: 'openai', agentDeviceId: 'share:peer' });
    expect(decision.crossLocation).toBe(true);
  });

  it('spreads several moved tasks by ratio and advances the shared weighted state', async () => {
    const { deps, resolver } = setup(autoRoute('weighted', [{ ...LOCAL_A, off: true }, LOCAL_B, { ...SHARE, weight: 3 }], { autoSwitch: false }));
    const landed: string[] = [];
    for (let index = 0; index < 8; index++) {
      const decision = asSwitch(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), `s${index}`, CURRENT, { forceCurrentUnavailable: true }));
      landed.push(decision.target.providerId);
      resolver.commit(decision.decisionId!);
    }
    expect(landed.filter((id) => id === 'openai')).toHaveLength(6);
    expect(landed.filter((id) => id === 'openai-b')).toHaveLength(2);
  });

  it('continues the shared rotation order and only advances it once the switch is committed', async () => {
    const { deps, resolver } = setup(autoRoute('rotate', [{ ...LOCAL_A, off: true }, LOCAL_B, SHARE], { autoSwitch: false }));
    const first = asSwitch(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', CURRENT, { forceCurrentUnavailable: true }));
    const uncommitted = asSwitch(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's2', CURRENT, { forceCurrentUnavailable: true }));
    expect(targetKey(uncommitted)).toBe(targetKey(first));
    resolver.commit(first.decisionId!);
    const second = asSwitch(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's2', CURRENT, { forceCurrentUnavailable: true }));
    expect(targetKey(second)).not.toBe(targetKey(first));
    expect(new Set([first.target.providerId, second.target.providerId])).toEqual(new Set(['openai-b', 'openai']));
  });

  it('records the choice as a recent decision but not as an auto usage habit', async () => {
    const { deps, resolver, recordDecision, onCommitPick } = setup(autoRoute('expiring', [{ ...LOCAL_A, off: true }, LOCAL_B]));
    const decision = asSwitch(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', CURRENT));
    expect(resolver.commit(decision.decisionId!)).toBe(true);
    expect(recordDecision).toHaveBeenCalledWith(SELECTION, expect.objectContaining({
      outcome: 'routed',
      route: expect.objectContaining({ providerId: 'openai-b' }),
    }));
    expect(onCommitPick).not.toHaveBeenCalled();
  });

  it('can pick a source on another engine, handing off across engines like a manual reselect', async () => {
    const { deps } = setup(autoRoute('order', [{ ...LOCAL_A, off: true }, OTHER_ENGINE, LOCAL_B], { autoSwitch: false }));
    const decision = asSwitch(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', CURRENT));
    expect(decision).toMatchObject({
      cause: 'source-disabled',
      target: { agentKind: 'cc', providerId: 'claude' },
      crossEngine: true,
    });
  });

  it('can pick a same-engine source with a smaller window, handing off with compression', async () => {
    const small: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai-small', model: 'gpt' };
    const { deps } = setup(autoRoute('order', [{ ...LOCAL_A, off: true }, small, LOCAL_B], { autoSwitch: false }), {
      facts: (candidate) => ({ contextWindow: candidate.providerId === 'openai-small' ? 100_000 : 400_000 }),
    });
    const decision = asSwitch(await evaluateModelGroupBeforeSend(
      deps(modelGroupCandidateKey(LOCAL_A)),
      's1',
      { ...CURRENT, contextTokens: 120_000 },
    ));
    expect(decision).toMatchObject({
      cause: 'source-disabled',
      target: { providerId: 'openai-small' },
      crossEngine: false,
      requiresHandoffForWindow: true,
    });
  });

  it('checks context capacity before automatic tiers when a source is disabled', async () => {
    const { deps } = setup(autoRoute('expiring', [{ ...LOCAL_A, off: true }, LOCAL_B, { ...OTHER_ENGINE, tier: 'secondary' }]), {
      facts: (candidate) => ({ contextWindow: candidate.providerId === LOCAL_B.providerId ? 64_000 : 200_000 }),
    });
    const decision = asSwitch(await evaluateModelGroupBeforeSend(
      deps(modelGroupCandidateKey(LOCAL_A)), 's1', { ...CURRENT, contextTokens: 100_000 },
    ));
    expect(decision.target.providerId).toBe(OTHER_ENGINE.providerId);
  });

  it('still prefers an image-capable source for a message with images', async () => {
    const { deps } = setup(autoRoute('order', [{ ...LOCAL_A, off: true }, LOCAL_B, SHARE], { autoSwitch: false }), {
      facts: (candidate) => ({ acceptsImage: candidate.providerId !== 'openai-b' }),
    });
    const decision = asSwitch(await evaluateModelGroupBeforeSend(
      deps(modelGroupCandidateKey(LOCAL_A)),
      's1',
      CURRENT,
      { hasImages: true },
    ));
    expect(decision.target).toMatchObject({ providerId: 'openai', agentDeviceId: 'share:peer' });
  });

  it.each([
    { hasImages: true, excludeVision: false, expected: 'openai-vision' },
    { hasImages: false, excludeVision: false, expected: 'openai-b' },
    { hasImages: true, excludeVision: true, expected: 'openai-b' },
  ])('selects $expected from credits alternatives with images=$hasImages and vision excluded=$excludeVision', async ({
    hasImages, excludeVision, expected,
  }) => {
    const vision: ModelGroupCandidate = { ...LOCAL_B, providerId: 'openai-vision' };
    const route = autoRoute('order', [{ ...LOCAL_A, off: true }, { ...LOCAL_B, allowCredits: true }, { ...vision, allowCredits: true }], { autoSwitch: false });
    const { deps, resolver, recordDecision } = setup(route, {
      facts: (candidate) => ({
        acceptsImage: candidate.providerId === vision.providerId,
        windows: [EXHAUSTED_WINDOW],
        credits: true,
      }),
    });
    const decision = asSwitch(await evaluateModelGroupBeforeSend(
      deps(modelGroupCandidateKey(LOCAL_A)),
      's1',
      CURRENT,
      { hasImages, ...(excludeVision ? { excludedCandidateKeys: new Set([modelGroupCandidateKey(vision)]) } : {}) },
    ));
    expect(decision).toMatchObject({ cause: 'source-disabled', target: { providerId: expected } });
    expect(resolver.commit(decision.decisionId!)).toBe(true);
    expect(recordDecision).toHaveBeenCalledWith(SELECTION, expect.objectContaining({ why: 'creditsFallback' }));
  });

  it.each([true, false])('keeps credits without opt-in out of automatic switches when the current source is disabled=%s', async (disabled) => {
    const route = autoRoute('order', [{ ...LOCAL_A, off: disabled }, LOCAL_B]);
    const { deps } = setup(route, {
      facts: (candidate) => ({
        windows: [EXHAUSTED_WINDOW],
        ...(candidate.providerId === LOCAL_B.providerId ? { credits: true } : {}),
      }),
    });
    expect(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', CURRENT))
      .toEqual({ action: 'keep', reason: 'no-alternative' });
  });

  it('moves an image message to a source without image support when the image-capable alternative has no quota left', async () => {
    const vision: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai-vision', model: 'gpt' };
    const { deps } = setup(autoRoute('order', [{ ...LOCAL_A, off: true }, vision, LOCAL_B], { autoSwitch: false }), {
      facts: (candidate) => candidate.providerId === 'openai-vision'
        ? { acceptsImage: true, windows: [{ usedPercent: 100, resetAtMs: NOW + 3_600_000, windowMs: 604_800_000 }] }
        : { acceptsImage: false },
    });
    const decision = asSwitch(await evaluateModelGroupBeforeSend(
      deps(modelGroupCandidateKey(LOCAL_A)),
      's1',
      CURRENT,
      { hasImages: true },
    ));
    expect(decision).toMatchObject({ cause: 'source-disabled', target: { providerId: 'openai-b' } });
  });

  it('moves to the only alternative even when it uses a different engine', async () => {
    const { deps } = setup(autoRoute('rotate', [{ ...LOCAL_A, off: true }, OTHER_ENGINE], { autoSwitch: false }));
    const decision = asSwitch(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', CURRENT, { forceCurrentUnavailable: true }));
    expect(decision).toMatchObject({
      cause: 'source-disabled',
      target: { agentKind: 'cc', providerId: 'claude' },
      crossEngine: true,
    });
  });

  it('keeps the current source when the only alternative has exhausted its subscription quota', async () => {
    const route = autoRoute('rotate', [{ ...LOCAL_A, off: true }, LOCAL_B], { autoSwitch: false });
    const { deps } = setup(route, {
      facts: (candidate) => candidate.providerId === LOCAL_B.providerId
        ? { windows: [{ usedPercent: 100, resetAtMs: NOW + 3_600_000, windowMs: 604_800_000 }] }
        : {},
    });
    expect(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', CURRENT, { forceCurrentUnavailable: true }))
      .toEqual({ action: 'keep', reason: 'no-alternative' });
  });

  it('keeps an enabled source that used up its quota when the only alternative has credits', async () => {
    const route = autoRoute('weighted', [LOCAL_A, LOCAL_B]);
    const { deps } = setup(route, {
      facts: (candidate) => ({
        windows: [EXHAUSTED_WINDOW],
        ...(candidate.providerId === LOCAL_B.providerId ? { credits: true } : {}),
      }),
    });
    await expect(evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', CURRENT))
      .resolves.toEqual({ action: 'keep', reason: 'no-alternative' });
  });

  it('leaves a source that dropped out of the route alone when automatic switching is off', async () => {
    const { deps } = setup(autoRoute('rotate', [LOCAL_B, SHARE], { autoSwitch: false }));
    expect(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', CURRENT))
      .toEqual({ action: 'keep', reason: 'auto-switch-off' });
  });

  describe('while an hours exception points the auto route at another route', () => {
    const night: ModelGroupRoute = { id: 'night', name: 'Night', strategy: 'order', candidates: [SHARE, LOCAL_B] };
    const allDay: ModelGroupRoute['exceptions'] = [{ when: { type: 'hours', from: 0, to: 24 }, use: { type: 'route', routeId: 'night' } }];
    const warm: ModelGroupTurnCurrentRoute = { ...CURRENT, sdkSessionId: 'thread', lastTurnEndedAt: NOW - 5_000 };

    it('moves a task off the turned-off source and picks from the route the exception chose', async () => {
      const { deps } = setup(
        autoRoute('weighted', [{ ...LOCAL_A, off: true }, LOCAL_B], { autoSwitch: false, exceptions: allDay }),
        { routes: [night], facts: () => ({ contextWindow: 128_000 }) },
      );
      const decision = asSwitch(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', {
        ...warm, contextWindow: 128_000,
      }));
      expect(decision).toMatchObject({
        cause: 'source-disabled',
        groupName: 'OpenAI Auto',
        fromSource: 'OpenAI Auto',
        target: { providerId: 'openai', agentDeviceId: 'share:peer' },
      });
    });

    it('keeps a source that is still on while its cache is warm', async () => {
      const { deps } = setup(
        autoRoute('weighted', [LOCAL_A, LOCAL_B], { autoSwitch: false, exceptions: allDay }),
        { routes: [night] },
      );
      expect(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', warm))
        .toEqual({ action: 'keep', reason: 'cache-warm' });
    });
  });

  it('does not switch back once the source is turned on again', async () => {
    const { deps, resolver } = setup(autoRoute('order', [{ ...LOCAL_A, off: true }, LOCAL_B], { autoSwitch: false }));
    const moved = asSwitch(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', CURRENT));
    resolver.commit(moved.decisionId!);
    const reopened = setup(autoRoute('order', [LOCAL_A, LOCAL_B], { autoSwitch: false }));
    expect(await evaluateModelGroupBeforeSend(
      reopened.deps(modelGroupCandidateKey(LOCAL_B)),
      's1',
      { ...CURRENT, providerId: 'openai-b', sdkSessionId: 'thread', lastTurnEndedAt: NOW - 5_000 },
    )).toEqual({ action: 'keep', reason: 'cache-warm' });
  });
});

describe('applying a disabled-source switch before sending', () => {
  beforeEach(() => {
    bindingState.binding = { selection: SELECTION, pickedKey: modelGroupCandidateKey(LOCAL_A), at: NOW };
  });

  const switchDecision: ModelGroupTurnDecisionSwitch = {
    action: 'switch',
    cause: 'source-disabled',
    selection: SELECTION,
    groupName: 'OpenAI Auto',
    fromLabel: 'GPT · openai-a',
    toLabel: 'GPT · openai-b',
    fromSource: 'OpenAI-Codex',
    decisionId: 'decision-1',
    target: { agentKind: 'codex', providerId: 'openai-b', model: 'gpt', agentDeviceId: null },
    crossEngine: false,
    crossLocation: false,
  };

  const translate = (key: string) => ({
    'modelGroups.turnSwitch.sourceDisabled': 'turned off {{source}}, moved',
    'modelGroups.turnSwitch.sourceDisabledCredits': 'turned off {{source}}, moved, this session is using credits',
  } as Record<string, string>)[key] ?? key;

  function ports(decision: ModelGroupTurnDecision, applied = true) {
    const commitRoutePick = vi.fn();
    const writeSwitchNote = vi.fn<NonNullable<RunModelGroupBeforeSendPorts['writeSwitchNote']>>(async () => undefined);
    const applySameEngineRoute = vi.fn<RunModelGroupBeforeSendPorts['applySameEngineRoute']>(async () => (applied ? {} : { superseded: true }));
    const value: RunModelGroupBeforeSendPorts = {
      readSession: async () => ({ source: 'user', agentKind: 'codex', providerId: 'openai-a', model: 'gpt' }),
      evaluateTurnRouting: async () => decision,
      applySameEngineRoute,
      performCrossSwitch: async () => ({ switched: false }),
      writeSwitchNote,
      describeCause: (cause, detail) => describeModelGroupTurnSwitchCause(translate, cause, detail),
      hasPendingCredentialSwitch: () => false,
      commitRoutePick,
    };
    return { value, commitRoutePick, writeSwitchNote, applySameEngineRoute };
  }

  describe.each(['weighted', 'rotate'] as const)('user-built %s route with a closed source', strategy => {
    const alternative = { ...LOCAL_A, model: 'other' };
    const route: ModelGroupRoute = {
      id: 'custom', name: 'Mine', strategy, autoSwitch: false,
      candidates: [{ ...LOCAL_A, off: true }, alternative],
    };
    const pickedKey = modelGroupCandidateKey(LOCAL_A);
    const selection = { type: 'route' as const, id: route.id };
    const warm = { ...CURRENT, sdkSessionId: 'thread', lastTurnEndedAt: NOW - 5_000, contextTokens: 100 };

    it('keeps the healthy source without selecting a replacement', async () => {
      const { deps } = setup(route);
      const routing = deps(pickedKey);
      const pick = vi.spyOn(routing, 'pickWithRouteState');
      expect(await evaluateModelGroupBeforeSend(routing, 's1', warm))
        .toEqual({ action: 'keep', reason: 'current-optimal' });
      expect(pick).not.toHaveBeenCalled();
    });

    it.each([
      { state: 'unavailable', available: false, reservePercent: 0 },
      { state: 'below reserve', available: true, reservePercent: 10 },
    ])('does not pick, apply or announce a replacement when $state and automatic switching is off', async ({ available, reservePercent }) => {
      const { deps } = setup({ ...route, reservePercent }, {
        facts: candidate => candidate.model === LOCAL_A.model
          ? { available, windows: reservePercent ? [{ ...EXHAUSTED_WINDOW, usedPercent: 95 }] : null }
          : {},
      });
      const routing = deps(pickedKey);
      const pick = vi.spyOn(routing, 'pickWithRouteState');
      const { value, commitRoutePick, writeSwitchNote, applySameEngineRoute } = ports(switchDecision);
      bindingState.binding = { selection, pickedKey, at: NOW };
      value.readSession = async () => warm;
      const evaluate = vi.fn<RunModelGroupBeforeSendPorts['evaluateTurnRouting']>(
        (id, current, turn) => evaluateModelGroupBeforeSend(routing, id, current, turn),
      );
      value.evaluateTurnRouting = evaluate;
      const send = runModelGroupBeforeSend(value, 's1');
      if (reservePercent) {
        await expect(send).rejects.toThrow('MODEL_SELECTION_UNAVAILABLE');
        expect(evaluate).toHaveResolvedWith(expect.objectContaining({ action: 'block', reason: 'below-reserve' }));
      } else {
        await expect(send).resolves.toEqual({ switched: false });
        expect(evaluate).toHaveResolvedWith({ action: 'keep', reason: 'auto-switch-off' });
      }
      expect(pick).not.toHaveBeenCalled();
      expect(applySameEngineRoute).not.toHaveBeenCalled();
      expect(commitRoutePick).not.toHaveBeenCalled();
      expect(writeSwitchNote).not.toHaveBeenCalled();
    });

    it.each([
      { autoSwitch: false, reason: 'auto-switch-off' },
      { autoSwitch: undefined, reason: 'no-alternative' },
    ] as const)('keeps the source without an alternative ($reason)', async ({ autoSwitch, reason }) => {
      const { deps } = setup({ ...route, autoSwitch }, { facts: () => ({ available: false }) });
      expect(await evaluateModelGroupBeforeSend(deps(pickedKey), 's1', warm))
        .toEqual({ action: 'keep', reason });
    });

    it('switches an unavailable source when automatic switching is on', async () => {
      const { deps } = setup({ ...route, autoSwitch: undefined }, {
        facts: candidate => ({ available: candidate.model === alternative.model }),
      });
      expect(await evaluateModelGroupBeforeSend(deps(pickedKey), 's1', warm))
        .toMatchObject({ action: 'switch', cause: 'source-disabled', target: alternative });
    });

    it('honors a confirmed alignment even when automatic switching is off', async () => {
      const { deps } = setup(route);
      const alignment = { id: 'a'.repeat(64), routeId: route.id, targetKey: modelGroupCandidateKey(alternative) };
      expect(await evaluateModelGroupBeforeSend({
        ...deps(pickedKey),
        readBinding: () => ({ selection, pickedKey, at: NOW, alignment }),
      }, 's1', warm)).toMatchObject({ action: 'switch', cause: 'alignment', alignment, target: alternative });
    });
  });

  it('updates the saved route and projection for 24 bound tasks while preserving 40 manual picks', async () => {
    const replacement = { ...LOCAL_B, model: 'replacement' };
    const route = autoRoute('weighted', [replacement], { autoSwitch: false });
    const { deps } = setup(route);
    const routing = deps(modelGroupCandidateKey(LOCAL_A));
    const bound = await routing.readBinding('task-0');
    routing.readBinding = id => Number(id.slice('task-'.length)) < 24 ? bound : null;
    routing.sourceStatus = source => source.providerId === LOCAL_A.providerId
      ? { kind: 'disabled', reason: 'suspended', sourceName: 'Stopped source' } : { kind: 'unknown' };
    const rows = new Map<string, ModelGroupTurnCurrentRoute>(Array.from({ length: 64 }, (_, i) => [`task-${i}`, CURRENT]));
    const broadcast = vi.fn();
    const { value, commitRoutePick, applySameEngineRoute } = ports(switchDecision);
    value.readSession = async id => rows.get(id) ?? null;
    value.evaluateTurnRouting = (id, current, turn) => evaluateModelGroupBeforeSend(routing, id, current, turn);
    applySameEngineRoute.mockImplementation(async ({ sessionId, model, providerId }) => {
      const updated = { ...rows.get(sessionId)!, model, providerId };
      rows.set(sessionId, updated);
      broadcast(sessionId, updated);
      return { persistedRoute: true };
    });
    for (let i = 0; i < 64; i += 1) {
      const id = `task-${i}`;
      const shouldSwitch = i < 24;
      await expect(runModelGroupBeforeSend(value, id)).resolves.toMatchObject({ switched: shouldSwitch });
      expect(rows.get(id)).toMatchObject(shouldSwitch ? replacement : LOCAL_A);
      if (shouldSwitch) expect(broadcast).toHaveBeenCalledWith(id, expect.objectContaining(replacement));
    }
    expect(applySameEngineRoute).toHaveBeenCalledTimes(24);
    expect(commitRoutePick).toHaveBeenCalledTimes(24);
    expect(broadcast).toHaveBeenCalledTimes(24);
  });

  it.each([
    'retired', 'already-retired', 'changed', 'pending', 'new-choice', 'rebound', 'false', 'throws', 'readback-fails',
    'retired-readback-fails', 'retired-rebound', 'landed-without-baseline',
  ] as const)(
    'keeps scheduled constraints and commits only a completed baseline recovery (%s)', async outcome => {
      const expected = JSON.stringify({ scopeId: 'scheduled-run', agentKind: 'codex', providerId: LOCAL_A.providerId,
        model: LOCAL_A.model, effort: null, fastMode: false });
      let row: Awaited<ReturnType<RunModelGroupBeforeSendPorts['readSession']>> = { ...CURRENT, scheduledModelBaseline: expected };
      const originalBinding = { selection: SELECTION, pickedKey: modelGroupCandidateKey(LOCAL_A), at: NOW };
      const concurrentBinding = { selection: { ...SELECTION, id: 'manual-route' }, pickedKey: modelGroupCandidateKey(LOCAL_B), at: NOW + 1 };
      bindingState.binding = originalBinding;
      const { value, commitRoutePick, applySameEngineRoute } = ports(switchDecision);
      const retired = outcome === 'retired' || outcome === 'retired-readback-fails' || outcome === 'retired-rebound';
      const rebound = outcome === 'rebound' || outcome === 'retired-rebound';
      let readFails = false;
      let choiceChanged = false;
      const readSession = vi.fn(async () => {
        if (readFails) throw new Error('Could not confirm the saved route');
        return row;
      });
      value.readSession = readSession;
      value.readDeferredChoice = async () => choiceChanged
        ? { raw: 'changed', revision: '1', choice: { kind: 'applied', binding: null } } : null;
      const evaluate = vi.fn<RunModelGroupBeforeSendPorts['evaluateTurnRouting']>(async () => switchDecision);
      value.evaluateTurnRouting = evaluate;
      applySameEngineRoute.mockImplementation(async target => {
        choiceChanged = outcome === 'pending';
        row = { ...row, providerId: target.providerId, model: target.model,
          scheduledModelBaseline: outcome === 'landed-without-baseline' ? null
            : outcome === 'changed' ? 'concurrent-baseline' : expected };
        return { persistedRoute: true };
      });
      const retire = vi.fn(async () => {
        if (outcome === 'readback-fails' || outcome === 'retired-readback-fails') readFails = true;
        if (outcome === 'throws') throw new Error('retirement failed');
        if (outcome === 'new-choice') choiceChanged = true;
        if (rebound) bindingState.binding = concurrentBinding;
        if (retired || rebound || outcome === 'already-retired' || outcome === 'new-choice') {
          row = { ...row, scheduledModelBaseline: null };
        }
        return retired;
      });
      value.retireScheduledBaseline = retire;
      const result = runModelGroupBeforeSend(value, 's1', {
        scheduled: true, hardDisabledOnly: true, expectedScheduledBaseline: expected,
      });
      if ((retired && !rebound) || outcome === 'already-retired' || outcome === 'landed-without-baseline') {
        await expect(result).resolves.toMatchObject({ switched: true });
        expect(commitRoutePick).toHaveBeenCalledOnce();
        expect(bindingState.binding?.pickedKey).toBe(modelGroupCandidateKey(switchDecision.target));
      } else {
        await expect(result).rejects.toBeInstanceOf(ScheduledModelSelectionBusyError);
        expect(commitRoutePick).not.toHaveBeenCalled();
        expect(bindingState.binding).toEqual(rebound ? concurrentBinding : originalBinding);
      }
      expect(evaluate).toHaveBeenCalledExactlyOnceWith('s1', expect.anything(), expect.objectContaining({ scheduled: true }));
      expect(applySameEngineRoute).toHaveBeenCalledOnce();
      expect(retire).toHaveBeenCalledTimes(outcome === 'changed' || outcome === 'pending' || outcome === 'landed-without-baseline' ? 0 : 1);
      if (retired || outcome === 'landed-without-baseline') expect(readSession).toHaveBeenCalledTimes(3);
    },
  );

  it.each(['throws', 'returns false'] as const)('retries baseline retirement without losing the permanent binding (%s)', async failure => {
    const replacement = { ...LOCAL_B, providerId: 'openai-c' };
    const baseline = JSON.stringify({ scopeId: 'scheduled-run', ...LOCAL_A, effort: null, fastMode: false });
    let row = { ...CURRENT, providerId: LOCAL_B.providerId, scheduledModelBaseline: baseline as string | null };
    const originalBinding = { selection: SELECTION, pickedKey: modelGroupCandidateKey(LOCAL_A), at: NOW };
    bindingState.binding = originalBinding;
    const routing = setup(autoRoute('weighted', [replacement], { autoSwitch: false })).deps(originalBinding.pickedKey);
    routing.readBinding = () => bindingState.binding;
    routing.sourceStatus = hardStatus;
    const { value, commitRoutePick, applySameEngineRoute } = ports(switchDecision);
    value.readSession = async () => row;
    value.evaluateTurnRouting = (sessionId, current, turn) => evaluateModelGroupBeforeSend(routing, sessionId, current, turn);
    applySameEngineRoute.mockImplementation(async target => {
      row = { ...row, providerId: target.providerId, model: target.model };
      return { persistedRoute: true };
    });
    const retire = vi.fn(async () => {
      row = { ...row, scheduledModelBaseline: null };
      return true;
    });
    if (failure === 'throws') retire.mockRejectedValueOnce(new Error('baseline storage unavailable'));
    else retire.mockResolvedValueOnce(false);
    value.retireScheduledBaseline = retire;
    const recover = () => runModelGroupBeforeSend(value, 's1', {
      scheduled: true, hardDisabledOnly: true, expectedScheduledBaseline: baseline,
    });

    await expect(recover()).rejects.toBeInstanceOf(ScheduledModelSelectionBusyError);
    expect(row.scheduledModelBaseline).toBe(baseline);
    expect(bindingState.binding).toEqual(originalBinding);
    expect(commitRoutePick).not.toHaveBeenCalled();

    await expect(recover()).resolves.toMatchObject({ switched: true, decision: { target: replacement } });
    expect(row).toMatchObject({ providerId: replacement.providerId, scheduledModelBaseline: null });
    expect(bindingState.binding?.pickedKey).toBe(modelGroupCandidateKey(replacement));
    expect(retire).toHaveBeenCalledTimes(2);
    expect(commitRoutePick).toHaveBeenCalledOnce();
  });

  it('commits the pick and writes a note naming only the turned-off source after the switch lands', async () => {
    const { value, commitRoutePick, writeSwitchNote, applySameEngineRoute } = ports(switchDecision);
    await expect(runModelGroupBeforeSend(value, 's1')).resolves.toMatchObject({ switched: true });
    expect(applySameEngineRoute).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'openai-b',
      routeChangeAttribution: { by: 'model-group', reason: 'source-disabled' },
    }));
    expect(commitRoutePick).toHaveBeenCalledWith('decision-1');
    expect(writeSwitchNote).toHaveBeenCalledWith('s1', expect.objectContaining({
      pluginName: 'OpenAI Auto',
      outcome: 'routed',
      modelName: 'GPT · openai-b',
      reason: 'turned off OpenAI-Codex, moved',
    }), expect.any(String));
  });

  it('switches to the sole credits source and writes a note even when automatic switching is off', async () => {
    const route = autoRoute('weighted', [{ ...LOCAL_A, off: true }, { ...LOCAL_B, allowCredits: true }], { autoSwitch: false });
    const { deps } = setup(route, {
      facts: (candidate) => candidate.providerId === LOCAL_B.providerId
        ? { windows: [EXHAUSTED_WINDOW], credits: true }
        : {},
    });
    const routingDeps = deps(modelGroupCandidateKey(LOCAL_A));
    const { value, commitRoutePick, writeSwitchNote, applySameEngineRoute } = ports(switchDecision);
    value.evaluateTurnRouting = (id, current, turn) => evaluateModelGroupBeforeSend(routingDeps, id, current, turn);

    await expect(runModelGroupBeforeSend(value, 's1', { forceCurrentUnavailable: true })).resolves.toMatchObject({ switched: true });
    expect(applySameEngineRoute).toHaveBeenCalledWith(expect.objectContaining({
      providerId: LOCAL_B.providerId,
      routeChangeAttribution: { by: 'model-group', reason: 'source-disabled' },
    }));
    expect(commitRoutePick).toHaveBeenCalledWith(expect.any(String));
    expect(writeSwitchNote).toHaveBeenCalledWith('s1', expect.objectContaining({
      pluginName: 'OpenAI Auto',
      outcome: 'routed',
      modelName: 'GPT · openai-b',
      reason: 'turned off OpenAI Auto, moved, this session is using credits',
    }), expect.any(String));
  });

  it('keeps the reason for a credits pick made for a different switch cause', async () => {
    const { value, writeSwitchNote } = ports({ ...switchDecision, cause: 'preflight-unavailable', usesCredits: true });
    await expect(runModelGroupBeforeSend(value, 's1')).resolves.toMatchObject({ switched: true });
    expect(writeSwitchNote).toHaveBeenCalledWith('s1', expect.objectContaining({
      reason: 'GPT · openai-a → modelGroups.turnSwitch.preflightUnavailable',
    }), expect.any(String));
  });

  it('does not count the pick when the switch does not land', async () => {
    const { value, commitRoutePick, writeSwitchNote } = ports(switchDecision, false);
    await expect(runModelGroupBeforeSend(value, 's1')).resolves.toEqual({ switched: false });
    expect(commitRoutePick).not.toHaveBeenCalled();
    expect(writeSwitchNote).not.toHaveBeenCalled();
  });

  it('keeps sending on the current source without any note when nothing else can take over', async () => {
    const { deps } = setup(autoRoute('rotate', [{ ...LOCAL_A, off: true }, LOCAL_B], { autoSwitch: false }), {
      facts: (candidate) => candidate.providerId === LOCAL_B.providerId
        ? { windows: [{ usedPercent: 100, resetAtMs: NOW + 3_600_000, windowMs: 604_800_000 }] }
        : {},
    });
    const decision = await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', CURRENT);
    const { value, commitRoutePick, writeSwitchNote, applySameEngineRoute } = ports(decision);
    await expect(runModelGroupBeforeSend(value, 's1')).resolves.toEqual({ switched: false });
    expect(applySameEngineRoute).not.toHaveBeenCalled();
    expect(commitRoutePick).not.toHaveBeenCalled();
    expect(writeSwitchNote).not.toHaveBeenCalled();
  });

  it('fills in the note with the real main-process translations, naming only the source', () => {
    const zh = createMainI18n(() => ['zh-CN']);
    expect(describeModelGroupTurnSwitchCause((key) => zh.t(key), 'source-disabled', { source: 'OpenAI-Codex' }))
      .toBe('OpenAI-Codex 已停用，已自动换来源');
    const en = createMainI18n(() => ['en']);
    expect(describeModelGroupTurnSwitchCause((key) => en.t(key), 'source-disabled', { source: 'OpenAI-Codex' }))
      .toBe('OpenAI-Codex is disabled. Switched to another source automatically');
    const credits = { source: 'OpenAI-Codex', usesCredits: true } as const;
    expect(describeModelGroupTurnSwitchCause((key) => zh.t(key), 'source-disabled', credits))
      .toBe('OpenAI-Codex 已停用，已自动换来源，这次用的是 credits');
    expect(describeModelGroupTurnSwitchCause((key) => en.t(key), 'source-disabled', credits))
      .toBe('OpenAI-Codex is disabled. Switched to another source automatically. This session is using credits');
    const disabledModel = { source: 'GPT · OpenAI-Codex', disabledModel: true } as const;
    expect(describeModelGroupTurnSwitchCause((key) => zh.t(key), 'source-disabled', disabledModel))
      .toBe('模型 GPT · OpenAI-Codex 已停用，已自动换来源');
    expect(describeModelGroupTurnSwitchCause((key) => en.t(key), 'source-disabled', { ...disabledModel, usesCredits: true }))
      .toBe('The model GPT · OpenAI-Codex is disabled. Switched to another source automatically. This session is using credits');
  });

  it('keeps the existing wording for the other causes', () => {
    expect(describeModelGroupTurnSwitchCause(translate, 'preflight-unavailable')).toBe('modelGroups.turnSwitch.preflightUnavailable');
    expect(describeModelGroupTurnSwitchCause(translate, 'image-input')).toBe('modelGroups.turnSwitch.imageInput');
    expect(describeModelGroupTurnSwitchCause(translate, 'cache-expired')).toBe('modelGroups.turnSwitch.cacheExpired');
  });
});

describe('revisiting a long native conversation', () => {
  it.each([
    { signal: 'load', local: { running: 1 }, other: {} },
    { signal: 'quality', local: { qualityPenalty: 0.2 }, other: {} },
    { signal: 'speed', local: {}, other: { fastMode: 'ultrafast' as const } },
  ])('considers $signal after filtering out the tight current source', async ({ local, other }) => {
    const { deps } = setup(autoRoute('expiring', [LOCAL_A, LOCAL_B, OTHER_ENGINE]), {
      facts: candidate => ({
        contextWindow: 100_000,
        inner: { limited: false, fiveHourTight: candidate === LOCAL_A, headroom: 50, urgency: candidate === OTHER_ENGINE ? 0.74 : 0.8 },
        ...(candidate === OTHER_ENGINE ? other : local),
      }),
    });
    const decision = asSwitch(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', {
      ...CURRENT, sdkSessionId: 'native', fastMode: 'ultrafast',
      contextTokens: 65_000, lastTurnEndedAt: NOW - 25 * 3_600_000,
    }));
    expect(decision.cause).toBe('cache-expired');
    expect(targetKey(decision)).toBe(modelGroupCandidateKey(OTHER_ENGINE));
  });

  it.each([
    { native: true, urgency: 0.78, expected: LOCAL_B },
    { native: false, urgency: 0.78, expected: OTHER_ENGINE },
    { native: true, urgency: 0.52, expected: OTHER_ENGINE },
    { native: true, urgency: 2.99, expected: LOCAL_B },
    { native: true, urgency: 0.78, tier: 'secondary' as const, expected: OTHER_ENGINE },
    { native: true, urgency: 0.78, running: 1, expected: OTHER_ENGINE },
  ])('uses the same Harness only for comparable peers (case $#)', async ({ native, urgency, tier, running, expected }) => {
    const peer = { ...LOCAL_B, tier };
    const { deps } = setup(autoRoute('expiring', [LOCAL_A, OTHER_ENGINE, peer]), {
      facts: candidate => ({
        contextWindow: 100_000,
        running: candidate === peer ? running : 0,
        inner: {
          limited: false, fiveHourTight: candidate === LOCAL_A, headroom: 50,
          urgency: candidate === OTHER_ENGINE ? (urgency > 2 ? 3 : 0.8) : urgency,
        },
      }),
    });
    const decision = asSwitch(await evaluateModelGroupBeforeSend(deps(modelGroupCandidateKey(LOCAL_A)), 's1', {
      ...CURRENT, sdkSessionId: native ? 'native' : null,
      contextTokens: 65_000, lastTurnEndedAt: NOW - 25 * 3_600_000,
    }));
    expect(decision.cause).toBe('cache-expired');
    expect(targetKey(decision)).toBe(modelGroupCandidateKey(expected));
  });
});
