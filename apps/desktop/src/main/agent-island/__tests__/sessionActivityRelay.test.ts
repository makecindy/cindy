import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentIslandSessionActivity } from '../../../shared/agentIsland.js';
import { isOrcaWorkerActivityPayload, SessionActivityRelay } from '../sessionActivityRelay.js';

function activity(
  sessionId: string,
  compactDetail: string,
  patch: Partial<AgentIslandSessionActivity> = {},
): AgentIslandSessionActivity {
  return {
    sessionId,
    phase: 'running',
    recordStatus: 'active',
    compactDetail,
    startedAtMs: 1,
    lastActivityAtMs: 1,
    currentActionSummary: compactDetail,
    attention: false,
    workflow: null,
    turnGeneration: null,
    gracefulStopState: 'none',
    source: 'live',
    ...patch,
  };
}

describe('SessionActivityRelay', () => {
  it.each([
    { phase: 'running' as const, attention: false },
    { phase: 'needs-interaction' as const, attention: true },
    { phase: 'completed' as const, attention: true },
    { phase: 'error' as const, attention: true },
  ])('replays the current scoped $phase state and clears absent tasks', patch => {
    const relay = new SessionActivityRelay(vi.fn());
    const emit = vi.fn();
    const list = [activity('s1', 'Current', patch), activity('private', 'Private')];
    relay.replay(list, emit, 's1');
    expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 's1', ...patch }));
    emit.mockClear();
    relay.replay(list, emit, 'absent');
    expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'absent', phase: 'completed', attention: false }));
    relay.dispose();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends only Worker phase changes and ignores progress, unread receipts and terminal errors', () => {
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit, { isOrcaWorker: id => id === 'worker' });
    const worker = activity('worker', 'Starting', { attention: true, completionToken: 'turn' });
    relay.publish([worker]);
    vi.advanceTimersByTime(2_000);
    relay.publish([{ ...worker, compactDetail: 'New progress' }]);
    vi.advanceTimersByTime(2_000);
    relay.publish([{ ...worker, phase: 'needs-interaction', interactionKind: 'permission' }]);
    relay.publish([{ ...worker, phase: 'error' }]);
    relay.ensureSessionTerminalClear('worker');
    relay.publish([{ ...worker, phase: 'error', compactDetail: 'Late error details' }]);
    expect(emit.mock.calls.map(([payload]) => payload)).toEqual([
      { sessionId: 'worker', phase: 'running', compactDetail: '', attention: false },
      { sessionId: 'worker', phase: 'needs-interaction', interactionKind: 'permission', compactDetail: '', attention: false },
      { sessionId: 'worker', phase: 'completed', compactDetail: '', attention: false },
    ]);
    expect(emit.mock.calls.every(([payload]) => isOrcaWorkerActivityPayload(payload))).toBe(true);
    relay.dispose();
  });

  it('sends the automatic run start only while running and again when it changes', () => {
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit);
    relay.publish([activity('s1', 'Checking', { autoRunStartedAtMs: 500 })]);
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'running', autoRunStartedAtMs: 500 }));
    vi.advanceTimersByTime(2_000);
    relay.publish([activity('s1', 'Checking')]);
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit.mock.lastCall![0]).not.toHaveProperty('autoRunStartedAtMs');
    vi.advanceTimersByTime(2_000);
    relay.publish([activity('s1', 'Checking', { phase: 'needs-interaction', autoRunStartedAtMs: 500 })]);
    expect(emit.mock.lastCall![0]).toMatchObject({ phase: 'needs-interaction' });
    expect(emit.mock.lastCall![0]).not.toHaveProperty('autoRunStartedAtMs');
    relay.dispose();
  });

  it('sends a fresh terminal clear on Worker removal even if an earlier clear is cached', () => {
    const emit = vi.fn();
    let isWorker = false;
    const relay = new SessionActivityRelay(emit, { isOrcaWorker: () => isWorker });
    const sessionId = 'worker-with-cached-clear';
    const completed = activity(sessionId, 'Finished', { phase: 'completed', attention: true });
    const clear = { sessionId, phase: 'completed', compactDetail: '', attention: false };

    relay.publish([completed]);
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ attention: true }));
    isWorker = true;
    relay.publish([completed]);
    expect(emit).toHaveBeenLastCalledWith(clear);
    const replay = vi.fn();
    relay.replay([], replay);
    expect(replay).toHaveBeenCalledExactlyOnceWith(clear);

    emit.mockClear();
    relay.ensureSessionTerminalClear(sessionId, { sessionRemoved: true });
    relay.publish([]);
    expect(emit).toHaveBeenCalledExactlyOnceWith(clear);
  });

  it('keeps ordinary terminal replay history even after many Worker turns', () => {
    const relay = new SessionActivityRelay(vi.fn(), { isOrcaWorker: id => id.startsWith('worker-') });
    relay.publish([activity('ordinary', 'Running')]);
    relay.publish([]);
    for (let i = 0; i < 201; i++) {
      relay.publish([activity(`worker-${i}`, 'Running')]);
      relay.publish([]);
    }
    const replay = vi.fn();
    relay.replay([], replay);
    expect(replay).toHaveBeenCalledWith({ sessionId: 'ordinary', phase: 'completed', compactDetail: '', attention: false });
    expect(replay).toHaveBeenCalledTimes(201);
    relay.dispose();
  });

  it('keeps a silent completion through replay', () => {
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit);
    const silent = { ...activity('s1', 'Final result', { phase: 'completed', attention: true }), completionNotification: 'silent' as const };
    relay.publish([silent]);
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ attention: true, completionNotification: 'silent' }));
    const replay = vi.fn();
    relay.replay([silent], replay);
    expect(replay).toHaveBeenLastCalledWith(emit.mock.calls.at(-1)?.[0]);
    relay.dispose();
  });

  it('bypasses throttling for unread terminal states arriving inside the window', () => {
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit, { minIntervalMs: 1_500 });

    relay.publish([activity('s1', 'Thinking')]);
    expect(emit).toHaveBeenCalledTimes(1);

    relay.publish([activity('s1', 'run tests', { phase: 'completed', attention: true })]);
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 's1',
      phase: 'completed',
      attention: true,
    }));
  });

  it('publishes unread terminal activity and downgrades to a clear once read', () => {
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit, { minIntervalMs: 0 });

    relay.publish([activity('s1', 'run tests', { phase: 'completed', attention: true })]);
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 's1',
      phase: 'completed',
      attention: true,
    }));

    emit.mockClear();
    relay.publish([activity('s1', 'run tests', { phase: 'completed', attention: false })]);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 's1',
      phase: 'completed',
      attention: false,
      compactDetail: '',
    }));
  });

  it('sends the first meaningful activity immediately and rate-limits later changes per session', () => {
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit, { minIntervalMs: 1_500 });

    relay.publish([activity('s1', 'Thinking')]);
    relay.publish([activity('s1', 'Editing README')]);
    relay.publish([activity('s1', 'Running tests')]);

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 's1',
      compactDetail: 'Thinking',
    }));

    vi.advanceTimersByTime(1_499);
    expect(emit).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);

    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 's1',
      compactDetail: 'Running tests',
    }));
  });

  it('filters unchanged snapshots and clears stale activity when a session disappears', () => {
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit, { minIntervalMs: 1_500 });

    relay.publish([activity('s1', 'Thinking')]);
    relay.publish([activity('s1', 'Thinking')]);
    expect(emit).toHaveBeenCalledTimes(1);

    relay.publish([]);

    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenLastCalledWith({
      sessionId: 's1',
      phase: 'completed',
      compactDetail: '',
      attention: false,
    });
  });

  it('replays current active activity without changing throttle state', () => {
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit, { minIntervalMs: 1_500 });

    relay.publish([activity('s1', 'Thinking')]);
    relay.replay([activity('s1', 'Thinking')]);
    relay.publish([activity('s1', 'Editing README')]);

    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenNthCalledWith(1, expect.objectContaining({
      sessionId: 's1',
      compactDetail: 'Thinking',
    }));
    expect(emit).toHaveBeenNthCalledWith(2, expect.objectContaining({
      sessionId: 's1',
      compactDetail: 'Thinking',
    }));

    vi.advanceTimersByTime(1_500);
    expect(emit).toHaveBeenCalledTimes(3);
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 's1',
      compactDetail: 'Editing README',
    }));
  });

  it('replays through a scoped emit override without touching the default broadcast sink', () => {
    const emit = vi.fn();
    const scopedEmit = vi.fn();
    const relay = new SessionActivityRelay(emit, { minIntervalMs: 1_500 });

    relay.publish([activity('s1', 'Thinking')]);
    emit.mockClear();

    relay.replay([activity('s1', 'Thinking')], scopedEmit);
    expect(scopedEmit).toHaveBeenCalledTimes(1);
    expect(scopedEmit).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 's1',
      compactDetail: 'Thinking',
    }));
    expect(emit).not.toHaveBeenCalled();

    relay.publish([activity('s1', 'Editing README')]);
    expect(emit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_500);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 's1',
      compactDetail: 'Editing README',
    }));
  });

  it('replays terminal clears that late subscribers may have missed', () => {
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit, { minIntervalMs: 1_500 });

    relay.publish([activity('s1', 'Thinking')]);
    relay.publish([]);
    emit.mockClear();

    relay.replay([]);

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith({
      sessionId: 's1',
      phase: 'completed',
      compactDetail: '',
      attention: false,
    });

    emit.mockClear();
    relay.publish([activity('s1', 'New run')]);
    relay.replay([activity('s1', 'New run')]);

    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenNthCalledWith(1, expect.objectContaining({
      sessionId: 's1',
      phase: 'running',
      compactDetail: 'New run',
    }));
    expect(emit).toHaveBeenNthCalledWith(2, expect.objectContaining({
      sessionId: 's1',
      phase: 'running',
      compactDetail: 'New run',
    }));
  });

  it('ensures a terminal clear for a session with no relay entry and remembers it for replay', () => {
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit, { minIntervalMs: 1_500 });

    relay.ensureSessionTerminalClear('s1');

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith({
      sessionId: 's1',
      phase: 'completed',
      compactDetail: '',
      attention: false,
    });

    emit.mockClear();
    relay.replay([]);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 's1',
      attention: false,
    }));
  });

  it('does not touch an existing relay entry when ensuring a terminal clear', () => {
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit, { minIntervalMs: 1_500 });

    relay.publish([activity('s1', 'Thinking')]);
    emit.mockClear();

    relay.ensureSessionTerminalClear('s1');

    expect(emit).not.toHaveBeenCalled();

    relay.publish([]);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 's1',
      phase: 'completed',
      attention: false,
    }));
  });

  it('does not clear a leftover unread completed entry either — publish/ledger owns that', () => {
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit, { minIntervalMs: 1_500 });

    relay.publish([activity('s1', 'run tests', { phase: 'completed', attention: true })]);
    emit.mockClear();

    relay.ensureSessionTerminalClear('s1');

    expect(emit).not.toHaveBeenCalled();
  });

  it('does not clear a leftover unread error entry either', () => {
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit, { minIntervalMs: 1_500 });

    relay.publish([activity('s1', 'boom', { phase: 'error', attention: true })]);
    emit.mockClear();

    relay.ensureSessionTerminalClear('s1');

    expect(emit).not.toHaveBeenCalled();
  });

  it('leaves a live needs-interaction entry intact', () => {
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit, { minIntervalMs: 1_500 });

    relay.publish([activity('s1', '等待权限确认', {
      phase: 'needs-interaction',
      interactionKind: 'permission',
    })]);
    emit.mockClear();

    relay.ensureSessionTerminalClear('s1');

    expect(emit).not.toHaveBeenCalled();
  });

  it('drops pending throttled activity when the latest snapshot returns to the last sent state', () => {
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit, { minIntervalMs: 1_500 });

    relay.publish([activity('s1', 'Thinking')]);
    relay.publish([activity('s1', 'Editing README')]);
    relay.publish([activity('s1', 'Thinking')]);

    vi.advanceTimersByTime(1_500);

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 's1',
      compactDetail: 'Thinking',
    }));
  });

  it('clears active activity on terminal phase without waiting for the throttle window', () => {
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit, { minIntervalMs: 1_500 });

    relay.publish([activity('s1', 'Thinking')]);
    relay.publish([activity('s1', 'Done', { phase: 'completed' })]);

    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 's1',
      phase: 'completed',
      compactDetail: '',
    }));
  });

  it('clears active activity and drops pending throttled updates on reset', () => {
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit, { minIntervalMs: 1_500 });

    relay.publish([activity('s1', 'Thinking')]);
    relay.publish([activity('s1', 'Editing README')]);
    expect(emit).toHaveBeenCalledTimes(1);

    relay.reset();

    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenLastCalledWith({
      sessionId: 's1',
      phase: 'completed',
      compactDetail: '',
      attention: false,
    });

    vi.advanceTimersByTime(1_500);
    expect(emit).toHaveBeenCalledTimes(2);

    relay.publish([activity('s1', 'Editing README')]);
    expect(emit).toHaveBeenCalledTimes(3);
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 's1',
      compactDetail: 'Editing README',
    }));
  });

  it('forwards running lastActivityAtMs on same-summary progress and preserves it on replay', () => {
    const emit = vi.fn();
    const relay = new SessionActivityRelay(emit, { minIntervalMs: 1_500 });

    relay.publish([activity('s1', 'Thinking', { workingPhase: 'thinking', lastActivityAtMs: 1_000 })]);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 's1',
      phase: 'running',
      compactDetail: 'Thinking',
      workingPhase: 'thinking',
      lastActivityAtMs: 1_000,
    }));

    vi.advanceTimersByTime(1_500);
    relay.publish([activity('s1', 'Thinking', { workingPhase: 'thinking', lastActivityAtMs: 3_000 })]);
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 's1',
      phase: 'running',
      compactDetail: 'Thinking',
      workingPhase: 'thinking',
      lastActivityAtMs: 3_000,
    }));

    relay.publish([activity('s1', 'Thinking', { workingPhase: 'thinking', lastActivityAtMs: 3_000 })]);
    expect(emit).toHaveBeenCalledTimes(2);

    const replayEmit = vi.fn();
    relay.replay([activity('s1', 'Thinking', { workingPhase: 'thinking', lastActivityAtMs: 3_000 })], replayEmit);
    expect(replayEmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: 's1',
      phase: 'running',
      lastActivityAtMs: 3_000,
    }));
    relay.dispose();
  });
});
