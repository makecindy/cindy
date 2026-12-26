import { describe, expect, it, vi } from 'vitest';
import {
  Maker,
  Session,
  type AgentEvent,
  type AgentSessionHandle,
  type BaseAgent,
  type SessionMeta,
  type SessionStorage,
  type StartSessionOptions,
} from '@cindy/maker-core';
import { createAsyncQueue } from '../../../../../../packages/maker-core/src/agents/shared/async-queue.js';

import {
  botRuntimeRefreshNeedsReplacement,
  closeBotRuntimeIfIdle,
  createBotCompactRuntimeRefreshCoordinator,
  prepareBotCapabilityEpochBeforeSend,
  refreshBotRuntimeAfterModelSelection,
  replaceBotRuntimeAfterPreflight,
  type BotCompactRuntimeSession,
} from '../botCompactRuntimeRefresh';

describe('profile refresh after model selection', () => {
  it.each([true, false])('keeps the newly bootstrapped handle alive (prior handle: %s)', async (hadRuntime) => {
    let current = hadRuntime ? createSession().session : undefined;
    const next = createSession('bot-session', 'new-codex-thread').session;
    const refresh = vi.fn(async () => 'refreshed' as const);
    await expect(refreshBotRuntimeAfterModelSelection({
      current: () => current,
      select: async () => { current = next; },
      refresh,
    })).resolves.toBe('not-bot');
    expect(current).toBe(next);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('keeps a busy selection queued until the safe boundary', async () => {
    const runtime = createSession();
    runtime.setRunning(true);
    const refresh = vi.fn(async () => 'refreshed' as const);
    const coordinator = createBotCompactRuntimeRefreshCoordinator({ hasPendingInteraction: () => false, refresh });
    await expect(refreshBotRuntimeAfterModelSelection({
      current: () => runtime.session,
      select: async () => {},
      refresh: async (session) => {
        coordinator.noteBoundary(session);
        return coordinator.attempt(session);
      },
    })).resolves.toBe('deferred');
    expect(refresh).not.toHaveBeenCalled();
    runtime.setRunning(false);
    await expect(coordinator.attempt(runtime.session)).resolves.toBe('refreshed');
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('does not refresh or close the current handle when switching fails', async () => {
    const runtime = createSession();
    const refresh = vi.fn(async () => 'refreshed' as const);
    await expect(refreshBotRuntimeAfterModelSelection({
      current: () => runtime.session,
      select: async () => { throw new Error('provider unavailable'); },
      refresh,
    })).rejects.toThrow('provider unavailable');
    expect(refresh).not.toHaveBeenCalled();
  });
});

function createSession(id = 'bot-session', instanceId = 'runtime-1') {
  let running = false;
  let turnActive = false;
  let backgroundTasks = 0;
  let pendingContinuations = 0;
  const session: BotCompactRuntimeSession = {
    id,
    instanceId,
    isTurnRunning: () => running,
    getTurnControlSnapshot: () => ({ active: turnActive }),
    countPendingWakeContinuations: () => pendingContinuations,
    listBackgroundTasks: () => Array.from({ length: backgroundTasks }),
  };
  return {
    session,
    setPendingContinuations: (value: number) => { pendingContinuations = value; },
    setRunning: (value: boolean) => { running = value; },
    setTurnActive: (value: boolean) => { turnActive = value; },
    setBackgroundTasks: (value: number) => { backgroundTasks = value; },
  };
}

describe('Bot compact runtime refresh coordinator', () => {
  it.each([false, true])('waits for the accepted turn terminal before applying the saved profile (close retry: %s)', async retryClose => {
    let row: SessionMeta | null = null;
    const storage: SessionStorage = {
      create: async meta => (row = { ...meta, createdAt: 1, updatedAt: 1 }),
      get: async () => row,
      list: async () => row ? [row] : [],
      update: async (_, patch) => (row = { ...row!, ...patch }),
      compareAndClearSdkSessionId: async () => false,
      delete: async () => { row = null; },
    };
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
    const turns: string[] = [];
    const queue = createAsyncQueue<AgentEvent>();
    const nextQueue = createAsyncQueue<AgentEvent>();
    const close = vi.fn(async () => {});
    if (retryClose) close.mockRejectedValueOnce(new Error('transport close failed'));
    let running = false;
    const startSession = vi.fn(async (opts: StartSessionOptions): Promise<AgentSessionHandle> => {
      const events = opts.resumeSessionId ? nextQueue : queue;
      return {
        id: 'history', agentKind: 'claude-code', model: 'model',
        send: async () => { running = true; turns.push(opts.botProfileContextPrompt!); },
        steer: async () => {}, abort: async () => {}, setInteractionResolver() {},
        getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
        close: async () => { await close(); events.end(); },
        events: () => events, isTurnRunning: () => running,
      };
    });
    const agent = { kind: 'claude-code', capabilities: { sameTurnSteer: { supported: true } }, startSession,
      filterActiveSkillCommands: (result: unknown) => result, dispose: async () => {} } as unknown as BaseAgent;
    const maker = new Maker({ agents: { 'claude-code': agent }, storage, logger });
    const opts = { id: 'bot', agentKind: 'claude-code' as const, workingDir: process.cwd(), model: 'model' };
    const session = await maker.createSession({ ...opts, botProfileContextPrompt: 'original' });
    const seen: AgentEvent[] = [];
    const preflight = vi.fn(async () => botRuntimeRefreshNeedsReplacement({
      runtimeEpochBaseline: true, runtimeEpochChanged: true,
    }));
    const coordinator = createBotCompactRuntimeRefreshCoordinator({
      hasPendingInteraction: () => false,
      refresh: async () => {
        const replacement = await replaceBotRuntimeAfterPreflight({
          preflight,
          isCurrentOwner: () => maker.getSession(session.id) === session,
          isIdle: () => !session.isTurnRunning(),
          closeIfIdle: () => closeBotRuntimeIfIdle(maker, session),
          bootstrap: () => maker.createSession({ ...opts, resumeSessionId: 'history', botProfileContextPrompt: 'saved' }),
        });
        return replacement ? 'refreshed' : 'not-bot';
      },
    });
    let activeAtDone: boolean | undefined;
    const refreshed = new Promise<string>(resolve => {
      session.onEvent(event => {
        seen.push(event);
        if (event.type === 'done') {
          activeAtDone = session.getTurnControlSnapshot().active;
          resolve(coordinator.attempt(session));
        }
      });
    });
    try {
      await session.send('edit once');
      running = false;
      expect(session.isTurnRunning()).toBe(false);
      expect(session.getTurnControlSnapshot().active).toBe(true);
      coordinator.noteBoundary(session);
      const result = await coordinator.attempt(session);
      expect(preflight).not.toHaveBeenCalled();
      expect(seen).toEqual([]);
      expect(result).toBe('deferred');
      expect(coordinator.hasPending(session.id, session)).toBe(true);
      expect(close).not.toHaveBeenCalled();
      expect(startSession).toHaveBeenCalledOnce();
      queue.push({ type: 'text', data: { text: 'saved result', isFinal: true } });
      queue.push({ type: 'done', data: { status: 'completed', result: 'saved result' } });
      const outcome = await refreshed;
      expect(activeAtDone).toBe(false);
      expect(preflight).toHaveBeenCalledOnce();
      if (retryClose) {
        expect(outcome).toBe('deferred');
        expect(session.getStatus()).toBe('error');
        expect(maker.getSession(session.id)).toBe(session);
        expect(coordinator.hasPending(session.id, session)).toBe(true);
        expect(startSession).toHaveBeenCalledOnce();
        await expect(prepareBotCapabilityEpochBeforeSend(session, {
          readSession: async () => ({ role: 'canonical', source: 'bot', status: 'active', workingDir: opts.workingDir }),
          preflight,
          coordinator,
        })).resolves.toBe('refreshed');
      } else {
        expect(outcome).toBe('refreshed');
      }
      expect(seen.map(event => event.type)).toEqual(['text', 'done']);
      expect(seen[1].data).toMatchObject({ status: 'completed', result: 'saved result' });
      expect(coordinator.hasPending(session.id)).toBe(false);
      expect(preflight).toHaveBeenCalledTimes(retryClose ? 2 : 1);
      expect(close).toHaveBeenCalledTimes(retryClose ? 2 : 1);
      expect(startSession).toHaveBeenCalledTimes(2);
      const next = maker.getSession(session.id)!;
      expect(next).not.toBe(session);
      const completed = new Promise<AgentEvent>(resolve => next.onEvent(resolve));
      await next.send('next');
      running = false;
      nextQueue.push({ type: 'done', data: { status: 'completed' } });
      await expect(completed).resolves.toMatchObject({ type: 'done', data: { status: 'completed' } });
      expect(turns).toEqual(['original', 'saved']);
    } finally {
      await maker.closeSession(session.id);
    }
  });

  it.each(['refreshed', 'deferred'])('retries once when idle overlaps a deferred refresh (%s)', async outcome => {
    const { session } = createSession();
    let finish!: (outcome: 'deferred') => void;
    const refresh = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue(outcome);
    const coordinator = createBotCompactRuntimeRefreshCoordinator({ hasPendingInteraction: () => false, refresh });
    coordinator.noteBoundary(session);
    const first = coordinator.attempt(session);
    const terminal = coordinator.attempt(session);
    const idle = coordinator.attempt(session);
    finish('deferred');
    await expect(Promise.all([first, terminal, idle])).resolves.toEqual(['deferred', outcome, outcome]);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(coordinator.hasPending(session.id)).toBe(outcome === 'deferred');
  });

  it('does not bootstrap or defer a retired instance when the conditional close loses ownership', async () => {
    let current = true;
    const bootstrap = vi.fn();
    await expect(replaceBotRuntimeAfterPreflight({
      preflight: async () => true,
      isCurrentOwner: () => current,
      isIdle: () => true,
      closeIfIdle: async () => { current = false; return false; },
      bootstrap,
    })).rejects.toThrow('owner changed');
    expect(bootstrap).not.toHaveBeenCalled();
  });

  it('keeps the live runtime open when frozen resource preflight fails', async () => {
    const calls: string[] = [];
    await expect(replaceBotRuntimeAfterPreflight({
      preflight: async () => {
        calls.push('preflight');
        throw Object.assign(new Error('resource drift'), {
          code: 'BOT_RUNTIME_RESOURCE_DRIFT',
        });
      },
      isCurrentOwner: () => true,
      closeIfIdle: async () => { calls.push('close'); return true; },
      bootstrap: async () => { calls.push('bootstrap'); },
    })).rejects.toMatchObject({ code: 'BOT_RUNTIME_RESOURCE_DRIFT' });
    expect(calls).toEqual(['preflight']);
  });

  it('rechecks ownership after preflight and swaps only in the safe order', async () => {
    const calls: string[] = [];
    await expect(replaceBotRuntimeAfterPreflight({
      preflight: async () => { calls.push('preflight'); return true; },
      isCurrentOwner: () => {
        calls.push('owner');
        return true;
      },
      closeIfIdle: async () => { calls.push('close'); return true; },
      bootstrap: async () => {
        calls.push('bootstrap');
        return 'new-runtime';
      },
    })).resolves.toBe('new-runtime');
    expect(calls).toEqual(['preflight', 'owner', 'close', 'bootstrap']);

    await expect(replaceBotRuntimeAfterPreflight({
      preflight: async () => true,
      isCurrentOwner: () => false,
      closeIfIdle: async () => { throw new Error('must not close'); },
      bootstrap: async () => 'unreachable',
    })).rejects.toThrow('owner changed');
  });

  it('keeps the live runtime when the preflight reports an unchanged epoch', async () => {
    const calls: string[] = [];
    await expect(replaceBotRuntimeAfterPreflight({
      preflight: async () => { calls.push('preflight'); return false; },
      isCurrentOwner: () => { calls.push('owner'); return true; },
      isIdle: () => true,
      closeIfIdle: async () => { calls.push('close'); return true; },
      bootstrap: async () => { calls.push('bootstrap'); return 'new-runtime'; },
    })).resolves.toBeNull();
    expect(calls).toEqual(['preflight']);
  });

  it('waits for the final idle boundary instead of refreshing at compact_boundary', async () => {
    const h = createSession();
    let hasInteraction = false;
    const refresh = vi.fn(async () => 'refreshed' as const);
    const coordinator = createBotCompactRuntimeRefreshCoordinator({
      hasPendingInteraction: () => hasInteraction,
      refresh,
      now: () => 100,
    });

    h.setRunning(true);
    coordinator.noteBoundary(h.session);
    expect(refresh).not.toHaveBeenCalled();
    await expect(coordinator.attempt(h.session)).resolves.toBe('deferred');

    h.setRunning(false);
    hasInteraction = true;
    await expect(coordinator.attempt(h.session)).resolves.toBe('deferred');
    hasInteraction = false;
    h.setBackgroundTasks(1);
    await expect(coordinator.attempt(h.session)).resolves.toBe('deferred');

    h.setBackgroundTasks(0);
    await expect(coordinator.attempt(h.session)).resolves.toBe('refreshed');
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(coordinator.hasPending(h.session.id)).toBe(false);
  });

  it('retains a profile refresh when the provider goes idle before the terminal event', async () => {
    const h = createSession();
    const refresh = vi.fn(async () => 'refreshed' as const);
    const coordinator = createBotCompactRuntimeRefreshCoordinator({
      hasPendingInteraction: () => false,
      refresh,
    });
    h.setRunning(true);
    h.setTurnActive(true);
    coordinator.noteBoundary(h.session);
    await expect(coordinator.attempt(h.session)).resolves.toBe('deferred');

    h.setRunning(false);
    await expect(coordinator.attempt(h.session)).resolves.toBe('deferred');
    expect(coordinator.hasPending(h.session.id, h.session)).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
    h.setBackgroundTasks(1);
    expect(coordinator.isBlockedOnlyByBackgroundTasks(h.session)).toBe(false);
    h.setBackgroundTasks(0);

    h.setTurnActive(false);
    await expect(coordinator.attempt(h.session)).resolves.toBe('refreshed');
    expect(coordinator.hasPending(h.session.id)).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('only wakes input for the current idle boundary when background work prevents replacement', async () => {
    const runtime = createSession();
    const { session } = runtime;
    const onReady = vi.fn();
    const refresh = vi.fn(async () => 'refreshed' as const);
    let interaction = false;
    const coordinator = createBotCompactRuntimeRefreshCoordinator({
      hasPendingInteraction: () => interaction, refresh, onReady,
    });
    runtime.setBackgroundTasks(1);
    coordinator.noteBoundary(session);
    runtime.setTurnActive(true);
    await expect(coordinator.attempt(session)).resolves.toBe('deferred');
    runtime.setTurnActive(false);
    interaction = true;
    await expect(coordinator.attempt(session)).resolves.toBe('deferred');
    interaction = false;
    await expect(coordinator.attemptForSend(session)).resolves.toBe('deferred');
    const stale = coordinator.attempt(session);
    coordinator.noteBoundary(session);
    await stale;
    expect(onReady).not.toHaveBeenCalled();

    await expect(coordinator.attempt(session)).resolves.toBe('deferred');
    expect(onReady).toHaveBeenCalledExactlyOnceWith(session.id);
    expect(refresh).not.toHaveBeenCalled();
    runtime.setBackgroundTasks(0);
    await expect(coordinator.attempt(session)).resolves.toBe('refreshed');
    expect(refresh).toHaveBeenCalledOnce();
    expect(coordinator.hasPending(session.id)).toBe(false);
  });

  it('is scoped to the exact runtime instance and ignores late events from the old one', async () => {
    const oldRuntime = createSession('bot-session', 'runtime-old');
    const replacement = createSession('bot-session', 'runtime-new');
    const refresh = vi.fn(async () => 'refreshed' as const);
    const coordinator = createBotCompactRuntimeRefreshCoordinator({
      hasPendingInteraction: () => false,
      refresh,
    });

    coordinator.noteBoundary(oldRuntime.session);
    await expect(coordinator.attempt(replacement.session)).resolves.toBe('not-bot');
    expect(refresh).not.toHaveBeenCalled();
    await expect(coordinator.attempt(oldRuntime.session)).resolves.toBe('refreshed');
  });

  it('deduplicates concurrent settle signals and keeps a failed refresh pending for retry', async () => {
    const h = createSession();
    let resolveRefresh!: (value: 'refreshed') => void;
    const refresh = vi.fn(() => new Promise<'refreshed'>((resolve) => {
      resolveRefresh = resolve;
    }));
    const coordinator = createBotCompactRuntimeRefreshCoordinator({
      hasPendingInteraction: () => false,
      refresh,
    });
    coordinator.noteBoundary(h.session);

    const first = coordinator.attempt(h.session);
    const second = coordinator.attempt(h.session);
    expect(refresh).toHaveBeenCalledTimes(1);
    resolveRefresh('refreshed');
    await expect(Promise.all([first, second])).resolves.toEqual(['refreshed', 'refreshed']);

    const retry = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce('refreshed');
    const retryCoordinator = createBotCompactRuntimeRefreshCoordinator({
      hasPendingInteraction: () => false,
      refresh: retry,
    });
    retryCoordinator.noteBoundary(h.session);
    await expect(retryCoordinator.attempt(h.session)).resolves.toBe('deferred');
    expect(retryCoordinator.hasPending(h.session.id)).toBe(true);
    await expect(retryCoordinator.attempt(h.session)).resolves.toBe('refreshed');
    expect(retryCoordinator.hasPending(h.session.id)).toBe(false);
  });

  it.each([false, true])('wakes after rebuilding a closed runtime only when no newer epoch is pending (%s)', async (newerEpoch) => {
    const oldRuntime = createSession();
    const replacement = createSession(oldRuntime.session.id, 'replacement');
    const onReady = vi.fn();
    const coordinator = createBotCompactRuntimeRefreshCoordinator({
      hasPendingInteraction: () => false,
      refresh: async session => {
        coordinator.clearForClosedSession(session);
        if (newerEpoch) coordinator.noteBoundary(replacement.session);
        return 'refreshed';
      },
      onReady,
    });
    coordinator.noteBoundary(oldRuntime.session);
    await expect(coordinator.attempt(oldRuntime.session)).resolves.toBe('refreshed');
    expect(coordinator.hasPending(oldRuntime.session.id)).toBe(newerEpoch);
    expect(onReady.mock.calls).toEqual(newerEpoch ? [] : [[oldRuntime.session.id]]);
  });

  it('clears only the matching closed runtime', () => {
    const oldRuntime = createSession('bot-session', 'runtime-old');
    const otherRuntime = createSession('bot-session', 'runtime-new');
    const coordinator = createBotCompactRuntimeRefreshCoordinator({
      hasPendingInteraction: () => false,
      refresh: async () => 'refreshed',
    });
    coordinator.noteBoundary(oldRuntime.session);
    coordinator.clearForClosedSession(otherRuntime.session);
    expect(coordinator.hasPending(oldRuntime.session.id)).toBe(true);
    coordinator.clearForClosedSession(oldRuntime.session);
    expect(coordinator.hasPending(oldRuntime.session.id)).toBe(false);
  });
});

describe('capability refresh input admission', () => {
  const botChat = { role: 'canonical', source: 'bot', status: 'active', workingDir: '/virtual/bot' };

  it('keeps a send temporarily deferred when a permission card opens during resource preflight', async () => {
    const h = createSession();
    let hasInteraction = false;
    const close = vi.fn(async () => true);
    const coordinator = createBotCompactRuntimeRefreshCoordinator({
      hasPendingInteraction: () => hasInteraction,
      refresh: async () => {
        await replaceBotRuntimeAfterPreflight({
          preflight: async () => { hasInteraction = true; return true; },
          isCurrentOwner: () => true,
          isIdle: () => !hasInteraction,
          closeIfIdle: close,
          bootstrap: async () => h.session,
        });
        return 'refreshed';
      },
    });
    await expect(prepareBotCapabilityEpochBeforeSend(h.session, {
      readSession: async () => botChat,
      preflight: async () => true,
      coordinator,
    })).resolves.toBe('deferred');
    expect(close).not.toHaveBeenCalled();
    expect(coordinator.hasPending(h.session.id)).toBe(true);
  });

  it('waits for an in-flight idle refresh before admitting a queued turn', async () => {
    const h = createSession();
    let finish!: (outcome: 'refreshed') => void;
    const refresh = vi.fn(() => new Promise<'refreshed'>(resolve => { finish = resolve; }));
    const coordinator = createBotCompactRuntimeRefreshCoordinator({ hasPendingInteraction: () => false, refresh });
    coordinator.noteBoundary(h.session);
    const idleRefresh = coordinator.attempt(h.session);
    h.setRunning(true);
    const admission = prepareBotCapabilityEpochBeforeSend(h.session, {
      readSession: async () => botChat, preflight: async () => true, coordinator,
    });
    finish('refreshed');
    await expect(admission).resolves.toBe('refreshed');
    await idleRefresh;
    expect(refresh).toHaveBeenCalledOnce();
    expect(coordinator.hasPending(h.session.id)).toBe(false);
  });

  it.each([undefined, { ...botChat, role: 'delegation' }, { ...botChat, source: 'desktop' }])(
    'does not block ordinary or delegated input after mid-turn compaction (%j)', async row => {
      const h = createSession();
      h.setRunning(true);
      const refresh = vi.fn(async () => 'not-bot' as const);
      const preflight = vi.fn(async () => true);
      const coordinator = createBotCompactRuntimeRefreshCoordinator({ hasPendingInteraction: () => false, refresh });
      coordinator.noteBoundary(h.session);
      const admit = () => prepareBotCapabilityEpochBeforeSend(h.session, {
        readSession: async () => row, preflight, coordinator,
      });
      await expect(admit()).resolves.toBe('not-bot');
      expect(refresh).not.toHaveBeenCalled();
      expect(preflight).not.toHaveBeenCalled();
      h.setRunning(false);
      await expect(coordinator.attempt(h.session)).resolves.toBe('not-bot');
      expect(coordinator.hasPending(h.session.id)).toBe(false);
      await expect(admit()).resolves.toBe('not-bot');
    },
  );

  it.each(['canonical', 'group'])('keeps %s refresh blocked while busy and recovers at idle', async role => {
    const h = createSession();
    let interaction = false;
    const refresh = vi.fn(async () => 'refreshed' as const);
    const preflight = vi.fn(async () => true);
    const coordinator = createBotCompactRuntimeRefreshCoordinator({ hasPendingInteraction: () => interaction, refresh });
    const admit = () => prepareBotCapabilityEpochBeforeSend(h.session, {
      readSession: async () => ({ ...botChat, role }), preflight, coordinator,
    });
    h.setRunning(true);
    await expect(admit()).resolves.toBe('deferred');
    h.setRunning(false);
    interaction = true;
    await expect(admit()).resolves.toBe('deferred');
    interaction = false;
    h.setBackgroundTasks(1);
    await expect(admit()).resolves.toBe('kept-current-runtime');
    expect(coordinator.hasPending(h.session.id, h.session)).toBe(true);
    h.setRunning(true);
    await expect(admit()).resolves.toBe('deferred');
    h.setRunning(false);
    expect(refresh).not.toHaveBeenCalled();
    h.setBackgroundTasks(0);
    await expect(admit()).resolves.toBe('refreshed');
    expect(refresh).toHaveBeenCalledOnce();
    expect(preflight).toHaveBeenCalledOnce();
  });

  it.each(['DEVICE_LIMIT', 'TOTAL_LIMIT'])('reports %s only to sends waiting on that refresh', async limit => {
    const h = createSession();
    let rejectRefresh!: (error: Error) => void;
    const refresh = vi.fn().mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRefresh = reject; }))
      .mockResolvedValue('refreshed');
    const coordinator = createBotCompactRuntimeRefreshCoordinator({ hasPendingInteraction: () => false, refresh });
    coordinator.noteBoundary(h.session);
    const background = coordinator.attempt(h.session);
    const admit = () => prepareBotCapabilityEpochBeforeSend(h.session, {
      readSession: async () => botChat, preflight: async () => true, coordinator,
    });
    const signal = '[REMOTE_AGENT_BUSY] [' + limit + ']';
    const send = expect(admit()).rejects.toMatchObject({ message: signal });
    rejectRefresh(new Error(signal + ' private provider details'));
    await send;
    await expect(background).resolves.toBe('deferred');
    expect(refresh).toHaveBeenCalledTimes(1);
    await expect(admit()).resolves.toBe('refreshed');
  });

  it('keeps failed refresh retryable without treating failure as permission to send', async () => {
    const h = createSession();
    const refresh = vi.fn().mockRejectedValueOnce(new Error('preflight unavailable')).mockResolvedValue('refreshed');
    const coordinator = createBotCompactRuntimeRefreshCoordinator({ hasPendingInteraction: () => false, refresh });
    const admit = () => prepareBotCapabilityEpochBeforeSend(h.session, {
      readSession: async () => botChat, preflight: async () => true, coordinator,
    });
    await expect(admit()).resolves.toBe('refresh-failed');
    expect(coordinator.hasPending(h.session.id)).toBe(true);
    await expect(admit()).resolves.toBe('refreshed');
    expect(coordinator.hasPending(h.session.id)).toBe(false);
  });

  it('does not let a retired instance marker block the current unchanged runtime', async () => {
    const old = createSession();
    const current = createSession(old.session.id, 'replacement');
    const refresh = vi.fn(async () => 'refreshed' as const);
    const coordinator = createBotCompactRuntimeRefreshCoordinator({ hasPendingInteraction: () => false, refresh });
    coordinator.noteBoundary(old.session);
    await expect(prepareBotCapabilityEpochBeforeSend(current.session, {
      readSession: async () => botChat, preflight: async () => false, coordinator,
    })).resolves.toBe('not-bot');
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each(['same-instance', 'replacement'] as const)('preserves newer refresh work when an old callback settles (%s)', async kind => {
    const old = createSession();
    const next = kind === 'same-instance' ? old : createSession(old.session.id, 'replacement');
    let finish!: (outcome: 'refreshed') => void;
    const refresh = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue('refreshed');
    const coordinator = createBotCompactRuntimeRefreshCoordinator({ hasPendingInteraction: () => false, refresh });
    coordinator.noteBoundary(old.session);
    const first = coordinator.attempt(old.session);
    coordinator.noteBoundary(next.session);
    const second = coordinator.attempt(next.session);
    finish('refreshed');
    await first;
    await second;
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(refresh.mock.calls[1][0]).toBe(next.session);
    expect(coordinator.hasPending(next.session.id)).toBe(false);
  });

  it('does not clear a newer boundary unless its own refresh succeeds', async () => {
    const h = createSession();
    let finish!: (outcome: 'refreshed') => void;
    const coordinator = createBotCompactRuntimeRefreshCoordinator({ hasPendingInteraction: () => false,
      refresh: () => new Promise(resolve => { finish = resolve; }),
    });
    coordinator.noteBoundary(h.session);
    const first = coordinator.attempt(h.session);
    coordinator.noteBoundary(h.session);
    finish('refreshed');
    await first;
    expect(coordinator.hasPending(h.session.id)).toBe(true);
    const second = coordinator.attempt(h.session);
    coordinator.clearForClosedSession(h.session);
    finish('refreshed');
    await second;
    expect(coordinator.hasPending(h.session.id)).toBe(false);
    await expect(coordinator.attempt(h.session)).resolves.toBe('not-bot');
  });
});

it('keeps capability refresh pending while a completed background task awaits native follow-up', async () => {
  const h = createSession();
  const refresh = vi.fn(async () => 'refreshed' as const);
  const coordinator = createBotCompactRuntimeRefreshCoordinator({ hasPendingInteraction: () => false, refresh });
  h.setPendingContinuations(1);
  const deps = {
    coordinator,
    readSession: async () => ({ role: 'thread', source: 'bot', status: 'active', workingDir: 'workspace' }),
    preflight: async () => true,
  };
  await expect(prepareBotCapabilityEpochBeforeSend(h.session, deps)).resolves.toBe('kept-current-runtime');
  expect(refresh).not.toHaveBeenCalled();
  expect(coordinator.hasPending(h.session.id)).toBe(true);
  h.setPendingContinuations(0);
  await expect(coordinator.attempt(h.session)).resolves.toBe('refreshed');
  expect(refresh).toHaveBeenCalledOnce();
});

it('rechecks native continuation retention immediately before closing after preflight', async () => {
  let release!: (changed: boolean) => void;
  let pending = false;
  let closed = false;
  const operation = replaceBotRuntimeAfterPreflight({
    preflight: () => new Promise<boolean>(resolve => { release = resolve; }),
    isCurrentOwner: () => true,
    isIdle: () => !pending,
    closeIfIdle: async () => { closed = true; return true; },
    bootstrap: async () => 'replacement',
  });
  pending = true;
  release(true);
  await expect(operation).rejects.toThrow('became busy');
  expect(closed).toBe(false);
  await expect(replaceBotRuntimeAfterPreflight({
    preflight: async () => true, isCurrentOwner: () => true, isIdle: () => true,
    closeIfIdle: async () => { closed = true; return true; }, bootstrap: async () => 'replacement',
  })).resolves.toBe('replacement');
  expect(closed).toBe(true);
});


describe('stale idle turn reconciliation', () => {
  it('admits a pending capability refresh after an idle turn boundary is reconciled without a terminal event', async () => {
    let running = false;
    let closed = false;
    let wake: (() => void) | undefined;
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
    const session = new Session({
      id: 'stale-idle-bot',
      workDir: process.cwd(),
      agentKind: 'claude-code',
      capabilities: {} as never,
      handle: {
        agentKind: 'claude-code',
        async send() { running = true; },
        isTurnRunning: () => running,
        setInteractionResolver() {},
        close: async () => { closed = true; wake?.(); },
        abort: async () => {},
        async *events() { while (!closed) await new Promise<void>(resolve => { wake = resolve; }); },
      } as unknown as AgentSessionHandle,
      logger,
      turnStallMs: 0,
    });
    try {
      await session.send('interrupted before terminal');
      running = false;
      expect(session.isTurnRunning()).toBe(false);
      expect(session.getTurnControlSnapshot().active).toBe(true);
      const refresh = vi.fn(async () => 'refreshed' as const);
      const coordinator = createBotCompactRuntimeRefreshCoordinator({
        hasPendingInteraction: () => false,
        refresh,
      });
      coordinator.noteBoundary(session);
      const deps = {
        coordinator,
        readSession: async () => ({ role: 'canonical', source: 'bot', status: 'active', workingDir: '/virtual/bot' }),
        preflight: async () => true,
      };
      await expect(prepareBotCapabilityEpochBeforeSend(session, deps)).resolves.toBe('deferred');
      expect(refresh).not.toHaveBeenCalled();

      session.reconcileStaleIdleTurnBoundary();

      await expect(prepareBotCapabilityEpochBeforeSend(session, deps)).resolves.toBe('refreshed');
      expect(refresh).toHaveBeenCalledOnce();
      expect(session.getTurnControlSnapshot().active).toBe(false);
    } finally {
      await session.close();
    }
  });

  it('accepts the next send after reconciling an idle turn started with a turn attempt token', async () => {
    let running = false;
    let closed = false;
    let wake: (() => void) | undefined;
    const sent: Array<{ content: string; turnAttemptToken?: number }> = [];
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
    const session = new Session({
      id: 'stale-idle-bot-attempt-token',
      workDir: process.cwd(),
      agentKind: 'claude-code',
      capabilities: {} as never,
      handle: {
        agentKind: 'claude-code',
        async send(message: { content: string }, opts?: { turnAttemptToken?: number }) {
          running = true;
          sent.push({
            content: message.content,
            ...(typeof opts?.turnAttemptToken === 'number' ? { turnAttemptToken: opts.turnAttemptToken } : {}),
          });
        },
        isTurnRunning: () => running,
        setInteractionResolver() {},
        close: async () => { closed = true; wake?.(); },
        abort: async () => {},
        async *events() { while (!closed) await new Promise<void>(resolve => { wake = resolve; }); },
      } as unknown as AgentSessionHandle,
      logger,
      turnStallMs: 0,
    });
    try {
      await session.send('auto resumed turn', { turnAttemptToken: 7 });
      running = false;
      expect(session.reconcileStaleIdleTurnBoundary()).toBe(true);
      expect(session.getTurnControlSnapshot().active).toBe(false);
      await expect(session.send('next queued turn', { turnAttemptToken: 8 })).resolves.toEqual({ accepted: true });
      expect(sent).toEqual([
        { content: 'auto resumed turn', turnAttemptToken: 7 },
        { content: 'next queued turn', turnAttemptToken: 8 },
      ]);
    } finally {
      await session.close();
    }
  });
});
