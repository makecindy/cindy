import { describe, expect, it, vi } from 'vitest';
import { providerShareGuestPeer, sharedTaskGuestPeer } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import {
  MODEL_GROUP_REVISIT_IDLE_MS,
  type ModelGroupCandidate,
  type ModelGroupResolveResult,
  type ModelGroupRoute,
  type ModelGroupsConfig,
} from '../../../shared/modelGroups.js';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import {
  resolveBoundScheduleModelGroup,
  type BoundScheduleModelGroupPorts,
  type BoundScheduleTargetSnapshot,
} from '../boundScheduleRouting.js';
import type { ModelGroupCandidateFacts } from '../pick.js';
import { createModelGroupResolver } from '../resolver.js';
import { modelGroupStartRouteKey } from '../startRetry.js';

const NOW = 1_700_000_000_000;

function workerRoute(candidates?: ModelGroupCandidate[]): ModelGroupRoute {
  return {
    id: 'worker',
    name: 'Worker',
    strategy: 'order',
    candidates: candidates ?? [
      { agentKind: 'codex', providerId: 'openai-a', model: 'gpt-6.2-sol' },
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-sonnet-4-6' },
    ],
  };
}

function makePorts(options: {
  config?: ModelGroupsConfig;
  now?: number;
  permanentBinding?: { type: 'route'; id: string; deviceId?: string } | null;
  taskAccount?: string;
  facts?: ModelGroupCandidateFacts[];
  resolveResult?: ModelGroupResolveResult;
} = {}) {
  const config: ModelGroupsConfig = options.config ?? { routes: [workerRoute()] };
  const readPermanentBinding = vi.fn<BoundScheduleModelGroupPorts['readPermanentBinding']>(
    async () => options.permanentBinding ?? null,
  );
  const candidateFacts = vi.fn<BoundScheduleModelGroupPorts['candidateFacts']>(
    async (route) => options.facts ?? route.candidates.map(() => ({
      available: true,
      modelName: 'gpt-6.2-sol',
      sourceName: 'OpenAI A',
      providerType: 'openai',
      contextWindow: 200_000,
      windows: null,
    })),
  );
  const resolve = vi.fn<BoundScheduleModelGroupPorts['resolve']>(
    async () => options.resolveResult ?? {
      outcome: 'routed',
      groupName: 'Worker',
      route: {
        agentKind: 'codex',
        providerId: 'openai-a',
        model: 'gpt-6.2-sol',
        effort: 'medium',
        fastMode: true,
      },
      modelName: 'gpt-6.2-sol',
      sourceName: 'OpenAI A',
      why: 'order',
      quota: null,
      trace: [],
      decisionId: 'dec-worker-1',
    },
  );
  const ports: BoundScheduleModelGroupPorts = {
    config: () => config,
    now: () => options.now ?? NOW,
    readPermanentBinding,
    ...(options.taskAccount ? { readTaskAccount: () => options.taskAccount } : {}),
    candidateFacts,
    resolve,
  };
  return { ports, readPermanentBinding, candidateFacts, resolve };
}

describe('resolveBoundScheduleModelGroup', () => {
  it('resolves the schedule modelGroup live when the bound task permanently uses a different modelGroup', async () => {
    const { ports, resolve } = makePorts({
      permanentBinding: { type: 'route', id: 'expert' },
    });
    const target: BoundScheduleTargetSnapshot = {
      source: 'user',
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      agentDeviceId: null,
    };

    const result = await resolveBoundScheduleModelGroup(ports, {
      sessionId: 'sess-expert',
      groupId: 'worker',
      target,
      localOnly: false,
      effort: 'medium',
      fastMode: true,
    });

    expect(result).toEqual({
      kind: 'route',
      route: {
        agentKind: 'codex',
        providerId: 'openai-a',
        model: 'gpt-6.2-sol',
        effort: 'medium',
        fastMode: true,
        agentDeviceId: null,
      },
      decisionId: 'dec-worker-1',
    });
    expect(resolve).toHaveBeenCalledWith(
      {
        selection: { type: 'route', id: 'worker' },
        context: { scheduled: true, effort: 'medium', fastMode: true },
      },
      undefined,
    );
  });

  it('resolves the schedule modelGroup live when the bound task has no permanent modelGroup binding', async () => {
    const { ports, resolve } = makePorts({ permanentBinding: null });
    const result = await resolveBoundScheduleModelGroup(ports, {
      sessionId: 'sess-manual',
      groupId: 'worker',
      target: {
        source: 'user',
        agentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-6.3-astra',
        agentDeviceId: null,
      },
      localOnly: false,
    });

    expect(result).toMatchObject({
      kind: 'route',
      route: { agentKind: 'codex', providerId: 'openai-a', model: 'gpt-6.2-sol' },
      decisionId: 'dec-worker-1',
    });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('excludes the stopped source from warm reuse and the resolver for a temporary selection', async () => {
    const { ports, resolve, candidateFacts } = makePorts({
      permanentBinding: { type: 'route', id: 'other' },
      resolveResult: {
        outcome: 'routed', groupName: 'Worker', route: workerRoute().candidates[1],
        modelName: 'Sonnet', sourceName: 'Anthropic', why: 'order', quota: null, trace: [],
      },
    });
    ports.sourceStatus = candidate => candidate.providerId === 'openai-a'
      ? { kind: 'disabled', reason: 'suspended', sourceName: 'Old source' } : { kind: 'unknown' };
    await expect(resolveBoundScheduleModelGroup(ports, {
      sessionId: 'session', groupId: 'worker', localOnly: false,
      target: {
        source: 'user', agentKind: 'codex', providerId: 'openai-a', model: 'gpt-6.2-sol',
        sdkSessionId: 'native', lastTurnEndedAt: NOW - 1_000,
        scheduledModelBaseline: JSON.stringify({
          agentKind: 'codex', model: 'old', providerId: 'old', effort: null, fastMode: false,
        }),
      },
    })).resolves.toMatchObject({ kind: 'route', route: { providerId: 'anthropic' } });
    expect(candidateFacts).not.toHaveBeenCalled();
    const excludes = resolve.mock.calls[0]?.[1]?.excludeCandidate;
    expect(excludes?.(workerRoute().candidates[0])).toBe(true);
    expect(excludes?.(workerRoute().candidates[1])).toBe(false);
  });

  it('follows the target when its permanent binding already matches the schedule modelGroup', async () => {
    const { ports, resolve, candidateFacts } = makePorts({
      permanentBinding: { type: 'route', id: 'worker' },
    });

    const result = await resolveBoundScheduleModelGroup(ports, {
      sessionId: 'sess-persistent',
      groupId: 'worker',
      target: {
        source: 'user',
        agentKind: 'codex',
        providerId: 'openai-a',
        model: 'gpt-6.2-sol',
        agentDeviceId: null,
      },
      localOnly: false,
    });

    expect(result).toEqual({ kind: 'follow-target' });
    expect(resolve).not.toHaveBeenCalled();
    expect(candidateFacts).not.toHaveBeenCalled();
  });

  it('uses scheduledModelBaseline as the permanent target when checking whether the task owns the same modelGroup', async () => {
    const { ports, readPermanentBinding, resolve } = makePorts({
      permanentBinding: { type: 'route', id: 'worker' },
    });
    const baseline = JSON.stringify({
      agentKind: 'claude-code',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      effort: 'high',
      fastMode: false,
      agentDeviceId: null,
      scopeId: 'scope-1',
    });

    const result = await resolveBoundScheduleModelGroup(ports, {
      sessionId: 'sess-overridden',
      groupId: 'worker',
      target: {
        source: 'user',
        agentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-temp',
        agentDeviceId: null,
        scheduledModelBaseline: baseline,
      },
      localOnly: false,
    });

    expect(readPermanentBinding).toHaveBeenCalledWith('sess-overridden', {
      source: 'user',
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      agentDeviceId: null,
    });
    expect(result).toEqual({ kind: 'follow-target' });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('keeps the warm candidate from the schedule modelGroup on round 2 without re-resolving', async () => {
    const { ports, candidateFacts, resolve } = makePorts({
      permanentBinding: { type: 'route', id: 'expert' },
      facts: [
        {
          available: true,
          modelName: 'gpt-6.2-sol',
          sourceName: 'OpenAI A',
          providerType: 'openai',
          contextWindow: 200_000,
          effort: 'high',
          windows: null,
        },
        {
          available: true,
          modelName: 'claude-sonnet-4-6',
          sourceName: 'Anthropic',
          providerType: 'anthropic',
          contextWindow: 200_000,
          windows: null,
        },
      ],
    });
    const baseline = JSON.stringify({
      agentKind: 'claude-code',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      effort: 'high',
      fastMode: false,
      agentDeviceId: null,
      scopeId: 'scope-round-1',
    });

    const result = await resolveBoundScheduleModelGroup(ports, {
      sessionId: 'sess-pr',
      groupId: 'worker',
      target: {
        source: 'user',
        agentKind: 'codex',
        providerId: 'openai-a',
        model: 'gpt-6.2-sol',
        agentDeviceId: null,
        sdkSessionId: 'sdk-warm',
        lastTurnEndedAt: NOW - 60_000,
        contextTokens: 40_000,
        scheduledModelBaseline: baseline,
      },
      localOnly: false,
      effort: 'high',
    });

    expect(result).toEqual({
      kind: 'route',
      route: {
        agentKind: 'codex',
        providerId: 'openai-a',
        model: 'gpt-6.2-sol',
        effort: 'high',
        agentDeviceId: null,
      },
    });
    expect(candidateFacts).toHaveBeenCalledTimes(1);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('fails over via resolve on round 2 when the warm candidate becomes rate-limited', async () => {
    const { ports, resolve } = makePorts({
      permanentBinding: { type: 'route', id: 'expert' },
      facts: [
        {
          available: true,
          modelName: 'gpt-6.2-sol',
          sourceName: 'OpenAI A',
          providerType: 'openai',
          contextWindow: 200_000,
          windows: [{ usedPercent: 100, resetAtMs: NOW + 600_000, windowMs: 18_000_000 }],
        },
        {
          available: true,
          modelName: 'claude-sonnet-4-6',
          sourceName: 'Anthropic',
          providerType: 'anthropic',
          contextWindow: 200_000,
          windows: null,
        },
      ],
      resolveResult: {
        outcome: 'routed',
        groupName: 'Worker',
        route: {
          agentKind: 'cc',
          providerId: 'anthropic',
          model: 'claude-sonnet-4-6',
        },
        modelName: 'claude-sonnet-4-6',
        sourceName: 'Anthropic',
        why: 'order',
        quota: null,
        trace: [],
        decisionId: 'dec-failover-2',
      },
    });

    const baseline = JSON.stringify({
      agentKind: 'claude-code',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      effort: 'high',
      fastMode: false,
      agentDeviceId: null,
      scopeId: 'scope-failover-1',
    });
    const result = await resolveBoundScheduleModelGroup(ports, {
      sessionId: 'sess-pr',
      groupId: 'worker',
      target: {
        source: 'user',
        agentKind: 'codex',
        providerId: 'openai-a',
        model: 'gpt-6.2-sol',
        agentDeviceId: null,
        sdkSessionId: 'sdk-warm',
        lastTurnEndedAt: NOW - 30_000,
        contextTokens: 20_000,
        scheduledModelBaseline: baseline,
      },
      localOnly: false,
    });

    expect(result).toEqual({
      kind: 'route',
      route: {
        agentKind: 'cc',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
        agentDeviceId: null,
      },
      decisionId: 'dec-failover-2',
    });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('re-resolves when the warm candidate is stale and heavy', async () => {
    const { ports, resolve } = makePorts({
      permanentBinding: { type: 'route', id: 'expert' },
      facts: [
        {
          available: true,
          modelName: 'gpt-6.2-sol',
          sourceName: 'OpenAI A',
          providerType: 'openai',
          contextWindow: 100_000,
          windows: null,
        },
        {
          available: true,
          modelName: 'claude-sonnet-4-6',
          sourceName: 'Anthropic',
          providerType: 'anthropic',
          contextWindow: 200_000,
          windows: null,
        },
      ],
    });
    const baseline = JSON.stringify({
      agentKind: 'claude-code',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      effort: 'high',
      fastMode: false,
      agentDeviceId: null,
      scopeId: 'scope-stale-1',
    });

    const result = await resolveBoundScheduleModelGroup(ports, {
      sessionId: 'sess-stale',
      groupId: 'worker',
      target: {
        source: 'user',
        agentKind: 'codex',
        providerId: 'openai-a',
        model: 'gpt-6.2-sol',
        agentDeviceId: null,
        sdkSessionId: 'sdk-stale',
        lastTurnEndedAt: NOW - MODEL_GROUP_REVISIT_IDLE_MS - 60_000,
        contextTokens: 65_000,
        scheduledModelBaseline: baseline,
      },
      localOnly: false,
    });

    expect(result).toMatchObject({ kind: 'route', decisionId: 'dec-worker-1' });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('does not warm-reuse a task permanent fallback model on round 1 when no scheduledModelBaseline is active', async () => {
    const { ports, candidateFacts, resolve } = makePorts({
      permanentBinding: null,
    });

    const result = await resolveBoundScheduleModelGroup(ports, {
      sessionId: 'sess-fallback-member',
      groupId: 'worker',
      target: {
        source: 'user',
        agentKind: 'cc',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
        agentDeviceId: null,
        sdkSessionId: 'sdk-permanent-warm',
        lastTurnEndedAt: NOW - 15_000,
        contextTokens: 10_000,
      },
      localOnly: false,
    });

    expect(result).toMatchObject({
      kind: 'route',
      route: { agentKind: 'codex', providerId: 'openai-a', model: 'gpt-6.2-sol' },
      decisionId: 'dec-worker-1',
    });
    expect(candidateFacts).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('does not warm-reuse when the session has no native thread cache to preserve', async () => {
    const { ports, candidateFacts, resolve } = makePorts({
      permanentBinding: { type: 'route', id: 'expert' },
    });
    const baseline = JSON.stringify({
      agentKind: 'claude-code',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      effort: 'high',
      fastMode: false,
      agentDeviceId: null,
      scopeId: 'scope-cold',
    });

    const result = await resolveBoundScheduleModelGroup(ports, {
      sessionId: 'sess-no-thread',
      groupId: 'worker',
      target: {
        source: 'user',
        agentKind: 'cc',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
        agentDeviceId: null,
        sdkSessionId: null,
        lastTurnEndedAt: null,
        scheduledModelBaseline: baseline,
      },
      localOnly: false,
    });

    expect(result).toMatchObject({
      kind: 'route',
      route: { agentKind: 'codex', providerId: 'openai-a', model: 'gpt-6.2-sol' },
      decisionId: 'dec-worker-1',
    });
    expect(candidateFacts).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('keeps ACP companions on their own model while the group exists, and resolves built-in companions temporarily on ACP', async () => {
    const acpCompanion = makePorts();
    expect(await resolveBoundScheduleModelGroup(acpCompanion.ports, {
      sessionId: 'bot-acp',
      groupId: 'worker',
      target: {
        source: 'bot',
        agentKind: 'acp',
        providerId: 'acp-plugin:demo:engine',
        model: 'default',
        agentDeviceId: null,
      },
      localOnly: false,
    })).toEqual({ kind: 'follow-target' });
    expect(acpCompanion.resolve).not.toHaveBeenCalled();

    const builtinCompanionTemporarilyAcp = makePorts();
    const baseline = JSON.stringify({
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-6.3-astra',
      effort: null,
      fastMode: false,
      agentDeviceId: null,
      scopeId: 'scope-bot-1',
    });
    const result = await resolveBoundScheduleModelGroup(builtinCompanionTemporarilyAcp.ports, {
      sessionId: 'bot-builtin',
      groupId: 'worker',
      target: {
        source: 'bot',
        agentKind: 'acp',
        providerId: 'acp-plugin:demo:engine',
        model: 'gemini-4-neon',
        agentDeviceId: null,
        scheduledModelBaseline: baseline,
      },
      localOnly: false,
    });
    expect(result).toMatchObject({ kind: 'route', decisionId: 'dec-worker-1' });
    expect(builtinCompanionTemporarilyAcp.resolve).toHaveBeenCalledTimes(1);
  });

  it('constrains SSH targets to local execution, the SSH host, and the current builtin harness', async () => {
    const { ports, resolve } = makePorts();
    await resolveBoundScheduleModelGroup(ports, {
      sessionId: 'sess-ssh',
      groupId: 'worker',
      target: {
        source: 'user',
        agentKind: 'cc',
        providerId: 'anthropic',
        model: 'claude-opus-5-5',
        remoteHostId: 'ssh-devbox',
        agentDeviceId: null,
      },
      localOnly: false,
    });

    expect(resolve).toHaveBeenCalledTimes(1);
    const [req, limits] = resolve.mock.calls[0];
    expect(req).toEqual({
      selection: { type: 'route', id: 'worker' },
      context: { scheduled: true },
      location: { agentDeviceId: null },
      sshHostId: 'ssh-devbox',
    });
    expect(limits?.acceptLocalModel?.({} as ProviderView, 'claude-code', 'claude-sonnet-4-6')).toBe(true);
    expect(limits?.acceptLocalModel?.({} as ProviderView, 'codex', 'gpt-6.2-sol')).toBe(false);
  });

  it('returns missing when the group is deleted and unavailable when no candidate can run', async () => {
    const missing = makePorts({ config: { routes: [] } });
    expect(await resolveBoundScheduleModelGroup(missing.ports, {
      sessionId: 'sess-1',
      groupId: 'deleted-group',
      target: { source: 'user', agentKind: 'codex', providerId: 'openai', model: 'gpt-6.3-astra' },
      localOnly: false,
    })).toEqual({ kind: 'missing' });

    const unavailable = makePorts({
      resolveResult: {
        outcome: 'unavailable',
        groupName: 'Worker',
        trace: [
          {
            agentKind: 'codex',
            providerId: 'openai-a',
            model: 'gpt-6.2-sol',
            modelName: 'gpt-6.2-sol',
            sourceName: 'OpenAI A',
            state: 'skipped',
            why: 'limited',
            quota: null,
          },
        ],
      },
    });
    expect(await resolveBoundScheduleModelGroup(unavailable.ports, {
      sessionId: 'sess-1',
      groupId: 'worker',
      target: { source: 'user', agentKind: 'codex', providerId: 'openai', model: 'gpt-6.3-astra' },
      localOnly: false,
    })).toMatchObject({
      kind: 'unavailable',
      groupName: 'Worker',
      message: expect.stringContaining('Worker'),
    });
  });

  it('matches exact accountId for warm reuse and fails over when that account is rate-limited', async () => {
    const multiAccountConfig: ModelGroupsConfig = {
      routes: [
        workerRoute([
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-sol', accountId: 'acc-1' },
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-sol', accountId: 'acc-2' },
        ]),
      ],
    };
    const baseline = JSON.stringify({
      agentKind: 'claude-code',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      effort: 'high',
      fastMode: false,
      agentDeviceId: null,
      scopeId: 'scope-acc-1',
    });

    const healthy = makePorts({
      config: multiAccountConfig,
      taskAccount: 'acc-1',
      facts: [
        {
          available: true,
          modelName: 'gpt-6.2-sol',
          sourceName: 'OpenAI 1',
          providerType: 'openai',
          contextWindow: 200_000,
          windows: null,
        },
        {
          available: true,
          modelName: 'gpt-6.2-sol',
          sourceName: 'OpenAI 2',
          providerType: 'openai',
          contextWindow: 200_000,
          windows: null,
        },
      ],
    });
    expect(await resolveBoundScheduleModelGroup(healthy.ports, {
      sessionId: 'sess-acc',
      groupId: 'worker',
      target: {
        source: 'user',
        agentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-6.2-sol',
        agentDeviceId: null,
        sdkSessionId: 'sdk-acc-1',
        lastTurnEndedAt: NOW - 10_000,
        scheduledModelBaseline: baseline,
      },
      localOnly: false,
    })).toEqual({
      kind: 'route',
      route: {
        agentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-6.2-sol',
        agentDeviceId: null,
        accountId: 'acc-1',
      },
    });
    expect(healthy.resolve).not.toHaveBeenCalled();

    const limited = makePorts({
      config: multiAccountConfig,
      taskAccount: 'acc-1',
      facts: [
        {
          available: true,
          modelName: 'gpt-6.2-sol',
          sourceName: 'OpenAI 1',
          providerType: 'openai',
          contextWindow: 200_000,
          windows: [{ usedPercent: 100, resetAtMs: NOW + 600_000, windowMs: 18_000_000 }],
        },
        {
          available: true,
          modelName: 'gpt-6.2-sol',
          sourceName: 'OpenAI 2',
          providerType: 'openai',
          contextWindow: 200_000,
          windows: null,
        },
      ],
      resolveResult: {
        outcome: 'routed',
        groupName: 'Worker',
        route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-sol', accountId: 'acc-2' },
        modelName: 'gpt-6.2-sol',
        sourceName: 'OpenAI 2',
        why: 'order',
        quota: null,
        trace: [],
        decisionId: 'dec-acc-2',
      },
    });
    expect(await resolveBoundScheduleModelGroup(limited.ports, {
      sessionId: 'sess-acc',
      groupId: 'worker',
      target: {
        source: 'user',
        agentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-6.2-sol',
        agentDeviceId: null,
        sdkSessionId: 'sdk-acc-1',
        lastTurnEndedAt: NOW - 10_000,
        scheduledModelBaseline: baseline,
      },
      localOnly: false,
    })).toEqual({
      kind: 'route',
      route: {
        agentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-6.2-sol',
        agentDeviceId: null,
        accountId: 'acc-2',
      },
      decisionId: 'dec-acc-2',
    });
    expect(limited.resolve).toHaveBeenCalledTimes(1);
  });

  it('skips warm reuse and re-resolves when the bound candidate is in source failure cooldown', async () => {
    const baseline = JSON.stringify({
      agentKind: 'claude-code',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      effort: 'high',
      fastMode: false,
      agentDeviceId: null,
      scopeId: 'scope-cool-1',
    });
    const cooling = makePorts({
      facts: [
        {
          available: true,
          modelName: 'gpt-6.2-sol',
          sourceName: 'OpenAI A',
          providerType: 'openai',
          contextWindow: 200_000,
          windows: null,
          coolingUntilMs: NOW + 120_000,
        },
        {
          available: true,
          modelName: 'claude-sonnet-4-6',
          sourceName: 'Anthropic',
          providerType: 'anthropic',
          contextWindow: 200_000,
          windows: null,
        },
      ],
      resolveResult: {
        outcome: 'routed',
        groupName: 'Worker',
        route: { agentKind: 'cc', providerId: 'anthropic', model: 'claude-sonnet-4-6' },
        modelName: 'claude-sonnet-4-6',
        sourceName: 'Anthropic',
        why: 'order',
        quota: null,
        trace: [],
        decisionId: 'dec-cool-2',
      },
    });
    expect(await resolveBoundScheduleModelGroup(cooling.ports, {
      sessionId: 'sess-cool',
      groupId: 'worker',
      target: {
        source: 'user',
        agentKind: 'codex',
        providerId: 'openai-a',
        model: 'gpt-6.2-sol',
        agentDeviceId: null,
        sdkSessionId: 'sdk-cool-1',
        lastTurnEndedAt: NOW - 10_000,
        scheduledModelBaseline: baseline,
      },
      localOnly: false,
    })).toEqual({
      kind: 'route',
      route: {
        agentKind: 'cc',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
        agentDeviceId: null,
      },
      decisionId: 'dec-cool-2',
    });
    expect(cooling.resolve).toHaveBeenCalledTimes(1);
  });

  it('leaves the current source and rules out every attempted candidate when a run asks for the next one', async () => {
    const candidates: ModelGroupCandidate[] = [
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-sonnet-5-5', agentDeviceId: 'share:refusing' },
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-sonnet-5-5', agentDeviceId: 'office' },
      { agentKind: 'cc', providerId: 'anthropic', model: 'claude-sonnet-5-5', agentDeviceId: 'mac-mini' },
      { agentKind: 'acp', providerId: 'plugin:engine', model: 'other' },
    ];
    const { ports, resolve, candidateFacts } = makePorts({ config: { routes: [workerRoute(candidates)] } });
    const failed = {
      agentKind: 'cc' as const, providerId: 'anthropic', model: 'claude-sonnet-5-5', agentDeviceId: 'share:refusing',
    };
    await resolveBoundScheduleModelGroup(ports, {
      sessionId: 'sess-refused',
      groupId: 'worker',
      target: {
        source: 'user',
        ...failed,
        sdkSessionId: 'sdk-refused-1',
        lastTurnEndedAt: NOW - 10_000,
        scheduledModelBaseline: JSON.stringify({
          agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-opus-5-5',
          effort: 'high', fastMode: false, agentDeviceId: null, scopeId: 'scope-refused-1',
        }),
      },
      localOnly: false,
      retry: {
        failed,
        attemptedKeys: new Set([modelGroupStartRouteKey({ ...failed, agentDeviceId: 'office' })]),
        builtinOnly: true,
      },
    });

    expect(candidateFacts).not.toHaveBeenCalled();
    const allowed = resolve.mock.calls[0]?.[1]?.autoSwitchCandidate;
    expect(candidates.map(candidate => allowed?.(candidate))).toEqual([false, false, true, false]);
  });

  it('stops warm-reusing a round-2 source below reservePercent, switches to a healthy peer, blocks when all peers are below reserve, and keeps sources above reserve', async () => {
    const reserveRoute: ModelGroupRoute = {
      ...workerRoute(),
      reservePercent: 20,
    };
    const config: ModelGroupsConfig = { routes: [reserveRoute] };
    const baseline = JSON.stringify({
      agentKind: 'claude-code',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      effort: 'high',
      fastMode: false,
      agentDeviceId: null,
      scopeId: 'scope-reserve-1',
    });
    const round2Target: BoundScheduleTargetSnapshot = {
      source: 'user',
      agentKind: 'codex',
      providerId: 'openai-a',
      model: 'gpt-6.2-sol',
      agentDeviceId: null,
      sdkSessionId: 'sdk-reserve-1',
      lastTurnEndedAt: NOW - 30_000,
      contextTokens: 20_000,
      scheduledModelBaseline: baseline,
    };
    const views: ProviderView[] = [
      {
        id: 'openai-a',
        name: 'OpenAI A',
        source: 'user',
        connected: true,
        agents: ['codex'],
        routing: { codex: { enabled: true } },
        models: { codex: [{ id: 'gpt-6.2-sol', name: 'gpt-6.2-sol', mode: 'chat', contextWindow: 200_000 }] },
      } as unknown as ProviderView,
      {
        id: 'anthropic',
        name: 'Anthropic',
        source: 'user',
        connected: true,
        agents: ['claude-code'],
        routing: { 'claude-code': { enabled: true } },
        models: { 'claude-code': [{ id: 'claude-sonnet-4-6', name: 'claude-sonnet-4-6', mode: 'chat', contextWindow: 200_000 }] },
      } as unknown as ProviderView,
    ];
    const windowWithUsed = (usedPercent: number) => [{
      usedPercent,
      resetAtMs: NOW + 7 * 24 * 3_600_000,
      windowMs: 7 * 24 * 3_600_000,
    }];
    const runWithUsage = async (openaiUsed: number, anthropicUsed: number) => {
      const resolver = createModelGroupResolver({
        config: () => config,
        scope: () => 'test-scope',
        views: async () => views,
        agents: () => ['codex', 'claude-code'],
        harnessInstalled: async () => true,
        quotaWindows: async () => new Map([
          ['openai-a', windowWithUsed(openaiUsed)],
          ['anthropic', windowWithUsed(anthropicUsed)],
        ]),
        now: () => NOW,
      });
      const resolveSpy = vi.spyOn(resolver, 'resolve');
      const result = await resolveBoundScheduleModelGroup(
        {
          config: () => config,
          now: () => NOW,
          readPermanentBinding: async () => ({ type: 'route', id: 'expert' }),
          candidateFacts: (route, context, options) => resolver.candidateFacts(route, context, options),
          resolve: (request, limits) => resolver.resolve(request, limits),
        },
        {
          sessionId: 'sess-reserve',
          groupId: 'worker',
          target: round2Target,
          localOnly: false,
        },
      );
      return { result, resolveSpy };
    };

    const switched = await runWithUsage(95, 10);
    expect(switched.result).toMatchObject({
      kind: 'route',
      route: {
        agentKind: 'cc',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
        agentDeviceId: null,
      },
    });
    expect(switched.resolveSpy).toHaveBeenCalledTimes(1);

    const atBoundary = await runWithUsage(80, 10);
    expect(atBoundary.result).toMatchObject({
      kind: 'route',
      route: {
        agentKind: 'cc',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
        agentDeviceId: null,
      },
    });
    expect(atBoundary.resolveSpy).toHaveBeenCalledTimes(1);

    const blocked = await runWithUsage(95, 95);
    expect(blocked.result).toEqual({
      kind: 'unavailable',
      groupName: 'Worker',
      message: 'Route unavailable: {"name":"Worker","reasons":["belowReserve"]}',
    });
    expect(blocked.resolveSpy).toHaveBeenCalledTimes(1);

    const kept = await runWithUsage(40, 10);
    expect(kept.result).toEqual({
      kind: 'route',
      route: {
        agentKind: 'codex',
        providerId: 'openai-a',
        model: 'gpt-6.2-sol',
        agentDeviceId: null,
      },
    });
    expect(kept.resolveSpy).not.toHaveBeenCalled();
  });

  it('skips warm reuse when inner pool quota falls below candidate reservePercent', async () => {
    const baseline = JSON.stringify({
      agentKind: 'claude-code',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      effort: 'high',
      fastMode: false,
      agentDeviceId: null,
      scopeId: 'scope-inner-reserve-1',
    });
    const config: ModelGroupsConfig = {
      routes: [
        workerRoute([
          { agentKind: 'codex', providerId: 'openai-a', model: 'gpt-6.2-sol', reservePercent: 20 },
          { agentKind: 'cc', providerId: 'anthropic', model: 'claude-sonnet-4-6' },
        ]),
      ],
    };
    const innerLow = makePorts({
      config,
      facts: [
        {
          available: true,
          modelName: 'gpt-6.2-sol',
          sourceName: 'OpenAI A',
          providerType: 'openai',
          contextWindow: 200_000,
          windows: null,
          inner: { limited: false, urgency: null, fiveHourTight: false, headroom: 15, minWindowLeft: 15 },
        },
        {
          available: true,
          modelName: 'claude-sonnet-4-6',
          sourceName: 'Anthropic',
          providerType: 'anthropic',
          contextWindow: 200_000,
          windows: null,
        },
      ],
      resolveResult: {
        outcome: 'routed',
        groupName: 'Worker',
        route: { agentKind: 'cc', providerId: 'anthropic', model: 'claude-sonnet-4-6' },
        modelName: 'claude-sonnet-4-6',
        sourceName: 'Anthropic',
        why: 'order',
        quota: null,
        trace: [],
        decisionId: 'dec-inner-reserve-2',
      },
    });
    expect(await resolveBoundScheduleModelGroup(innerLow.ports, {
      sessionId: 'sess-inner-reserve',
      groupId: 'worker',
      target: {
        source: 'user',
        agentKind: 'codex',
        providerId: 'openai-a',
        model: 'gpt-6.2-sol',
        agentDeviceId: null,
        sdkSessionId: 'sdk-inner-reserve-1',
        lastTurnEndedAt: NOW - 10_000,
        scheduledModelBaseline: baseline,
      },
      localOnly: false,
    })).toEqual({
      kind: 'route',
      route: {
        agentKind: 'cc',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
        agentDeviceId: null,
      },
      decisionId: 'dec-inner-reserve-2',
    });
    expect(innerLow.resolve).toHaveBeenCalledTimes(1);
  });
});

describe('createModelGroupResolver scheduled ACP admission', () => {
  it('skips disallowed shared-task and provider-share ACP locations for scheduled runs', async () => {
    const sharedPeer = sharedTaskGuestPeer('task-1', 'member-1', 'peer-1');
    const providerSharePeer = providerShareGuestPeer('share-1', 'member-1', 'peer-2');
    const engine: PluginEngineView = {
      key: 'demo:engine',
      providerId: 'acp-plugin:demo:engine',
      ghostId: 'demo',
      harnessId: 'engine',
      name: 'Demo ACP',
      availability: { state: 'available' },
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
      permissionModes: [{ id: 'default', displayName: 'Default' }],
      defaultPermissionMode: 'default',
      remoteUse: { supported: true, enabled: true },
    };
    const config: ModelGroupsConfig = {
      routes: [
        {
          id: 'worker',
          name: 'Worker',
          strategy: 'order',
          candidates: [
            { agentKind: 'acp', providerId: engine.providerId, model: 'gemini-4-neon', agentDeviceId: sharedPeer },
            { agentKind: 'acp', providerId: engine.providerId, model: 'gemini-4-neon', agentDeviceId: providerSharePeer },
            { agentKind: 'acp', providerId: engine.providerId, model: 'gemini-4-neon' },
          ],
        },
      ],
    };
    const resolver = createModelGroupResolver({
      config: () => config,
      scope: () => 'test-scope',
      views: async () => [],
      pluginEngines: () => [engine],
      agents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      locations: async () => ({
        status: 'complete',
        locations: [
          { agentDeviceId: sharedPeer },
          { agentDeviceId: providerSharePeer },
        ],
      }),
      remotePluginEngines: async () => [engine],
      now: () => NOW,
    });

    const scheduledResult = await resolver.resolve({
      selection: { type: 'route', id: 'worker' },
      context: { scheduled: true },
    });
    expect(scheduledResult).toMatchObject({
      outcome: 'routed',
      route: {
        agentKind: 'acp',
        providerId: engine.providerId,
        model: 'gemini-4-neon',
      },
    });
    if (scheduledResult.outcome === 'routed') {
      expect(scheduledResult.route.agentDeviceId).toBeUndefined();
    }
  });
});
