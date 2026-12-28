import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  collectInTurnSessionIds,
  isSessionTurnDispatchBoundaryBusy,
  SessionListActivityTracker,
  SessionTurnActivityTracker,
} from '../sessionTurnActivityTracker';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('SessionTurnActivityTracker.isSessionInTurn', () => {
  it('setSessionInTurn 翻起/落下', () => {
    const t = new SessionTurnActivityTracker();
    expect(t.isSessionInTurn('s')).toBe(false);
    t.setSessionInTurn('s', true);
    expect(t.isSessionInTurn('s')).toBe(true);
    expect(isSessionTurnDispatchBoundaryBusy(t, 's', null)).toBe(true);
    t.setSessionInTurn('s', false);
    expect(t.isSessionInTurn('s')).toBe(false);
    expect(isSessionTurnDispatchBoundaryBusy(t, 's', null)).toBe(false);
  });

  it('主监听方与额外旁观者都收到 turn 变化;旁观者出错不影响其他人,可取消订阅', () => {
    const t = new SessionTurnActivityTracker();
    const main = vi.fn();
    const observer = vi.fn();
    t.setSessionTurnChangeListener(main);
    t.addSessionTurnObserver(() => {
      throw new Error('observer failure');
    });
    const stop = t.addSessionTurnObserver(observer);
    t.setSessionInTurn('s1', true);
    t.setSessionInTurn('s1', false);
    expect(main).toHaveBeenCalledTimes(2);
    expect(observer).toHaveBeenCalledTimes(2);
    stop();
    t.setSessionInTurn('s1', true);
    expect(main).toHaveBeenCalledTimes(3);
    expect(observer).toHaveBeenCalledTimes(2);
  });

  it('terminal 广播 → isSessionInTurn 立即 false(keepalive grace 不拖住它)', () => {
    const t = new SessionTurnActivityTracker();
    t.setSessionInTurn('s', true);
    t.scheduleIdleAfterTerminalBroadcast('s');
    expect(t.isSessionInTurn('s')).toBe(false);
    expect(t.anySessionInTurn()).toBe(false);
    vi.advanceTimersByTime(2000);
    expect(t.isSessionInTurn('s')).toBe(false);
    t.deleteSession('s');
  });

  it('deleteSession → isSessionInTurn false', () => {
    const t = new SessionTurnActivityTracker();
    t.setSessionInTurn('s', true);
    t.deleteSession('s');
    expect(t.isSessionInTurn('s')).toBe(false);
  });

  it('一个 session 在跑不影响另一个的 per-session 查询', () => {
    const t = new SessionTurnActivityTracker();
    t.setSessionInTurn('a', true);
    expect(t.isSessionInTurn('a')).toBe(true);
    expect(t.isSessionInTurn('b')).toBe(false);
  });
});

describe('isSessionTurnDispatchBoundaryBusy', () => {
  it('keeps coordinator dispatch busy while maker-core live state is running before tracker starts', () => {
    const t = new SessionTurnActivityTracker();
    expect(isSessionTurnDispatchBoundaryBusy(t, 's', { isTurnRunning: () => true })).toBe(true);
  });

  it('keeps coordinator dispatch busy after live state goes idle until terminal delivery is processed', () => {
    const t = new SessionTurnActivityTracker();
    t.setSessionInTurn('s', true);
    expect(isSessionTurnDispatchBoundaryBusy(t, 's', { isTurnRunning: () => false })).toBe(true);
  });

  it('keeps coordinator dispatch busy after status idle broadcast until terminal broadcast', () => {
    const t = new SessionTurnActivityTracker();
    t.setSessionInTurn('s', true);
    t.scheduleIdleAfterStatusBroadcast('s');

    expect(t.isSessionInTurn('s')).toBe(false);
    expect(t.anySessionInTurn()).toBe(false);
    expect(isSessionTurnDispatchBoundaryBusy(t, 's', { isTurnRunning: () => false })).toBe(true);

    t.scheduleIdleAfterTerminalBroadcast('s');
    expect(isSessionTurnDispatchBoundaryBusy(t, 's', { isTurnRunning: () => false })).toBe(false);
  });

  it('releases coordinator dispatch after terminal broadcast even during keepalive grace', () => {
    const t = new SessionTurnActivityTracker();
    t.setSessionInTurn('s', true);
    t.scheduleIdleAfterTerminalBroadcast('s');

    expect(isSessionTurnDispatchBoundaryBusy(t, 's', { isTurnRunning: () => false })).toBe(false);
    vi.advanceTimersByTime(2000);
    expect(isSessionTurnDispatchBoundaryBusy(t, 's', null)).toBe(false);
  });

  it('notifies dispatch-boundary idle observers only after boundary is released, including status-then-terminal flow', () => {
    const t = new SessionTurnActivityTracker();
    const events: Array<{ id: string; inTurn: boolean; boundaryBusy: boolean }> = [];
    t.addDispatchBoundaryIdleObserver(() => {
      throw new Error('observer boom');
    });
    const stop = t.addDispatchBoundaryIdleObserver((id) => {
      events.push({
        id,
        inTurn: t.isSessionInTurn(id),
        boundaryBusy: t.isSessionTurnDispatchBoundaryBusy(id),
      });
    });

    t.setSessionInTurn('s1', true);
    t.scheduleIdleAfterStatusBroadcast('s1');
    expect(events).toEqual([]);

    t.scheduleIdleAfterTerminalBroadcast('s1');
    expect(events).toEqual([{ id: 's1', inTurn: false, boundaryBusy: false }]);

    t.setSessionInTurn('s2', true);
    t.setSessionInTurn('s2', false);
    t.setSessionInTurn('s3', true);
    t.deleteSession('s3');
    expect(events).toEqual([
      { id: 's1', inTurn: false, boundaryBusy: false },
      { id: 's2', inTurn: false, boundaryBusy: false },
      { id: 's3', inTurn: false, boundaryBusy: false },
    ]);

    stop();
    t.setSessionInTurn('s4', true);
    t.setSessionInTurn('s4', false);
    expect(events).toHaveLength(3);
  });
});

describe('SessionTurnActivityTracker per-session change listener', () => {
  it('notifies only when a session enters or leaves its turn, including when it closes', () => {
    const t = new SessionTurnActivityTracker();
    const changes: string[] = [];
    t.setSessionTurnChangeListener((sessionId) => changes.push(sessionId));
    t.setSessionInTurn('s', true);
    t.setSessionInTurn('s', true);
    t.scheduleIdleAfterStatusBroadcast('s');
    t.scheduleIdleAfterTerminalBroadcast('s');
    t.setSessionInTurn('s', true);
    t.deleteSession('s');
    t.deleteSession('s');
    expect(changes).toEqual(['s', 's', 's', 's']);
  });

  it('keeps tracking turns when the listener throws', () => {
    const t = new SessionTurnActivityTracker();
    t.setSessionTurnChangeListener(() => {
      throw new Error('listener failed');
    });
    t.setSessionInTurn('s', true);
    expect(t.isSessionInTurn('s')).toBe(true);
  });
});


describe('collectInTurnSessionIds', () => {
  it('includes tracker turns and live turns that are not latched yet, once each', () => {
    const tracker = new SessionTurnActivityTracker();
    tracker.setSessionInTurn('tracked', true);
    tracker.setSessionInTurn('idle', false);
    expect(collectInTurnSessionIds(tracker, [
      { id: 'tracked', isTurnRunning: () => true },
      { id: 'live', isTurnRunning: () => true },
      { id: 'stopped', isTurnRunning: () => false },
    ])).toEqual(['tracked', 'live']);
  });
});

describe('SessionListActivityTracker.endIfTracked', () => {
  it('settles only existing unsettled tracked turns without creating entries for idle or silent sessions', () => {
    vi.setSystemTime(new Date('2026-12-28T12:00:00Z'));
    const writes: Array<[string, number]> = [];
    const tracker = new SessionListActivityTracker((sessionId, atMs) => {
      writes.push([sessionId, atMs]);
    });

    expect(tracker.endIfTracked('fresh-idle')).toBe(false);
    expect(writes).toEqual([]);

    tracker.start('silent', 'inst:1');
    tracker.deleteSession('silent');
    expect(tracker.endIfTracked('silent')).toBe(false);
    expect(writes).toEqual([]);

    tracker.start('already-settled', 'inst:1');
    tracker.end('already-settled', { identity: 'inst:1' });
    expect(writes).toHaveLength(1);
    expect(tracker.endIfTracked('already-settled')).toBe(false);
    expect(writes).toHaveLength(1);

    tracker.start('stale', 'inst:2');
    vi.advanceTimersByTime(5_000);
    expect(tracker.endIfTracked('stale')).toBe(true);
    expect(writes).toEqual([
      ['already-settled', Date.parse('2026-12-28T12:00:00Z')],
      ['stale', Date.parse('2026-12-28T12:00:05Z')],
    ]);
    expect(tracker.endIfTracked('stale')).toBe(false);

    tracker.start('held', 'inst:3');
    tracker.end('held', { identity: 'inst:3', hold: true });
    vi.advanceTimersByTime(10_000);
    expect(tracker.endIfTracked('held')).toBe(true);
    expect(writes[2]).toEqual(['held', Date.parse('2026-12-28T12:00:05Z')]);
  });
});
