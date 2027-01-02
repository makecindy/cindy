import { Session, TurnDispatchRejectedError, TurnDispatchUnconfirmedError, type AgentEvent, type AgentSessionHandle } from '@cindy/maker-core';
import type { TurnEndRecord } from '@cindy/maker-shared/turn-end';
import { expect, it, onTestFinished, vi } from 'vitest';

vi.mock('../../maker-host/model-route-guard-live.js', () => ({ verdictForModelRoute: async () => ({ kind: 'pass' }) }));
vi.mock('../../localDb/sessionActiveTurn.js', () => ({ forgetSilentContinuationProjection() {}, markSessionTurnEndedIfStarted() {} }));
vi.mock('../botPermissionDispatch.js', () => ({ prepareBotPermissionDispatch: async () => () => {} }));

import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { toDesktopSessionDispatchOutcome } from '../../maker-host/send-outcome.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.js';
import { createAutoResumeTurnEnd } from '../autoResumeTurnEnd.js';
import { installSessionTurnObserver } from '../sessionTurnObserver.js';
import { createTurnEndRecorder } from '../turnEndRecorder.js';
import { summarizeTurnEnd } from '../turnEndSummary.js';
import { createInputStopHarness, createSendWithdrawnHook, readObjectProperty } from './inputEnqueueHarness.js';

const ID = 'task';
type Wait = 'quota' | 'preparation';
const eventually = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 10 });

const cancelledQuotaWait = (kind: Session['agentKind']) => kind === 'acp'
  ? new DOMException('This operation was aborted', 'AbortError')
  : new TurnDispatchRejectedError('Turn stopped before dispatch');

async function openTask(kind: Session['agentKind'], wait: Wait, options: {
  stoppedWith?: Error;
  usage?: Parameters<typeof installSessionTurnObserver>[2];
} = {}) {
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
    async send(message: { content: unknown }, sendOptions?: { signal?: AbortSignal }) {
      if (wait === 'quota') {
        await pause();
        if (sendOptions?.signal?.aborted) throw options.stoppedWith ?? cancelledQuotaWait(kind);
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
  const recorder = createTurnEndRecorder({ getSession: () => session.getStatus() === 'closed' ? null : session, save: (_id, record) => { ended.push(record); }, log() {} });
  installSessionTurnObserver({
    ...createSendWithdrawnHook(recorder),
    beforeLocalProviderStart: async () => { if (wait === 'preparation') await pause(); },
    silentStopTurnLeaseGate: { supersede() {}, schedule: () => false, supersedeOwnedBy() {} } as never,
    sessionTurnLeaseTracker: { markTurnStarted: async () => {}, markTurnEnded: async () => {} } as never,
    providerTurnLeaseId: (instanceId, generation) => `${instanceId}:${generation}`,
    log: { debug() {} } as never,
  }, session, options.usage);
  const { finalizeClosedTurnEnd } = createAutoResumeTurnEnd({
    getCoordinator: () => null, hasPendingProviderGroupContinuation: () => false, markTurnEndedAfterPersistDrain() {},
    recordClosedTurnEnd: (_id, ending) => recorder.recordEnd(ID, ending, saved),
  });
  session.onStatusChange((status) => { if (status === 'closed') finalizeClosedTurnEnd(session, false); });
  const reconcileTurnIdle = () => {
    if (session.isTurnRunning()) return false;
    recorder.recordEnd(ID, session.getStatus() === 'closed' ? undefined
      : { sessionInstanceId: session.instanceId, sessionTurnGeneration: session.getTurnGeneration() }, saved);
    return true;
  };

  const coordinator: AgentInputCoordinator = new AgentInputCoordinator({
    isTurnRunning: () => session.isTurnRunning(), hasPendingInteraction: () => false, getAgentKind: () => kind,
    getSdkSessionId: async () => 'native', getTurnSessionIdentity: () => session, getTurnGeneration: () => session.getTurnGeneration(),
    createUserMessage: async () => ({ id: 'row', createdAt: new Date().toISOString() }) as never, touchUserSend: async () => undefined,
    sendToAgent: async (_id, message, _createOpts, sendOptions) => toDesktopSessionDispatchOutcome(
      await session.send(message as never, {
        signal: sendOptions?.signal, onTurnReserved: sendOptions?.onVendorTurnReserved,
        onAccepted: async (signal) => {
          sendOptions?.persistUserMessage?.onPersisting?.();
          await sendOptions?.persistUserMessage?.onPersisted?.(signal);
        },
      }),
      { source: 'maker-ipc', context: ID },
    ) as never,
    steerToAgent: async () => undefined, abortSession: () => session.abort(), closeSessionForRebuild: async () => undefined,
    reconcileTurnIdle,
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
  const reaches = (text: string) => eventually(() => expect(delivered.at(-1)).toBe(text));
  const settles = () => eventually(() => expect([session.isTurnRunning(), coordinator.getProjection(ID).turnInProgress]).toEqual([false, false]));
  const pressStop = (stopTrigger = 'stop-button') => stop(ID, { keepQueue: true, pauseQueue: true, stopTrigger });
  const closes = () => eventually(() => expect(session.getStatus()).toBe('closed'));
  const stopWhileWaiting = async (text: string) => {
    gate = Promise.withResolvers<void>();
    const before = waiting;
    say(text);
    await eventually(() => expect(waiting).toBe(before + 1));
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
  return { delivered, ended, sendAgain, settles, finish, pressStop, stopWhileWaiting, closes, close: () => session.close(), reconcileTurnIdle };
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

it.each([...cases, ['acp', 'quota'] as const])(
  'keeps how the last %s message ended when one was stopped during its %s wait and nothing was sent again',
  async (kind, wait) => {
    const task = await openTask(kind, wait);
    const release = await task.stopWhileWaiting('stopped');
    release();
    await task.settles();
    if (kind === 'acp' && wait === 'quota') await task.closes();
    else await task.close();

    expect(task.reconcileTurnIdle()).toBe(true);

    expect(task.delivered).toEqual(['first']);
    expect(task.ended.map(({ reason }) => reason)).toEqual(['completed']);
  },
);

it('forgets the stop even when releasing the usage reservation fails', async () => {
  const release = vi.fn(() => { throw new Error('usage release failed'); });
  const task = await openTask('codex', 'quota', { usage: { reserve: () => release, dispatch() {} } });
  const letGo = await task.stopWhileWaiting('stopped');
  letGo();
  await task.settles();
  await task.close();
  task.reconcileTurnIdle();

  expect(release).toHaveBeenLastCalledWith(false);
  expect(task.ended.map(({ reason }) => reason)).toEqual(['completed']);
});

it('still records the stop when the engine may have received the message', async () => {
  const task = await openTask('pi', 'quota', { stoppedWith: new TurnDispatchUnconfirmedError('Pi did not confirm prompt acceptance') });
  const release = await task.stopWhileWaiting('stopped');
  release();
  await task.closes();
  await task.settles();
  task.reconcileTurnIdle();

  expect(task.ended.at(-1)).toMatchObject({ reason: 'stopped', trigger: 'stop-button' });
});

it('records the later stop when the next message is stopped too', async () => {
  const task = await openTask('codex', 'quota');
  const release = await task.stopWhileWaiting('stopped');
  release();
  await task.settles();

  await task.sendAgain();
  await task.pressStop('escape-key');
  await task.settles();

  expect(task.ended.at(-1)).toMatchObject({ reason: 'stopped', trigger: 'escape-key' });
});

it('reads wiring that comes last and rejects wiring that is missing', () => {
  const wiring = 'const deps = {\n  log,\n  onSendWithdrawn: (id: string) => forget(id, { now: true })\n};';
  expect(readObjectProperty(wiring, 'onSendWithdrawn')).toBe('onSendWithdrawn: (id: string) => forget(id, { now: true })');
  expect(() => readObjectProperty(wiring, 'onTurnReserved')).toThrow('onTurnReserved wiring not found');
});
