import Database from 'better-sqlite3';
import os from 'node:os';
import path from 'node:path';
import { makerToDbEngineKind } from '../../../shared/agentKindConversion';
import { Maker, type AgentSessionHandle, type BaseAgent, type SessionMeta, type SessionStorage, type StartSessionOptions } from '@cindy/maker-core';
import { createRehydrateCloseSuppression } from '../../maker-host/rehydrateCloseSuppression';
import { defaultIdleResidentWatermarks } from '../../remote-agent/host/idleReclaimPolicy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BOT_BOUND_IDLE_RELEASE_SQL, createClaudeIdleReleaseWatcher, createIdleReleaseRuntimeClose, createOrdinaryIdleReleaseTaskCheck, DEFAULT_PLUGIN_ENGINE_IDLE_RELEASE_MINUTES, ORDINARY_CLAUDE_TASK_SQL, ORDINARY_CODEX_TASK_SQL, ORDINARY_PLUGIN_ENGINE_TASK_SQL, type IdleClaudeSession, type IdleReleaseAgentKind } from '../claudeIdleReleaseWatcher';
import { AgentInputCoordinator } from '../agent-input-coordinator';
import { hasIdleReleaseQueuedWork, hasPendingIdleReleaseInput, hasScheduledIdleReleaseAutoResume } from '../idleReleaseInputGates';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue';

function fixture(agentKind: IdleReleaseAgentKind = 'claude-code') {
  let now = 0;
  let generation = 0;
  let event = () => {};
  const unsubscribe = vi.fn();
  const session: IdleClaudeSession = {
    id: 'task', agentKind, remoteHostId: null, agentDeviceId: null, sdkSessionId: 'native-history',
    getStatus: () => 'active', getTurnGeneration: () => generation,
    isTurnRunning: vi.fn(() => false), listBackgroundTasks: vi.fn(() => []),
    countPendingWakeContinuations: vi.fn(() => 0),
    hasLiveBackgroundWork: vi.fn(async () => false),
    manageAsyncUserQuestions: vi.fn(() => ({ questions: [] })),
    onEvent: vi.fn((listener) => { event = () => listener({ type: 'done', data: null }); return unsubscribe; }),
    closeIfIdle: vi.fn(async () => true), close: vi.fn(async () => {}),
  };
  let live: IdleClaudeSession[] = [session];
  const deps = {
    agentKind, memoryPressure: vi.fn(() => false),
    listSessions: () => live, getSession: (id: string) => live.find(s => s.id === id),
    readMinutes: vi.fn(() => 30), isOrdinaryTask: vi.fn(async (_id: string, _nativeId: string) => true),
    isBotBound: vi.fn(async (_id: string, _nativeId: string) => false),
    hasPendingInput: vi.fn(async () => false), hasInFlightBotInput: vi.fn(() => false),
    isHostBusy: vi.fn(() => false), hasPendingInteraction: vi.fn<(id: string) => boolean>(() => false),
    withLock: async <T>(_id: string, fn: () => Promise<T>) => fn(),
    close: vi.fn(async (s: IdleClaudeSession) => {
      const closed = await s.closeIfIdle();
      if (closed) live = live.filter(item => item !== s);
      return closed;
    }),
    now: () => now, released: vi.fn(), warn: vi.fn(),
  };
  const watcher = createClaudeIdleReleaseWatcher(deps);
  return { session, deps, watcher, unsubscribe, event: () => event(),
    advance: (minutes: number) => { now += minutes * 60_000; },
    nextTurn: () => { generation++; }, replace: (s: IdleClaudeSession) => { live = [s]; } };
}
const scanSettled = () => new Promise<void>(resolve => { setImmediate(resolve); });
async function aged(f: ReturnType<typeof fixture>) {
  await f.watcher.scanNow(); f.advance(30);
}
afterEach(() => vi.useRealTimers());

describe('plugin engine runtime refresh requests', () => {
  function requesting() {
    const f = fixture('acp');
    let requested = false;
    let notify = () => {};
    const stopListening = vi.fn();
    f.session.isRuntimeRefreshRequested = () => requested;
    f.session.onRuntimeRefreshRequest = vi.fn((listener) => { notify = listener; return stopListening; });
    return { ...f, stopListening, request: () => { requested = true; notify(); } };
  }

  it('releases an idle runtime as soon as its engine asks', async () => {
    const f = requesting();
    await f.watcher.scanNow();
    expect(f.deps.close).not.toHaveBeenCalled();
    f.request();
    await vi.waitFor(() => expect(f.deps.released).toHaveBeenCalledExactlyOnceWith('task', 0, { trigger: 'engine-request' }));
    expect(f.deps.close).toHaveBeenCalledExactlyOnceWith(f.session, false);
    expect(f.stopListening).toHaveBeenCalledOnce();
    f.watcher.stop();
  });

  it.each(['turn', 'background', 'live-background', 'wake', 'host', 'bot-input', 'queue', 'goal-or-orca', 'question', 'answer-in-flight', 'interaction-card', 'not-resumable'] as const)(
    'waits while blocked by %s and releases at a later idle scan', async (kind) => {
      const f = requesting();
      const questions = (status: 'pending' | 'answer_in_flight') => ({ questions: [{ request_id: 'q', question: 'Continue?', status }] });
      const block = (on: boolean) => {
        if (kind === 'turn') vi.mocked(f.session.isTurnRunning).mockReturnValue(on);
        if (kind === 'background') vi.mocked(f.session.listBackgroundTasks).mockReturnValue(on ? [{ taskId: 'still-working' }] : []);
        if (kind === 'live-background') vi.mocked(f.session.hasLiveBackgroundWork!).mockResolvedValue(on);
        if (kind === 'wake') vi.mocked(f.session.countPendingWakeContinuations).mockReturnValue(on ? 1 : 0);
        if (kind === 'host') f.deps.isHostBusy.mockReturnValue(on);
        if (kind === 'bot-input') f.deps.hasInFlightBotInput.mockReturnValue(on);
        if (kind === 'queue') f.deps.hasPendingInput.mockResolvedValue(on);
        if (kind === 'goal-or-orca') f.deps.isOrdinaryTask.mockResolvedValue(!on);
        if (kind === 'question') vi.mocked(f.session.manageAsyncUserQuestions).mockReturnValue(on ? questions('pending') : { questions: [] });
        if (kind === 'answer-in-flight') vi.mocked(f.session.manageAsyncUserQuestions).mockReturnValue(on ? questions('answer_in_flight') : { questions: [] });
        if (kind === 'interaction-card') f.deps.hasPendingInteraction.mockReturnValue(on);
        if (kind === 'not-resumable') f.session.canResumeAfterClose = () => !on;
      };
      block(true);
      await f.watcher.scanNow();
      f.request();
      await scanSettled();
      for (let i = 0; i < 3; i++) { f.advance(1); await f.watcher.scanNow(); }
      expect(f.deps.close).not.toHaveBeenCalled();
      expect(f.deps.warn).not.toHaveBeenCalled();

      block(false);
      f.advance(1);
      await f.watcher.scanNow();
      expect(f.deps.close).toHaveBeenCalledOnce();
      f.watcher.stop();
    });

  it('keeps the runtime when a turn starts while the task state is being read', async () => {
    const f = requesting();
    await f.watcher.scanNow();
    f.deps.isOrdinaryTask.mockImplementation(async () => { f.nextTurn(); return true; });
    f.request();
    await scanSettled();
    expect(f.deps.isOrdinaryTask).toHaveBeenCalledTimes(2);
    expect(f.deps.close).not.toHaveBeenCalled();
    f.watcher.stop();
  });

  it('keeps the runtime when a card appears while the task state is being read', async () => {
    const f = requesting();
    await f.watcher.scanNow();
    f.deps.isOrdinaryTask.mockImplementation(async () => { f.deps.hasPendingInteraction.mockReturnValue(true); return true; });
    f.request();
    await scanSettled();
    expect(f.deps.isOrdinaryTask).toHaveBeenCalledTimes(2);
    expect(f.deps.close).not.toHaveBeenCalled();
    f.watcher.stop();
  });

  it('ignores the request when the host cannot tell whether a card is waiting', async () => {
    const f = requesting();
    Reflect.deleteProperty(f.deps, 'hasPendingInteraction');
    await f.watcher.scanNow();
    f.request();
    await scanSettled();
    expect(f.deps.close).not.toHaveBeenCalled();
    f.watcher.stop();
  });

  it('falls back to the normal idle limit after a failed close', async () => {
    const f = requesting();
    await f.watcher.scanNow();
    f.deps.close.mockRejectedValueOnce(new Error('close failed'));
    f.request();
    await vi.waitFor(() => expect(f.deps.warn).toHaveBeenCalledOnce());
    f.advance(29);
    await f.watcher.scanNow();
    expect(f.deps.close).toHaveBeenCalledOnce();
    f.advance(1);
    await f.watcher.scanNow();
    expect(f.deps.close).toHaveBeenCalledTimes(2);
    f.watcher.stop();
  });

  it('leaves a neighbouring session that did not ask running', async () => {
    const f = requesting();
    const other = { ...f.session, id: 'other', isRuntimeRefreshRequested: () => false, onRuntimeRefreshRequest: () => () => {} };
    f.deps.listSessions().push(other);
    await f.watcher.scanNow();
    f.request();
    await vi.waitFor(() => expect(f.deps.released).toHaveBeenCalledOnce());
    expect(f.deps.listSessions()).toEqual([other]);
    f.watcher.stop();
  });
});

describe('ordinary Claude idle runtime release', () => {
  it.each([
    { kind: 'codex', pressure: false, extra: 4, firstBatch: 4 },
    { kind: 'acp', pressure: true, extra: 1, firstBatch: 2 },
  ] as const)('drains $kind to the idle target across sweeps and stops there', async ({ kind, pressure, extra, firstBatch }) => {
    const f = fixture(kind);
    const { maxIdleResident, targetIdleResident } = defaultIdleResidentWatermarks();
    const sessions = f.deps.listSessions;
    const initial = maxIdleResident + extra;
    for (let i = 1; i < initial; i++) sessions().push({ ...f.session, id: 'idle-' + i });
    await f.watcher.scanNow();
    f.advance(10);
    f.deps.memoryPressure.mockReturnValue(pressure);
    await f.watcher.scanNow();
    expect(sessions()).toHaveLength(initial - firstBatch);

    f.deps.memoryPressure.mockReturnValue(false);
    const freshCount = maxIdleResident - sessions().length;
    for (let i = 0; i < freshCount; i++) sessions().push({ ...f.session, id: 'new-' + i });
    await f.watcher.scanNow();
    expect(sessions()).toHaveLength(targetIdleResident + freshCount);
    f.advance(10);
    await f.watcher.scanNow();
    expect(sessions()).toHaveLength(targetIdleResident + freshCount);
    f.watcher.stop();
  });

  it.each(['pending', 'answer_in_flight', 'unavailable'] as const)('does not count %s questions toward the idle limit', async status => {
    const f = fixture('codex');
    const { maxIdleResident } = defaultIdleResidentWatermarks();
    for (let i = 0; i < maxIdleResident; i++) f.deps.listSessions().push({ ...f.session, id: 'idle-' + i });
    f.session.manageAsyncUserQuestions = () => {
      if (status === 'unavailable') throw Error('unavailable');
      return { questions: [{ request_id: 'q', question: 'Continue?', status }] };
    };
    await f.watcher.scanNow();
    f.advance(10);
    await f.watcher.scanNow();
    expect(f.deps.close).not.toHaveBeenCalled();
    f.deps.memoryPressure.mockReturnValue(true);
    await f.watcher.scanNow();
    expect(f.deps.released).toHaveBeenCalledTimes(2);
    expect(f.deps.listSessions()).toContain(f.session);
    f.watcher.stop();
  });

  it('ends an active drain when the remaining ACP sessions acquire questions and keeps their original deadlines', async () => {
    const f = fixture('acp');
    const { maxIdleResident } = defaultIdleResidentWatermarks();
    for (let i = 0; i < maxIdleResident; i++) f.deps.listSessions().push({ ...f.session, id: 'idle-' + i });
    await f.watcher.scanNow();
    f.advance(10);
    await f.watcher.scanNow();
    expect(f.deps.released).toHaveBeenCalledTimes(4);
    for (const session of f.deps.listSessions()) {
      session.manageAsyncUserQuestions = () => ({ questions: [{ request_id: 'q', question: 'Continue?', status: 'pending' }] });
    }
    f.deps.listSessions().push({ ...f.session, id: 'fresh' });
    await f.watcher.scanNow();
    f.advance(10);
    await f.watcher.scanNow();
    expect(f.deps.released).toHaveBeenCalledTimes(4);
    f.advance(20);
    await f.watcher.scanNow();
    expect(f.deps.released).toHaveBeenLastCalledWith('fresh', 30 * 60_000);
    f.advance(80);
    await f.watcher.scanNow();
    expect(f.deps.listSessions()).toHaveLength(0);
    f.watcher.stop();
  });

  it('keeps the pressure batch for eligible sessions when one question expires and another arrives during a lookup', async () => {
    const f = fixture('codex');
    const pending = () => ({ questions: [{ request_id: 'q', question: 'Continue?', status: 'pending' as const }] });
    const late = { ...f.session, id: 'late' };
    f.session.manageAsyncUserQuestions = pending;
    await f.watcher.scanNow();
    f.advance(115);
    f.deps.listSessions().push(late, { ...late, id: 'first' }, { ...late, id: 'second' });
    await f.watcher.scanNow();
    f.deps.isOrdinaryTask.mockImplementation(async id => {
      if (id === late.id) late.manageAsyncUserQuestions = pending;
      return true;
    });
    f.advance(5);
    f.deps.memoryPressure.mockReturnValue(true);
    await f.watcher.scanNow();
    expect(f.deps.released.mock.calls.map(([id]) => id)).toEqual(['task', 'first', 'second']);
    expect(f.deps.listSessions()).toEqual([late]);
    f.watcher.stop();
  });

  it('excludes running sessions from the idle limit and releases the oldest idle batch first', async () => {
    const f = fixture('acp');
    let running = true;
    for (let i = 0; i < 20; i++) {
      f.deps.listSessions().push({ ...f.session, id: 'busy-' + i, isTurnRunning: () => running });
    }
    await f.watcher.scanNow();
    f.advance(12);
    await f.watcher.scanNow();
    running = false;
    await f.watcher.scanNow();
    expect(f.deps.close).not.toHaveBeenCalled();
    f.advance(10);
    await f.watcher.scanNow();
    expect(f.deps.close).toHaveBeenCalledTimes(4);
    expect(f.deps.close.mock.calls[0]?.[0]).toBe(f.session);
  });

  it('ignores quota broadcasts and reclaims a resumable Codex runtime under pressure', async () => {
    const f = fixture('codex');
    f.deps.memoryPressure.mockReturnValue(true);
    await f.watcher.scanNow();
    f.advance(4);
    vi.mocked(f.session.onEvent).mock.calls[0]![0]({ type: 'account_usage', source: 'codex', data: null });
    await f.watcher.scanNow();
    expect(f.deps.close).not.toHaveBeenCalled();
    f.advance(1);
    await f.watcher.scanNow();
    expect(f.deps.close).toHaveBeenCalledOnce();
  });
  it('closes once only after the threshold, and observes a replacement for a fresh full period', async () => {
    const f = fixture(); await f.watcher.scanNow(); f.advance(29);
    await f.watcher.scanNow(); expect(f.deps.close).not.toHaveBeenCalled();
    f.advance(1); await f.watcher.scanNow(); await f.watcher.scanNow();
    expect(f.deps.close).toHaveBeenCalledOnce(); expect(f.unsubscribe).toHaveBeenCalledOnce();
    f.replace({ ...f.session }); await f.watcher.scanNow();
    expect(f.deps.close).toHaveBeenCalledOnce();
    f.advance(30); await f.watcher.scanNow(); expect(f.deps.close).toHaveBeenCalledTimes(2);
    f.watcher.stop();
  });
  it.each(['turn', 'background', 'background-unavailable', 'live-background', 'live-background-unknown', 'wake', 'host', 'queue', 'scope', 'unknown', 'question', 'answer-in-flight', 'questions-unavailable'] as const)(
    'preserves a runtime blocked by %s', async (kind) => {
      const f = fixture(); await aged(f);
      if (kind === 'turn') vi.mocked(f.session.isTurnRunning).mockReturnValue(true);
      if (kind === 'background') vi.mocked(f.session.listBackgroundTasks).mockReturnValue([{ taskId: 'still-working' }]);
      if (kind === 'background-unavailable') vi.mocked(f.session.listBackgroundTasks).mockImplementation(() => { throw Error('unavailable'); });
      if (kind === 'live-background') vi.mocked(f.session.hasLiveBackgroundWork!).mockResolvedValue(true);
      if (kind === 'live-background-unknown') vi.mocked(f.session.hasLiveBackgroundWork!).mockRejectedValue(Error('probe failed'));
      if (kind === 'wake') vi.mocked(f.session.countPendingWakeContinuations).mockReturnValue(1);
      if (kind === 'question' || kind === 'answer-in-flight') vi.mocked(f.session.manageAsyncUserQuestions).mockReturnValue({
        questions: [{ request_id: 'question-1', question: 'Choose a direction', status: kind === 'question' ? 'pending' : 'answer_in_flight' }],
      });
      if (kind === 'questions-unavailable') vi.mocked(f.session.manageAsyncUserQuestions).mockImplementation(() => { throw Error('unavailable'); });
      if (kind === 'host') f.deps.isHostBusy.mockReturnValue(true);
      if (kind === 'queue') f.deps.hasPendingInput.mockResolvedValue(true);
      if (kind === 'scope') f.deps.isOrdinaryTask.mockResolvedValue(false);
      if (kind === 'unknown') f.deps.isOrdinaryTask.mockRejectedValue(Error('database unavailable'));
      await f.watcher.scanNow(); expect(f.deps.close).not.toHaveBeenCalled(); f.watcher.stop();
    });
  it('lets a send that wins the lock keep its runtime', async () => {
    const f = fixture(); await aged(f);
    let unlock!: () => void;
    const gate = new Promise<void>(resolve => { unlock = resolve; });
    f.deps.withLock = async (_id, fn) => { await gate; return fn(); };
    const scan = f.watcher.scanNow();
    vi.mocked(f.session.isTurnRunning).mockReturnValue(true);
    unlock(); await scan;
    expect(f.deps.isOrdinaryTask).not.toHaveBeenCalled();
    expect(f.deps.close).not.toHaveBeenCalled(); f.watcher.stop();
  });
  it.each(['', '<pending>'])('keeps a runtime with native identity %j', async (sdkSessionId) => {
    const f = fixture(); Object.defineProperty(f.session, 'sdkSessionId', { value: sdkSessionId });
    await aged(f); await f.watcher.scanNow();
    expect(f.deps.close).not.toHaveBeenCalled(); f.watcher.stop();
  });
  it('does not close an unrelated error runtime', async () => {
    const f = fixture(); f.session.getStatus = () => 'error';
    await aged(f); await f.watcher.scanNow();
    expect(f.deps.close).not.toHaveBeenCalled(); f.watcher.stop();
  });
  it('resets for events and for short turns completed between scans', async () => {
    const f = fixture(); await aged(f); f.event();
    await f.watcher.scanNow(); expect(f.deps.close).not.toHaveBeenCalled();
    f.advance(30); f.nextTurn(); await f.watcher.scanNow();
    expect(f.deps.close).not.toHaveBeenCalled(); f.advance(30);
    await f.watcher.scanNow(); expect(f.deps.close).toHaveBeenCalledOnce();
  });
  it.each(['stop', 'replace', 'turn', 'event', 'disable', 'queue', 'identity', 'question', 'bot-input'] as const)(
    'rechecks %s after asynchronous task lookup', async (change) => {
      const f = fixture(); await aged(f);
      f.deps.isOrdinaryTask.mockImplementation(async () => {
        if (change === 'identity') Object.defineProperty(f.session, 'sdkSessionId', { value: 'new-history' });
        if (change === 'stop') f.watcher.stop();
        if (change === 'replace') f.replace({ ...f.session });
        if (change === 'turn') f.nextTurn();
        if (change === 'event') f.event();
        if (change === 'disable') f.deps.readMinutes.mockReturnValue(0);
        if (change === 'queue') f.deps.isHostBusy.mockReturnValue(true);
        if (change === 'bot-input') f.deps.hasInFlightBotInput.mockReturnValue(true);
        if (change === 'question') vi.mocked(f.session.manageAsyncUserQuestions).mockReturnValue({ questions: [
          { request_id: 'late-question', question: 'Still waiting', status: 'pending' },
        ] });
        return true;
      });
      await f.watcher.scanNow(); expect(f.deps.close).not.toHaveBeenCalled(); f.watcher.stop();
    });
  it('retries failed teardown without overlapping scans', async () => {
    const f = fixture(); await aged(f);
    let release!: () => void;
    f.deps.isOrdinaryTask.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = () => resolve(true); }));
    const scan = f.watcher.scanNow(); await Promise.resolve();
    await f.watcher.scanNow(); expect(f.deps.isOrdinaryTask).toHaveBeenCalledOnce();
    f.deps.close.mockRejectedValueOnce(Error('close failed')); release(); await scan;
    expect(f.unsubscribe).not.toHaveBeenCalled(); f.advance(30); await f.watcher.scanNow();
    expect(f.deps.close).toHaveBeenCalledTimes(2); f.watcher.stop();
  });
  it('excludes remote Claude and other engines; disable and stop remove observers', async () => {
    const f = fixture(); f.replace({ ...f.session, remoteHostId: 'ssh' });
    await aged(f); expect(f.session.onEvent).not.toHaveBeenCalled();
    f.replace({ ...f.session, agentDeviceId: 'another-computer' }); await f.watcher.scanNow();
    expect(f.session.onEvent).not.toHaveBeenCalled();
    f.replace({ ...f.session, agentKind: 'codex' }); await f.watcher.scanNow();
    expect(f.session.onEvent).not.toHaveBeenCalled(); f.replace(f.session);
    await f.watcher.scanNow(); f.deps.readMinutes.mockReturnValue(0); await f.watcher.scanNow();
    expect(f.unsubscribe).toHaveBeenCalledOnce(); f.watcher.stop();
  });
  it('releases idle Codex tasks only once their live background work ends, leaving other engines alone', async () => {
    const f = fixture('codex'); await aged(f);
    vi.mocked(f.session.hasLiveBackgroundWork!).mockResolvedValueOnce(true);
    await f.watcher.scanNow(); expect(f.deps.close).not.toHaveBeenCalled();
    f.advance(29); await f.watcher.scanNow(); expect(f.deps.close).not.toHaveBeenCalled();
    f.advance(1); await f.watcher.scanNow(); expect(f.deps.close).toHaveBeenCalledOnce();
    f.replace({ ...f.session, agentKind: 'claude-code' }); await f.watcher.scanNow();
    expect(f.session.onEvent).toHaveBeenCalledOnce(); f.watcher.stop();
  });
  it('does not release when Session rejects atomic close, and stops interval scans', async () => {
    vi.useFakeTimers(); const f = fixture(); await aged(f);
    vi.mocked(f.session.closeIfIdle).mockResolvedValueOnce(false);
    await f.watcher.scanNow(); expect(f.unsubscribe).not.toHaveBeenCalled();
    f.watcher.start(); f.watcher.start(); expect(vi.getTimerCount()).toBe(1);
    f.watcher.stop(); expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000); expect(f.deps.close).toHaveBeenCalledOnce();
  });

  it('releases idle bot-bound runtimes after the normal window and under V8 pressure early', async () => {
    const f = fixture();
    await f.watcher.scanNow();
    f.advance(29);
    await f.watcher.scanNow();
    expect(f.deps.close).not.toHaveBeenCalled();
    f.advance(1);
    await f.watcher.scanNow();
    expect(f.deps.close).toHaveBeenCalledOnce();
    f.watcher.stop();

    const pressured = fixture();
    await pressured.watcher.scanNow();
    pressured.advance(4);
    pressured.deps.memoryPressure.mockReturnValue(true);
    await pressured.watcher.scanNow();
    expect(pressured.deps.close).not.toHaveBeenCalled();
    pressured.advance(1);
    await pressured.watcher.scanNow();
    expect(pressured.deps.close).toHaveBeenCalledOnce();
    pressured.watcher.stop();
  });

  it.each(['turn', 'background', 'live-background', 'wake', 'host', 'answer-in-flight', 'bot-input'] as const)(
    'does not release a bot-bound runtime while %s is still active', async kind => {
      const f = fixture();
      await aged(f);
      if (kind === 'turn') vi.mocked(f.session.isTurnRunning).mockReturnValue(true);
      if (kind === 'background') vi.mocked(f.session.listBackgroundTasks).mockReturnValue([{ taskId: 'still-working' }]);
      if (kind === 'live-background') vi.mocked(f.session.hasLiveBackgroundWork!).mockResolvedValue(true);
      if (kind === 'wake') vi.mocked(f.session.countPendingWakeContinuations).mockReturnValue(1);
      if (kind === 'host') f.deps.isHostBusy.mockReturnValue(true);
      if (kind === 'answer-in-flight') vi.mocked(f.session.manageAsyncUserQuestions).mockReturnValue({
        questions: [{ request_id: 'question-1', question: 'Choose', status: 'answer_in_flight' }],
      });
      if (kind === 'bot-input') f.deps.hasInFlightBotInput.mockReturnValue(true);
      await f.watcher.scanNow();
      expect(f.deps.close).not.toHaveBeenCalled();
      f.deps.memoryPressure.mockReturnValue(true);
      await f.watcher.scanNow();
      expect(f.deps.close).not.toHaveBeenCalled();
      if (kind === 'bot-input') {
        f.deps.hasInFlightBotInput.mockReturnValue(false);
        f.advance(5);
        await f.watcher.scanNow();
        expect(f.deps.close).toHaveBeenCalledOnce();
      }
      f.watcher.stop();
    });

  it('releases a bot-bound runtime and starts a fresh idle window for the runtime resumed by the next message', async () => {
    const f = fixture();
    await f.watcher.scanNow();
    f.advance(30);
    await f.watcher.scanNow();
    expect(f.deps.released).toHaveBeenCalledWith('task', 30 * 60_000);
    expect(f.deps.close).toHaveBeenCalledOnce();
    const resumed = { ...f.session, sdkSessionId: 'native-history', getTurnGeneration: () => 0 };
    f.replace(resumed);
    await f.watcher.scanNow();
    expect(f.deps.close).toHaveBeenCalledOnce();
    f.advance(29);
    await f.watcher.scanNow();
    expect(f.deps.close).toHaveBeenCalledOnce();
    f.advance(1);
    await f.watcher.scanNow();
    expect(f.deps.close).toHaveBeenCalledTimes(2);
    f.watcher.stop();
  });

  it('keeps a bot-bound session with pending async questions protected beyond the ordinary async question cap', async () => {
    const f = fixture();
    f.deps.isBotBound.mockResolvedValue(true);
    vi.mocked(f.session.manageAsyncUserQuestions).mockReturnValue({
      questions: [{ request_id: 'q-bot-pending', question: 'Still waiting?', status: 'pending' }],
    });
    await f.watcher.scanNow();
    f.advance(30); await f.watcher.scanNow();
    f.advance(90); await f.watcher.scanNow();
    expect(f.deps.close).not.toHaveBeenCalled();
    f.advance(240); await f.watcher.scanNow();
    expect(f.deps.close).not.toHaveBeenCalled();
    f.deps.memoryPressure.mockReturnValue(true);
    f.advance(5); await f.watcher.scanNow();
    expect(f.deps.close).not.toHaveBeenCalled();
    f.deps.memoryPressure.mockReturnValue(false);
    vi.mocked(f.session.manageAsyncUserQuestions).mockReturnValue({ questions: [] });
    f.advance(24); await f.watcher.scanNow();
    expect(f.deps.close).not.toHaveBeenCalled();
    f.advance(1); await f.watcher.scanNow();
    expect(f.deps.close).toHaveBeenCalledOnce();
    f.watcher.stop();
  });

  it('abandons release when the sdk session changes during the bot binding check', async () => {
    const f = fixture();
    await aged(f);
    f.deps.isBotBound.mockImplementation(async () => {
      Object.defineProperty(f.session, 'sdkSessionId', { value: 'new-history' });
      return false;
    });
    await f.watcher.scanNow();
    expect(f.deps.close).not.toHaveBeenCalled();
    f.watcher.stop();
  });

  it('releases idle sessions with pending async questions after the bounded cap while keeping answer_in_flight protected', async () => {
    const f = fixture();
    vi.mocked(f.session.manageAsyncUserQuestions).mockReturnValue({
      questions: [{ request_id: 'q-pending', question: 'Still waiting?', status: 'pending' }],
    });
    await f.watcher.scanNow();
    f.advance(30); await f.watcher.scanNow();
    f.advance(60); await f.watcher.scanNow();
    f.advance(29); await f.watcher.scanNow();
    expect(f.deps.close).not.toHaveBeenCalled();
    f.advance(1); await f.watcher.scanNow();
    expect(f.deps.close).toHaveBeenCalledOnce();
    f.watcher.stop();

    const inFlight = fixture();
    vi.mocked(inFlight.session.manageAsyncUserQuestions).mockReturnValue({
      questions: [{ request_id: 'q-flight', question: 'Answering', status: 'answer_in_flight' }],
    });
    await inFlight.watcher.scanNow();
    inFlight.advance(180); await inFlight.watcher.scanNow();
    expect(inFlight.deps.close).not.toHaveBeenCalled();
    inFlight.watcher.stop();
  });
});


describe('ordinary Claude task eligibility in SQLite', () => {
  function database() {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, source TEXT,
        agent_kind TEXT, remote_host_id TEXT, orca_role TEXT, sdk_session_id TEXT,
        hidden_at INTEGER, agent_device_id TEXT);
      CREATE TABLE bot_session_links (session_id TEXT);
      CREATE TABLE orca_workers (session_id TEXT);
      CREATE TABLE orca_teams (lead_session_id TEXT, status TEXT);
      CREATE TABLE session_goals (session_id TEXT, status TEXT);
      CREATE TABLE schedules (id TEXT PRIMARY KEY, target_session_id TEXT, status TEXT, manual INTEGER, interval_ms INTEGER, pr_trigger TEXT, webhook_trigger TEXT);
      INSERT INTO sessions VALUES ('task', 'active', 'desktop', '${makerToDbEngineKind('claude-code')}', NULL, NULL, 'native-history', NULL, NULL);
    `);
    return db;
  }
  it.each([
    ['active', 'desktop', null],
    ['active', 'plugin', null],
    ['active', 'plugin', 1],
    ['active', 'bot', null],
    ['active', 'bot', 1],
    ['active', 'scheduler', null],
    ['active', 'scheduler', 1],
    ['archived', 'desktop', null],
    ['archived', 'plugin', 1],
    ['archived', 'bot', null],
    ['archived', 'scheduler', null],
  ] as const)('releases a %s %s Claude runtime (hidden_at=%s)', async (status, source, hiddenAt) => {
    const db = database();
    const f = fixture();
    try {
      db.prepare('UPDATE sessions SET status = ?, source = ?, hidden_at = ?').run(status, source, hiddenAt);
      const eligible = db.prepare(ORDINARY_CLAUDE_TASK_SQL);
      f.deps.isOrdinaryTask.mockImplementation(async (id, nativeId) => Boolean(eligible.get(id, nativeId)));
      await aged(f); await f.watcher.scanNow();
      expect(f.deps.close).toHaveBeenCalledOnce();
    } finally { f.watcher.stop(); db.close(); }
  });
  it.each([
    "UPDATE sessions SET status = 'deleted'",
    "UPDATE sessions SET agent_kind = 'codex'",
    "UPDATE sessions SET remote_host_id = 'ssh-host'",
    "UPDATE sessions SET agent_device_id = 'another-computer'",
    "UPDATE sessions SET hidden_at = 1",
    "UPDATE sessions SET orca_role = 'worker'",
    "UPDATE sessions SET sdk_session_id = NULL",
    "UPDATE sessions SET sdk_session_id = 'stale-history'",
    "INSERT INTO orca_workers VALUES ('task')",
    "INSERT INTO orca_teams VALUES ('task', 'active')",
    ...['active', 'paused', 'blocked', 'budgetLimited', 'usageLimited'].map(
      status => `INSERT INTO session_goals VALUES ('task', '${status}')`,
    ),
  ])('does not reclaim after %s', (change) => {
    const db = database();
    try {
      const eligible = db.prepare(ORDINARY_CLAUDE_TASK_SQL);
      expect(eligible.get('task', 'native-history')).toEqual({ id: 'task' });
      db.exec(change);
      expect(eligible.get('task', 'native-history')).toBeUndefined();
    } finally { db.close(); }
  });
  it.each([
    "INSERT INTO bot_session_links VALUES ('task')",
    "UPDATE sessions SET source = 'bot'",
    "UPDATE sessions SET source = 'scheduler'",
    "UPDATE sessions SET source = 'desktop', hidden_at = 1; INSERT INTO bot_session_links VALUES ('task')",
    "UPDATE sessions SET source = 'scheduler', hidden_at = 1; INSERT INTO bot_session_links VALUES ('task')",
  ])('reclaims a bot-bound session after %s', (change) => {
    const db = database();
    try {
      const eligible = db.prepare(ORDINARY_CLAUDE_TASK_SQL);
      expect(eligible.get('task', 'native-history')).toEqual({ id: 'task' });
      db.exec(change);
      expect(eligible.get('task', 'native-history')).toEqual({ id: 'task' });
    } finally { db.close(); }
  });
  it.each([
    "INSERT INTO session_goals VALUES ('task', 'active')",
    "INSERT INTO orca_teams VALUES ('task', 'active')",
  ])('rechecks ownership changed during queue restoration: %s', async change => {
    const db = database();
    const f = fixture();
    try {
      const eligible = db.prepare(ORDINARY_CLAUDE_TASK_SQL);
      f.deps.isOrdinaryTask.mockImplementation(async (id, nativeId) => Boolean(eligible.get(id, nativeId)));
      f.deps.hasPendingInput.mockImplementation(async () => { db.exec(change); return false; });
      await aged(f); await f.watcher.scanNow();
      expect(f.deps.hasPendingInput).toHaveBeenCalledOnce();
      expect(f.deps.close).not.toHaveBeenCalled();
    } finally { f.watcher.stop(); db.close(); }
  });
  it('protects pending async questions on a session bound through bot_session_links past the ordinary cap', async () => {
    const db = database();
    const f = fixture();
    try {
      db.exec("INSERT INTO bot_session_links VALUES ('task')");
      const eligible = db.prepare(ORDINARY_CLAUDE_TASK_SQL);
      const botBound = db.prepare(BOT_BOUND_IDLE_RELEASE_SQL);
      f.deps.isOrdinaryTask.mockImplementation(async (id, nativeId) => Boolean(eligible.get(id, nativeId)));
      f.deps.isBotBound.mockImplementation(async (id, nativeId) => Boolean(botBound.get(id, nativeId)));
      vi.mocked(f.session.manageAsyncUserQuestions).mockReturnValue({
        questions: [{ request_id: 'q-linked-pending', question: 'Still waiting?', status: 'pending' }],
      });
      await f.watcher.scanNow();
      f.advance(30); await f.watcher.scanNow();
      f.advance(120); await f.watcher.scanNow();
      expect(f.deps.isBotBound).toHaveBeenCalled();
      expect(f.deps.close).not.toHaveBeenCalled();
    } finally { f.watcher.stop(); db.close(); }
  });
  it.each([
    ['desktop without link', "UPDATE sessions SET source = 'desktop'", false],
    ['bot source', "UPDATE sessions SET source = 'bot'", true],
    ['scheduler source', "UPDATE sessions SET source = 'scheduler'", true],
    ['desktop with bot link', "UPDATE sessions SET source = 'desktop'; INSERT INTO bot_session_links VALUES ('task')", true],
  ] as const)('detects bot-bound sessions for %s', (_label, change, expected) => {
    const db = database();
    try {
      db.exec(change);
      expect(Boolean(db.prepare(BOT_BOUND_IDLE_RELEASE_SQL).get('task', 'native-history'))).toBe(expected);
      expect(Boolean(db.prepare(BOT_BOUND_IDLE_RELEASE_SQL).get('task', 'other-history'))).toBe(false);
    } finally { db.close(); }
  });
  it.each([
    { kind: 'codex', sql: ORDINARY_CODEX_TASK_SQL },
    { kind: 'acp', sql: ORDINARY_PLUGIN_ENGINE_TASK_SQL },
  ] as const)('scopes the $kind query to its ordinary tasks with the same ownership exclusions', ({ kind, sql }) => {
    const db = database();
    try {
      const eligible = db.prepare(sql);
      expect(eligible.get('task', 'native-history')).toBeUndefined();
      db.exec(`UPDATE sessions SET agent_kind = '${makerToDbEngineKind(kind)}'`);
      expect(eligible.get('task', 'native-history')).toEqual({ id: 'task' });
      expect(db.prepare(ORDINARY_CLAUDE_TASK_SQL).get('task', 'native-history')).toBeUndefined();
      db.exec("INSERT INTO orca_workers VALUES ('task')");
      expect(eligible.get('task', 'native-history')).toBeUndefined();
    } finally { db.close(); }
  });
  it('allows idle ACP release after 30 minutes even with a schedule', () => {
    expect(DEFAULT_PLUGIN_ENGINE_IDLE_RELEASE_MINUTES).toBe(30);
    const db = database();
    try {
      db.exec(`UPDATE sessions SET agent_kind = '${makerToDbEngineKind('acp')}'`);
      const eligible = db.prepare(ORDINARY_PLUGIN_ENGINE_TASK_SQL);
      expect(eligible.get('task', 'native-history')).toEqual({ id: 'task' });

      db.exec(`INSERT INTO schedules VALUES ('s-short', 'task', 'active', 0, 300000, NULL, NULL)`);
      expect(eligible.get('task', 'native-history')).toEqual({ id: 'task' });

      db.exec(`UPDATE schedules SET status = 'paused' WHERE id = 's-short'`);
      expect(eligible.get('task', 'native-history')).toEqual({ id: 'task' });
      db.exec(`UPDATE schedules SET status = 'expired' WHERE id = 's-short'`);
      expect(eligible.get('task', 'native-history')).toEqual({ id: 'task' });
      db.exec(`UPDATE schedules SET status = 'active', manual = 1 WHERE id = 's-short'`);
      expect(eligible.get('task', 'native-history')).toEqual({ id: 'task' });
      db.exec(`UPDATE schedules SET manual = 0, interval_ms = 3600001 WHERE id = 's-short'`);
      expect(eligible.get('task', 'native-history')).toEqual({ id: 'task' });

      db.exec(`UPDATE schedules SET interval_ms = NULL, pr_trigger = '{"repo":"o/r","pr":1}' WHERE id = 's-short'`);
      expect(eligible.get('task', 'native-history')).toEqual({ id: 'task' });
      db.exec(`UPDATE schedules SET pr_trigger = NULL, webhook_trigger = '{"enabled":true}' WHERE id = 's-short'`);
      expect(eligible.get('task', 'native-history')).toEqual({ id: 'task' });
    } finally { db.close(); }
  });
  it.each([
    ['active', 'desktop', null],
    ['active', 'plugin', null],
    ['active', 'plugin', 1],
    ['active', 'bot', null],
    ['active', 'scheduler', null],
    ['archived', 'desktop', null],
    ['archived', 'plugin', null],
    ['archived', 'plugin', 1],
    ['archived', 'bot', null],
    ['archived', 'scheduler', null],
  ] as const)('releases a %s %s ACP runtime after 30 idle minutes (hidden_at=%s)', async (status, source, hiddenAt) => {
    const db = database();
    const f = fixture('acp');
    try {
      db.prepare(`UPDATE sessions SET agent_kind = '${makerToDbEngineKind('acp')}', status = ?, source = ?, hidden_at = ?`)
        .run(status, source, hiddenAt);
      const eligible = db.prepare(ORDINARY_PLUGIN_ENGINE_TASK_SQL);
      f.deps.readMinutes.mockReturnValue(DEFAULT_PLUGIN_ENGINE_IDLE_RELEASE_MINUTES);
      f.deps.isOrdinaryTask.mockImplementation(async (id, nativeId) => Boolean(eligible.get(id, nativeId)));
      await f.watcher.scanNow();
      f.advance(DEFAULT_PLUGIN_ENGINE_IDLE_RELEASE_MINUTES - 1);
      await f.watcher.scanNow();
      expect(f.deps.close).not.toHaveBeenCalled();
      f.advance(1);
      await f.watcher.scanNow();
      expect(f.deps.close).toHaveBeenCalledOnce();
      expect(db.prepare(ORDINARY_CLAUDE_TASK_SQL).get('task', 'native-history')).toBeUndefined();
      expect(db.prepare(ORDINARY_CODEX_TASK_SQL).get('task', 'native-history')).toBeUndefined();
    } finally { f.watcher.stop(); db.close(); }
  });
  it.each([
    "UPDATE sessions SET status = 'deleted'",
    "UPDATE sessions SET hidden_at = 1",
    "UPDATE sessions SET source = 'plugin', hidden_at = 1; INSERT INTO orca_workers VALUES ('task')",
    "UPDATE sessions SET source = 'plugin', hidden_at = 1; INSERT INTO orca_teams VALUES ('task', 'active')",
    "UPDATE sessions SET source = 'plugin', hidden_at = 1; INSERT INTO session_goals VALUES ('task', 'active')",
    "UPDATE sessions SET source = 'plugin', hidden_at = 1; UPDATE sessions SET remote_host_id = 'ssh-host'",
    "UPDATE sessions SET source = 'plugin', hidden_at = 1; UPDATE sessions SET agent_device_id = 'another-computer'",
  ])('keeps ownership exclusions on the ACP host-owned lanes: %s', (changes) => {
    const db = database();
    try {
      db.exec(`UPDATE sessions SET agent_kind = '${makerToDbEngineKind('acp')}'`);
      db.exec(changes);
      expect(db.prepare(ORDINARY_PLUGIN_ENGINE_TASK_SQL).get('task', 'native-history')).toBeUndefined();
    } finally { db.close(); }
  });
  it.each([
    "UPDATE sessions SET status = 'archived'",
    "UPDATE sessions SET source = 'plugin', hidden_at = 1",
  ])('admits the Codex host-owned lane after %s', (change) => {
    const db = database();
    try {
      const eligible = db.prepare(ORDINARY_CODEX_TASK_SQL);
      db.exec(`UPDATE sessions SET agent_kind = '${makerToDbEngineKind('codex')}'`);
      expect(eligible.get('task', 'native-history')).toEqual({ id: 'task' });
      db.exec(change);
      expect(eligible.get('task', 'native-history')).toEqual({ id: 'task' });
      expect(db.prepare(ORDINARY_CLAUDE_TASK_SQL).get('task', 'native-history')).toBeUndefined();
    } finally { db.close(); }
  });
  it.each([
    "UPDATE sessions SET status = 'deleted'",
    "UPDATE sessions SET source = 'plugin', hidden_at = 1; INSERT INTO orca_workers VALUES ('task')",
    "UPDATE sessions SET source = 'plugin', hidden_at = 1; INSERT INTO orca_teams VALUES ('task', 'active')",
    "UPDATE sessions SET source = 'plugin', hidden_at = 1; INSERT INTO session_goals VALUES ('task', 'active')",
    "UPDATE sessions SET source = 'plugin', hidden_at = 1; UPDATE sessions SET remote_host_id = 'ssh-host'",
    "UPDATE sessions SET source = 'plugin', hidden_at = 1; UPDATE sessions SET agent_device_id = 'another-computer'",
  ])('keeps ownership exclusions on the Codex host-owned lanes: %s', (changes) => {
    const db = database();
    try {
      db.exec(`UPDATE sessions SET agent_kind = '${makerToDbEngineKind('codex')}'`);
      db.exec(changes);
      expect(db.prepare(ORDINARY_CODEX_TASK_SQL).get('task', 'native-history')).toBeUndefined();
    } finally { db.close(); }
  });
  it('retains completed goals and other tasks while releasing only a resumable ordinary task', () => {
    const db = database();
    try {
      db.exec("INSERT INTO session_goals VALUES ('task', 'complete'); INSERT INTO bot_session_links VALUES ('other')");
      const before = db.prepare('SELECT * FROM sessions').all();
      const eligible = db.prepare(ORDINARY_CLAUDE_TASK_SQL);
      expect(eligible.get('task', 'native-history')).toEqual({ id: 'task' });
      expect(eligible.get('missing', 'native-history')).toBeUndefined();
      expect(db.prepare('SELECT * FROM sessions').all()).toEqual(before);
      db.exec("UPDATE sessions SET sdk_session_id = '<pending>'");
      expect(eligible.get('task', '<pending>')).toBeUndefined();
    } finally { db.close(); }
  });
});


it.each([false, true])('preserves task data and resumes native identity after real Maker release (teardown retry: %s)', async (failFirstClose) => {
  const rows = new Map<string, SessionMeta>();
  const storage: SessionStorage = {
    create: async meta => { const row = { ...meta, createdAt: 1, updatedAt: 1 }; rows.set(meta.id, row); return row; },
    get: async id => rows.get(id) ?? null,
    list: async () => [...rows.values()],
    update: async (id, patch) => { const row = { ...rows.get(id)!, ...patch }; rows.set(id, row); return row; },
    delete: vi.fn(async id => { rows.delete(id); }),
    compareAndClearSdkSessionId: async () => false,
  };
  const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
  const suppression = createRehydrateCloseSuppression(log);
  const removeAttachmentsAndWorkspace = vi.fn(async () => {});
  const handles: AgentSessionHandle[] = [];
  const startSession = vi.fn(async (opts: StartSessionOptions) => {
    let finish!: () => void;
    const ended = new Promise<void>(resolve => { finish = resolve; });
    const handle: AgentSessionHandle = {
      id: opts.resumeSessionId ?? 'native-history', agentKind: 'claude-code', model: 'model',
      send: vi.fn(async () => {}), steer: async () => {}, abort: async () => {},
      getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
      close: vi.fn(async () => { finish(); }),
      async *events() { await ended; },
      isTurnRunning: () => false, setInteractionResolver() {},
    };
    handles.push(handle);
    return handle;
  });
  const agent = { kind: 'claude-code', capabilities: { sameTurnSteer: { supported: true } }, startSession,
    filterActiveSkillCommands: (result: unknown) => result, dispose: async () => {} } as unknown as BaseAgent;
  const maker = new Maker({ agents: { 'claude-code': agent }, storage, logger: log,
    lifecycleHooks: { onClose: id => suppression.runOnCloseSideEffects(id, removeAttachmentsAndWorkspace) } });
  const opts = { id: 'task', agentKind: 'claude-code' as const, workingDir: path.join(os.tmpdir(), 'claude-idle-fixture'), model: 'model' };
  const first = await maker.createSession(opts);
  if (failFirstClose) vi.mocked(handles[0].close).mockRejectedValueOnce(Error('process still alive'));
  const stored = { ...rows.get('task')! };
  let now = 0;
  const watcher = createClaudeIdleReleaseWatcher({
    listSessions: () => maker.listActiveSessions(), getSession: id => maker.getSession(id),
    readMinutes: () => 30,
    isOrdinaryTask: async (id, nativeId) => (await storage.get(id))?.sdkSessionId === nativeId,
    hasPendingInput: async () => false, isHostBusy: () => false,
    withLock: async (_id, fn) => fn(),
    close: (session, retryFailedClose) => suppression.withSuppressed(session.id, async () =>
      await maker.closeSessionIfCurrent(session as typeof first, 'runtime-refresh',
        retryFailedClose && session.getStatus() === 'error' ? undefined : { onlyIfIdle: true }) === 'closed'),
    now: () => now, released: vi.fn(), warn: log.warn,
  });
  try {
    first.setInteractionListener(() => new Promise(() => {}));
    const question = first.askUserQuestionAsync([{ question: 'Keep working?' }]);
    await watcher.scanNow(); now = 30 * 60_000; await watcher.scanNow();
    expect(handles[0].close).not.toHaveBeenCalled();
    expect(first.manageAsyncUserQuestions({ action: 'list' }).questions).toHaveLength(1);
    first.manageAsyncUserQuestions({ action: 'withdraw', request_ids: [question.request_id], reason: 'Resolved in test' });
    handles[0].hasPendingHostOperation = () => true;
    now += 30 * 60_000; await watcher.scanNow();
    expect(handles[0].close).not.toHaveBeenCalled();
    handles[0].hasPendingHostOperation = () => false;
    now += 60_000; await watcher.scanNow();
    if (failFirstClose) {
      expect(first.getStatus()).toBe('error');
      expect(maker.getSession('task')).toBe(first);
      expect(removeAttachmentsAndWorkspace).not.toHaveBeenCalled();
      now += 29 * 60_000; await watcher.scanNow();
      expect(handles[0].close).toHaveBeenCalledOnce();
      now += 60_000; await watcher.scanNow();
    }
    expect(handles[0].close).toHaveBeenCalledTimes(failFirstClose ? 2 : 1);
    expect(maker.getSession('task')).toBeUndefined();
    expect(maker.getSessionCloseReason(first)).toBe('runtime-refresh');
    expect(rows.get('task')).toEqual(stored);
    expect(storage.delete).not.toHaveBeenCalled();
    expect(removeAttachmentsAndWorkspace).not.toHaveBeenCalled();
    const persisted = (await maker.getSessionMeta('task'))!;
    const resumed = await maker.createSession({ ...opts, resumeSessionId: persisted.sdkSessionId });
    expect(resumed).not.toBe(first);
    expect(startSession.mock.calls[1][0].resumeSessionId).toBe('native-history');
    await resumed.send('continue');
    expect(handles[1].send).toHaveBeenCalledOnce();
    expect(handles[0].send).not.toHaveBeenCalled();
    expect(rows.get('task')?.sdkSessionId).toBe('native-history');
  } finally {
    watcher.stop();
    await maker.shutdown();
    suppression.resetForTest();
  }
});

it('keeps a real Codex Session while native work lives, then releases and resumes its thread', async () => {
  const rows = new Map<string, SessionMeta>();
  const storage: SessionStorage = {
    create: async meta => { const row = { ...meta, createdAt: 1, updatedAt: 1 }; rows.set(meta.id, row); return row; },
    get: async id => rows.get(id) ?? null,
    list: async () => [...rows.values()],
    update: async (id, patch) => { const row = { ...rows.get(id)!, ...patch }; rows.set(id, row); return row; },
    delete: vi.fn(async id => { rows.delete(id); }),
    compareAndClearSdkSessionId: async () => false,
  };
  const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
  const suppression = createRehydrateCloseSuppression(log);
  const removeAttachmentsAndWorkspace = vi.fn(async () => {});
  let liveWork: () => Promise<boolean> = async () => true;
  const handles: AgentSessionHandle[] = [];
  const startSession = vi.fn(async (opts: StartSessionOptions) => {
    let finish!: () => void;
    const ended = new Promise<void>(resolve => { finish = resolve; });
    const handle: AgentSessionHandle = {
      id: opts.resumeSessionId ?? 'native-thread', agentKind: 'codex', model: 'model',
      send: vi.fn(async () => {}), steer: async () => {}, abort: async () => {},
      getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
      close: vi.fn(async () => { finish(); }),
      async *events() { await ended; },
      isTurnRunning: () => false, setInteractionResolver() {},
      hasLiveBackgroundWork: () => liveWork(),
    };
    handles.push(handle);
    return handle;
  });
  const agent = { kind: 'codex', capabilities: { sameTurnSteer: { supported: true } }, startSession,
    filterActiveSkillCommands: (result: unknown) => result, dispose: async () => {} } as unknown as BaseAgent;
  const maker = new Maker({ agents: { codex: agent }, storage, logger: log,
    lifecycleHooks: { onClose: id => suppression.runOnCloseSideEffects(id, removeAttachmentsAndWorkspace) } });
  const opts = { id: 'task', agentKind: 'codex' as const, workingDir: path.join(os.tmpdir(), 'codex-idle-fixture'), model: 'model' };
  const first = await maker.createSession(opts);
  const stored = { ...rows.get('task')! };
  let now = 0;
  const watcher = createClaudeIdleReleaseWatcher({
    agentKind: 'codex',
    listSessions: () => maker.listActiveSessions(), getSession: id => maker.getSession(id),
    readMinutes: () => 30,
    isOrdinaryTask: async (id, nativeId) => (await storage.get(id))?.sdkSessionId === nativeId,
    hasPendingInput: async () => false, isHostBusy: () => false,
    withLock: async (_id, fn) => fn(),
    close: (session) => suppression.withSuppressed(session.id, async () =>
      await maker.closeSessionIfCurrent(session as typeof first, 'runtime-refresh', { onlyIfIdle: true }) === 'closed'),
    now: () => now, released: vi.fn(), warn: log.warn,
  });
  try {
    await watcher.scanNow(); now = 30 * 60_000; await watcher.scanNow();
    expect(handles[0].close).not.toHaveBeenCalled();
    liveWork = async () => { throw Error('terminal list unavailable'); };
    now += 30 * 60_000; await watcher.scanNow();
    expect(handles[0].close).not.toHaveBeenCalled();
    liveWork = async () => false;
    now += 30 * 60_000; await watcher.scanNow();
    expect(handles[0].close).toHaveBeenCalledOnce();
    expect(maker.getSessionCloseReason(first)).toBe('runtime-refresh');
    expect(rows.get('task')).toEqual(stored);
    expect(storage.delete).not.toHaveBeenCalled();
    expect(removeAttachmentsAndWorkspace).not.toHaveBeenCalled();
    const persisted = (await maker.getSessionMeta('task'))!;
    const resumed = await maker.createSession({ ...opts, resumeSessionId: persisted.sdkSessionId });
    expect(startSession.mock.calls[1][0].resumeSessionId).toBe('native-thread');
    await resumed.send('continue');
    expect(handles[1].send).toHaveBeenCalledOnce();
  } finally {
    watcher.stop();
    await maker.shutdown();
    suppression.resetForTest();
  }
});

it.each([
  { name: 'cannot reopen', canResume: false, released: false },
  { name: 'does not say', canResume: undefined, released: false },
  { name: 'can reopen', canResume: true, released: true },
])('releases an idle plugin engine task only when its agent $name', async ({ canResume, released }) => {
  const rows = new Map<string, SessionMeta>();
  const storage: SessionStorage = {
    create: async meta => { const row = { ...meta, createdAt: 1, updatedAt: 1 }; rows.set(meta.id, row); return row; },
    get: async id => rows.get(id) ?? null,
    list: async () => [...rows.values()],
    update: async (id, patch) => { const row = { ...rows.get(id)!, ...patch }; rows.set(id, row); return row; },
    delete: vi.fn(async id => { rows.delete(id); }),
    compareAndClearSdkSessionId: async () => false,
  };
  const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
  const handles: AgentSessionHandle[] = [];
  const startSession = vi.fn(async (opts: StartSessionOptions) => {
    let finish!: () => void;
    const ended = new Promise<void>(resolve => { finish = resolve; });
    const handle: AgentSessionHandle = {
      id: opts.resumeSessionId ?? 'acp-session', agentKind: 'acp', model: 'model',
      send: vi.fn(async () => {}), steer: async () => {}, abort: async () => {},
      getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
      close: vi.fn(async () => { finish(); }),
      async *events() { await ended; },
      isTurnRunning: () => false, setInteractionResolver() {},
      hasLiveBackgroundWork: async () => false,
      ...(canResume === undefined ? {} : { canResumeAfterClose: () => canResume }),
    } as AgentSessionHandle;
    handles.push(handle);
    return handle;
  });
  const agent = { kind: 'acp', capabilities: { sameTurnSteer: { supported: false } }, startSession,
    filterActiveSkillCommands: (result: unknown) => result, dispose: async () => {} } as unknown as BaseAgent;
  const maker = new Maker({ agents: { acp: agent }, storage, logger: log });
  const opts = { id: 'task', agentKind: 'acp' as const, providerId: 'acp-plugin:engine:agent',
    workingDir: path.join(os.tmpdir(), 'acp-idle-fixture'), model: 'model' };
  const first = await maker.createSession(opts);
  let now = 0;
  const watcher = createClaudeIdleReleaseWatcher({
    agentKind: 'acp',
    listSessions: () => maker.listActiveSessions(), getSession: id => maker.getSession(id),
    readMinutes: () => 30,
    isOrdinaryTask: async (id, nativeId) => (await storage.get(id))?.sdkSessionId === nativeId,
    hasPendingInput: async () => false, isHostBusy: () => false,
    withLock: async (_id, fn) => fn(),
    close: async (session) => await maker.closeSessionIfCurrent(session as typeof first, 'runtime-refresh', { onlyIfIdle: true }) === 'closed',
    now: () => now, released: vi.fn(), warn: log.warn,
  });
  try {
    await watcher.scanNow(); now = 30 * 60_000; await watcher.scanNow();
    now += 30 * 60_000; await watcher.scanNow();
    expect(vi.mocked(handles[0].close).mock.calls.length).toBe(released ? 1 : 0);
    expect(maker.getSession('task') === first).toBe(!released);
    if (released) {
      expect(storage.delete).not.toHaveBeenCalled();
      const persisted = (await maker.getSessionMeta('task'))!;
      const resumed = await maker.createSession({ ...opts, resumeSessionId: persisted.sdkSessionId });
      expect(startSession.mock.calls[1][0].resumeSessionId).toBe('acp-session');
      await resumed.send('continue');
      expect(handles[1].send).toHaveBeenCalledOnce();
    }
  } finally {
    watcher.stop();
    await maker.shutdown();
  }
});

it('keeps an engine that asked for a refresh through an active goal, then closes it as a resumable runtime refresh', async () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sessions (id TEXT, status TEXT, source TEXT, hidden_at INTEGER, agent_device_id TEXT,
      sdk_session_id TEXT, agent_kind TEXT, remote_host_id TEXT, orca_role TEXT);
    CREATE TABLE orca_workers (session_id TEXT);
    CREATE TABLE orca_teams (lead_session_id TEXT, status TEXT);
    CREATE TABLE session_goals (session_id TEXT, status TEXT);
    CREATE TABLE bot_session_links (session_id TEXT);
    INSERT INTO sessions VALUES ('task', 'active', 'desktop', NULL, NULL, 'acp-session', 'acp', NULL, NULL);
    INSERT INTO session_goals VALUES ('task', 'active');
  `);
  const rows = new Map<string, SessionMeta>();
  const storage: SessionStorage = {
    create: async meta => { const row = { ...meta, createdAt: 1, updatedAt: 1 }; rows.set(meta.id, row); return row; },
    get: async id => rows.get(id) ?? null,
    list: async () => [...rows.values()],
    update: async (id, patch) => { const row = { ...rows.get(id)!, ...patch }; rows.set(id, row); return row; },
    delete: vi.fn(async () => {}),
    compareAndClearSdkSessionId: async () => false,
  };
  const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
  let requested = false;
  let notify = () => {};
  const startSession = vi.fn(async () => {
    let finish!: () => void;
    const ended = new Promise<void>(resolve => { finish = resolve; });
    return {
      id: 'acp-session', agentKind: 'acp', model: 'model',
      send: async () => {}, steer: async () => {}, abort: async () => {},
      getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
      close: async () => { finish(); },
      async *events() { await ended; },
      isTurnRunning: () => false, setInteractionResolver() {},
      hasLiveBackgroundWork: async () => false, canResumeAfterClose: () => true,
      isRuntimeRefreshRequested: () => requested,
      onRuntimeRefreshRequest: (listener: () => void) => { notify = listener; return () => {}; },
    } as unknown as AgentSessionHandle;
  });
  const agent = { kind: 'acp', capabilities: { sameTurnSteer: { supported: false } }, startSession,
    filterActiveSkillCommands: (result: unknown) => result, dispose: async () => {} } as unknown as BaseAgent;
  const maker = new Maker({ agents: { acp: agent }, storage, logger: log });
  const session = await maker.createSession({ id: 'task', agentKind: 'acp', providerId: 'acp-plugin:engine:agent',
    workingDir: path.join(os.tmpdir(), 'acp-refresh-fixture'), model: 'model' });
  const suppression = createRehydrateCloseSuppression(log);
  const released = vi.fn();
  const eligible = db.prepare(ORDINARY_PLUGIN_ENGINE_TASK_SQL);
  const watcher = createClaudeIdleReleaseWatcher({
    agentKind: 'acp', memoryPressure: () => false,
    listSessions: () => maker.listActiveSessions(), getSession: id => maker.getSession(id),
    readMinutes: () => 30,
    isOrdinaryTask: async (id, nativeId) => Boolean(eligible.get(id, nativeId)),
    hasPendingInput: async () => false, isHostBusy: () => false, hasPendingInteraction: () => false,
    withLock: async (_id, fn) => fn(),
    close: createIdleReleaseRuntimeClose(maker, suppression.withSuppressed),
    now: () => 0, released, warn: log.warn,
  });
  try {
    await watcher.scanNow();
    requested = true;
    notify();
    await scanSettled();
    await watcher.scanNow();
    expect(maker.getSession('task')).toBe(session);

    db.exec("UPDATE session_goals SET status = 'complete'");
    await watcher.scanNow();
    expect(released).toHaveBeenCalledExactlyOnceWith('task', 0, { trigger: 'engine-request' });
    expect(maker.getSession('task')).toBeUndefined();
    expect(maker.getSessionCloseReason(session)).toBe('runtime-refresh');
    expect(storage.delete).not.toHaveBeenCalled();
    expect(rows.get('task')?.sdkSessionId).toBe('acp-session');
  } finally {
    watcher.stop();
    await maker.shutdown();
    db.close();
  }
});

describe('idle release input gates', () => {
  const queued = (clientId: string, patch: Partial<AgentInputQueuedMessage> = {}): AgentInputQueuedMessage => ({
    clientId, text: 'next', persistedContent: 'next', model: 'claude-opus-4-7', effort: 'medium',
    permissionMode: 'default', workingDir: '/repo',
    chatMessage: { clientId, role: 'user', content: 'next', isStreaming: false, createdAt: '2026-11-15T00:00:00.000Z' },
    createOpts: { agentKind: 'claude-code', workingDir: '/repo', model: 'claude-opus-4-7', effort: 'medium', permissionMode: 'default' },
    ...patch,
  });
  const coordinatorWith = (loadQueueSnapshot: (sessionId: string) => Promise<AgentInputQueuedMessage[]>) =>
    new AgentInputCoordinator({
      sendToAgent: vi.fn(async () => 'accepted' as const), steerToAgent: vi.fn(async () => {}),
      abortSession: vi.fn(async () => {}), isTurnRunning: () => true, getTurnGeneration: () => 0,
      hasPendingInteraction: () => false, getAgentKind: () => 'claude-code',
      getSdkSessionId: vi.fn(async () => 'native-history'), hasAssistantProgressAfter: async () => false,
      createUserMessage: vi.fn(async () => undefined), touchUserSend: vi.fn(async () => {}),
      emitProjection: () => {}, persistQueueSnapshot: vi.fn(async () => {}), loadQueueSnapshot,
      getPersistedClientIds: async () => new Set<string>(),
    } as unknown as ConstructorParameters<typeof AgentInputCoordinator>[0]);

  it('keeps a runtime whose queue cannot be restored or holds a follow-up, and releases an empty one', async () => {
    const unavailable = coordinatorWith(async () => { throw new Error('snapshot unavailable'); });
    await expect(hasPendingIdleReleaseInput(unavailable, 'task')).resolves.toBe(true);

    const followUp = coordinatorWith(async () => [queued('follow-up')]);
    await expect(hasPendingIdleReleaseInput(followUp, 'task')).resolves.toBe(true);
    expect(hasIdleReleaseQueuedWork(followUp, 'task')).toBe(true);
    expect(hasScheduledIdleReleaseAutoResume(followUp, 'task')).toBe(false);

    const resume = coordinatorWith(async () => [queued('resume', { autoResume: true })]);
    await resume.ensureQueueRestored('task');
    expect(hasScheduledIdleReleaseAutoResume(resume, 'task')).toBe(true);
    expect(hasIdleReleaseQueuedWork(resume, 'task')).toBe(true);

    const empty = coordinatorWith(async () => []);
    await expect(hasPendingIdleReleaseInput(empty, 'task')).resolves.toBe(false);
    expect(hasIdleReleaseQueuedWork(empty, 'task')).toBe(false);
    expect(hasScheduledIdleReleaseAutoResume(empty, 'task')).toBe(false);
  });
});

describe('idle release shared check and close', () => {
  it('checks ordinary scope with the given SQL and closes idle-only unless retrying an error', async () => {
    const queryOne = vi.fn(async (_sql: string, params?: unknown[]) => (params?.[0] === 'task' ? { id: 'task' } : undefined));
    const isOrdinary = createOrdinaryIdleReleaseTaskCheck(() => ({ queryOne } as never), ORDINARY_CODEX_TASK_SQL);
    await expect(isOrdinary('task', 'native')).resolves.toBe(true);
    await expect(isOrdinary('other', 'native')).resolves.toBe(false);
    expect(queryOne).toHaveBeenCalledWith(ORDINARY_CODEX_TASK_SQL, ['task', 'native']);

    const closeSessionIfCurrent = vi.fn(async () => 'closed' as const);
    const suppressed: string[] = [];
    const close = createIdleReleaseRuntimeClose({ closeSessionIfCurrent } as never,
      async (id, task) => { suppressed.push(id); return await task(); });
    let status = 'active';
    const session = { id: 'task', getStatus: () => status } as unknown as IdleClaudeSession;
    await expect(close(session, false)).resolves.toBe(true);
    status = 'error';
    await expect(close(session, true)).resolves.toBe(true);
    expect(closeSessionIfCurrent.mock.calls).toEqual([
      [session, 'runtime-refresh', { onlyIfIdle: true }],
      [session, 'runtime-refresh', undefined],
    ]);
    expect(suppressed).toEqual(['task', 'task']);
  });
});
