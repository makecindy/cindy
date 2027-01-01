import { Session, TurnDispatchRejectedError, type AgentEvent, type AgentSessionHandle } from '@cindy/maker-core';
import type { TurnEndRecord } from '@cindy/maker-shared/turn-end';
import { expect, it, onTestFinished, vi } from 'vitest';

vi.mock('../../maker-host/model-route-guard-live.js', () => ({ verdictForModelRoute: async () => ({ kind: 'pass' }) }));
vi.mock('../botPermissionDispatch.js', () => ({ prepareBotPermissionDispatch: async () => () => {} }));

import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { toDesktopSessionDispatchOutcome } from '../../maker-host/send-outcome.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.js';
import { installSessionTurnObserver } from '../sessionTurnObserver.js';
import { createTurnEndRecorder } from '../turnEndRecorder.js';
import { summarizeTurnEnd } from '../turnEndSummary.js';
import { createInputStopHarness, createTurnReservedHook } from './inputEnqueueHarness.js';

const ID = 'task';
type Wait = 'quota' | 'preparation';

async function openTask(kind: Session['agentKind'], wait: Wait) {
  let gate: PromiseWithResolvers<void> | undefined;
  let waiting = 0;
  let running = false;
  let open = true;
  let wake = Promise.withResolvers<void>();
  const delivered: string[] = [];
  const events: AgentEvent[] = [];
  const pause = async () => {
    if (!gate) return;
    waiting += 1;
    await gate.promise;
  };
  const finish = (data: object = {}) => {
    running = false;
    events.push({ type: 'done', source: kind, data } as AgentEvent);
    wake.resolve();
  };
  const handle = {
    id: 'native', agentKind: kind, model: 'model', setInteractionResolver() {},
    isTurnRunning: () => running,
    async send(message: { content: unknown }, options?: { signal?: AbortSignal }) {
      if (wait === 'quota') {
        await pause();
        if (options?.signal?.aborted) throw new TurnDispatchRejectedError('Turn stopped before dispatch');
      }
      running = true;
      delivered.push(String(message.content));
    },
    async abort() { if (running) finish({ replyInterrupted: true }); },
    async close() { open = false; wake.resolve(); },
    async *events() {
      while (open || events.length) {
        if (!events.length) { await wake.promise; wake = Promise.withResolvers<void>(); }
        yield* events.splice(0);
      }
    },
  } as unknown as AgentSessionHandle;
  const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
  const session = new Session({ id: ID, agentKind: kind, workDir: '/unused', handle, capabilities: {} as never, logger });
  onTestFinished(() => session.close());

  const ended: TurnEndRecord[] = [];
  const saved = Promise.resolve();
  const recorder = createTurnEndRecorder({ getSession: () => session, save: (_id, record) => { ended.push(record); }, log() {} });
  installSessionTurnObserver({
    ...createTurnReservedHook(recorder),
    beforeLocalProviderStart: async () => { if (wait === 'preparation') await pause(); },
    silentStopTurnLeaseGate: { supersede() {}, schedule: () => false, supersedeOwnedBy() {} } as never,
    sessionTurnLeaseTracker: { markTurnStarted: async () => {}, markTurnEnded: async () => {} } as never,
    providerTurnLeaseId: (instanceId, generation) => `${instanceId}:${generation}`,
    log: { debug() {} } as never,
  }, session);

  const coordinator: AgentInputCoordinator = new AgentInputCoordinator({
    isTurnRunning: () => session.isTurnRunning(), hasPendingInteraction: () => false, getAgentKind: () => kind,
    getSdkSessionId: async () => 'native', getTurnSessionIdentity: () => session, getTurnGeneration: () => session.getTurnGeneration(),
    createUserMessage: async () => ({ id: 'row', createdAt: new Date().toISOString() }) as never, touchUserSend: async () => undefined,
    sendToAgent: async (_id, message, _createOpts, options) => toDesktopSessionDispatchOutcome(
      await session.send(message as never, {
        signal: options?.signal, onTurnReserved: options?.onVendorTurnReserved,
        onAccepted: async (signal) => {
          options?.persistUserMessage?.onPersisting?.();
          await options?.persistUserMessage?.onPersisted?.(signal);
        },
      }),
      { source: 'maker-ipc', context: ID },
    ) as never,
    steerToAgent: async () => undefined, abortSession: () => session.abort(), closeSessionForRebuild: async () => undefined,
    reconcileTurnIdle: () => {
      if (session.isTurnRunning()) return false;
      recorder.recordEnd(ID, { sessionInstanceId: session.instanceId, sessionTurnGeneration: session.getTurnGeneration() }, saved);
      return true;
    },
    emitProjection() {},
    loadQueueSnapshot: async () => ({ items: [], orcaReportsStopped: false, queuePausedByUser: false }),
  });
  await coordinator.ensureQueueRestored(ID);
  session.onEvent((event) => {
    if (event.type !== 'done') return;
    recorder.recordEnd(ID, event, saved);
    coordinator.onTurnEvent(ID, 'done', undefined, undefined, event);
  });
  const stop = createInputStopHarness({ coordinator, abortSession: () => session.abort() }, { turnEndRecorder: recorder });

  const say = (text: string) => coordinator.enqueue(ID, {
    clientId: text, text, persistedContent: text, model: 'model', effort: 'medium', permissionMode: 'default', workingDir: '/unused',
    chatMessage: { clientId: text, role: 'user', content: text }, createOpts: { agentKind: kind, workingDir: '/unused', model: 'model' },
  } as AgentInputQueuedMessage);
  const reaches = (text: string) => vi.waitFor(() => expect(delivered.at(-1)).toBe(text));
  const settles = () => vi.waitFor(() => expect([session.isTurnRunning(), coordinator.getProjection(ID).turnInProgress]).toEqual([false, false]));
  const pressStop = () => stop(ID, { keepQueue: true, pauseQueue: true, stopTrigger: 'stop-button' });
  const stopWhileWaiting = async (text: string) => {
    gate = Promise.withResolvers<void>();
    const before = waiting;
    say(text);
    await vi.waitFor(() => expect(waiting).toBe(before + 1));
    await pressStop();
    const held = gate;
    gate = undefined;
    return held.resolve;
  };

  say('first');
  await reaches('first');
  finish();
  await settles();
  const sendAgain = async () => {
    const text = wait === 'quota' ? 'next' : 'stopped';
    if (wait === 'quota') say(text);
    else coordinator.resume(ID);
    await reaches(text);
  };
  return { delivered, ended, sendAgain, settles, finish, pressStop, stopWhileWaiting };
}

const cases = [
  ['claude-code', 'quota'], ['codex', 'quota'], ['pi', 'quota'],
  ['claude-code', 'preparation'], ['codex', 'preparation'], ['pi', 'preparation'], ['acp', 'preparation'],
] as const;

it.each(cases)('records how the next %s message really ended after one was stopped during its %s wait', async (kind, wait) => {
  const task = await openTask(kind, wait);
  const release = await task.stopWhileWaiting('stopped');
  release();
  await task.settles();

  await task.sendAgain();
  task.finish();
  await task.settles();

  expect(task.delivered).toHaveLength(2);
  expect(task.ended.map(({ reason }) => reason)).toEqual(['completed', 'completed']);
  expect(summarizeTurnEnd(task.ended.at(-1))).toBe('上次运行已正常结束');
});

it('records how the next message really ended when it was sent before the stopped one let go', async () => {
  const task = await openTask('claude-code', 'quota');
  const release = await task.stopWhileWaiting('stopped');
  const sent = task.sendAgain();
  release();
  await sent;
  task.finish();
  await task.settles();

  expect(task.ended.map(({ reason }) => reason)).toEqual(['completed', 'completed']);
});

it('still records a stop of the next message itself', async () => {
  const task = await openTask('codex', 'quota');
  const release = await task.stopWhileWaiting('stopped');
  release();
  await task.settles();

  await task.sendAgain();
  await task.pressStop();
  await task.settles();

  expect(task.ended.at(-1)).toMatchObject({ reason: 'stopped', trigger: 'stop-button' });
});
