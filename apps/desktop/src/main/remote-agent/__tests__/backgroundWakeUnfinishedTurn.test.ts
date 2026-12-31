import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { Session, type UserMessage } from '@cindy/maker-core';
import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentInputCoordinator } from '../../maker-ipc/agent-input-coordinator';
import { isSessionTurnDispatchBoundaryBusy, SessionTurnActivityTracker } from '../../maker-ipc/sessionTurnActivityTracker';
import { BackgroundWakeDeferral, canStartBackgroundWake, RemoteExecBackgroundNotifier } from '../controller/backgroundJobWakeup';
import { createRemoteAgentHandle, type RemoteAgentHandleController } from '../controller/proxyHandle';
import { RemoteAgentRunClient } from '../controller/runClient';
import type { RemoteAgentPoller } from '../controller/poller';
import { ExecutorWorkspace } from '../executor/workspace';

const TASK = 'task';
const running = { t: 'state', state: { turnRunning: true } };
const idle = { t: 'state', state: { turnRunning: false } };
const output = { t: 'event', event: { type: 'text', source: 'codex', data: { text: 'hi' } } };
const done = { t: 'event', event: { type: 'done', source: 'codex', data: {} } };
const failed = { t: 'event', event: { type: 'error', source: 'codex', data: { message: 'failed', isTerminal: true } } };

function fixture({ inputQueue = false } = {}) {
  const sent: string[] = [];
  const accepted: string[] = [];
  const remoteSends: string[] = [];
  const settled = vi.fn();
  let beforeQueueing: (() => void | Promise<void>) | undefined;
  let afterRefusal: (() => Promise<void>) | undefined;
  let rejectSend = false;
  const deliver = (item: unknown) => client.onData(Buffer.from(`${JSON.stringify(item)}\n`), false);
  const client = new RemoteAgentRunClient(randomUUID(), {
    unregister: vi.fn(),
    invoke: async (args: unknown[], options?: { beforeDispatch?: () => void }) => {
      options?.beforeDispatch?.();
      const request = args[0] as { op: string; callId: string; method?: string };
      if (request.op === 'call' && request.method === 'send') remoteSends.push(JSON.stringify(args[0]));
      if (request.op === 'call') {
        deliver(rejectSend && request.method === 'send'
          ? { t: 'result', callId: request.callId, ok: false, error: { code: 'TURN_DISPATCH_REJECTED', message: 'busy' } }
          : { t: 'result', callId: request.callId, ok: true });
      }
      if (request.op === 'close') deliver({ t: 'closed', reason: 'closed' });
      return {};
    },
  } as unknown as RemoteAgentPoller, {
    onEvent: (event) => controller.onEvent(event),
    onState: (state) => controller.onState(state),
    onClosed: (reason, error) => controller.onClosed(reason, error?.message, client.runId),
    onRequest: async () => ({ type: 'callback' }),
    onWs() {},
  }, randomUUID);
  const activity = new SessionTurnActivityTracker();
  const queue = inputQueue ? new AgentInputCoordinator({
    touchUserSend: async () => {},
    getAgentKind: () => 'codex',
    getSdkSessionId: async () => TASK,
    getTurnGeneration: () => session.getTurnGeneration(),
    getTurnSessionIdentity: () => session,
    getObservedCurrentTurnTerminal: () => session.getObservedCurrentTurnTerminal(),
    emitProjection: () => wakes.onSessionMaybeIdle(TASK),
    screenUserMessage: async () => ({ action: 'allow' }),
    beforeDispatchUserTurn: () => {},
    persistQueueSnapshot: () => {},
    onUserAction: () => {},
    sendToAgent: async (_id: string, message: UserMessage) => {
      const result = await session.send(message);
      if (result.accepted) accepted.push(String(message.content));
      return { kind: 'session-dispatch', source: 'test', dispatched: result.accepted };
    },
    isTurnRunning: () => isSessionTurnDispatchBoundaryBusy(activity, TASK, session),
    isLiveTurnRunning: () => session.isTurnRunning(),
    hasPendingInteraction: () => false,
  } as never) : undefined;
  const wakes = new BackgroundWakeDeferral({
    port: {
      prepare: async () => { await queue?.ensureQueueRestored(TASK); },
      canStartNow: (id) => canStartBackgroundWake(id, {
        canDispatchImmediately: () => queue?.canDispatchImmediately(TASK) ?? true,
        isIdleForRouteApply: () => !session.isTurnRunning() && session.listBackgroundTasks().length === 0,
        pendingNativeWakes: () => session.countPendingWakeContinuations(),
        hasUnfinishedTurn: () => session.hasUnfinishedHandleTurn(),
      }),
      send: async (input) => {
        await beforeQueueing?.();
        try {
          input.assertDispatchCurrent?.();
        } catch (error) {
          await afterRefusal?.();
          throw error;
        }
        sent.push(input.message);
        const text = `${UI_ACTION_TRIGGER_PREFIX}${input.message}`;
        const options = { model: 'fixture', effort: 'medium', permissionMode: 'default', workingDir: os.tmpdir() };
        queue?.enqueue(TASK, { clientId: input.clientId, text, persistedContent: text, ...options,
          chatMessage: { clientId: input.clientId, role: 'user', content: text, isStreaming: false, createdAt: new Date().toISOString() },
          createOpts: { agentKind: 'codex', userPrompt: '', ...options } } as never);
        return { ok: true, queuedMessageId: input.clientId };
      },
    },
  });
  const notifier = new RemoteExecBackgroundNotifier({ sessionId: TASK, continuation: wakes, newId: randomUUID });
  const controller: RemoteAgentHandleController = createRemoteAgentHandle({
    client,
    started: { id: 'native', agentKind: 'codex', model: 'fixture', shadowDir: '', methods: [], state: {} },
    workspace: new ExecutorWorkspace({ workingDir: os.tmpdir() }),
    recordApproval() {},
    newId: randomUUID,
    dispose: async () => notifier.dispose(),
    onAbort: () => notifier.onAbort(),
    onAgentSettled: () => { settled(); wakes.onSessionMaybeIdle(TASK); },
  });
  const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
  const session = new Session({ id: TASK, agentKind: 'codex', workDir: os.tmpdir(),
    handle: controller.handle, capabilities: {} as never, logger, turnStallMs: 0 });
  session.setTurnLifecycleObserver({ beforeProviderStart() {}, onUndispatched() {}, onTerminal() {},
    onProviderInitiatedTurn: (generation: number) => queue?.noteProviderInitiatedTurn(TASK, generation) } as never);
  session.onEvent((event) => {
    if (!queue) return;
    if (event.type === 'status' && (event.data as { isRunning?: boolean }).isRunning) activity.setSessionInTurn(TASK, true);
    if (event.type === 'done' || event.type === 'error') activity.scheduleIdleAfterTerminalBroadcast(TASK);
    if (event.type === 'done' || event.type === 'error' || event.type === 'agent_task_update') wakes.onSessionMaybeIdle(TASK);
  });
  const settle = () => vi.advanceTimersByTimeAsync(5_000);
  const finishCommand = async (id = 'bash_tests') => {
    notifier.onJobExited({ id, exitCode: 0, errored: false }, notifier.currentEpoch());
    await settle();
  };
  const start = async (source: 'a sent message' | 'agent output') => {
    if (source === 'a sent message') await session.send({ type: 'user', content: 'work' });
    deliver(running);
    if (source === 'agent output') deliver(output);
  };
  const reconnect = (state: Record<string, unknown>) => controller.onReconnected(
    { id: 'native', agentKind: 'codex', model: 'fixture', shadowDir: '', methods: [], state }, randomUUID());
  const drain = () => new Promise<void>((resolve) => controller.afterQueuedEvents(resolve));
  return { controller, session, wakes, sent, accepted, remoteSends, settled, notifier, deliver, settle, drain, finishCommand, start, reconnect,
    otherCommandUpdated: async () => {
      controller.emitLocalEvent({ type: 'agent_task_update', source: 'codex',
        data: { taskId: 'bash_b', taskType: 'local_bash', provider: 'claude-code', status: 'completed' } } as never);
      await drain();
    },
    answerQuestion: () => {
      queue?.setInteractionLock(TASK, 'question', true);
      queue?.setInteractionLock(TASK, 'question', false);
    },
    runBeforeQueueing: (run: () => void | Promise<void>) => { beforeQueueing = run; },
    runAfterRefusal: (run: () => Promise<void>) => { afterRefusal = run; },
    otherIdleSignal: () => wakes.onSessionMaybeIdle(TASK),
    rejectNextSend: () => { rejectSend = true; } };
}

const sources = ['a sent message', 'agent output'] as const;

describe('background wake while a turn on the other computer is unfinished', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(sources.flatMap((source) => [
    { source, gap: 'only the state turns idle' },
    { source, gap: 'another idle signal arrives' },
    { source, gap: 'the command finishes then' },
  ]))('waits for the end of a turn with $source when $gap, then wakes once', async ({ source, gap }) => {
    const f = fixture();
    await f.start(source);
    if (gap !== 'the command finishes then') await f.finishCommand();
    f.deliver(idle);
    if (gap === 'another idle signal arrives') f.otherIdleSignal();
    if (gap === 'the command finishes then') await f.finishCommand();
    await f.settle();
    expect(f.sent).toEqual([]);

    f.deliver(done);
    await f.settle();
    f.otherIdleSignal();
    await f.settle();
    expect(f.sent).toHaveLength(1);
    await f.session.close();
  });

  it.each(sources.flatMap((source) => [
    { source, exit: 'a terminal error', leave: (f: ReturnType<typeof fixture>) => f.deliver(failed) },
    { source, exit: 'a lost run', leave: (f: ReturnType<typeof fixture>) =>
      f.controller.onInterrupted({ reason: 'missing', runId: 'old' }) },
    { source, exit: 'a lost run whose replacement is idle', leave: (f: ReturnType<typeof fixture>) => {
      f.controller.onInterrupted({ reason: 'missing', runId: 'old' });
      f.reconnect({ turnRunning: false });
    } },
    { source, exit: 'a new idle run after the end event was lost', leave: (f: ReturnType<typeof fixture>) =>
      f.reconnect({ turnRunning: false }) },
    { source, exit: 'the host giving up on a stale turn', leave: (f: ReturnType<typeof fixture>) => {
      f.session.reconcileStaleIdleTurnBoundary();
    } },
  ]))('rechecks the wake after a turn with $source ends through $exit', async ({ source, leave }) => {
    const f = fixture();
    await f.start(source);
    f.deliver(idle);
    await f.finishCommand();
    expect(f.sent).toEqual([]);

    leave(f);
    await f.settle();
    expect(f.sent).toHaveLength(1);
    await f.session.close();
  });

  it('rechecks the wake when the message that was holding it is rejected', async () => {
    const f = fixture();
    f.rejectNextSend();
    const sending = f.session.send({ type: 'user', content: 'work' }).catch(() => undefined);
    const finishing = f.finishCommand();
    await Promise.all([sending, finishing]);
    await f.settle();
    expect(f.sent).toHaveLength(1);
    await f.session.close();
  });

  it.each(['stopped', 'closed'] as const)('drops the wake when the unfinished turn is %s', async (how) => {
    const f = fixture();
    await f.start('a sent message');
    f.deliver(idle);
    await f.finishCommand();
    await (how === 'stopped' ? f.session.abort() : f.session.close());
    f.deliver(done);
    f.otherIdleSignal();
    await f.settle();
    expect(f.sent).toEqual([]);
    await f.session.close();
  });

  it('still wakes for a command that finishes after the user stopped an earlier turn', async () => {
    const f = fixture();
    await f.start('a sent message');
    await f.session.abort();
    f.deliver(idle);
    await f.finishCommand('bash_later');
    expect(f.sent).toHaveLength(1);
    await f.session.close();
  });

  it('waits for the turn a new run took over', async () => {
    const f = fixture();
    await f.start('a sent message');
    await f.finishCommand();
    f.reconnect({ turnRunning: true });
    f.deliver(output);
    f.deliver(idle);
    f.otherIdleSignal();
    await f.settle();
    expect(f.sent).toEqual([]);
    f.deliver(done);
    await f.settle();
    expect(f.sent).toHaveLength(1);
    await f.session.close();
  });

  it.each([
    { name: 'late output after the turn ended', prepare: async (f: ReturnType<typeof fixture>) => {
      await f.start('a sent message');
      f.deliver(done);
      f.deliver(idle);
      f.deliver(output);
    } },
    { name: 'late output before the state turns idle', prepare: async (f: ReturnType<typeof fixture>) => {
      await f.start('a sent message');
      f.deliver(done);
      f.deliver(output);
      f.deliver({ t: 'state', state: { turnRunning: true, model: 'other' } });
      f.deliver(idle);
    } },
    { name: 'late output after the user stopped the turn', prepare: async (f: ReturnType<typeof fixture>) => {
      await f.start('a sent message');
      await f.session.abort();
      f.deliver(idle);
      f.deliver(done);
      f.deliver(output);
    } },
    { name: 'old output replayed by a new idle run', prepare: async (f: ReturnType<typeof fixture>) => {
      await f.start('agent output');
      f.controller.onInterrupted({ reason: 'missing', runId: 'old' });
      f.reconnect({ turnRunning: false });
      f.deliver(output);
    } },
    { name: 'the first output without any reported turn', prepare: async (f: ReturnType<typeof fixture>) => {
      f.deliver(output);
      f.deliver({ t: 'state', state: { model: 'other' } });
    } },
  ])('does not hold the wake forever because of $name', async ({ prepare }) => {
    const f = fixture();
    await prepare(f);
    await f.settle();
    await f.finishCommand();
    expect(f.sent).toHaveLength(1);
    await f.session.close();
  });

  it('waits for the next sent turn after the host gave up on a stale one', async () => {
    const f = fixture();
    await f.start('a sent message');
    f.deliver(idle);
    f.session.reconcileStaleIdleTurnBoundary();
    await f.session.send({ type: 'user', content: 'next' });
    f.deliver(running);
    f.deliver(output);
    f.deliver(idle);
    await f.finishCommand();
    expect(f.sent).toEqual([]);
    f.deliver(done);
    await f.settle();
    expect(f.sent).toHaveLength(1);
    await f.session.close();
  });
});

describe('background wake through the real input queue while a taken-over turn is unfinished', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    'done', 'error then idle status', 'held only', 'running status', 'command update before idle', 'command update after idle',
    'merge with another command', 'question answered', 'command update after reconnect',
  ] as const)('holds through %s until the turn really ends, then sends once', async (mode) => {
    const f = fixture({ inputQueue: true });
    const exit = (id: string) => f.notifier.onJobExited({ id, exitCode: 0, errored: false }, f.notifier.currentEpoch());
    if (mode === 'command update after reconnect') f.reconnect({ turnRunning: true });
    else f.deliver(running);
    if (mode === 'running status') f.deliver({ t: 'event', event: { type: 'status', source: 'codex', data: { isRunning: true } } });
    f.deliver(output);
    await f.drain();
    exit('bash_a');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.sent).toEqual([]);

    if (mode === 'command update before idle') await f.otherCommandUpdated();
    if (mode === 'held only' || mode === 'merge with another command') {
      await f.otherCommandUpdated();
      exit('bash_b');
    }
    if (mode === 'merge with another command') await vi.advanceTimersByTimeAsync(300);
    f.deliver(idle);
    if (mode === 'command update after idle' || mode === 'command update after reconnect' || mode === 'running status') {
      await f.otherCommandUpdated();
    }
    if (mode === 'question answered') f.answerQuestion();
    expect(f.session.isTurnRunning()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_200);
    expect(f.settled).not.toHaveBeenCalled();
    expect(f.sent).toEqual([]);
    expect(f.remoteSends).toEqual([]);

    f.deliver(mode === 'error then idle status' ? failed : done);
    if (mode === 'error then idle status') f.deliver({ t: 'event', event: { type: 'status', source: 'codex', data: { isRunning: false } } });
    await f.drain();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.settled).toHaveBeenCalledOnce();
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toContain('bash_a');
    if (mode === 'held only' || mode === 'merge with another command') expect(f.sent[0]).toContain('bash_b');
    expect(f.accepted).toHaveLength(1);
    expect(f.remoteSends).toHaveLength(1);
    expect(f.remoteSends[0]).toContain('bash_a');
    await f.session.close();
  });

  it('checks again right before queueing and retries when the turn that got in between ends before the wake is held again', async () => {
    const f = fixture({ inputQueue: true });
    let checks = 0;
    f.runBeforeQueueing(async () => {
      checks += 1;
      if (checks > 1) return;
      f.deliver(running);
      f.deliver(output);
      f.deliver(idle);
    });
    f.runAfterRefusal(async () => {
      f.deliver(done);
      await f.drain();
    });
    await f.finishCommand('bash_a');
    expect(checks).toBe(2);
    expect(f.sent).toHaveLength(1);
    expect(f.remoteSends).toHaveLength(1);
    await f.session.close();
  });
});
