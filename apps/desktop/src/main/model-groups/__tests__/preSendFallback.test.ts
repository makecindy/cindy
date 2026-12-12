import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import {
  modelGroupCandidateKey,
  type ModelGroupCandidate,
  type ModelGroupRoute,
  type ModelGroupsConfig,
} from '../../../shared/modelGroups.js';
import { runModelGroupBeforeSend } from '../applyTurnRouting.js';
import { createModelGroupRuntime } from '../runtimeCore.js';
import { evaluateModelGroupBeforeSend } from '../turnRouting.js';
import type { ModelGroupCandidateFacts } from '../pick.js';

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
});
