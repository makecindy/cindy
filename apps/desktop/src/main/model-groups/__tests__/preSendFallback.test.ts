import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import {
  modelGroupCandidateKey,
  normalizeModelGroupsConfig,
  type ModelGroupCandidate,
  type ModelGroupRoute,
  type ModelGroupsConfig,
} from '../../../shared/modelGroups.js';
import { recoverScheduledGroupBeforeSend, runModelGroupBeforeSend } from '../applyTurnRouting.js';
import { createModelGroupRuntime } from '../runtimeCore.js';
import { resetRouteSourceCooldownsForTests, routeSourceCooldownUntil } from '../sourceCooldown.js';
import { readModelGroupCustomProviderDeletions, recordModelGroupCustomProviderDeletion } from '../sourceStatus.js';
import { evaluateModelGroupBeforeSend } from '../turnRouting.js';
import type { ModelGroupCandidateFacts } from '../pick.js';
import {
  acceptSessionRuntimeMutation,
  getSessionRuntimeControlSnapshot,
  startSessionRuntimeFallbackTurn,
} from '../../maker-ipc/sessionRuntimeControl.js';

const EMPTY_CONFIG: ModelGroupsConfig = { routes: [] };

const bindingsState = vi.hoisted(() => ({
  binding: null as {
    selection: { type: 'route'; id: string };
    pickedKey: string;
    at: number;
  } | null,
  detached: false,
  autoRoutes: [] as ModelGroupRoute[],
  config: null as ModelGroupsConfig | null,
}));

vi.mock('../sessionBindings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../sessionBindings.js')>();
  return {
    ...actual,
    bindModelGroupSession: vi.fn((_sid, selection, pickedKey) => {
      bindingsState.binding = { selection, pickedKey, at: Date.now() };
      return true;
    }),
    readModelGroupBindingForDispatch: vi.fn(async () => bindingsState.binding),
    readModelGroupSessionBinding: vi.fn(() => bindingsState.binding),
    isModelGroupSessionDetachedForDispatch: vi.fn(async () => bindingsState.detached),
  };
});

vi.mock('../store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store.js')>();
  return {
    ...actual,
    readModelGroupsConfigForSelected: () => {
      const base = bindingsState.config ?? EMPTY_CONFIG;
      return { ...base, routes: [...base.routes, ...bindingsState.autoRoutes] };
    },
    setModelGroupSourceCatalog: vi.fn(),
  };
});

vi.mock(import('../../scheduler-host/billingHolds.js'), async (original) => ({
  ...await original(),
  scheduledBillingHold: () => null,
}));

vi.mock('../decisionLog.js', () => ({
  recordModelGroupDecision: vi.fn(),
}));

describe('smart routing pre-send fallback', () => {
  beforeEach(() => {
    bindingsState.binding = null;
    bindingsState.detached = false;
    bindingsState.autoRoutes = [];
    bindingsState.config = null;
  });

  it.each(['eligible', 'disabled', 'pinned', 'detached', 'unbound', 'stale', 'exhausted'] as const)(
    'rechecks the session route after a scheduled bootstrap reports an offline device (%s)', async scenario => {
      const current = { agentKind: 'cc', model: 'model-a', providerId: 'provider-a', agentDeviceId: 'device-a' } as const;
      const alternative = { ...current, agentDeviceId: 'device-c' };
      const route: ModelGroupRoute = {
        id: 'group', name: 'Group', strategy: 'order',
        ...(scenario === 'disabled' ? { autoSwitch: false as const } : {}),
        candidates: [current, { ...current, model: 'model-b' }, { ...current, agentDeviceId: 'device-b' }, alternative],
      };
      const selection = { type: 'route' as const, id: route.id, ...(scenario === 'pinned' ? { deviceId: 'device-a' } : {}) };
      bindingsState.binding = scenario === 'unbound' ? null : { selection, pickedKey: modelGroupCandidateKey(current), at: 1_000 };
      bindingsState.detached = scenario === 'detached';
      const performCrossSwitch = vi.fn(async () => ({ switched: true }));
      const recordCandidates = vi.fn();
      const recovery = {
        failedDeviceId: scenario === 'stale' ? 'old-device' : 'device-a',
        unavailableDeviceIds: new Set(['device-a', 'device-b']),
        recordCandidates, assertCurrent: vi.fn(),
      };
      const switched = await recoverScheduledGroupBeforeSend('session', recovery, undefined, options => runModelGroupBeforeSend({
        readSession: async () => ({ source: 'user', ...current }),
        evaluateTurnRouting: (id, target, turn) => evaluateModelGroupBeforeSend({
          readBinding: () => bindingsState.binding,
          config: () => ({ routes: [route] }),
          candidateFacts: async () => route.candidates.map(c => ({
            available: scenario !== 'exhausted' || c !== alternative, acceptsImage: true,
            modelName: c.model, sourceName: 'Source', windows: [],
          })),
          now: () => 2_000,
        }, id, target, turn),
        applySameEngineRoute: vi.fn(async () => ({})),
        performCrossSwitch,
        commitRoutePick: vi.fn(),
      }, 'session', options));
      expect(switched).toBe(scenario === 'eligible');
      if (scenario === 'eligible') {
        expect(performCrossSwitch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          agentDeviceId: 'device-c', skipBootstrap: true,
        }));
        expect(recordCandidates).toHaveBeenCalledWith('group', expect.arrayContaining(['device-offline']));
      } else {
        expect(performCrossSwitch).not.toHaveBeenCalled();
      }
    },
  );

  it('does not send an automatic retry back to a failed Pi source after an ACP fallback', async () => {
    const id = 'smart-route-cross-engine-retry';
    const pi = { agentKind: 'pi', providerId: '92api', model: 'gpt-6.3-astra' } as const;
    const agy = { agentKind: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-4-hydrogen' } as const;
    const route: ModelGroupRoute = { id: 'general', name: 'General', strategy: 'order', candidates: [agy, pi] };
    const config: ModelGroupsConfig = { routes: [route] };
    bindingsState.binding = {
      selection: { type: 'route', id: route.id }, pickedKey: modelGroupCandidateKey(agy), at: 1_000,
    };
    acceptSessionRuntimeMutation({
      sessionId: id,
      source: 'fallback',
      previousProfile: { ...pi, effort: null, fastMode: false },
      profile: { ...agy, effort: null, fastMode: false },
      deferred: false,
    });
    expect(getSessionRuntimeControlSnapshot(id).visitedRoutes).toContain(modelGroupCandidateKey(pi));

    const performCrossSwitch = vi.fn(async (_params: object) => ({ switched: true }));
    const ports: Parameters<typeof runModelGroupBeforeSend>[0] = {
      readSession: async () => ({ ...agy, source: 'bot', fastMode: true }),
      evaluateTurnRouting: (sessionId, current, turn) => evaluateModelGroupBeforeSend({
        readBinding: () => bindingsState.binding,
        config: () => config,
        candidateFacts: async () => [
          { available: true, modelName: agy.model, sourceName: 'Antigravity', windows: [{ usedPercent: 100, resetAtMs: 50_000, windowMs: 30_000 }] },
          { available: true, modelName: pi.model, sourceName: '92api', windows: [] },
        ],
        now: () => 2_000,
      }, sessionId, current, turn),
      commitRoutePick: vi.fn(),
      applySameEngineRoute: vi.fn(async () => ({})),
      performCrossSwitch,
    };

    await expect(runModelGroupBeforeSend(ports, id, { autoResume: true })).resolves.toEqual({ switched: false });
    expect(performCrossSwitch).not.toHaveBeenCalled();

    startSessionRuntimeFallbackTurn(id);
    await expect(runModelGroupBeforeSend(ports, id)).resolves.toMatchObject({ switched: true });
    expect(performCrossSwitch).toHaveBeenCalledWith(expect.objectContaining({ targetAgentKind: 'pi', model: pi.model, fastMode: false }));
  });

  it('keeps the speed as a preference when a group moves to another account of the same engine', async () => {
    const id = 'group-engine-accounts';
    const first = { agentKind: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-4-hydrogen' } as const;
    const second = { ...first, providerId: 'acp-plugin:agy:agy~abcd1234' } as const;
    const route: ModelGroupRoute = { id: 'accounts', name: 'Accounts', strategy: 'order', candidates: [first, second] };
    const config: ModelGroupsConfig = { routes: [route] };
    bindingsState.binding = { selection: { type: 'route', id: route.id }, pickedKey: modelGroupCandidateKey(first), at: 1_000 };
    const performCrossSwitch = vi.fn(async () => ({ switched: true }));
    startSessionRuntimeFallbackTurn(id);
    await expect(runModelGroupBeforeSend({
      readSession: async () => ({ ...first, source: 'desktop', fastMode: true }),
      evaluateTurnRouting: (sessionId, current, turn) => evaluateModelGroupBeforeSend({
        readBinding: () => bindingsState.binding,
        config: () => config,
        candidateFacts: async () => [
          { available: true, modelName: first.model, sourceName: 'A', windows: [{ usedPercent: 100, resetAtMs: 50_000, windowMs: 30_000 }] },
          { available: true, modelName: second.model, sourceName: 'B', windows: [] },
        ],
        now: () => 2_000,
      }, sessionId, current, turn),
      commitRoutePick: vi.fn(),
      applySameEngineRoute: vi.fn(async () => ({})),
      performCrossSwitch,
    }, id)).resolves.toMatchObject({ switched: true });
    expect(performCrossSwitch).toHaveBeenCalledWith(expect.objectContaining({
      providerId: second.providerId, fastMode: true, fastModeCarried: true,
    }));
  });

  it('skips excludedCandidateKeys in evaluateModelGroupBeforeSend and retries next candidate when first switch fails', async () => {
    const deadA: ModelGroupCandidate = {
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      agentDeviceId: 'share:dead-a',
    };
    const flakyB: ModelGroupCandidate = {
      agentKind: 'cc',
      providerId: 'anthropic-sub-b',
      model: 'claude-opus-5-5',
      agentDeviceId: 'share:flaky-b',
    };
    const healthyC: ModelGroupCandidate = {
      agentKind: 'cc',
      providerId: 'anthropic-sub-c',
      model: 'claude-opus-5-5',
      agentDeviceId: 'share:healthy-c',
    };
    const route: ModelGroupRoute = {
      id: 'src:opus-merged',
      name: 'Opus 5.5',
      strategy: 'order',
      candidates: [deadA, flakyB, healthyC],
    };
    const config: ModelGroupsConfig = { routes: [route] };
    bindingsState.binding = {
      selection: { type: 'route', id: route.id },
      pickedKey: modelGroupCandidateKey(deadA),
      at: 1_000,
    };

    const facts: ModelGroupCandidateFacts[] = [
      { available: false, acceptsImage: true, modelName: 'Opus 5.5', sourceName: 'Dead A', windows: [] },
      { available: true, acceptsImage: true, modelName: 'Opus 5.5', sourceName: 'Flaky B', windows: [] },
      { available: true, acceptsImage: true, modelName: 'Opus 5.5', sourceName: 'Healthy C', windows: [] },
    ];

    const evalCalls: string[][] = [];
    const performCrossSwitch = vi.fn(async (params: { agentDeviceId: string | null }) => {
      if (params.agentDeviceId === 'share:flaky-b') {
        throw new Error('transient share B disconnect during switch');
      }
      return { switched: true };
    });

    const result = await runModelGroupBeforeSend(
      {
        commitRoutePick: () => {},
        readSession: async () => ({
          source: 'plugin',
          agentKind: 'cc',
          providerId: deadA.providerId,
          model: deadA.model,
          agentDeviceId: deadA.agentDeviceId ?? null,
          effort: 'high',
          fastMode: false,
        }),
        evaluateTurnRouting: async (sid, current, turn) => {
          evalCalls.push([...(turn.excludedCandidateKeys ?? [])]);
          return evaluateModelGroupBeforeSend(
            {
              readBinding: () => bindingsState.binding,
              config: () => config,
              candidateFacts: async () => facts,
              now: () => 2_000,
            },
            sid,
            current,
            turn,
          );
        },
        applySameEngineRoute: vi.fn(async () => ({})),
        performCrossSwitch,
      },
      'sess-wechat-1',
      { bootstrapAfterSwitch: false },
    );

    expect(result.switched).toBe(true);
    expect(result.decision?.target.agentDeviceId).toBe('share:healthy-c');
    expect(performCrossSwitch).toHaveBeenCalledTimes(2);
    expect(performCrossSwitch).toHaveBeenNthCalledWith(1, expect.objectContaining({ agentDeviceId: 'share:flaky-b' }));
    expect(performCrossSwitch).toHaveBeenNthCalledWith(2, expect.objectContaining({ agentDeviceId: 'share:healthy-c' }));
    expect(evalCalls).toEqual([[], [modelGroupCandidateKey(flakyB)]]);
  });

  it('does not poison healthy candidates when pre-send switch hits SESSION_RUNNING', async () => {
    const deadA: ModelGroupCandidate = {
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-opus-5-6',
      agentDeviceId: 'share:dead-a',
    };
    const healthyB: ModelGroupCandidate = {
      agentKind: 'cc',
      providerId: 'anthropic-sub-b',
      model: 'claude-opus-5-6',
      agentDeviceId: 'share:healthy-b',
    };
    const healthyC: ModelGroupCandidate = {
      agentKind: 'cc',
      providerId: 'anthropic-sub-c',
      model: 'claude-opus-5-6',
      agentDeviceId: 'share:healthy-c',
    };
    const route: ModelGroupRoute = {
      id: 'src:opus-merged',
      name: 'Opus 5.6',
      strategy: 'order',
      candidates: [deadA, healthyB, healthyC],
    };
    const config: ModelGroupsConfig = { routes: [route] };
    bindingsState.binding = {
      selection: { type: 'route', id: route.id },
      pickedKey: modelGroupCandidateKey(deadA),
      at: 1_000,
    };
    const facts: ModelGroupCandidateFacts[] = [
      { available: false, acceptsImage: true, modelName: 'Opus 5.6', sourceName: 'Dead A', windows: [] },
      { available: true, acceptsImage: true, modelName: 'Opus 5.6', sourceName: 'Healthy B', windows: [] },
      { available: true, acceptsImage: true, modelName: 'Opus 5.6', sourceName: 'Healthy C', windows: [] },
    ];
    const onSwitchCandidateFailed = vi.fn();
    const performCrossSwitch = vi.fn(async () => {
      throw Object.assign(new Error('[SESSION_RUNNING] Session has an active turn'), { code: 'SESSION_RUNNING' });
    });

    const result = await runModelGroupBeforeSend(
      {
        commitRoutePick: () => {},
        onSwitchCandidateFailed,
        readSession: async () => ({
          source: 'desktop',
          agentKind: 'cc',
          providerId: deadA.providerId,
          model: deadA.model,
          agentDeviceId: deadA.agentDeviceId ?? null,
          effort: 'high',
          fastMode: false,
        }),
        evaluateTurnRouting: async (sid, current, turn) =>
          evaluateModelGroupBeforeSend(
            {
              readBinding: () => bindingsState.binding,
              config: () => config,
              candidateFacts: async () => facts,
              now: () => 2_000,
            },
            sid,
            current,
            turn,
          ),
        applySameEngineRoute: vi.fn(async () => ({})),
        performCrossSwitch,
      },
      'sess-busy-race',
      { bootstrapAfterSwitch: false },
    );

    expect(result.switched).toBe(false);
    expect(performCrossSwitch).toHaveBeenCalledOnce();
    expect(onSwitchCandidateFailed).not.toHaveBeenCalled();
  });

  it.each([{ deferred: true }, { superseded: true }])(
    'stops trying image candidates when the first selection is %o',
    async (routeOutcome) => {
      const current = { agentKind: 'pi', model: 'text-only', providerId: 'local' } as const;
      const evaluateTurnRouting = vi.fn(async () => ({
        action: 'switch' as const,
        cause: 'image-input' as const,
        selection: { type: 'route' as const, id: 'vision' },
        groupName: 'Vision route',
        fromLabel: 'Text model',
        toLabel: 'Vision model',
        target: { ...current, model: 'vision-model', agentDeviceId: null },
        crossEngine: false,
        crossLocation: false,
      }));
      const applySameEngineRoute = vi.fn(async () => routeOutcome);

      const result = await runModelGroupBeforeSend({
        commitRoutePick: () => {},
        readSession: async () => ({ ...current, source: 'plugin' }),
        evaluateTurnRouting,
        applySameEngineRoute,
        performCrossSwitch: vi.fn(async () => ({ switched: true })),
      }, 'task-with-image', { hasImages: true });

      expect(result).toEqual({ switched: false });
      expect(evaluateTurnRouting).toHaveBeenCalledOnce();
      expect(applySameEngineRoute).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { providerId: 'openai-key', agentDeviceId: null, accountId: undefined, rebuild: true },
    { providerId: 'openai', agentDeviceId: 'share:publisher', accountId: undefined, rebuild: true },
    { providerId: 'openai', agentDeviceId: null, accountId: 'named-account', rebuild: true },
    { providerId: 'openai', agentDeviceId: null, accountId: undefined, rebuild: false },
  ])('rebuilds a local subscription run only when its source changes (%j)', async previous => {
    const selection = { type: 'route' as const, id: 'subscription-model-choice' };
    const current = { agentKind: 'codex' as const, providerId: previous.providerId, model: 'previous-model',
      agentDeviceId: previous.agentDeviceId, accountId: previous.accountId };
    bindingsState.binding = { selection, pickedKey: modelGroupCandidateKey(current), at: Date.now() };
    const target = { agentKind: 'codex' as const, providerId: 'openai', model: 'next-model', agentDeviceId: null };
    const applySameEngineRoute = vi.fn(async () => ({}));
    const performCrossSwitch = vi.fn(async () => ({ switched: true }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({ ...current, source: 'plugin', sdkSessionId: 'previous-thread' }),
      evaluateTurnRouting: async () => ({ action: 'switch' as const, cause: 'preflight-unavailable' as const,
        selection, groupName: 'Route', fromLabel: 'From', toLabel: 'To', target,
        crossEngine: false, crossLocation: previous.agentDeviceId !== null }),
      applySameEngineRoute, performCrossSwitch, commitRoutePick: () => {}, usesLocalSubscriptionAccounts: () => true,
    }, 'routed-subscription-task');
    expect(result.switched).toBe(true);
    if (previous.rebuild) {
      expect(performCrossSwitch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        accountChanges: true, providerId: 'openai', agentDeviceId: null, skipBootstrap: true,
      }));
      expect(applySameEngineRoute).not.toHaveBeenCalled();
    } else {
      expect(applySameEngineRoute).toHaveBeenCalledOnce();
      expect(performCrossSwitch).not.toHaveBeenCalled();
    }
  });

  it.each([
    { resuming: true, fact: { available: false, remoteUnavailableReason: 'catalog-unread' as const }, action: 'keep' },
    { resuming: true, fact: { available: false, remoteUnavailableReason: 'locations-unread' as const }, action: 'keep' },
    { resuming: false, fact: { available: false, remoteUnavailableReason: 'catalog-unread' as const }, action: 'switch' },
    { resuming: true, fact: { available: false, remoteUnavailableReason: 'model-not-selectable' as const }, action: 'switch' },
    { resuming: true, fact: { available: false, quotaLimit: { untilMs: Date.now() + 3_600_000 } }, action: 'switch' },
  ])('resumes an ended remote run on its own device unless the source is known to be unusable (%j)', async ({ resuming, fact, action }) => {
    const original: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai', model: 'demo-model', agentDeviceId: 'studio' };
    const shared: ModelGroupCandidate = { ...original, agentDeviceId: 'share:other' };
    const selection = { type: 'route' as const, id: 'route' };
    const decision = await evaluateModelGroupBeforeSend({
      readBinding: () => ({ selection, pickedKey: modelGroupCandidateKey(original), at: Date.now() }),
      config: () => normalizeModelGroupsConfig({ routes: [{ id: 'route', name: 'Route', strategy: 'order', candidates: [original, shared] }] }),
      candidateFacts: async () => [
        { modelName: 'Demo', sourceName: 'Studio', windows: null, ...fact },
        { modelName: 'Demo', sourceName: 'Shared', windows: null, available: true },
      ],
      now: () => Date.now(),
    }, 'remote-task', { source: 'desktop', agentKind: 'codex', providerId: 'openai', model: 'demo-model', agentDeviceId: 'studio', sdkSessionId: 'native-1' },
    { autoResume: true, ...(resuming ? { resumingRemoteRun: true } : {}) });
    expect(decision.action).toBe(action);
  });

  it('returns immediately for an unbound local task when the remote directory is offline', async () => {
    const locations = vi.fn(() => new Promise<never>(() => {}));
    const runtime = createModelGroupRuntime({
      localSubscriptionQuota: () => null,
      scope: () => 'owner-1',
      localViews: async () => [],
      localAgents: () => ['pi'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      locations,
      remoteViews: async () => ({ views: [], stale: false }),
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
    });

    await expect(runtime.evaluateTurnRouting('unbound-task', {
      source: 'user', agentKind: 'pi', model: 'local-model', providerId: 'local',
    })).resolves.toEqual({ action: 'keep', reason: 'unbound' });
    expect(locations).not.toHaveBeenCalled();
  });

  it('gives a scheduled run the next source and cools the one that just refused it', async () => {
    const scope = 'scheduled-refusal';
    const refused = { agentKind: 'codex' as const, providerId: 'refused', model: 'demo-model' };
    const next = { ...refused, providerId: 'next' };
    const views = [refused, next].map(candidate => ({
      id: candidate.providerId, name: candidate.providerId, source: 'user', type: 'openai', connected: true, agents: ['codex'],
      routing: { codex: { authStrategy: 'api-key-header' } },
      models: { codex: [{ id: candidate.model, name: 'Demo', mode: 'chat' }] },
    }) as unknown as ProviderView);
    bindingsState.config = { routes: [{ id: 'demo', name: 'Demo', strategy: 'order', candidates: [refused, next] }] };
    const runtime = createModelGroupRuntime({
      scope: () => scope, localViews: async () => views, localAgents: () => ['codex'],
      localSubscriptionQuota: () => null, harnessInstalled: async () => true, quotaWindows: async () => new Map(),
      runningSessions: () => [], readSession: async () => null, isShared: () => false, hasGoal: async () => false,
    });
    const request = {
      sessionId: 'scheduled-task', groupId: 'demo', localOnly: false,
      target: { source: 'user', ...refused, agentDeviceId: null },
    };
    const resolve = (retry?: object) => runtime.resolveBoundScheduleModelGroup(
      { ...request, ...retry }, async () => null,
    );
    try {
      await expect(resolve()).resolves.toMatchObject({ kind: 'route', route: refused });
      await expect(resolve({
        retry: { failed: { ...refused, agentDeviceId: null }, attemptedKeys: new Set<string>() },
      })).resolves.toMatchObject({ kind: 'route', route: next });
      expect(routeSourceCooldownUntil(scope, refused, Date.now())).not.toBeNull();
      await expect(resolve()).resolves.toMatchObject({ kind: 'route', route: next });
    } finally {
      resetRouteSourceCooldownsForTests();
      runtime.dispose();
    }
  });

  it.each(['cached', 'in-flight'] as const)('reloads a %s local directory after deletion and recognises a recreated provider', async state => {
    const scope = `local-deletion-${state}`;
    const current = { source: 'user', agentKind: 'codex' as const, providerId: 'demo-custom', model: 'demo-model' };
    const replacement = { agentKind: 'codex' as const, providerId: 'replacement', model: current.model };
    const view = (id: string, name: string) => ({
      id, name, source: 'user', type: 'openai', connected: true, agents: ['codex'],
      routing: { codex: { authStrategy: 'api-key-header' } },
      models: { codex: [{ id: current.model, name: 'Demo', mode: 'chat' }] },
    }) as unknown as ProviderView;
    const replacementView = view(replacement.providerId, 'Replacement');
    let views = [view(current.providerId, 'Original provider'), replacementView];
    let tick = 100_000;
    const localViews = vi.fn(async () => views);
    const route: ModelGroupRoute = { id: 'demo', name: 'Demo', strategy: 'weighted', autoSwitch: false, candidates: [replacement] };
    bindingsState.config = { routes: [route] };
    bindingsState.binding = { selection: { type: 'route', id: route.id }, pickedKey: modelGroupCandidateKey(current), at: tick };
    const runtime = createModelGroupRuntime({
      scope: () => scope, localViews, now: () => tick, localAgents: () => ['codex'],
      localSubscriptionQuota: () => null, harnessInstalled: async () => true, quotaWindows: async () => new Map(),
      runningSessions: () => [], readSession: async () => null, isShared: () => false, hasGoal: async () => false,
    });
    try {
      await expect(runtime.isBoundSourceDisabled('task', current)).resolves.toBe(false);
      expect(localViews).toHaveBeenCalledOnce();

      const staleRead = Promise.withResolvers<ProviderView[]>();
      let refreshing: Promise<void> | undefined;
      if (state === 'in-flight') {
        localViews.mockReturnValueOnce(staleRead.promise);
        runtime.invalidateLocalCatalog();
        refreshing = runtime.refreshAutoModelGroupRoutes();
      }
      tick += 100;
      const oldViews = views;
      views = [replacementView];
      recordModelGroupCustomProviderDeletion(scope, current.providerId, 'Original provider', ['codex']);
      staleRead.resolve(oldViews);
      await refreshing;
      await expect(runtime.isBoundSourceDisabled('task', current)).resolves.toBe(true);
      expect(localViews).toHaveBeenCalledTimes(state === 'cached' ? 2 : 3);
      await expect(runtime.evaluateTurnRouting('task', current)).resolves.toMatchObject({
        action: 'switch', cause: 'source-disabled', fromSource: 'Original provider', target: replacement,
      });
      expect(readModelGroupCustomProviderDeletions(scope).has(current.providerId)).toBe(true);
      const readsBeforeRecreation = localViews.mock.calls.length;

      tick += 1_001;
      views = [view(current.providerId, 'Recreated provider'), replacementView];
      await expect(runtime.isBoundSourceDisabled('task', current)).resolves.toBe(false);
      expect(localViews).toHaveBeenCalledTimes(readsBeforeRecreation + 1);
      expect(readModelGroupCustomProviderDeletions(scope).has(current.providerId)).toBe(false);
    } finally {
      runtime.dispose();
    }
  });

  it('does not carry old remote suspension evidence into a stale or different owner catalog', async () => {
    const current = { source: 'user', agentKind: 'codex' as const, providerId: 'demo-provider', model: 'demo-model', agentDeviceId: 'demo-peer' };
    const view = { id: current.providerId, name: 'Demo', agents: ['codex'], suspended: true } as unknown as ProviderView;
    const replacement = { agentKind: 'codex' as const, providerId: 'replacement', model: current.model };
    const replacementView = {
      id: replacement.providerId, name: 'Replacement', source: 'user', type: 'openai', connected: true, agents: ['codex'],
      routing: { codex: { authStrategy: 'api-key-header' } },
      models: { codex: [{ id: current.model, name: 'Demo', mode: 'chat' }] },
    } as unknown as ProviderView;
    bindingsState.config = { routes: [{ id: 'demo', name: 'Demo', strategy: 'weighted', autoSwitch: false, candidates: [replacement] }] };
    let scope = 'owner-a';
    let stale = false;
    let tick = 100_000;
    const remoteViews = vi.fn(async () => ({ views: [view], stale }));
    bindingsState.binding = { selection: { type: 'route', id: 'demo' }, pickedKey: modelGroupCandidateKey(current), at: Date.now() };
    const runtime = createModelGroupRuntime({
      localSubscriptionQuota: () => null,
      scope: () => scope,
      localViews: async () => [replacementView],
      localAgents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      locations: async () => ({ locations: [{ agentDeviceId: 'demo-peer' }] }),
      remoteViews,
      now: () => tick,
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
    });
    try {
      await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
      await expect(runtime.isBoundSourceDisabled('task', current)).resolves.toBe(true);
      await expect(runtime.isBoundSourceDisabled('task', { ...current, agentDeviceId: 'different-peer' })).resolves.toBe(false);
      tick += 60_001;
      await expect(runtime.evaluateTurnRouting('task', current)).resolves.toMatchObject({
        action: 'switch', cause: 'source-disabled', target: replacement,
      });
      expect(remoteViews.mock.calls.length).toBeGreaterThanOrEqual(2);
      stale = true;
      runtime.invalidateRemoteCatalogs();
      await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
      await expect(runtime.isBoundSourceDisabled('task', current)).resolves.toBe(false);
      scope = 'owner-b';
      await expect(runtime.isBoundSourceDisabled('task', current)).resolves.toBe(false);
    } finally {
      runtime.dispose();
    }
  });

  it('waits for remote catalogs in evaluateTurnRouting when remote cache is unready or invalidated so merged share routes can fall back', async () => {
    const shareDead = 'share:dead-share';
    const shareHealthy = 'share:healthy-share';
    const healthyAnthropicView: ProviderView = {
      id: 'anthropic-sub-healthy',
      name: 'Shared Healthy',
      type: 'anthropic',
      source: 'user',
      connected: true,
      agents: ['claude-code'],
      routing: {
        'claude-code': { authStrategy: 'oauth-passthrough' },
      },
      models: {
        'claude-code': [
          {
            id: 'claude-opus-5-5',
            name: 'Opus 5.5',
            mode: 'chat',
            efforts: ['low', 'medium', 'high'],
            capabilities: { vision: true },
          },
        ],
        codex: [],
        pi: [],
      },
    } as unknown as ProviderView;

    let remoteReads = 0;
    const runtime = createModelGroupRuntime({
      localSubscriptionQuota: () => null,
      scope: () => 'owner-1',
      localViews: async () => [],
      localAgents: () => ['claude-code', 'codex', 'pi'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      locations: async () => ({
        status: 'complete',
        locations: [
          { agentDeviceId: shareDead, providerIds: ['anthropic'] },
          { agentDeviceId: shareHealthy, providerIds: ['anthropic-sub-healthy'] },
        ],
      }),
      remoteViews: async (deviceId) => {
        remoteReads++;
        if (deviceId === shareHealthy) return { views: [healthyAnthropicView], stale: false };
        return { views: [], stale: false };
      },
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
      now: () => 10_000,
    });

    const route: ModelGroupRoute = {
      id: 'route-shared-opus',
      name: 'Shared Opus',
      strategy: 'order',
      candidates: [
        { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', agentDeviceId: shareDead },
        { agentKind: 'cc', providerId: 'anthropic-sub-healthy', model: 'claude-opus-5-5', agentDeviceId: shareHealthy },
      ],
    };
    bindingsState.config = { routes: [route] };
    bindingsState.binding = {
      selection: { type: 'route', id: route.id },
      pickedKey: modelGroupCandidateKey(route.candidates[0]),
      at: 1_000,
    };

    const decision = await runtime.evaluateTurnRouting('sess-share', {
      source: 'plugin',
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      agentDeviceId: shareDead,
    });

    expect(remoteReads).toBeGreaterThan(0);
    expect(decision.action).toBe('switch');
    if (decision.action === 'switch') {
      expect(decision.cause).toBe('preflight-unavailable');
      expect(decision.target.agentDeviceId).toBe(shareHealthy);
      expect(decision.target.providerId).toBe('anthropic-sub-healthy');
    }

    const readsBefore = remoteReads;
    runtime.invalidateRemoteCatalogs();
    const secondDecision = await runtime.evaluateTurnRouting('sess-share', {
      source: 'plugin',
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      agentDeviceId: shareDead,
    });
    expect(remoteReads).toBeGreaterThan(readsBefore);
    expect(secondDecision.action).toBe('switch');
  });

  it.each(['desktop', 'bot'])('recovers an unbound %s ACP session without overriding a live scheduled selection or a detached task', async (source) => {
    const offlineAcp: ModelGroupCandidate = {
      agentKind: 'acp',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      model: 'gemini-4-neon',
      agentDeviceId: 'offline-mac-mini',
    };
    const healthyClaude: ModelGroupCandidate = {
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
    };
    const route: ModelGroupRoute = {
      id: 'route-expert',
      name: '专家',
      strategy: 'order',
      candidates: [offlineAcp, healthyClaude],
    };
    const config: ModelGroupsConfig = { routes: [route] };
    const facts: ModelGroupCandidateFacts[] = [
      { available: false, acceptsImage: true, modelName: 'Gemini 4 Neon', sourceName: 'Offline Mini', windows: [] },
      { available: true, acceptsImage: true, modelName: 'Opus 5.5', sourceName: 'Local Anthropic', windows: [] },
    ];
    const performCrossSwitch = vi.fn(async () => ({ switched: true }));
    const readBotProfileModelGroup = vi.fn(async () => null);
    const retireScheduledBaseline = vi.fn(async () => true);
    const baseline = { ...healthyClaude, agentKind: 'claude-code', agentDeviceId: null, scopeId: 'prior-run', effort: null, fastMode: false };
    const priorBaseline = JSON.stringify(baseline);
    const runRecovery = (scheduledModelBaseline: string, forceCurrentUnavailable = true, fallbackId = route.id) =>
      runModelGroupBeforeSend(
        {
          commitRoutePick: () => {},
          readSession: async () => ({
            source,
            agentKind: 'acp',
            providerId: offlineAcp.providerId,
            model: offlineAcp.model,
            agentDeviceId: offlineAcp.agentDeviceId ?? null,
            effort: 'xhigh',
            fastMode: false,
            scheduledModelBaseline,
          }),
          readBotProfileModelGroup,
          retireScheduledBaseline,
          evaluateTurnRouting: async (sid, current, turn) =>
            evaluateModelGroupBeforeSend(
              {
                readBinding: () => bindingsState.binding,
                config: () => config,
                candidateFacts: async () => facts,
                now: () => 20_000,
              },
              sid,
              current,
              turn,
            ),
          applySameEngineRoute: vi.fn(async () => ({ deferred: false, superseded: false })),
          performCrossSwitch,
        },
        'bound-acp-session',
        {
          scheduled: true,
          bootstrapAfterSwitch: false,
          fallbackSelection: { type: 'route', id: fallbackId },
          forceCurrentUnavailable,
        },
      );

    bindingsState.detached = true;
    await expect(runRecovery(priorBaseline)).resolves.toEqual({ switched: false });
    expect(performCrossSwitch).not.toHaveBeenCalled();

    bindingsState.detached = false;
    await expect(runRecovery(priorBaseline, false)).resolves.toEqual({ switched: false });
    await expect(runRecovery(JSON.stringify({ ...baseline, pendingBotProfileVersion: 5 })))
      .resolves.toEqual({ switched: false });
    expect(performCrossSwitch).not.toHaveBeenCalled();
    const recovered = await runRecovery(priorBaseline);
    expect(recovered.switched).toBe(true);
    expect(performCrossSwitch).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'bound-acp-session',
      targetAgentKind: 'claude-code',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      agentDeviceId: null,
    }));
    expect(bindingsState.binding?.selection).toEqual({ type: 'route', id: route.id });
    expect(retireScheduledBaseline).toHaveBeenCalledExactlyOnceWith('bound-acp-session', priorBaseline, expect.objectContaining({ agentKind: 'cc' }));
    expect(readBotProfileModelGroup).toHaveBeenCalledTimes(source === 'bot' ? 1 : 0);
    expect(bindingsState.binding?.pickedKey).toBe(modelGroupCandidateKey(healthyClaude));
    await expect(runRecovery(priorBaseline, true, 'different-schedule-route')).resolves.toMatchObject({ switched: true });
  });

  it('throws MODEL_SELECTION_UNAVAILABLE when pre-send routing blocks because all candidates hit reserve', async () => {
    const opus = { agentKind: 'cc' as const, providerId: 'anthropic', model: 'claude-opus-4-6' };
    const route: ModelGroupRoute = {
      id: 'reserve-only',
      name: 'Reserve Guard',
      strategy: 'order',
      reservePercent: 10,
      candidates: [opus],
    };
    const config = normalizeModelGroupsConfig({ routes: [route] });
    bindingsState.binding = {
      selection: { type: 'route', id: route.id },
      pickedKey: modelGroupCandidateKey(opus),
      at: 10_000,
    };

    await expect(runModelGroupBeforeSend(
      {
        commitRoutePick: () => {},
        readSession: async () => ({
          source: 'desktop',
          agentKind: 'claude-code',
          providerId: 'anthropic',
          model: 'claude-opus-4-6',
          agentDeviceId: null,
          effort: 'medium',
          fastMode: false,
        }),
        evaluateTurnRouting: async (sid, current, turn) =>
          evaluateModelGroupBeforeSend(
            {
              readBinding: () => bindingsState.binding,
              config: () => config,
              candidateFacts: async () => [{
                available: true,
                modelName: 'Opus',
                sourceName: 'Anthropic',
                windows: [{ usedPercent: 91, resetAtMs: 50_000, windowMs: 30_000 }],
              }],
              now: () => 20_000,
            },
            sid,
            current,
            turn,
          ),
        applySameEngineRoute: vi.fn(async () => ({ deferred: false, superseded: false })),
        performCrossSwitch: vi.fn(async () => ({ switched: false })),
      },
      'reserve-session',
      { bootstrapAfterSwitch: false },
    )).rejects.toThrow('MODEL_SELECTION_UNAVAILABLE');
  });

  it('throws MODEL_SELECTION_UNAVAILABLE instead of continuing on a below-reserve source when switch stops or exhausts retries', async () => {
    const opus = { agentKind: 'cc' as const, providerId: 'anthropic', model: 'claude-opus-4-6' };
    const alt1 = { agentKind: 'cc' as const, providerId: 'anthropic-2', model: 'claude-sonnet-4-6' };
    const alt2 = { agentKind: 'cc' as const, providerId: 'anthropic-3', model: 'claude-sonnet-4-6' };
    const alt3 = { agentKind: 'cc' as const, providerId: 'anthropic-4', model: 'claude-sonnet-4-6' };
    const alt4 = { agentKind: 'cc' as const, providerId: 'anthropic-5', model: 'claude-sonnet-4-6' };
    const alt5 = { agentKind: 'cc' as const, providerId: 'anthropic-6', model: 'claude-sonnet-4-6' };
    const route: ModelGroupRoute = {
      id: 'reserve-switch-fail',
      name: 'Reserve Guard',
      strategy: 'order',
      reservePercent: 10,
      candidates: [opus, alt1, alt2, alt3, alt4, alt5],
    };
    const config = normalizeModelGroupsConfig({ routes: [route] });
    bindingsState.binding = {
      selection: { type: 'route', id: route.id },
      pickedKey: modelGroupCandidateKey(opus),
      at: 10_000,
    };

    const makePorts = (applySameEngineRoute: ReturnType<typeof vi.fn>) => ({
      commitRoutePick: () => {},
      readSession: async () => ({
        source: 'desktop',
        agentKind: 'claude-code' as const,
        providerId: 'anthropic',
        model: 'claude-opus-4-6',
        agentDeviceId: null,
        effort: 'medium',
        fastMode: false,
      }),
      evaluateTurnRouting: async (sid: string, current: Parameters<typeof evaluateModelGroupBeforeSend>[2], turn: Parameters<typeof evaluateModelGroupBeforeSend>[3]) =>
        evaluateModelGroupBeforeSend(
          {
            readBinding: () => bindingsState.binding,
            config: () => config,
            candidateFacts: async () => [
              { available: true, modelName: 'Opus', sourceName: 'Anthropic', windows: [{ usedPercent: 92, resetAtMs: 50_000, windowMs: 30_000 }] },
              { available: true, modelName: 'Sonnet 1', sourceName: 'Alt 1', windows: [{ usedPercent: 10, resetAtMs: 50_000, windowMs: 30_000 }] },
              { available: true, modelName: 'Sonnet 2', sourceName: 'Alt 2', windows: [{ usedPercent: 10, resetAtMs: 50_000, windowMs: 30_000 }] },
              { available: true, modelName: 'Sonnet 3', sourceName: 'Alt 3', windows: [{ usedPercent: 10, resetAtMs: 50_000, windowMs: 30_000 }] },
              { available: true, modelName: 'Sonnet 4', sourceName: 'Alt 4', windows: [{ usedPercent: 10, resetAtMs: 50_000, windowMs: 30_000 }] },
              { available: true, modelName: 'Sonnet 5', sourceName: 'Alt 5', windows: [{ usedPercent: 10, resetAtMs: 50_000, windowMs: 30_000 }] },
            ],
            now: () => 20_000,
          },
          sid,
          current,
          turn,
        ),
      applySameEngineRoute,
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
    });

    await expect(runModelGroupBeforeSend(
      makePorts(vi.fn(async () => ({ contextWindowConfirmationRequired: true, deferred: false, superseded: false }))),
      'reserve-stop-retry',
      { bootstrapAfterSwitch: false },
    )).rejects.toThrow('MODEL_SELECTION_UNAVAILABLE');

    const failSwitch = vi.fn(async () => { throw new Error('temporary target error'); });
    await expect(runModelGroupBeforeSend(
      makePorts(failSwitch),
      'reserve-exhaust-retries',
      { bootstrapAfterSwitch: false },
    )).rejects.toThrow('MODEL_SELECTION_UNAVAILABLE');
    expect(failSwitch).toHaveBeenCalledTimes(4);
  });
});
