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
const state = (fields: Record<string, unknown>) => ({ t: 'state', state: fields });

function fixture({ idleSignal = true } = {}) {
  const sent: string[] = [];
  const remoteSends: string[] = [];
  const idleObserver = vi.fn();
  let beforeQueueing: (() => void | Promise<void>) | undefined;
  let afterRefusal: (() => Promise<void>) | undefined;
  const deliver = (item: unknown) => client.onData(Buffer.from(`${JSON.stringify(item)}\n`), false);
  const client = new RemoteAgentRunClient(randomUUID(), {
    unregister: vi.fn(),
    invoke: async (args: unknown[], options?: { beforeDispatch?: () => void }) => {
      options?.beforeDispatch?.();
      const request = args[0] as { op: string; callId: string; method?: string };
      if (request.op === 'call' && request.method === 'send') remoteSends.push(JSON.stringify(args[0]));
      if (request.op === 'call') {
        deliver({ t: 'result', callId: request.callId, ok: true });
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
  const queue = new AgentInputCoordinator({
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
      return { kind: 'session-dispatch', source: 'test', dispatched: result.accepted };
    },
    isTurnRunning: () => isSessionTurnDispatchBoundaryBusy(activity, TASK, session),
    isLiveTurnRunning: () => session.isTurnRunning(),
    hasPendingInteraction: () => false,
  } as never);
  const wakes = new BackgroundWakeDeferral({
    port: {
      prepare: async () => { await queue.ensureQueueRestored(TASK); },
      canStartNow: (id) => canStartBackgroundWake(id, {
        canDispatchImmediately: () => queue.canDispatchImmediately(TASK),
        isIdleForRouteApply: () => !session.isTurnRunning() && session.listBackgroundTasks().length === 0,
        pendingNativeWakes: () => session.countPendingWakeContinuations(),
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
        queue.enqueue(TASK, { clientId: input.clientId, text, persistedContent: text, ...options,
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
    onAgentIdle: (stillIdle) => {
      if (!idleSignal) return;
      wakes.onSessionMaybeIdle(TASK, stillIdle);
      idleObserver();
    },
  });
  const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
  const session = new Session({ id: TASK, agentKind: 'codex', workDir: os.tmpdir(),
    handle: controller.handle, capabilities: {} as never, logger, turnStallMs: 0 });
  session.setTurnLifecycleObserver({ beforeProviderStart() {}, onUndispatched() {}, onTerminal() {},
    onProviderInitiatedTurn: (generation: number) => queue.noteProviderInitiatedTurn(TASK, generation) } as never);
  session.onEvent((event) => {
    if (event.type === 'status' && (event.data as { isRunning?: boolean }).isRunning) activity.setSessionInTurn(TASK, true);
    if (event.type === 'done' || event.type === 'error') activity.scheduleIdleAfterTerminalBroadcast(TASK);
    if (event.type === 'done' || event.type === 'error' || event.type === 'agent_task_update') wakes.onSessionMaybeIdle(TASK);
  });
  const settle = () => vi.advanceTimersByTimeAsync(5_000);
  const finishCommand = async (id = 'bash_tests') => {
    notifier.onJobExited({ id, exitCode: 0, errored: false }, notifier.currentEpoch());
    await settle();
  };
  const reconnect = (state: Record<string, unknown>) => controller.onReconnected(
    { id: 'native', agentKind: 'codex', model: 'fixture', shadowDir: '', methods: [], state }, randomUUID());
  const drain = () => new Promise<void>((resolve) => controller.afterQueuedEvents(resolve));
  return { controller, session, sent, remoteSends, idleObserver, deliver, settle, drain, finishCommand, reconnect,
    sendMessage: () => session.send({ type: 'user', content: 'work' }),
    otherCommandUpdated: async () => {
      controller.emitLocalEvent({ type: 'agent_task_update', source: 'codex',
        data: { taskId: 'bash_b', taskType: 'local_bash', provider: 'claude-code', status: 'completed' } } as never);
      await drain();
    },
    answerQuestion: () => {
      queue.setInteractionLock(TASK, 'question', true);
      queue.setInteractionLock(TASK, 'question', false);
    },
    runBeforeQueueing: (run: () => void | Promise<void>) => { beforeQueueing = run; },
    runAfterRefusal: (run: () => Promise<void>) => { afterRefusal = run; },
  };
}

type Fixture = ReturnType<typeof fixture>;
type Step = (f: Fixture) => unknown;
const frame = (...items: unknown[]): Step => (f) => items.forEach((item) => f.deliver(item));
const advance = (ms: number): Step => () => vi.advanceTimersByTimeAsync(ms);
const command: Step = (f) => f.finishCommand();
const message: Step = (f) => f.sendMessage();
const takeOver: Step = (f) => f.reconnect({ turnRunning: true });
const update: Step = (f) => f.otherCommandUpdated();
const question: Step = (f) => f.answerQuestion();

async function sendsAfterEachStep(steps: Step[], idleSignal: boolean): Promise<number[]> {
  const f = fixture({ idleSignal });
  const sends: number[] = [];
  for (const step of steps) {
    await step(f);
    await f.drain();
    await vi.advanceTimersByTimeAsync(300);
    sends.push(f.remoteSends.filter((send) => send.includes('bash_tests')).length);
  }
  await f.session.close();
  return sends;
}

describe('extra idle signal for held background wakes', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    { name: 'its pending wake', busy: { turnRunning: false, pendingWake: 1 }, clear: frame(state({ pendingWake: 0 })) },
    { name: 'its background task', busy: { turnRunning: false, backgroundTasks: [{ taskId: 't' }] }, clear: frame(state({ backgroundTasks: [] })) },
    { name: 'its running flag', busy: { turnRunning: true }, clear: frame(idle) },
    { name: 'its background task on a new run', busy: { turnRunning: false, backgroundTasks: [{ taskId: 't' }] },
      clear: ((f) => f.reconnect({ turnRunning: false, backgroundTasks: [] })) as Step },
  ])('delivers a wake once when the other computer clears $name through state alone after a finished turn', async ({ busy, clear }) => {
    const steps = [message, frame(running, output, done, state(busy)), advance(500), command, clear, advance(5_000)];
    expect(await sendsAfterEachStep(steps, false)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(await sendsAfterEachStep(steps, true)).toEqual([0, 0, 0, 0, 1, 1]);
  });

  it.each<{ name: string; steps: Step[] }>([
    { name: 'a sent turn that reports idle before it ends', steps: [message, frame(running, output), command, frame(idle), advance(500), frame(done)] },
    { name: 'a taken-over turn that reports idle before it ends', steps: [takeOver, frame(output), command, frame(idle), advance(500), frame(done)] },
    { name: 'a taken-over turn without output', steps: [takeOver, command, frame(idle), advance(500), frame(done)] },
    { name: 'a taken-over turn after an earlier one ended', steps: [message, frame(running, done, idle), takeOver, command, frame(idle), advance(500), frame(done)] },
    { name: 'a following turn without output', steps: [message, frame(running, done, idle), frame(running), command, frame(idle), advance(500), frame(done)] },
    { name: 'a following turn that never reported idle in between', steps: [message, frame(running, output), command, frame(done, output), advance(500), frame(idle), advance(500), frame(done)] },
    { name: 'a following turn still being prepared', steps: [message, frame(running, done, idle), frame(state({ preparing: true })), command,
      frame(state({ preparing: false })), advance(500), frame(running, output), frame(done, idle)] },
    { name: 'a pending wake cleared while a turn is open', steps: [message, frame(running, output, state({ pendingWake: 1 })), command,
      frame(idle), frame(state({ pendingWake: 0 })), advance(500), frame(done)] },
    { name: 'another command finishing before the end', steps: [takeOver, frame(output), command, frame(idle), update, advance(500), frame(done)] },
    { name: 'a question answered before the end', steps: [takeOver, frame(output), command, frame(idle), question, advance(500), frame(done)] },
    { name: 'a turn that starts and reports idle right after the extra signal', steps: [message, frame(running, output), command, frame(done), advance(500),
      async (f) => {
        f.deliver(idle);
        await f.drain();
        await vi.advanceTimersByTimeAsync(100);
        f.deliver(running);
        f.deliver(output);
        f.deliver(idle);
      }, advance(500), frame(done)] },
    { name: 'an end that never arrives', steps: [takeOver, frame(output), command, frame(idle), update, advance(3_600_000)] },
  ])('sends at exactly the same step as without the extra signal: $name', async ({ steps }) => {
    const baseline = await sendsAfterEachStep(steps, false);
    expect(baseline.at(-1)).toBe(1);
    expect(await sendsAfterEachStep(steps, true)).toEqual(baseline);
  });

  it('does not use up the check that a later end event would get', async () => {
    const run = async (idleSignal: boolean) => {
      const f = fixture({ idleSignal });
      await f.sendMessage();
      f.deliver(running);
      await f.finishCommand();
      f.deliver(done);
      await f.settle();
      for (const [item, ms] of [[idle, 100], [running, 0], [output, 0], [done, 100], [idle, 500]] as const) {
        f.deliver(item);
        await f.drain();
        await vi.advanceTimersByTimeAsync(ms);
      }
      const sends = f.remoteSends.filter((send) => send.includes('bash_tests')).length;
      await f.session.close();
      return sends;
    };
    expect(await run(false)).toBe(1);
    expect(await run(true)).toBe(1);
  });

  it('does not strand a held wake when an adopted turn loses its terminal', async () => {
    const f = fixture();
    f.reconnect({ turnRunning: true });
    f.deliver(output);
    await f.finishCommand('bash_a');
    f.deliver(idle);
    await f.otherCommandUpdated();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(f.remoteSends).toHaveLength(1);
    await f.session.close();
  });

  it.each(['late', 'dismiss', 'replay'])('old evidence does not leak into a status-only operation: %s', async (mode) => {
    const f = fixture();
    if (mode === 'replay') {
      f.reconnect({ turnRunning: false });
      f.deliver(output);
    } else {
      f.deliver(running);
      f.deliver(output);
      if (mode === 'late') f.deliver(done);
      f.deliver(idle);
      if (mode === 'late') f.deliver(output);
      else f.session.reconcileStaleIdleTurnBoundary();
    }
    await f.drain();
    f.deliver(running);
    await f.finishCommand('bash_a');
    f.deliver(idle);
    await f.otherCommandUpdated();
    await f.settle();
    expect(f.remoteSends).toHaveLength(1);
    await f.session.close();
  });

  it('waits for second done with no intermediate idle state', async () => {
    const f = fixture();
    f.deliver(running);
    f.deliver(output);
    await f.finishCommand('bash_a');
    f.deliver(done);
    f.deliver(running);
    f.deliver(output);
    await f.drain();
    await vi.advanceTimersByTimeAsync(500);
    expect(f.remoteSends).toEqual([]);
    f.deliver(idle);
    await vi.advanceTimersByTimeAsync(200);
    expect(f.remoteSends).toEqual([]);
    f.deliver(done);
    await f.settle();
    expect(f.remoteSends).toHaveLength(1);
    await f.session.close();
  });

  it('retries a wake refused right before queueing when the turn that got in between ends before it is held again', async () => {
    const f = fixture();
    let checks = 0;
    f.runBeforeQueueing(async () => {
      checks += 1;
      if (checks === 1) f.deliver(running);
    });
    f.runAfterRefusal(async () => {
      f.deliver(done);
      f.deliver(idle);
      await f.drain();
    });
    await f.finishCommand('bash_a');
    expect(checks).toBe(2);
    expect(f.remoteSends).toHaveLength(1);
    await f.session.close();
  });

  it('keeps the task and later events intact when the idle observer throws', async () => {
    const f = fixture();
    f.idleObserver.mockImplementation(() => { throw new Error('observer'); });
    const seen: string[] = [];
    f.session.onEvent((event) => seen.push(event.type));
    for (const item of [running, done, idle, output, done]) f.deliver(item);
    await f.drain();
    expect(f.idleObserver).toHaveBeenCalledOnce();
    expect(seen).toEqual(['done', 'text', 'done']);
    expect(f.session.getStatus()).toBe('active');
    await f.session.close();
  });
});
