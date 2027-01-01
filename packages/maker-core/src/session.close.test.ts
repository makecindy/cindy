import { describe, expect, it, vi } from 'vitest';

import { Session } from './session.js';
import { createAsyncQueue } from './agents/shared/async-queue.js';
import type { AgentEvent } from './types/events.js';
import {
  TurnDispatchRejectedError,
  TurnDispatchUnconfirmedError,
  type AgentSessionHandle,
} from './agents/base-agent.js';

function createLogger() {
  const logger = {
    trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
    child() { return logger; },
  };
  return logger;
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('Session close lifecycle', () => {
  function liveTurn(hostContinuation = true, terminalGate?: Promise<void>, agentKind: 'pi' | 'acp' = 'pi',
    startupUserPromptRevision?: string) {
    const queue = createAsyncQueue<AgentEvent>();
    let running = false;
    const handle = {
      id: 'test-runtime', agentKind, model: 'm',
      send: vi.fn(async () => { running = true; }),
      events: () => terminalGate ? (async function* () {
        for await (const event of queue) {
          if (event.type === 'done') await terminalGate;
          yield event;
        }
      })() : queue,
      isTurnRunning: () => running,
      close: vi.fn(async () => { running = false; queue.end(); }),
      abort: vi.fn(async () => { running = false; }),
      setInteractionResolver() {},
    } as unknown as AgentSessionHandle;
    const session = new Session({ id: 'test-task', agentKind, workDir: '/repo',
      handle, capabilities: {} as never, logger: createLogger(), turnStallMs: 0, startupUserPromptRevision });
    const seen: AgentEvent[] = [];
    if (hostContinuation) session.setTurnLifecycleObserver({
      beforeProviderStart() {}, onUndispatched() {},
      onTerminal({ turnGeneration, event, isCurrentGeneration }) {
        if (isCurrentGeneration && event.type === 'done' && (event.data as { silentStop?: boolean }).silentStop) {
          session.claimHostTurnContinuation(turnGeneration);
        }
      },
    });
    session.onEvent((event) => seen.push(event));
    return { session, handle, queue, seen, idle: () => { running = false; } };
  }

  it('retains ACP plan ownership on a host-generated terminal error', async () => {
    const { session, queue, seen } = liveTurn(false, undefined, 'acp');
    await session.send('work');
    queue.push({ type: 'tool_use', data: { toolName: 'update_plan', toolUseId: 'plan:owned',
      runtimeActivity: 'snapshot', input: { plan: [{ step: 'Check', status: 'pending' }] } } });
    await vi.waitFor(() => expect(seen.some(event => event.type === 'tool_use')).toBe(true));
    await session.close();
    expect(seen.find(event => event.type === 'error')?.data).toMatchObject({ isTerminal: true, acpPlanTurnId: 'owned' });
  });

  it('recycles unclaimed silent-stop terminals instead of inventing a Host owner', async () => {
    const { session, handle, queue, seen, idle } = liveTurn(false);
    await session.send('work');
    idle();
    queue.push({ type: 'done', source: 'pi', data: { status: 'completed', silentStop: true } });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(await session.closeIfIdle()).toBe(true);
    expect(handle.close).toHaveBeenCalledOnce();
    expect(handle.send).toHaveBeenCalledOnce();
  });

  it('publishes deferred retirement failure before listeners are cleared, retaining successful work', async () => {
    const { session, handle, queue, seen, idle } = liveTurn();
    const recovered: AgentEvent[] = [];
    session.onRuntimeRecovery((event) => recovered.push(event));
    const close = vi.mocked(handle.close);
    close.mockRejectedValueOnce(new Error('process exit unconfirmed'));
    const recovery: AgentEvent = { type: 'text', source: 'pi', data: {
      text: 'partial: restart-cindy-to-refresh-packages', isFinal: true,
    } };
    await session.send('work');
    await session.closeAfterCurrentTurn({ failureEvent: () => recovery });
    idle();
    queue.push({ type: 'text', source: 'pi', data: { text: 'saved result', isFinal: true } });
    queue.push({ type: 'done', source: 'pi', data: { status: 'completed', result: 'saved result' } });
    await vi.waitFor(() => expect(session.getStatus()).toBe('error'));
    expect(seen.map(event => event.type)).toEqual(['text', 'done']);
    expect(seen[0]?.data).toEqual({ text: 'saved result', isFinal: true });
    expect(seen[1]?.data).toMatchObject({ status: 'completed', result: 'saved result' });
    expect(recovered).toEqual([{ ...recovery, runtimeRecovery: true,
      sessionInstanceId: session.instanceId, sessionTurnGeneration: session.getTurnGeneration() }]);
    expect(handle.send).toHaveBeenCalledOnce();
    await session.close();
    expect(session.getStatus()).toBe('closed');
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('publishes idle retirement failure without turning recovery into product output', async () => {
    const { session, handle, seen } = liveTurn();
    const recovered: AgentEvent[] = [];
    session.onRuntimeRecovery((event) => recovered.push(event));
    vi.mocked(handle.close).mockRejectedValueOnce(new Error('process exit unconfirmed'));
    const recovery: AgentEvent = { type: 'text', source: 'pi', data: {
      text: 'partial: restart-cindy-to-refresh-packages', isFinal: true,
    } };

    await expect(session.closeAfterCurrentTurn({ failureEvent: () => recovery }))
      .rejects.toThrow('process exit unconfirmed');
    expect(session.getStatus()).toBe('error');
    expect(recovered).toEqual([{ ...recovery, runtimeRecovery: true,
      sessionInstanceId: session.instanceId, sessionTurnGeneration: session.getTurnGeneration() }]);
    expect(seen).toEqual([]);
    expect(handle.send).not.toHaveBeenCalled();
    await session.close();
    expect(session.getStatus()).toBe('closed');
    expect(recovered).toHaveLength(1);
  });

  it('leaves a background-busy soft retirement to the idle-release channel without refusing new messages', async () => {
    const { session, handle, queue, seen, idle } = liveTurn();
    let backgroundTasks: unknown[] = [];
    (handle as { listBackgroundTasks: () => unknown[] }).listBackgroundTasks = () => backgroundTasks;
    await session.send('kick off work');
    idle();
    expect(await session.closeAfterCurrentTurn({ soft: true })).toBe('deferred');
    backgroundTasks = [{ id: 'bg-1' }];
    queue.push({ type: 'done', data: { status: 'completed' }, source: 'pi' });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(session.getStatus()).not.toBe('closed');
    expect(handle.close).not.toHaveBeenCalled();
    await session.send('follow-up');
    queue.push({ type: 'done', data: { status: 'completed' }, source: 'pi' });
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    idle();
    backgroundTasks = [];
    expect(await session.closeIfIdle()).toBe(true);
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it('retires an idle prompt-owning runtime instead of reserving a turn on the stale prompt', async () => {
    const { session, handle, queue, seen, idle } = liveTurn(false, undefined, 'pi', 'rev-7');
    let backgroundTasks: unknown[] = [{ id: 'bg-1' }];
    (handle as { listBackgroundTasks: () => unknown[] }).listBackgroundTasks = () => backgroundTasks;
    await session.send('work');
    queue.push({ type: 'done', data: { status: 'completed' }, source: 'pi' });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    idle();
    expect(await session.closeAfterCurrentTurn({ soft: true })).toBe('deferred');
    backgroundTasks = [];
    await expect(session.send('follow-up')).rejects.toMatchObject({ code: 'SESSION_CLOSING' });
    expect(handle.send).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it('keeps a soft retirement pending while provider-native work is live (codex probe)', async () => {
    const { session, handle, queue, seen, idle } = liveTurn();
    let providerBusy = true;
    (handle as { hasLiveBackgroundWork: () => Promise<boolean> }).hasLiveBackgroundWork =
      async () => providerBusy;
    await session.send('kick off work');
    idle();
    expect(await session.closeAfterCurrentTurn({ soft: true })).toBe('deferred');
    queue.push({ type: 'done', data: { status: 'completed' }, source: 'pi' });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.getStatus()).not.toBe('closed');
    expect(handle.close).not.toHaveBeenCalled();
    providerBusy = false;
    expect(await session.closeIfIdle()).toBe(true);
    expect(handle.close).toHaveBeenCalled();
  });

  it('defers a soft retirement while a permission-mode change is in flight on an otherwise idle runtime', async () => {
    const modeChange = createDeferred();
    const setPermissionMode = vi.fn(() => modeChange.promise);
    const close = vi.fn(async () => undefined);
    const session = new Session({
      id: 'session-permission-inflight',
      agentKind: 'claude-code',
      workDir: '/repo',
      handle: {
        id: 'thread-permission-inflight',
        agentKind: 'claude-code',
        model: 'm',
        close,
        setPermissionMode,
        setInteractionResolver() {},
      } as unknown as AgentSessionHandle,
      capabilities: {
        permissionModes: [{ id: 'ask', displayName: 'Ask' }],
        setPermissionModeMidSession: { supported: true },
      } as never,
      logger: createLogger() as never,
      permissionMode: 'bypassPermissions',
      startupUserPromptRevision: 'rev-1',
    });

    const change = session.setPermissionModeTracked('ask');
    expect(session.isTurnRunning()).toBe(true);
    expect(await session.closeAfterCurrentTurn({ soft: true })).toBe('deferred');
    expect(close).not.toHaveBeenCalled();

    modeChange.resolve();
    await change;
    expect(setPermissionMode).toHaveBeenCalledOnce();
    expect(await session.closeIfIdle()).toBe(true);
    expect(close).toHaveBeenCalledOnce();
  });

  it('defers a soft retirement while a plan-mode change is in flight on an otherwise idle runtime', async () => {
    const planChange = createDeferred();
    const setPlanMode = vi.fn(() => planChange.promise);
    const close = vi.fn(async () => undefined);
    const session = new Session({
      id: 'session-plan-inflight',
      agentKind: 'claude-code',
      workDir: '/repo',
      handle: {
        id: 'thread-plan-inflight',
        agentKind: 'claude-code',
        model: 'm',
        close,
        setPlanMode,
        getPlanMode: () => false,
        setInteractionResolver() {},
      } as unknown as AgentSessionHandle,
      capabilities: {
        planMode: { supported: true },
      } as never,
      logger: createLogger() as never,
      startupUserPromptRevision: 'rev-1',
    });

    const change = session.setPlanMode(true);
    expect(await session.closeAfterCurrentTurn({ soft: true })).toBe('deferred');
    expect(close).not.toHaveBeenCalled();

    planChange.resolve();
    await change;
    expect(setPlanMode).toHaveBeenCalledOnce();
    expect(await session.closeIfIdle()).toBe(true);
    expect(close).toHaveBeenCalledOnce();
  });

  it('flushes a pending MCP sync when a soft retirement stays deferred on background-busy runtime', async () => {
    const { session, handle } = liveTurn(false);
    const syncMcpServers = vi.fn(async (_opts?: { signal?: AbortSignal }): Promise<{ status: 'synced'; added: string[]; removed: string[] }> => ({
      status: 'synced', added: [], removed: [],
    }));
    (handle as unknown as { syncMcpServers: typeof syncMcpServers }).syncMcpServers = syncMcpServers;
    (handle as unknown as { listBackgroundTasks: () => unknown[] }).listBackgroundTasks = () => [{ id: 'bg-1' }];
    const release = session.acquireTurnLease();
    expect(await session.syncMcpServers(2)).toEqual({ status: 'deferred' });
    expect(await session.closeAfterCurrentTurn({ soft: true })).toBe('deferred');

    release();

    await vi.waitFor(() => expect(syncMcpServers).toHaveBeenCalledOnce());
    expect(syncMcpServers.mock.calls[0]?.[0]).toBeUndefined();
    expect(handle.close).not.toHaveBeenCalled();
  });

  it('lets a message racing the retirement probe win, then retires at the next settle', async () => {
    const { session, handle, queue, seen, idle } = liveTurn();
    let releaseProbe: (busy: boolean) => void = () => {};
    let probeCalls = 0;
    (handle as { hasLiveBackgroundWork: () => Promise<boolean> }).hasLiveBackgroundWork = () => {
      probeCalls += 1;
      if (probeCalls === 1) return new Promise<boolean>((resolve) => { releaseProbe = resolve; });
      return Promise.resolve(false);
    };
    await session.send('work');
    idle();
    expect(await session.closeAfterCurrentTurn({ soft: true })).toBe('deferred');
    queue.push({ type: 'done', data: { status: 'completed' }, source: 'pi' });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    idle();
    await session.send('follow-up');
    releaseProbe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handle.close).not.toHaveBeenCalled();
    queue.push({ type: 'done', data: { status: 'completed' }, source: 'pi' });
    idle();
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
    expect(handle.close).toHaveBeenCalled();
  });

  it('re-checks occupancy via closeIfIdle after the immediate-path probe window', async () => {
    const { session, handle, queue, seen, idle } = liveTurn();
    let releaseProbe: (busy: boolean) => void = () => {};
    (handle as { hasLiveBackgroundWork: () => Promise<boolean> }).hasLiveBackgroundWork = () =>
      new Promise<boolean>((resolve) => { releaseProbe = resolve; });
    await session.send('work');
    queue.push({ type: 'done', data: { status: 'completed' }, source: 'pi' });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    const retirement = session.closeAfterCurrentTurn({ soft: true });
    idle();
    await session.send('follow-up');
    releaseProbe(false);
    expect(await retirement).toBe('deferred');
    expect(handle.close).not.toHaveBeenCalled();
    await session.close();
  });

  it('defers an immediate retirement when only background work is running (no turn guard to rely on)', async () => {
    const { session, handle, queue, seen, idle } = liveTurn();
    let backgroundTasks: unknown[] = [{ id: 'bg-cross-turn' }];
    (handle as { listBackgroundTasks: () => unknown[] }).listBackgroundTasks = () => backgroundTasks;
    await session.send('turn that already ended');
    idle();
    queue.push({ type: 'done', data: { status: 'completed' }, source: 'pi' });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(await session.closeAfterCurrentTurn({ soft: true })).toBe('deferred');
    expect(handle.close).not.toHaveBeenCalled();
    backgroundTasks = [];
    expect(await session.closeIfIdle()).toBe(true);
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it('keeps a failed tool caller alive until its reply and product terminal are consumed', async () => {
    const { session, handle, queue, seen, idle } = liveTurn();
    await session.send('update and report', { turnAttemptToken: 7 });
    queue.push({ type: 'tool_result', data: { toolUseId: 'update', isError: true }, source: 'pi' });
    expect(await session.closeAfterCurrentTurn()).toBe('deferred');
    expect(handle.close).not.toHaveBeenCalled();
    idle();
    expect(await session.closeIfIdle()).toBe(false);
    queue.push({ type: 'text', data: { text: 'The command failed; the task can continue.' }, source: 'pi' });
    queue.push({ type: 'done', data: { status: 'completed' }, source: 'pi' });
    await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
    expect(seen.map((e) => e.type)).toEqual(['tool_result', 'text', 'done']);
    expect(seen.at(-1)?.turnAttemptToken).toBe(7);
    expect(handle.send).toHaveBeenCalledOnce();
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it.each(['requested-close', 'process-exit'] as const)('settles an owned idle-without-terminal turn on %s', async (cause) => {
    const { session, handle, queue, seen, idle } = liveTurn();
    await session.send('perform a side effect', { turnAttemptToken: 8 });
    idle();
    if (cause === 'requested-close') await session.close();
    else queue.end();
    await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: 'error', turnAttemptToken: 8,
      data: {
        isTerminal: true,
        reason: cause === 'requested-close' ? 'session_closed_mid_turn' : 'session_event_loop_crashed',
        message: cause === 'requested-close'
          ? 'Session closed before the current turn delivered a terminal event'
          : 'Session event loop stopped unexpectedly without a terminal event',
      },
    });
    expect(handle.send).toHaveBeenCalledOnce();
  });

  it('preserves Stop as cancellation when retirement races a missing terminal', async () => {
    const { session, handle, seen } = liveTurn();
    await session.send('work', { turnAttemptToken: 9 });
    await session.closeAfterCurrentTurn();
    await session.abort();
    await session.close();
    expect(seen).toEqual([expect.objectContaining({ type: 'done', turnAttemptToken: 9,
      data: { status: 'cancelled' } })]);
    expect(handle.send).toHaveBeenCalledOnce();
  });

  it('rejects a new turn while a retiring provider is idle but its terminal is queued', async () => {
    const terminalGate = createDeferred();
    const { session, handle, queue, seen, idle } = liveTurn(true, terminalGate.promise);
    await session.send('in-flight work');
    const generation = session.getTurnGeneration();
    expect(await session.closeAfterCurrentTurn()).toBe('deferred');
    idle();
    queue.push({ type: 'done', source: 'pi', data: { status: 'completed', result: 'finished' } });
    try {
      await expect(session.send('new work')).rejects.toThrow(/closing/);
      expect(session.getTurnGeneration()).toBe(generation);
      expect(handle.send).toHaveBeenCalledOnce();
      expect(handle.close).not.toHaveBeenCalled();
      terminalGate.resolve();
      await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
      expect(seen.at(-1)?.data).toMatchObject({ status: 'completed', result: 'finished' });
      expect(handle.close).toHaveBeenCalledOnce();
    } finally {
      terminalGate.resolve();
      await session.close();
    }
  });

  it('keeps the executor available to the existing Host silent-stop continuation', async () => {
    const { session, handle, queue, seen, idle } = liveTurn();
    await session.send('work');
    await session.closeAfterCurrentTurn();
    idle();
    queue.push({ type: 'done', source: 'pi', data: { status: 'completed', silentStop: true } });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(await session.closeAfterCurrentTurn()).toBe('deferred');
    expect(await session.closeIfIdle()).toBe(false);
    expect(handle.close).not.toHaveBeenCalled();
    await session.sendHostTurnContinuation('continue');
    idle();
    queue.push({ type: 'done', source: 'pi', data: { status: 'completed', result: 'delivered' } });
    await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
    expect(handle.send).toHaveBeenCalledTimes(2);
    expect(seen.at(-1)?.data).toMatchObject({ result: 'delivered' });
  });

  it('keeps the executor open while a host-initiated RPC operation is in flight', async () => {
    const { session, handle } = liveTurn();
    let hostOperationInFlight = true;
    handle.hasPendingHostOperation = () => hostOperationInFlight;

    await expect(session.closeIfIdle()).resolves.toBe(false);
    expect(handle.close).not.toHaveBeenCalled();

    hostOperationInFlight = false;
    await expect(session.closeIfIdle()).resolves.toBe(true);
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it.each(['task', 'continuation', 'unavailable'] as const)(
    'keeps an idle runtime alive while background %s remains', async (kind) => {
      const { session, handle } = liveTurn(false);
      let busy = true;
      handle.hasProjectResourceDrift = () => true;
      handle.listBackgroundTasks = () => {
        if (busy && kind === 'unavailable') throw new Error('snapshot unavailable');
        return busy && kind === 'task' ? [{ taskId: 'bash', taskType: 'local_bash' }] : [];
      };
      handle.countPendingWakeContinuations = () => busy && kind === 'continuation' ? 1 : 0;
      try {
        expect(session.hasRecyclableProjectResourceDrift()).toBe(false);
        await expect(session.closeIfIdle()).resolves.toBe(false);
        expect(session.getStatus()).toBe('active');
        expect(handle.close).not.toHaveBeenCalled();
        busy = false;
        expect(session.hasRecyclableProjectResourceDrift()).toBe(true);
        await expect(session.closeIfIdle()).resolves.toBe(true);
        expect(handle.close).toHaveBeenCalledOnce();
      } finally {
        await session.close();
      }
    },
  );

  it('resource recycling shares the closeIfIdle idle predicate and never breaks manual compaction', async () => {
    const { session, handle } = liveTurn();
    let hostOperationInFlight = true;
    handle.hasPendingHostOperation = () => hostOperationInFlight;
    handle.hasProjectResourceDrift = () => true;

    expect(session.hasRecyclableProjectResourceDrift()).toBe(false);

    hostOperationInFlight = false;
    expect(session.hasRecyclableProjectResourceDrift()).toBe(true);
  });

  it('skips resource recycling while a turn is running even if resources drifted', async () => {
    const { session, handle } = liveTurn();
    handle.hasProjectResourceDrift = () => true;
    await session.send('work');
    expect(session.hasRecyclableProjectResourceDrift()).toBe(false);
    await session.close();
  });

  it('rejects a non-Host send while a retiring silent-stop claim is live', async () => {
    const { session, handle, queue, seen, idle } = liveTurn();
    await session.send('work');
    await session.closeAfterCurrentTurn();
    idle();
    queue.push({ type: 'done', source: 'pi', data: { status: 'completed', silentStop: true } });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await expect(session.send('user follow-up')).rejects.toThrow(/closing/);
    expect(handle.send).toHaveBeenCalledOnce();
    expect(handle.close).not.toHaveBeenCalled();
    await session.sendHostTurnContinuation('continue');
    idle();
    queue.push({ type: 'done', source: 'pi', data: { status: 'completed', result: 'delivered' } });
    await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
    expect(handle.send).toHaveBeenCalledTimes(2);
  });

  it('forwards continuation diagnostics and preserves handles without a reason API (#10547)', async () => {
    const { session, handle } = liveTurn(false);
    expect(session.getTurnContinuationCancellationReason(7)).toBeUndefined();
    expect(session.onTurnContinuationChange(() => undefined)).toBeTypeOf('function');
    let notify!: Parameters<NonNullable<AgentSessionHandle['onTurnContinuationChange']>>[0];
    const unsubscribe = vi.fn();
    handle.onTurnContinuationChange = listener => { notify = listener; return unsubscribe; };
    handle.getTurnContinuationCancellationReason = id => id === 7 ? 'user_stop' : undefined;
    const seen = vi.fn();
    const off = session.onTurnContinuationChange(seen);
    notify(7, 'cancelled', 'user_stop');
    expect(seen).toHaveBeenCalledExactlyOnceWith(7, 'cancelled', 'user_stop');
    expect(session.getTurnContinuationCancellationReason(7)).toBe('user_stop');
    expect(session.getTurnContinuationCancellationReason(8)).toBeUndefined();
    off();
    expect(unsubscribe).toHaveBeenCalledOnce();
    await session.close();
    expect(session.getTurnContinuationCancellationReason(7)).toBeUndefined();
  });

  it('does not retire at a provider boundary with an outstanding continuation claim', async () => {
    const { session, handle, queue, seen, idle } = liveTurn();
    handle.beginTurnContinuationWait = (id) => id === 4 ? 'awaiting' : null;
    await session.send('work', { turnAttemptToken: 11 });
    await session.closeAfterCurrentTurn();
    idle();
    queue.push({ type: 'done', source: 'pi', turnContinuationId: 4, data: {} });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(handle.close).not.toHaveBeenCalled();
    expect(await session.closeAfterCurrentTurn()).toBe('deferred');
    queue.push({ type: 'done', source: 'pi', data: { status: 'completed', result: 'finished' } });
    await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
    expect(seen.at(-1)?.turnAttemptToken).toBe(11);
  });

  it('retires when the Host declines continuation, without replaying the completed tools', async () => {
    const { session, handle, queue, seen, idle } = liveTurn();
    await session.send('work');
    const generation = session.getTurnGeneration();
    await session.closeAfterCurrentTurn();
    idle();
    queue.push({ type: 'done', source: 'pi', data: { status: 'completed', silentStop: true } });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    session.settleHostTurnContinuation(generation);
    await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
    expect(handle.send).toHaveBeenCalledOnce();
  });

  it('retires on Stop while Host continuation is pending without starting another turn', async () => {
    const { session, handle, queue, seen, idle } = liveTurn();
    await session.send('work');
    await session.closeAfterCurrentTurn();
    idle();
    queue.push({ type: 'done', source: 'pi', data: { status: 'completed', silentStop: true } });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await session.abort();
    await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
    expect(handle.send).toHaveBeenCalledOnce();
    await expect(session.send('late continuation')).rejects.toThrow(/closed|closing/);
  });

  it('retires a stopped silent-stop caller without waiting for its hung abort RPC', async () => {
    const { session, handle, queue, seen, idle } = liveTurn();
    const abortGate = createDeferred();
    vi.mocked(handle.abort).mockImplementation(() => abortGate.promise);
    await session.send('work');
    await session.closeAfterCurrentTurn();
    idle();
    queue.push({ type: 'done', source: 'pi', data: { status: 'completed', silentStop: true } });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    const stopping = session.abort();
    try {
      await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
      expect(handle.abort).toHaveBeenCalledOnce();
      expect(handle.close).toHaveBeenCalledOnce();
      expect(handle.send).toHaveBeenCalledOnce();
      await expect(session.send('late continuation')).rejects.toThrow(/closed|closing/);
      abortGate.resolve();
      await stopping;
      expect(session.getStatus()).toBe('closed');
      expect(handle.close).toHaveBeenCalledOnce();
    } finally {
      abortGate.resolve();
      await stopping;
      await session.close();
    }
  });

  it('ignores a stale Host continuation settlement after a newer turn starts', async () => {
    const { session, handle, queue, seen, idle } = liveTurn();
    await session.send('work');
    const generation = session.getTurnGeneration();
    await session.closeAfterCurrentTurn();
    idle();
    queue.push({ type: 'done', source: 'pi', data: { status: 'completed', silentStop: true } });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await session.sendHostTurnContinuation('continue');
    session.settleHostTurnContinuation(generation);
    expect(handle.close).not.toHaveBeenCalled();
    idle();
    queue.push({ type: 'done', source: 'pi', data: { status: 'completed', result: 'done' } });
    await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
  });

  it('reserves teardown before notifying a reentrant close listener', async () => {
    const { session, handle } = liveTurn();
    await session.send('work');
    let reentrant: Promise<void> | undefined;
    session.onEvent(() => { reentrant = session.close(); });
    const closing = session.close();
    expect(reentrant).toBe(closing);
    await closing;
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it('does not replace an already delivered success or expose late teardown events', async () => {
    const { session, queue, seen, idle } = liveTurn();
    await session.send('work');
    idle();
    queue.push({ type: 'done', data: { status: 'completed', result: 'delivered' }, source: 'pi' });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await session.close();
    queue.push({ type: 'error', data: { isTerminal: true, message: 'late' }, source: 'pi' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: 'done', data: { result: 'delivered' } });
  });

  it('closes an ambiguous transport before surfacing an unconfirmed dispatch', async () => {
    const eventLoop = createDeferred();
    const abortController = new AbortController();
    const close = vi.fn(async () => {
      eventLoop.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const handle = {
      id: 'thread-unconfirmed',
      agentKind: 'pi',
      model: 'gpt-5.4',
      async send() {
        abortController.abort();
        throw new TurnDispatchUnconfirmedError('prompt acceptance timed out');
      },
      async *events() {
        await eventLoop.promise;
        yield {
          type: 'error',
          data: { message: 'late close error', isTerminal: true },
          source: 'pi',
        } as never;
      },
      close,
      setInteractionResolver() {},
    } as unknown as AgentSessionHandle;
    const session = new Session({
      id: 'session-unconfirmed',
      agentKind: 'pi',
      workDir: '/repo',
      handle,
      capabilities: {} as never,
      logger: createLogger() as never,
    });
    const events: unknown[] = [];
    session.onEvent((event) => events.push(event));

    await expect(session.send('continue the goal', {
      signal: abortController.signal,
    })).rejects.toMatchObject({
      code: 'TURN_DISPATCH_UNCONFIRMED',
    });

    expect(close).toHaveBeenCalledTimes(1);
    expect(session.getStatus()).toBe('closed');
    expect(events).toEqual([]);
  });

  it('returns a confirmed provider rejection as safely undispatched and remains reusable', async () => {
    const eventLoop = createDeferred();
    const close = vi.fn(async () => {
      eventLoop.resolve();
    });
    let sendAttempts = 0;
    const session = new Session({
      id: 'session-provider-rejected',
      agentKind: 'pi',
      workDir: '/repo',
      handle: {
        id: 'thread-provider-rejected',
        agentKind: 'pi',
        model: 'gpt-5.4',
        async send() {
          sendAttempts += 1;
          if (sendAttempts === 1) {
            throw new TurnDispatchRejectedError('provider rejected before acceptance');
          }
        },
        async *events() {
          await eventLoop.promise;
          yield* [];
        },
        close,
        setInteractionResolver() {},
      } as unknown as AgentSessionHandle,
      capabilities: {} as never,
      logger: createLogger() as never,
    });

    await expect(session.send('continue the goal')).resolves.toEqual({
      accepted: false,
      reason: 'provider-rejected-before-dispatch',
    });
    expect(session.getStatus()).toBe('active');
    expect(close).not.toHaveBeenCalled();

    await expect(session.send('continue the goal')).resolves.toEqual({ accepted: true });
    await session.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('keeps a provider-accepted send accepted when cancellation races with its response', async () => {
    const sendStarted = createDeferred();
    const providerAccepted = createDeferred();
    const eventLoop = createDeferred();
    const abortController = new AbortController();
    const session = new Session({
      id: 'session-accepted-cancel-race',
      agentKind: 'pi',
      workDir: '/repo',
      handle: {
        id: 'thread-accepted-cancel-race',
        agentKind: 'pi',
        model: 'gpt-5.4',
        async send() {
          sendStarted.resolve();
          await providerAccepted.promise;
        },
        async *events() {
          await eventLoop.promise;
          yield* [];
        },
        async close() {
          eventLoop.resolve();
        },
        setInteractionResolver() {},
      } as unknown as AgentSessionHandle,
      capabilities: {} as never,
      logger: createLogger() as never,
    });

    const sending = session.send('continue the goal', { signal: abortController.signal });
    await sendStarted.promise;
    abortController.abort();
    providerAccepted.resolve();

    await expect(sending).resolves.toEqual({ accepted: true });
    await session.close();
  });

  it('serializes concurrent close calls onto the same transport shutdown', async () => {
    const transportClose = createDeferred();
    const close = vi.fn(() => transportClose.promise);
    const handle = {
      id: 'thread-1',
      agentKind: 'codex',
      model: 'gpt-5.4',
      close,
      setInteractionResolver() {},
    } as unknown as AgentSessionHandle;
    const session = new Session({
      id: 'session-1',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: {} as never,
      logger: createLogger() as never,
      permissionMode: 'bypassPermissions',
    });

    expect(session.stablePermissionModeState).toEqual({
      mode: 'bypassPermissions',
      generation: 0,
    });

    const firstClose = session.close();
    const secondClose = session.close();

    expect(secondClose).toBe(firstClose);
    expect(close).toHaveBeenCalledTimes(1);
    expect(session.getStatus()).not.toBe('closed');
    expect(session.stablePermissionModeState).toBeNull();

    transportClose.resolve();
    await Promise.all([firstClose, secondClose]);

    expect(session.getStatus()).toBe('closed');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('codes a refused send so hosts can tell "busy" from "runtime no longer usable"', async () => {
    const transportClose = createDeferred();
    const close = vi.fn(() => transportClose.promise);
    const send = vi.fn(async () => undefined);
    const handle = {
      id: 'thread-closing-send',
      agentKind: 'codex',
      model: 'gpt-5.4',
      send,
      events: () => createAsyncQueue<AgentEvent>(),
      close,
      setInteractionResolver() {},
    } as unknown as AgentSessionHandle;
    const session = new Session({
      id: 'session-closing-send',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: {} as never,
      logger: createLogger() as never,
      permissionMode: 'bypassPermissions',
    });

    const closing = session.close();
    await expect(session.send('after close')).rejects.toMatchObject({
      code: 'SESSION_CLOSING',
      message: 'Session session-closing-send is closing',
    });

    transportClose.resolve();
    await closing;

    await expect(session.send('after closed')).rejects.toMatchObject({
      code: 'SESSION_CLOSED',
      message: 'Session session-closing-send is closed',
    });
    expect(send).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('codes a send on a runtime left in the error state by a failed close', async () => {
    const close = vi.fn(async () => {
      throw new Error('transport close failed');
    });
    const send = vi.fn(async () => undefined);
    const handle = {
      id: 'thread-close-failed-send',
      agentKind: 'codex',
      model: 'gpt-5.4',
      send,
      events: () => createAsyncQueue<AgentEvent>(),
      close,
      setInteractionResolver() {},
    } as unknown as AgentSessionHandle;
    const session = new Session({
      id: 'session-close-failed-send',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: {} as never,
      logger: createLogger() as never,
      permissionMode: 'bypassPermissions',
    });

    await expect(session.close()).rejects.toThrow('transport close failed');
    expect(session.getStatus()).toBe('error');
    await expect(session.send('after failed close')).rejects.toMatchObject({
      code: 'SESSION_ERROR',
      message: 'Session session-close-failed-send is in error state',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects permission changes once transport shutdown has started', async () => {
    const transportClose = createDeferred();
    const close = vi.fn(() => transportClose.promise);
    const setPermissionMode = vi.fn(async () => undefined);
    const handle = {
      id: 'thread-closing-permission',
      agentKind: 'codex',
      model: 'gpt-5.4',
      close,
      setPermissionMode,
      setInteractionResolver() {},
    } as unknown as AgentSessionHandle;
    const session = new Session({
      id: 'session-closing-permission',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: {
        permissionModes: [{ id: 'ask', displayName: 'Ask' }],
        setPermissionModeMidSession: { supported: true },
      } as never,
      logger: createLogger() as never,
      permissionMode: 'bypassPermissions',
    });

    const closing = session.close();

    await expect(session.setPermissionMode('ask')).rejects.toThrow('is closing');
    expect(setPermissionMode).not.toHaveBeenCalled();

    transportClose.resolve();
    await closing;
  });

  it('rejects a tracked permission change queued before transport shutdown', async () => {
    const firstModeChange = createDeferred();
    const transportClose = createDeferred();
    const setPermissionMode = vi
      .fn()
      .mockImplementationOnce(() => firstModeChange.promise)
      .mockResolvedValue(undefined);
    const session = new Session({
      id: 'session-queued-permission',
      agentKind: 'codex',
      workDir: '/repo',
      handle: {
        id: 'thread-queued-permission',
        agentKind: 'codex',
        model: 'gpt-5.4',
        close: vi.fn(() => transportClose.promise),
        setPermissionMode,
        setInteractionResolver() {},
      } as unknown as AgentSessionHandle,
      capabilities: {
        permissionModes: [{ id: 'ask', displayName: 'Ask' }],
        setPermissionModeMidSession: { supported: true },
      } as never,
      logger: createLogger() as never,
      permissionMode: 'bypassPermissions',
    });

    const first = session.setPermissionModeTracked('ask');
    await vi.waitFor(() => expect(setPermissionMode).toHaveBeenCalledTimes(1));
    const queued = session.setPermissionModeTracked('ask');
    const closing = session.close();

    firstModeChange.resolve();
    await first;
    await expect(queued).rejects.toThrow(/is closing|is closed/);
    expect(setPermissionMode).toHaveBeenCalledTimes(1);

    transportClose.resolve();
    await closing;
  });

  it('rejects a conditional permission restore queued before transport shutdown', async () => {
    const firstModeChange = createDeferred();
    const transportClose = createDeferred();
    const setPermissionMode = vi
      .fn()
      .mockImplementationOnce(() => firstModeChange.promise)
      .mockResolvedValue(undefined);
    const session = new Session({
      id: 'session-queued-restore',
      agentKind: 'codex',
      workDir: '/repo',
      handle: {
        id: 'thread-queued-restore',
        agentKind: 'codex',
        model: 'gpt-5.4',
        close: vi.fn(() => transportClose.promise),
        setPermissionMode,
        setInteractionResolver() {},
      } as unknown as AgentSessionHandle,
      capabilities: {
        permissionModes: [{ id: 'ask', displayName: 'Ask' }],
        setPermissionModeMidSession: { supported: true },
      } as never,
      logger: createLogger() as never,
      permissionMode: 'bypassPermissions',
    });

    const first = session.setPermissionModeTracked('ask');
    await vi.waitFor(() => expect(setPermissionMode).toHaveBeenCalledTimes(1));
    const queued = session.setPermissionModeIfUnchanged(
      { mode: 'ask', generation: 1 },
      'ask',
    );
    const closing = session.close();

    firstModeChange.resolve();
    await first;
    await expect(queued).rejects.toThrow(/is closing|is closed/);
    expect(setPermissionMode).toHaveBeenCalledTimes(1);

    transportClose.resolve();
    await closing;
  });

  it('does not publish closed when transport shutdown fails', async () => {
    const close = vi.fn(async () => {
      throw new Error('transport close failed');
    });
    const handle = {
      id: 'thread-close-failed',
      agentKind: 'codex',
      model: 'gpt-5.4',
      close,
      setInteractionResolver() {},
    } as unknown as AgentSessionHandle;
    const session = new Session({
      id: 'session-close-failed',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: {} as never,
      logger: createLogger() as never,
    });
    const statuses: string[] = [];
    session.onStatusChange((status) => statuses.push(status));

    await expect(session.close()).rejects.toThrow('transport close failed');

    expect(statuses).toEqual(['error']);
    expect(session.getStatus()).toBe('error');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('retries a failed transport shutdown before publishing closed', async () => {
    let attempts = 0;
    const close = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('transport close failed');
    });
    const handle = {
      id: 'thread-close-retry',
      agentKind: 'codex',
      model: 'gpt-5.4',
      close,
      setInteractionResolver() {},
    } as unknown as AgentSessionHandle;
    const session = new Session({
      id: 'session-close-retry',
      agentKind: 'codex',
      workDir: '/repo',
      handle,
      capabilities: {} as never,
      logger: createLogger() as never,
    });
    const statuses: string[] = [];
    session.onStatusChange((status) => statuses.push(status));

    await expect(session.close()).rejects.toThrow('transport close failed');
    expect(session.getStatus()).toBe('error');

    await expect(session.close()).resolves.toBeUndefined();
    expect(statuses).toEqual(['error', 'closed']);
    expect(session.getStatus()).toBe('closed');
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('keeps the status owner when detach fails and publishes closed only after retry', async () => {
    let attempts = 0;
    const detach = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('transport detach failed');
    });
    const handle = {
      id: 'thread-detach-retry',
      agentKind: 'pi',
      model: 'gpt-5.4',
      close: vi.fn(async () => {}),
      detach,
      setInteractionResolver() {},
    } as unknown as AgentSessionHandle;
    const session = new Session({
      id: 'session-detach-retry',
      agentKind: 'pi',
      workDir: '/repo',
      handle,
      capabilities: {} as never,
      logger: createLogger() as never,
    });
    const statuses: string[] = [];
    session.onStatusChange((status) => statuses.push(status));

    await expect(session.detach()).rejects.toThrow('transport detach failed');
    expect(statuses).toEqual(['error']);
    expect(session.getStatus()).toBe('error');

    await expect(session.detach()).resolves.toBeUndefined();
    expect(statuses).toEqual(['error', 'closed']);
    expect(session.getStatus()).toBe('closed');
    expect(detach).toHaveBeenCalledTimes(2);
  });
});


describe('Host automatic review lifecycle', () => {
  function setup(agentKind: 'pi' | 'codex' | 'claude-code' = 'pi', permissionMode: 'auto' | 'ask' | 'bypassPermissions' = 'auto') {
    const events = createAsyncQueue<AgentEvent>();
    let running = false;
    const reviewGate = createDeferred();
    const closeGate = createDeferred();
    const modeGate = createDeferred();
    const planGate = createDeferred();
    let planMode: boolean | null = false;
    const review = vi.fn(async () => { await reviewGate.promise; return { verdict: 'allow' as const }; });
    const handle = { id: 'host-review', agentKind, model: 'm',
      send: async () => { running = true; }, events: () => events, isTurnRunning: () => running,
      requestGracefulStop: async () => ({ status: 'requested' }),
      close: () => closeGate.promise.finally(() => events.end()), setPermissionMode: () => modeGate.promise, abort: async () => {},
      setInteractionResolver() {}, reviewAutoPermissionAction: review,
      getPlanMode: () => planMode,
      setPlanMode: async (enabled: boolean) => { await planGate.promise; planMode = enabled; },
    } as unknown as AgentSessionHandle;
    const session = new Session({ id: 'host-review', agentKind, workDir: '/repo', handle,
      capabilities: { permissionModes: [{ id: 'ask', displayName: 'Ask' }], setPermissionModeMidSession: { supported: true }, planMode: { supported: true } } as never,
      logger: createLogger(), permissionMode, turnStallMs: 0,
    });
    const emit = async (event: AgentEvent) => {
      if (event.type === 'done') running = false;
      const seen = vi.fn();
      const unsubscribe = session.onEvent(seen);
      events.push(event);
      await vi.waitFor(() => expect(seen).toHaveBeenCalled());
      unsubscribe();
    };
    return { session, handle, review, reviewGate, closeGate, modeGate, planGate, setProviderPlanMode: (value: boolean | null) => { planMode = value; }, emit };
  }
  const action = { kind: 'other' as const, description: 'plugin file handoff' };
  it('reports the actual reviewer without bypassing independently initiated Host work', async () => {
    const { session, handle, review, reviewGate, closeGate } = setup('codex');
    expect(session.autoReviewOwner).toBe('cindy');
    handle.getAutoReviewOwner = () => 'native';
    expect(session.autoReviewOwner).toBe('native');
    reviewGate.resolve();
    expect(await session.reviewHostPermissionAction(action)).toMatchObject({ verdict: 'allow' });
    expect(review).toHaveBeenCalledOnce();
    handle.getExecutionPlanMode = () => true;
    expect(session.autoReviewOwner).toBe('cindy');
    handle.getExecutionPlanMode = () => false;
    handle.getAutoReviewOwner = () => 'cindy';
    expect(session.autoReviewOwner).toBe('cindy');
    closeGate.resolve();
    await session.close();
    expect(session.autoReviewOwner).toBe('cindy');
  });
  it('uses execution Plan authority after the one-shot UI toggle has been consumed', async () => {
    const { session, handle, closeGate } = setup('claude-code', 'bypassPermissions');
    expect(session.getPlanMode()).toBe(false);
    for (const active of [true, null]) {
      handle.getExecutionPlanMode = () => active;
      expect(await session.reviewHostPermissionAction(action)).toMatchObject({ verdict: 'block' });
    }
    handle.getExecutionPlanMode = () => false;
    expect(await session.reviewHostPermissionAction(action)).toMatchObject({ verdict: 'allow' });
    closeGate.resolve();
    await session.close();
  });
  it('does not invalidate Host authority for a no-op Plan update', async () => {
    const { session, closeGate } = setup();
    const before = session.stablePlanModeState;
    await session.setPlanMode(false);
    expect(session.stablePlanModeState).toEqual(before);
    closeGate.resolve();
    await session.close();
  });
  it.each(['bypassPermissions', 'auto', 'ask'] as const)('Host %s cannot override enabled or unknown Plan mode', async (mode) => {
    const { session, review, setProviderPlanMode, closeGate } = setup('pi', mode);
    for (const enabled of [true, null]) {
      setProviderPlanMode(enabled);
      expect(await session.reviewHostPermissionAction(action)).toMatchObject({ verdict: 'block' });
    }
    expect(review).not.toHaveBeenCalled();
    closeGate.resolve();
    await session.close();
  });
  it.each(['enabled', 'restored', 'failed'] as const)('Plan changes invalidate pending Host approvals even when %s', async (outcome) => {
    const { session, handle, review, reviewGate, planGate, closeGate } = setup();
    const oldGeneration = session.stablePlanModeState?.generation;
    const pending = session.reviewHostPermissionAction(action);
    await vi.waitFor(() => expect(review).toHaveBeenCalledOnce());
    const changing = session.setPlanMode(true);
    expect(session.stablePlanModeState).toBeNull();
    expect(await session.reviewHostPermissionAction(action)).toMatchObject({ verdict: 'block' });
    planGate.resolve();
    await changing;
    if (outcome !== 'enabled') await session.setPlanMode(false);
    if (outcome === 'failed') {
      handle.setPlanMode = async () => { throw new Error('transport failed'); };
      await expect(session.setPlanMode(true)).rejects.toThrow('transport failed');
    }
    expect(session.stablePlanModeState?.generation).not.toBe(oldGeneration);
    reviewGate.resolve();
    expect(await pending).toMatchObject({ verdict: 'block' });
    closeGate.resolve();
    await session.close();
  });
  it.each(['bypassPermissions', 'ask'] as const)('Host operations follow %s without AI review', async (mode) => {
    const { session, review, closeGate } = setup('pi', mode);
    expect(await session.reviewHostPermissionAction(action)).toEqual({ verdict: mode === 'ask' ? 'ask' : 'allow' });
    expect(review).not.toHaveBeenCalled();
    closeGate.resolve();
    await session.close();
    expect(await session.reviewHostPermissionAction(action)).toMatchObject({ verdict: 'block' });
  });
  it('does not use Full access while the permission mode is changing', async () => {
    const { session, modeGate, closeGate } = setup('pi', 'bypassPermissions');
    const changing = session.setPermissionMode('ask');
    await vi.waitFor(() => expect(session.stablePermissionModeState).toBeNull());
    expect(await session.reviewHostPermissionAction(action)).toMatchObject({ verdict: 'block' });
    modeGate.resolve();
    await changing;
    expect(await session.reviewHostPermissionAction(action)).toEqual({ verdict: 'ask' });
    closeGate.resolve();
    await session.close();
  });
  it('returns the reviewer decision while the session is stable', async () => {
    const { session, reviewGate } = setup();
    reviewGate.resolve();
    expect(await session.reviewHostPermissionAction(action)).toEqual({ verdict: 'allow' });
  });
  it.each(['root-done', 'next-root-turn'] as const)(
    'preserves an active background Host review across %s', async (boundary) => {
      const { session, reviewGate, closeGate, emit } = setup('codex');
      await session.send('Continue the approved background work.');
      await emit({ type: 'tool_use', source: 'codex', turnScope: 'background', data: { toolUseId: 'child-tool', name: 'ghost_call', input: {} } });
      const pending = session.reviewHostPermissionAction(action);
      await emit({ type: 'done', source: 'codex', data: {} });
      if (boundary === 'next-root-turn') await session.send('Continue the approved background work.');
      reviewGate.resolve();
      expect(await pending).toEqual({ verdict: 'allow' });
      closeGate.resolve();
      await session.close();
    },
  );
  it('rejects a late allow even after Stop has returned to active', async () => {
    const { session, reviewGate } = setup();
    const pending = session.reviewHostPermissionAction(action);
    await session.abort();
    expect(session.getStatus()).toBe('active');
    reviewGate.resolve();
    expect(await pending).toMatchObject({ verdict: 'block' });
  });
  it('retains graceful Stop invalidation after normal done clears foreground control', async () => {
    const { session, reviewGate, closeGate, emit } = setup('codex');
    await session.send('Continue the approved background work.');
    const pending = session.reviewHostPermissionAction(action);
    expect(await session.requestGracefulStop()).toMatchObject({ status: 'requested' });
    await emit({ type: 'done', source: 'codex', data: {} });
    expect(session.getTurnControlSnapshot().gracefulStopState).toBe('none');
    reviewGate.resolve();
    expect(await pending).toMatchObject({ verdict: 'block' });
    closeGate.resolve();
    await session.close();
  });
  it('rejects a late allow as soon as closing starts', async () => {
    const { session, reviewGate, closeGate } = setup();
    const pending = session.reviewHostPermissionAction(action);
    const closing = session.close();
    reviewGate.resolve();
    expect(await pending).toMatchObject({ verdict: 'block' });
    closeGate.resolve();
    await closing;
  });
  it('rejects reviews during a permission change and invalidates earlier results', async () => {
    const { session, review, reviewGate, modeGate } = setup();
    const pending = session.reviewHostPermissionAction(action);
    const changing = session.setPermissionMode('ask');
    await vi.waitFor(() => expect(session.stablePermissionModeState).toBeNull());
    expect(await session.reviewHostPermissionAction(action)).toMatchObject({ verdict: 'block' });
    expect(review).toHaveBeenCalledOnce();
    modeGate.resolve();
    await changing;
    reviewGate.resolve();
    expect(await pending).toMatchObject({ verdict: 'block' });
    expect(await session.reviewHostPermissionAction(action)).toEqual({ verdict: 'ask' });
  });
});

describe('Session shutdown-scoped terminal-error suppression', () => {
  function idleSession(isHostShuttingDown: () => boolean, handleRunning = false) {
    const queue = createAsyncQueue<AgentEvent>();
    let running = handleRunning;
    const handle = {
      id: 'pi-runtime', agentKind: 'pi', model: 'm',
      send: vi.fn(async () => { running = true; }),
      events: () => queue,
      isTurnRunning: () => running,
      close: vi.fn(async () => { running = false; queue.end(); }),
      abort: vi.fn(async () => { running = false; }),
      setInteractionResolver() {},
    } as unknown as AgentSessionHandle;
    const session = new Session({ id: 'pi-task', agentKind: 'pi', workDir: '/repo',
      handle, capabilities: {} as never, logger: createLogger(), turnStallMs: 0,
      isHostShuttingDown });
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push(event));
    return { session, queue, seen };
  }

  it('suppresses a terminal provider error on an idle session once host shutdown begins', async () => {
    const { session, queue, seen } = idleSession(() => true);
    queue.push({ type: 'error', source: 'pi',
      data: { message: 'process killed during shutdown', isTerminal: true, reason: 'process_died' } });
    queue.push({ type: 'text', source: 'pi', data: { text: 'late output', isFinal: true } });
    queue.end();
    await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
    expect(seen.map((event) => event.type)).toEqual(['text']);
  });

  it('still surfaces a terminal provider error while a turn is running during shutdown', async () => {
    const { session, queue, seen } = idleSession(() => true, true);
    queue.push({ type: 'error', source: 'pi',
      data: { message: 'crash mid-turn', isTerminal: true, reason: 'sdk_stream_crashed' } });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]?.data).toMatchObject({ reason: 'sdk_stream_crashed', isTerminal: true });
    queue.end();
    await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
  });

  it('delivers terminal errors normally when the host is not shutting down', async () => {
    const { session, queue, seen } = idleSession(() => false);
    queue.push({ type: 'error', source: 'pi',
      data: { message: 'idle crash without shutdown', isTerminal: true, reason: 'process_died' } });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    queue.end();
    await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
  });
});

describe.each(['claude-code', 'pi'] as const)('Session %s explicit host shutdown reservation', (agentKind) => {
  const usage = { inputTokens: 120, outputTokens: 8, cacheReadTokens: 60, cacheCreationTokens: 0 };
  function fixture() {
    const queue = createAsyncQueue<AgentEvent>();
    let running = false;
    const handle = {
      id: 'shutdown-runtime', agentKind, model: 'm',
      send: vi.fn(async () => { running = true; }), isTurnRunning: () => running,
      events: () => queue, abort: vi.fn(async () => {}),
      close: vi.fn(async () => { queue.end(); }), setInteractionResolver() {},
      getPendingTurnUsage: () => usage,
    } as unknown as AgentSessionHandle;
    const session = new Session({ id: 'shutdown-task', agentKind, workDir: '/repo',
      handle, capabilities: {} as never, logger: createLogger(), turnStallMs: 0 });
    const seen: AgentEvent[] = [];
    session.onEvent(event => seen.push(event));
    return { queue, handle, session, seen };
  }

  it('settles active cleanup once as cancelled without aborting before the process sweep', async () => {
    const { queue, handle, session, seen } = fixture();
    await session.send('work');
    session.prepareForHostShutdown();
    session.prepareForHostShutdown();
    expect(handle.close).not.toHaveBeenCalled();
    expect(handle.abort).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
    await expect(session.send('late work')).rejects.toThrow();
    queue.push({ type: 'error', source: agentKind,
      data: { message: 'SIGKILL', isTerminal: true, reason: 'sdk_stream_crashed' } });
    queue.end();
    await session.detach({ reason: 'app-quit' });
    expect(handle.close).toHaveBeenCalledOnce();
    expect(seen.map(event => [event.type, event.data])).toEqual([['done', { status: 'cancelled', usage }]]);
    expect(session.getStatus()).toBe('closed');
  });

  it('fences pending preparation without aborting the send signal before the sweep', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    const gate = createDeferred();
    let signal: AbortSignal | undefined;
    const handle = {
      id: 'preparing', agentKind, model: 'm',
      send: vi.fn(async () => {}), isTurnRunning: () => false,
      events: () => queue, abort: vi.fn(async () => {}),
      close: vi.fn(async () => { queue.end(); }), setInteractionResolver() {},
    } as unknown as AgentSessionHandle;
    const session = new Session({ id: 'preparing-task', agentKind, workDir: '/repo',
      handle, capabilities: {} as never, logger: createLogger(), turnStallMs: 0 });
    const accepted = vi.fn(async (value?: AbortSignal) => { signal = value; await gate.promise; });
    const sending = session.send('not yet dispatched', { onAccepted: accepted });
    await vi.waitFor(() => expect(signal).toBeDefined());
    session.prepareForHostShutdown();
    expect(signal?.aborted).toBe(false);
    expect(handle.close).not.toHaveBeenCalled();
    await session.detach({ reason: 'app-quit' });
    expect(signal?.aborted).toBe(true);
    gate.resolve();
    await expect(sending).rejects.toThrow();
    expect(handle.send).not.toHaveBeenCalled();
  });

  it('keeps a real crash observed before quit and does not replace it with cancellation', async () => {
    const { queue, session, seen } = fixture();
    await session.send('work');
    queue.push({ type: 'error', source: agentKind,
      data: { message: 'natural crash', isTerminal: true, reason: 'sdk_stream_crashed' } });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    session.prepareForHostShutdown();
    await session.detach({ reason: 'app-quit' });
    expect(seen.map(event => event.type)).toEqual(['error']);
  });

  it('does not add cancellation to a completed turn', async () => {
    const { queue, session, seen } = fixture();
    await session.send('work');
    queue.push({ type: 'done', source: agentKind, data: { status: 'completed' } });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    session.prepareForHostShutdown();
    await session.detach({ reason: 'app-quit' });
    expect(seen.map(event => [event.type, event.data])).toEqual([['done', { status: 'completed' }]]);
  });

  it('logs structured redacted warn diagnostics with handle close diagnostics when event loop exits mid-turn', async () => {
    const queue = createAsyncQueue<AgentEvent>();
    let running = false;
    const warn = vi.fn();
    const logger = { ...createLogger(), warn, child() { return logger; } };
    const handle = {
      id: 'remote-proxy',
      agentKind,
      model: 'm',
      send: vi.fn(async () => { running = true; }),
      isTurnRunning: () => running,
      events: () => queue,
      abort: vi.fn(async () => { running = false; }),
      close: vi.fn(async () => { running = false; queue.end(); }),
      setInteractionResolver() {},
      getCloseDiagnostics: () => ({
        closeReason: 'read-failed',
        errorCode: 'LINK_TIMEOUT',
        eventCount: 1,
        closed: true,
        nestedSecret: { raw: 'should-be-dropped' } as unknown as string,
      }),
    } as unknown as AgentSessionHandle;

    const session = new Session({
      id: 'diag-session',
      agentKind,
      workDir: '/repo',
      handle,
      capabilities: {} as never,
      logger,
      turnStallMs: 0,
    });
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push(event));

    await session.send('hello');
    queue.push({ type: 'text', source: agentKind, data: { text: 'partial' } });
    queue.end();

    await vi.waitFor(() => expect(seen.some((e) => e.type === 'error')).toBe(true));
    expect(seen.find((e) => e.type === 'error')?.data).toMatchObject({
      reason: 'session_event_loop_crashed',
      isTerminal: true,
    });
    expect(warn).toHaveBeenCalledWith(
      'event loop ended unexpectedly mid-turn without a terminal event',
      expect.objectContaining({
        unfinishedTurn: true,
        lastEventType: 'text',
        lastProductActivityAgoMs: expect.any(Number),
        handle: {
          closeReason: 'read-failed',
          errorCode: 'LINK_TIMEOUT',
          eventCount: 1,
          closed: true,
        },
      }),
    );
  });

  it('clears turn-stall watchdog and abort-recovery timers on detach and close', async () => {
    vi.useFakeTimers();
    try {
      const queue = createAsyncQueue<AgentEvent>();
      let running = false;
      const close = vi.fn(async () => { running = false; queue.end(); });
      const detach = vi.fn(async () => { running = false; queue.end(); });
      const handle = {
        id: 'detach-timers-handle',
        agentKind: 'claude-code' as const,
        model: 'm',
        send: vi.fn(async () => { running = true; }),
        isTurnRunning: () => running,
        events: () => queue,
        abort: vi.fn(async () => {}),
        close,
        detach,
        setInteractionResolver() {},
      } as unknown as AgentSessionHandle;

      const session = new Session({
        id: 'detach-timers-session',
        agentKind: 'claude-code',
        workDir: '/repo',
        handle,
        capabilities: {} as never,
        logger: createLogger() as never,
        turnStallMs: 10_000,
      });

      await session.send('hello');
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      await session.detach({ reason: 'account-boundary' });
      expect(vi.getTimerCount()).toBe(0);

      const queue2 = createAsyncQueue<AgentEvent>();
      let running2 = false;
      const handle2 = {
        id: 'close-abort-timer-handle',
        agentKind: 'claude-code' as const,
        model: 'm',
        send: vi.fn(async () => { running2 = true; }),
        isTurnRunning: () => running2,
        events: () => queue2,
        abort: vi.fn(async () => {}),
        close: vi.fn(async () => { running2 = false; queue2.end(); }),
        setInteractionResolver() {},
      } as unknown as AgentSessionHandle;

      const session2 = new Session({
        id: 'close-abort-timer-session',
        agentKind: 'claude-code',
        workDir: '/repo',
        handle: handle2,
        capabilities: {} as never,
        logger: createLogger() as never,
        turnStallMs: 10_000,
      });

      await session2.send('hello');
      await session2.abort();
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      await session2.close();
      expect(vi.getTimerCount()).toBe(0);

      const queue3 = createAsyncQueue<AgentEvent>();
      let running3 = false;
      const compactSession = vi.fn(async () => ({ compacted: true }));
      const handle3 = {
        id: 'compact-abort-timer-handle',
        agentKind: 'codex' as const,
        model: 'gpt-5.4',
        send: vi.fn(async () => { running3 = true; }),
        isTurnRunning: () => running3,
        events: () => queue3,
        abort: vi.fn(async () => { running3 = false; }),
        compactSession,
        close: vi.fn(async () => { running3 = false; queue3.end(); }),
        setInteractionResolver() {},
      } as unknown as AgentSessionHandle;

      const session3 = new Session({
        id: 'compact-abort-timer-session',
        agentKind: 'codex',
        workDir: '/repo',
        handle: handle3,
        capabilities: { manualCompact: { supported: true } } as never,
        logger: createLogger() as never,
        turnStallMs: 0,
      });

      await session3.abort();
      expect(vi.getTimerCount()).toBe(1);

      await session3.compactSession();
      expect(compactSession).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      await session3.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows abort recovery to rearm after prepareForHostShutdown and resets schedule state on failed detach or close', async () => {
    vi.useFakeTimers();
    try {
      const queue1 = createAsyncQueue<AgentEvent>();
      let running1 = false;
      const handle1 = {
        id: 'rearm-shutdown-handle',
        agentKind: 'claude-code' as const,
        model: 'claude-sonnet-4-6',
        send: vi.fn(async () => { running1 = true; }),
        isTurnRunning: () => running1,
        events: () => queue1,
        abort: vi.fn(async () => {}),
        close: vi.fn(async () => { running1 = false; queue1.end(); }),
        setInteractionResolver() {},
      } as unknown as AgentSessionHandle;

      const session1 = new Session({
        id: 'rearm-shutdown-session',
        agentKind: 'claude-code',
        workDir: '/repo',
        handle: handle1,
        capabilities: {} as never,
        logger: createLogger() as never,
        turnStallMs: 0,
      });
      const events1: AgentEvent[] = [];
      session1.onEvent((event) => events1.push(event));

      await session1.send('still running');
      await session1.abort();
      expect(vi.getTimerCount()).toBe(1);

      session1.prepareForHostShutdown();
      expect(vi.getTimerCount()).toBe(0);

      await session1.abort();
      expect(vi.getTimerCount()).toBe(1);

      await session1.close();
      expect(vi.getTimerCount()).toBe(0);
      expect(events1.some((event) => event.type === 'done' && (event.data as { status?: string }).status === 'cancelled')).toBe(true);
      expect((session1 as unknown as { abortRecoveryScheduledFor: number | null }).abortRecoveryScheduledFor).toBeNull();

      const queue2 = createAsyncQueue<AgentEvent>();
      let running2 = false;
      const handle2 = {
        id: 'failed-detach-handle',
        agentKind: 'claude-code' as const,
        model: 'claude-sonnet-4-6',
        send: vi.fn(async () => { running2 = true; }),
        isTurnRunning: () => running2,
        events: () => queue2,
        abort: vi.fn(async () => {}),
        detach: vi.fn(async () => { throw new Error('detach failed'); }),
        close: vi.fn(async () => { running2 = false; queue2.end(); }),
        setInteractionResolver() {},
      } as unknown as AgentSessionHandle;

      const session2 = new Session({
        id: 'failed-detach-session',
        agentKind: 'claude-code',
        workDir: '/repo',
        handle: handle2,
        capabilities: {} as never,
        logger: createLogger() as never,
        turnStallMs: 0,
      });

      await session2.send('work');
      await session2.abort();
      expect(vi.getTimerCount()).toBe(1);

      await expect(session2.detach()).rejects.toThrow('detach failed');
      expect(vi.getTimerCount()).toBe(0);
      expect((session2 as unknown as { abortRecoveryScheduledFor: number | null }).abortRecoveryScheduledFor).toBeNull();
      await session2.close();

      const queue3 = createAsyncQueue<AgentEvent>();
      let running3 = false;
      const handle3 = {
        id: 'failed-close-handle',
        agentKind: 'claude-code' as const,
        model: 'claude-sonnet-4-6',
        send: vi.fn(async () => { running3 = true; }),
        isTurnRunning: () => running3,
        events: () => queue3,
        abort: vi.fn(async () => {}),
        close: vi.fn(async () => { throw new Error('close failed'); }),
        setInteractionResolver() {},
      } as unknown as AgentSessionHandle;

      const session3 = new Session({
        id: 'failed-close-session',
        agentKind: 'claude-code',
        workDir: '/repo',
        handle: handle3,
        capabilities: {} as never,
        logger: createLogger() as never,
        turnStallMs: 0,
      });

      await session3.send('work');
      await session3.abort();
      expect(vi.getTimerCount()).toBe(1);

      await expect(session3.close()).rejects.toThrow('close failed');
      expect(vi.getTimerCount()).toBe(0);
      expect((session3 as unknown as { abortRecoveryScheduledFor: number | null }).abortRecoveryScheduledFor).toBeNull();
      queue3.end();
    } finally {
      vi.useRealTimers();
    }
  });
});
