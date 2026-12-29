import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Maker } from '@cindy/maker-core';
import { buildRegistry, buildUserProvider } from '@cindy/model-providers';
import type { OpenCodeGoUsageSnapshot } from '../../../shared/opencodeGoUsage';
import type { readOpenCodeGoAccountUsage, readZhipuCodingPlanAccountUsage } from '../../maker-host/provider-account-usage';
import type { CodexAccountUsagePayload } from '../../usageBroadcaster';
import type { GoalState, SessionLike } from '../types';
import { getActiveCatalog, setCustomProviders } from '../../maker-host/active-catalog';
import {
  recordClaudeSessionRoute,
  resetClaudeSessionRouteRegistryForTest,
} from '../../maker-host/claude-session-route-registry';
import {
  resolveImplicitLocalBridgeRouteResolution,
  setCustomProviderKeyReader,
  setProviderViewsReader,
} from '../../maker-host/provider-route';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../../maker-ipc/agent-input-coordinator';
import { MAKER_INVOKE } from '../../maker-ipc/channels';
import { registerGoalHandlers } from '../../maker-ipc/goal';
import { acquireSendToSessionLock, withSendToSessionLock } from '../../maker-ipc/sendToSessionLock';

const host = vi.hoisted(() => ({
  goals: new Map<string, GoalState>(),
  row: { providerId: 'openai' as string | null, model: 'gpt-6-astra', agentDeviceId: null as string | null, remoteHostId: null as string | null },
  codex: vi.fn<() => Promise<CodexAccountUsagePayload | null>>(),
  claudeSub: vi.fn<() => Promise<{ fiveHour: { utilization: number; resetsAt: number } } | null>>(),
  claudeAccount: vi.fn<() => { spend: number; maxBudget: number; budgetResetAt: string | null } | null>(),
  claudeApiKey: vi.fn<() => string | null>(),
  go: vi.fn<typeof readOpenCodeGoAccountUsage>(),
  glm: vi.fn<typeof readZhipuCodingPlanAccountUsage>(),
  goalHandlers: new Map<string, (event: unknown, input: unknown) => Promise<unknown>>(),
  acquireGoalRoute: vi.fn<(sessionId: string) => Promise<() => void>>(),
  goalInputBlocked: vi.fn<(sessionId: string) => boolean>(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (event: unknown, input: unknown) => Promise<unknown>) => {
    host.goalHandlers.set(channel, handler);
  } },
}));
vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: () => ({ canUseCindyGateway: true }),
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'test-owner',
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../device-link/broadcast-tap.js', () => ({ tapWindowBroadcast: vi.fn() }));
vi.mock('../../device-link/index.js', () => ({ getSelfDeviceId: () => 'current-device' }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {} }) }));
vi.mock('../../maker-ipc/register.js', () => ({
  probeWaitingHostConnectivity: vi.fn(async () => true),
  hasRestoredCodexQuota: vi.fn(),
  readLocalSubscriptionTaskUsageLimit: async () => undefined,
  acquirePendingAgentSwitchForDirectSend: host.acquireGoalRoute,
  isSessionInTurn: () => false,
  ensureGoalInputReady: async (id: string) => !host.goalInputBlocked(id),
  isGoalInputBlocked: host.goalInputBlocked,
  stopActiveGoalTurnForClear: async () => {},
  resolveSessionRuntimeRoute: () => ({ providerId: host.row.providerId, modelId: host.row.model }),
  tryGoalModelGroupRecovery: vi.fn(async () => false),
}));
vi.mock('../../device-link/sharedTaskDispatch.js', () => ({ isSessionSharedTaskActive: () => false }));
vi.mock('../../localDb/ipc/messages.js', () => ({
  commitDesktopGoalEdit: async ({ expected, normalized }: {
    expected: GoalState;
    normalized: Partial<GoalState>;
  }) => ({ state: { ...expected, ...normalized }, retireTurn: false, resume: null }),
  createMessage: async () => {},
}));
vi.mock('../../localDb/ipc/sessions.js', () => ({
  getSessionRowSnapshot: async () => host.row,
  touchSessionActivityInDb: async () => {},
}));
vi.mock('../../maker-host/goal-settings-store.js', () => ({
  readGoalSettings: () => ({ maxTurns: null, budgetTokens: null, noProgressLimit: null }),
  writeGoalSettings: async () => {},
}));
vi.mock('../../usageBroadcaster.js', () => ({
  readCodexAccountUsageSnapshot: host.codex,
  readClaudeSubscriptionUsageSnapshot: host.claudeSub,
  readXaiSubscriptionUsageSnapshot: async () => null,
}));
vi.mock('../../usage/subscriptionAccountUsage.js', () => ({ readSubscriptionAccountUsage: async () => null }));
vi.mock('../../maker-host/auth-adapters.js', () => ({
  readClaudeApiKey: host.claudeApiKey,
}));
vi.mock('../../maker-host/provider-account-usage.js', () => ({
  readOpenCodeGoAccountUsage: host.go, readZhipuCodingPlanAccountUsage: host.glm,
}));
vi.mock('../../usage/claudeAccountUsage.js', () => ({ readClaudeAccountUsageSnapshot: host.claudeAccount }));
vi.mock('../../maker-ipc/usage.js', () => ({ onCodexAutoResetRestored: () => () => {} }));
vi.mock('../sessionRestore.js', () => ({
  restoreSessionForGoal: async (id: string, deps: { maker: Maker }) => deps.maker.getSession(id),
}));
vi.mock('../storage', () => ({
  GoalStorage: class {
    async get(id: string) { return host.goals.get(id) ?? null; }
    async upsert(state: GoalState) { host.goals.set(state.sessionId, { ...state }); }
    async update(id: string, patch: Partial<GoalState>) {
      const previous = host.goals.get(id);
      if (!previous) return null;
      const next = { ...previous, ...patch };
      host.goals.set(id, next);
      return next;
    }
    async clear(id: string) { host.goals.delete(id); }
    async listActive() { return [...host.goals.values()].filter(g => g.status === 'active'); }
    async listUsageLimited() { return [...host.goals.values()].filter(g => g.status === 'usageLimited'); }
  },
}));

import { resetGoalController, startGoalController, waitForGoalController } from '../index';

const NOW = Date.parse('2026-10-29T10:00:00Z');
const RESET = NOW + 7 * 24 * 60 * 60 * 1000;

async function start(agentKind: SessionLike['agentKind'] = 'codex', viaIpc = false) {
  let listener: ((event: AgentEvent) => void) | null = null;
  const send = vi.fn(async (_message: unknown, options?: {
    onDispatching?: () => void;
    onAccepted?: () => void | Promise<void>;
  }) => {
    options?.onDispatching?.();
    await options?.onAccepted?.();
    return { accepted: true };
  });
  const session = {
    id: 's1', agentKind, send,
    onEvent(next: (event: AgentEvent) => void) {
      listener = next;
      return () => { listener = null; };
    },
    isTurnRunning: () => false,
    abort: async () => {},
  };
  const controller = startGoalController({
    maker: { getSession: () => session } as unknown as Maker,
    getDb: () => { throw new Error('This test must not access a database'); },
    broadcastStatus: () => {},
  });
  await vi.advanceTimersByTimeAsync(0);
  if (viaIpc) {
    registerGoalHandlers();
    await host.goalHandlers.get(MAKER_INVOKE.GOAL_SET)!(null, { sessionId: 's1', objective: 'Finish the work' });
  } else {
    await controller.setGoal({ sessionId: 's1', objective: 'Finish the work', agentKind });
  }
  expect(send).toHaveBeenCalledTimes(1);
  return {
    controller, send,
    finishUser() {
      listener?.({ type: 'done', data: {}, turnOrigin: { kind: 'user' } } as AgentEvent);
    },
    finish(error?: Record<string, unknown>) {
      const emit = (event: unknown) => listener?.(event as AgentEvent);
      if (error) {
        emit({ type: 'error', source: agentKind, turnOrigin: { kind: 'goal' }, data: { isTerminal: true, ...error } });
      } else {
        emit({ type: 'tool_use', data: { name: 'read_file' } });
        emit({ type: 'text', data: { text: '{"goal_status":"continue","reason":"Work remains"}', isFinal: true } });
        emit({ type: 'done', data: {}, turnOrigin: { kind: 'goal' } });
      }
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  host.goals.clear();
  host.goalHandlers.clear();
  host.acquireGoalRoute.mockReset().mockImplementation(async () => () => {});
  host.goalInputBlocked.mockReset().mockReturnValue(false);
  host.row = { providerId: 'openai', model: 'gpt-6-astra', agentDeviceId: null, remoteHostId: null };
  const openai = getActiveCatalog().providers.find(p => p.id === 'openai')!;
  setCustomProviders([{ ...openai, id: 'work-account', auth: { ...openai.auth, native: 'codex' } }]);
  host.codex.mockReset();
  host.claudeSub.mockReset().mockResolvedValue({ fiveHour: { utilization: 100, resetsAt: RESET / 1000 } });
  host.claudeAccount.mockReset().mockReturnValue(null);
  host.claudeApiKey.mockReset().mockReturnValue(null);
  resetClaudeSessionRouteRegistryForTest();
  host.glm.mockReset();
  const snapshot = {
    primary: { usedPercent: 100, resetsAt: RESET / 1000 },
    credits: { hasCredits: true, unlimited: false, balance: '100' },
  };
  host.codex.mockResolvedValue({ ...snapshot, webSnapshot: snapshot });
});

describe('Goal continuation after ordinary input', () => {
  it.each(['overlap', 'ordinary-finishes-later', 'paused', 'stopped', 'occupied'] as const)('%s', async scenario => {
    const dispatches: string[] = [];
    let userRunning = false;
    let wakeOnProjection = (_id: string) => {};
    const userDispatchStarted = Promise.withResolvers<void>();
    const settleUserSend = Promise.withResolvers<void>();
    const coordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: (id, _message, _create, options) => withSendToSessionLock(id, async () => {
        await options.persistUserMessage?.onPersisted?.();
        dispatches.push('user');
        userRunning = true;
        userDispatchStarted.resolve();
        await settleUserSend.promise;
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      }),
      steerToAgent: async () => {},
      abortSession: async () => {},
      isTurnRunning: () => userRunning,
      hasPendingInteraction: () => false,
      getAgentKind: () => 'codex',
      getSdkSessionId: async () => undefined,
      createUserMessage: vi.fn<AgentInputCoordinatorDeps['createUserMessage']>(),
      touchUserSend: async () => {},
      emitProjection: ({ sessionId }) => {
        if (!coordinator.shouldQueueNewTurn(sessionId)) wakeOnProjection(sessionId);
      },
    });
    host.goalInputBlocked.mockImplementation(id => coordinator.shouldQueueNewTurn(id));
    const h = await start('codex', true);
    const dispatch = h.send.getMockImplementation()!;
    h.send.mockImplementation((message, options) => {
      dispatches.push('goal');
      return dispatch(message, options);
    });
    const wake = vi.fn((id: string) => { void h.controller.maybeContinueActiveGoal(id); });
    wakeOnProjection = wake;
    const continuationPreparing = vi.fn();
    const continuationAcquiredRoute = vi.fn();
    host.acquireGoalRoute.mockImplementation(acquireSendToSessionLock).mockImplementationOnce(async id => {
      continuationPreparing();
      await userDispatchStarted.promise;
      const release = await acquireSendToSessionLock(id);
      continuationAcquiredRoute();
      return release;
    });
    try {
      h.finish();
      await vi.advanceTimersByTimeAsync(200);
      expect(continuationPreparing).toHaveBeenCalledOnce();
      expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'active', turnsUsed: 1 });
      coordinator.enqueue('s1', {
        clientId: 'ordinary',
        text: 'Ordinary input',
        persistedContent: 'Ordinary input',
        workingDir: '/repo',
        model: 'gpt-6',
        effort: 'medium',
        permissionMode: 'default',
        chatMessage: {
          clientId: 'ordinary', role: 'user', content: 'Ordinary input', isStreaming: false,
          createdAt: new Date(NOW).toISOString(),
        },
        createOpts: {
          agentKind: 'codex', workingDir: '/repo', model: 'gpt-6', effort: 'medium',
          permissionMode: 'default', userPrompt: '', makerMemoryEnabled: false,
        },
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(dispatches).toEqual(['user']);
      expect(coordinator.shouldQueueNewTurn('s1')).toBe(true);
      expect(wake).not.toHaveBeenCalled();
      expect(continuationAcquiredRoute).not.toHaveBeenCalled();

      if (scenario === 'ordinary-finishes-later') {
        settleUserSend.resolve();
        await vi.advanceTimersByTimeAsync(500);
        expect(continuationAcquiredRoute).toHaveBeenCalledOnce();
        expect(dispatches).toEqual(['user']);
      }

      userRunning = false;
      coordinator.onTurnEvent('s1', 'done');
      h.finishUser();
      expect(wake).toHaveBeenCalledWith('s1');
      expect(coordinator.shouldQueueNewTurn('s1')).toBe(false);
      await vi.advanceTimersByTimeAsync(200);

      if (scenario !== 'ordinary-finishes-later') {
        expect(continuationAcquiredRoute).not.toHaveBeenCalled();
        expect(dispatches).toEqual(['user']);
        if (scenario === 'paused') {
          await host.goalHandlers.get(MAKER_INVOKE.GOAL_PAUSE)!(null, 's1');
        }
        if (scenario === 'stopped') {
          await h.controller.pauseGoal('s1', 'paused: stopped by user');
          coordinator.stop('s1');
        }
        if (scenario === 'occupied') coordinator.setInteractionLock('s1', 'approval', true);
        settleUserSend.resolve();
        await vi.advanceTimersByTimeAsync(500);
        expect(continuationAcquiredRoute).toHaveBeenCalledOnce();
      }

      if (scenario === 'paused' || scenario === 'stopped') {
        expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'paused', turnsUsed: 1 });
        expect(dispatches).toEqual(['user']);
        return;
      }
      if (scenario === 'occupied') {
        expect(dispatches).toEqual(['user']);
        const attempts = host.goalInputBlocked.mock.calls.length;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(host.goalInputBlocked).toHaveBeenCalledTimes(attempts);
        coordinator.setInteractionLock('s1', 'approval', false);
        await vi.advanceTimersByTimeAsync(500);
      }
      expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'active', turnsUsed: 1 });
      expect(dispatches).toEqual(['user', 'goal']);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(dispatches).toEqual(['user', 'goal']);
    } finally {
      userDispatchStarted.resolve();
      settleUserSend.resolve();
    }
  });
});

afterEach(async () => {
  await resetGoalController();
  resetClaudeSessionRouteRegistryForTest();
  setCustomProviders([]);
  vi.useRealTimers();
});

describe('ChatGPT goal admission', () => {
  it.each([
    { agent: 'codex', provider: 'openai' },
    { agent: 'claude-code', provider: 'openai' },
    { agent: 'pi', provider: 'openai' },
    { agent: 'codex', provider: 'work-account' },
  ] as const)('lets the provider admit the next $agent turn on $provider despite advisory quota', async ({ agent, provider }) => {
    host.row.providerId = provider;
    const h = await start(agent);
    h.finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'active', usageResetAt: null });
    expect(h.send).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['at 7:50 PM', 20],
    ['in 50 minutes', 20],
    ['at Dec 21st, 2026 7:50 PM', 21],
  ] as const)('resumes a custom Codex gateway goal on "Try again %s"', async (hint, day) => {
    const now = new Date(2026, 11, 20, 19, 0).getTime();
    vi.setSystemTime(now);
    const provider = buildUserProvider({ id: 'gateway-a', name: 'Gateway A', runtimes: { codex: {
      baseUrl: 'https://gateway.invalid/v1', wireProtocol: 'openai-responses',
      models: [{ id: 'model-a', name: 'Model A' }],
    } } });
    setCustomProviders([provider]);
    host.row.providerId = provider.id;
    host.row.model = 'model-a';
    const h = await start('codex', true);
    h.finish({ codexErrorInfo: 'usageLimitExceeded', message: `429 usage_limit_reached: Try again ${hint}.` });
    const resetAt = new Date(2026, 11, day, 19, 50).getTime();
    await vi.advanceTimersByTimeAsync(resetAt - now - 1);
    expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: resetAt });
    expect(h.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.send).toHaveBeenCalledTimes(2);
  });

  it.each(['agentDeviceId', 'remoteHostId'] as const)(
    'resumes a remote custom Codex gateway goal on a zoned reset hint over %s',
    async field => {
      const now = Date.parse('2026-12-23T19:40:00Z');
      vi.setSystemTime(now);
      const provider = buildUserProvider({ id: 'gateway-a', name: 'Gateway A', runtimes: { codex: {
        baseUrl: 'https://gateway.invalid/v1', wireProtocol: 'openai-responses',
        models: [{ id: 'model-a', name: 'Model A' }],
      } } });
      setCustomProviders([provider]);
      host.row.providerId = provider.id;
      host.row.model = 'model-a';
      host.row[field] = 'other-computer';
      const resetAt = Date.parse('2026-12-23T19:50:00Z');
      const h = await start('codex', true);
      h.finish({
        codexErrorInfo: 'usageLimitExceeded', errorStatus: 429,
        message: 'HTTP 429 usage_limit_reached: try again at 7:50 PM (UTC)',
      });
      await vi.advanceTimersByTimeAsync(resetAt - now - 1);
      expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: resetAt });
      expect(h.send).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.send).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['agentDeviceId', 'remoteHostId'] as const)(
    'does not trust an unzoned reset hint on a remote custom Codex gateway goal over %s',
    async field => {
      const now = Date.parse('2026-12-23T19:40:00Z');
      vi.setSystemTime(now);
      const provider = buildUserProvider({ id: 'gateway-a', name: 'Gateway A', runtimes: { codex: {
        baseUrl: 'https://gateway.invalid/v1', wireProtocol: 'openai-responses',
        models: [{ id: 'model-a', name: 'Model A' }],
      } } });
      setCustomProviders([provider]);
      host.row.providerId = provider.id;
      host.row.model = 'model-a';
      host.row[field] = 'other-computer';
      const h = await start('codex', true);
      h.finish({
        codexErrorInfo: 'usageLimitExceeded', errorStatus: 429,
        message: 'HTTP 429 usage_limit_reached: try again at 7:50 PM',
      });
      await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
      expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: null });
      expect(h.send).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps a genuine rejection and its exhausted-window reset despite available credits', async () => {
    const h = await start();
    h.finish({ codexErrorInfo: 'usageLimitExceeded', message: 'Usage limit reached' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: RESET });
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it.each(['248ms', '1.5s'])('waits at least 60 seconds before resuming after a short %s reset hint', async (hint) => {
    const h = await start();
    h.finish({ message: `Too many requests. Try again in ${hint}.`, errorStatus: 429 });
    await vi.advanceTimersByTimeAsync(1);
    expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: NOW + 60_000 });
    expect(h.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(59_998);
    expect(h.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.send).toHaveBeenCalledTimes(2);
  });

  it('keeps waiting for a reset hint longer than 60 seconds', async () => {
    const h = await start();
    h.finish({ message: 'Too many requests. Try again in 5 minutes.', errorStatus: 429 });
    await vi.advanceTimersByTimeAsync(1);
    expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: NOW + 5 * 60_000 });
    expect(h.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 2);
    expect(h.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.send).toHaveBeenCalledTimes(2);
  });

  it('leaves a rejection without a trustworthy reset stopped instead of retrying from credit data', async () => {
    host.codex.mockResolvedValue({ primary: { usedPercent: 10, resetsAt: RESET / 1000 }, credits: { hasCredits: true, unlimited: false } });
    const h = await start();
    h.finish({ codexErrorInfo: 'usageLimitExceeded', message: 'Usage limit reached' });
    await vi.advanceTimersByTimeAsync(86400000);
    expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: null });
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it('retains proactive quota handling for other subscription families', async () => {
    host.row.providerId = 'anthropic';
    const h = await start('claude-code');
    h.finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: RESET });
    expect(h.send).toHaveBeenCalledTimes(1);
  });
});

describe('Zhipu Coding Plan goal recovery', () => {
  const provider = buildUserProvider({ id: 'my-plan', name: 'My Plan', runtimes: { 'claude-code': {
    baseUrl: 'https://open.bigmodel.cn/api/anthropic', wireProtocol: 'anthropic-messages',
    models: [{ id: 'glm-5.3-flash', name: 'GLM' }],
  } } });
  const weeklyResetAt = NOW + 120_000;
  const quotaError = { message: '[1308][已达到 5 小时的使用上限。]', errorStatus: 429 };

  beforeEach(() => {
    setCustomProviders([provider]);
    host.row.providerId = provider.id;
    host.row.model = 'glm-5.3-flash';
    host.glm.mockResolvedValue({ status: 'ready', stale: false, snapshot: {
      kind: 'zhipu-coding-plan-quota', noPlan: false, level: null, fetchedAt: NOW,
      fiveHour: { usedPercent: 100, resetsAt: NOW + 60_000 },
      weekly: { usedPercent: 100, resetsAt: weeklyResetAt },
    } });
  });

  it('waits for the latest exhausted plan window after a 1308 error', async () => {
    const h = await start('claude-code');
    h.finish(quotaError);
    await vi.advanceTimersByTimeAsync(1);
    expect(host.glm).toHaveBeenCalledWith({ providerId: provider.id, agent: 'claude-code', forceRefresh: true }, 'after-limit');
    expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: weeklyResetAt });
    await vi.advanceTimersByTimeAsync(weeklyResetAt - Date.now() - 1);
    expect(h.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.send).toHaveBeenCalledTimes(2);
  });

  it.each(['agentDeviceId', 'remoteHostId'] as const)('does not read local plan usage for a goal with %s', async field => {
    host.row[field] = 'other-computer';
    const h = await start('claude-code');
    h.finish(quotaError);
    await vi.advanceTimersByTimeAsync(weeklyResetAt - Date.now());
    expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: null });
    expect(host.glm).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenCalledTimes(1);
  });
});

describe('OpenCode Go goal recovery', () => {
  const fiveHours = 5 * 60 * 60 * 1000;
  const month = 30 * 24 * 60 * 60 * 1000;
  const rolling = { id: 'rolling', limited: true, usedPercent: 100, resetsAt: NOW + 43 * 60_000 } as const;
  const goError = { message: 'Go usage limit exceeded', errorStatus: 429 };

  beforeEach(() => {
    const provider = buildUserProvider({ id: 'my-go', name: 'My Go', runtimes: { pi: {
      baseUrl: 'https://opencode.ai/zen/go/v1', wireProtocol: 'openai-chat',
      models: [{ id: 'go-model', name: 'Go model' }],
    } } });
    setCustomProviders([provider]);
    host.row.providerId = provider.id;
    host.row.model = 'go-model';
    host.go.mockReset();
  });

  function quota(windows: OpenCodeGoUsageSnapshot['windows'], stale = false) {
    host.go.mockResolvedValue({
      status: 'ready', stale, snapshot: { kind: 'opencode-go-quota', fetchedAt: NOW, windows },
    });
  }

  it('waits for the rolling reset on the selected connection and sends the next goal turn once', async () => {
    quota([rolling, { id: 'weekly', limited: false, usedPercent: 42, resetsAt: RESET }]);
    const h = await start('pi');
    h.finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(host.go).not.toHaveBeenCalled();
    h.finish(goError);
    await vi.advanceTimersByTimeAsync(rolling.resetsAt - Date.now() - 1);
    expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: rolling.resetsAt });
    expect(host.go).toHaveBeenCalledWith({ providerId: 'my-go', agent: 'pi' }, 'after-limit');
    expect(h.send).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'active', usageResetAt: null });
    expect(h.send).toHaveBeenCalledTimes(3);
  });

  it('waits for all limited windows even when the monthly reset exceeds one native timer', async () => {
    quota([rolling, { id: 'monthly', limited: true, usedPercent: 99.9, resetsAt: NOW + month }]);
    const h = await start('pi');
    h.finish(goError);
    await vi.advanceTimersByTimeAsync(month - 1);
    expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: NOW + month });
    expect(h.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.send).toHaveBeenCalledTimes(2);
  });

  it('reads the rejecting engine’s Go connection when the goal was created on another engine', async () => {
    quota([rolling]);
    const h = await start('pi');
    const saved = host.goals.get('s1')!;
    host.goals.set('s1', { ...saved, agentKind: 'codex' });
    h.finish(goError);
    await vi.advanceTimersByTimeAsync(1);
    expect(host.go).toHaveBeenCalledWith({ providerId: 'my-go', agent: 'pi' }, 'after-limit');
    expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: rolling.resetsAt });
  });

  it.each([
    { reason: 'missing reset', windows: [rolling, { ...rolling, id: 'weekly' as const, resetsAt: null }] },
    { reason: 'expired reset', windows: [{ ...rolling, resetsAt: NOW }] },
    { reason: 'stale snapshot', windows: [rolling], stale: true },
    { reason: 'ordinary rate limit', windows: [{ ...rolling, limited: false }] },
  ])('keeps manual recovery with a $reason despite a generic retry hint', async ({ windows, stale }) => {
    quota(windows, stale);
    const h = await start('pi');
    h.finish({ message: 'Too many requests. Try again in 30s', errorStatus: 429 });
    await vi.advanceTimersByTimeAsync(fiveHours);
    expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: null });
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it('does not schedule a remote goal against a local connection with the same id', async () => {
    host.row.agentDeviceId = 'other-computer';
    quota([rolling]);
    const h = await start('pi');
    h.finish(goError);
    await vi.advanceTimersByTimeAsync(fiveHours);
    expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: null });
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(host.go).not.toHaveBeenCalled();
  });
});

describe('Goal startup readiness', () => {
  it('releases a queued query when Goal starts, independently of Scheduler readiness', async () => {
    let finished = false;
    const pending = waitForGoalController().then(controller => { finished = true; return controller; });
    await Promise.resolve();
    expect(finished).toBe(false);
    const { controller } = await start();
    expect(await pending).toBe(controller);
  });

  it('rejects an old owner waiter on reset and allows a new waiter to reach the next controller', async () => {
    const rejected = expect(waitForGoalController()).rejects.toMatchObject({ name: 'GoalControllerDisposedError' });
    await resetGoalController();
    await rejected;
    const pending = waitForGoalController();
    const { controller } = await start();
    expect(await pending).toBe(controller);
  });

  it('times out without dispatching late work when startup never completes', async () => {
    const pending = waitForGoalController();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await pending).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    const { controller } = await start();
    expect(await waitForGoalController()).toBe(controller);
  });
});

describe('Claude Code Goal xd gateway quota routing', () => {
  const xdResetAt = NOW + 3_600_000;
  const xdResetIso = new Date(xdResetAt).toISOString();
  const thirdPartyProvider = buildUserProvider({
    id: 'custom-deepseek',
    name: 'DeepSeek API',
    auth: { method: 'apiKey' },
    runtimes: {
      'claude-code': {
        baseUrl: 'https://api.deepseek.invalid/anthropic',
        wireProtocol: 'anthropic-messages',
        models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
      },
    },
  });

  beforeEach(() => {
    setCustomProviders([thirdPartyProvider]);
    host.claudeAccount.mockReturnValue({ spend: 100, maxBudget: 100, budgetResetAt: xdResetIso });
    host.claudeSub.mockResolvedValue({ fiveHour: { utilization: 10, resetsAt: RESET / 1000 } });
  });

  it('pauses on exhausted xd quota when Claude Code routes explicitly via xd or implicitly via gateway key', async () => {
    host.row.providerId = 'xd';
    host.row.model = 'claude-sonnet-4-5';
    const explicit = await start('claude-code');
    explicit.finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(await explicit.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: xdResetAt });
    expect(explicit.send).toHaveBeenCalledTimes(1);

    await resetGoalController();
    host.goals.clear();
    host.row.providerId = null;
    host.claudeApiKey.mockReturnValue('sk-xd-gateway');
    const implicit = await start('claude-code');
    implicit.finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(await implicit.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: xdResetAt });
    expect(implicit.send).toHaveBeenCalledTimes(1);
  });

  it('does not block third-party API-key providers or local Claude OAuth subscriptions on exhausted xd quota', async () => {
    host.claudeAccount.mockReturnValue({ spend: 100, maxBudget: 100, budgetResetAt: null });
    host.row.providerId = thirdPartyProvider.id;
    host.row.model = 'deepseek-chat';
    recordClaudeSessionRoute('s1', 'gateway');
    const custom = await start('claude-code');
    custom.finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(await custom.controller.getStatus('s1')).toMatchObject({ status: 'active', turnsUsed: 1, usageResetAt: null });
    expect(custom.send).toHaveBeenCalledTimes(2);

    await resetGoalController();
    host.goals.clear();
    resetClaudeSessionRouteRegistryForTest();
    host.row.providerId = null;
    host.row.model = 'claude-sonnet-4-5';
    host.claudeApiKey.mockReturnValue(null);
    const localOAuth = await start('claude-code');
    localOAuth.finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(await localOAuth.controller.getStatus('s1')).toMatchObject({ status: 'active', turnsUsed: 1, usageResetAt: null });
    expect(localOAuth.send).toHaveBeenCalledTimes(2);

    await resetGoalController();
    host.goals.clear();
    host.row.providerId = null;
    host.claudeApiKey.mockReturnValue('sk-xd-gateway');
    recordClaudeSessionRoute('s1', 'subscription');
    const observedSub = await start('claude-code');
    observedSub.finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(await observedSub.controller.getStatus('s1')).toMatchObject({ status: 'active', turnsUsed: 1, usageResetAt: null });
    expect(observedSub.send).toHaveBeenCalledTimes(2);
  });

  it('still enforces exhausted local Claude subscription quota for implicit OAuth sessions', async () => {
    host.row.providerId = null;
    host.row.model = 'claude-sonnet-4-5';
    host.claudeApiKey.mockReturnValue(null);
    host.claudeSub.mockResolvedValue({ fiveHour: { utilization: 100, resetsAt: RESET / 1000 } });
    const h = await start('claude-code');
    h.finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', usageResetAt: RESET });
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it('re-evaluates current route when switching provider or account mid-goal without sticking to stale route cache', async () => {
    host.row.providerId = 'xd';
    host.row.model = 'claude-sonnet-4-5';
    recordClaudeSessionRoute('s1', 'gateway');
    const h = await start('claude-code');

    host.row.providerId = thirdPartyProvider.id;
    host.row.model = 'deepseek-chat';
    h.finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'active', turnsUsed: 1, usageResetAt: null });
    expect(h.send).toHaveBeenCalledTimes(2);

    host.row.providerId = 'xd';
    host.row.model = 'claude-sonnet-4-5';
    h.finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'usageLimited', turnsUsed: 2, usageResetAt: xdResetAt });
    expect(h.send).toHaveBeenCalledTimes(2);

    await resetGoalController();
    host.goals.clear();
    host.row.providerId = null;
    host.claudeApiKey.mockReturnValue('sk-xd-gateway');
    recordClaudeSessionRoute('s1', 'gateway');
    const switchedAccount = await start('claude-code');
    host.claudeApiKey.mockReturnValue(null);
    switchedAccount.finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(await switchedAccount.controller.getStatus('s1')).toMatchObject({ status: 'active', turnsUsed: 1, usageResetAt: null });
    expect(switchedAccount.send).toHaveBeenCalledTimes(2);
  });

  it.each([
    { label: 'without xd key while local Claude subscription is exhausted', hasXdKey: false },
    { label: 'with xd key while xd budget is exhausted', hasXdKey: true },
  ])('does not gate an empty-providerId session implicitly bridged to a third-party provider ($label)', async ({ hasXdKey }) => {
    setCustomProviderKeyReader((id) => (id === thirdPartyProvider.id ? 'sk-third-party-fixture' : null));
    setProviderViewsReader(async () => buildRegistry(getActiveCatalog(), { [thirdPartyProvider.id]: true }));
    try {
      host.row.providerId = null;
      host.row.model = 'deepseek-chat';
      host.claudeApiKey.mockReturnValue(hasXdKey ? 'sk-xd-gateway' : null);
      host.claudeSub.mockResolvedValue({ fiveHour: { utilization: 100, resetsAt: RESET / 1000 } });
      if (!hasXdKey) host.claudeAccount.mockReturnValue(null);

      const resolved = await resolveImplicitLocalBridgeRouteResolution(host.row.model, 'claude-code');
      expect(resolved).toMatchObject({
        kind: 'route',
        route: { providerId: thirdPartyProvider.id, apiKey: 'sk-third-party-fixture' },
      });

      const h = await start('claude-code');
      h.finish();
      await vi.advanceTimersByTimeAsync(200);
      expect(await h.controller.getStatus('s1')).toMatchObject({ status: 'active', turnsUsed: 1, usageResetAt: null });
      expect(h.send).toHaveBeenCalledTimes(2);
      expect(host.claudeSub).not.toHaveBeenCalled();
      expect(host.claudeAccount).not.toHaveBeenCalled();
    } finally {
      setProviderViewsReader(async () => []);
      setCustomProviderKeyReader(() => null);
    }
  });
});
