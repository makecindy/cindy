import { describe, expect, it } from 'vitest';
import { createHostTurnTracker, MAX_RETIRED_HOST_TURN_RUNTIMES, readHostTurn } from '../hostTurnIdentity';

const running = (runtime: string, seq: number) => ({ type: 'status', data: { isRunning: true }, hostTurn: { runtime, seq } });
const done = (runtime: string, seq: number) => ({ type: 'done', data: {}, hostTurn: { runtime, seq } });

describe('readHostTurn', () => {
  it('accepts an opaque runtime with a positive turn sequence and rejects anything else', () => {
    expect(readHostTurn({ hostTurn: { runtime: 'Ab3_-xYz', seq: 4 } })).toEqual({ runtime: 'Ab3_-xYz', seq: 4 });
    for (const hostTurn of [undefined, null, 'r:1', { runtime: '', seq: 1 }, { runtime: 'has space', seq: 1 },
      { runtime: 'x'.repeat(65), seq: 1 }, { runtime: 'r', seq: 0 }, { runtime: 'r', seq: 1.5 }, { runtime: 'r', seq: '2' }]) {
      expect(readHostTurn({ hostTurn })).toBeNull();
    }
    expect(readHostTurn(null)).toBeNull();
  });
});

describe('createHostTurnTracker', () => {
  it('orders turns of one runtime by sequence', () => {
    const tracker = createHostTurnTracker();
    expect(tracker.observe('s1', { type: 'status', data: {} })).toBe('unstamped');
    expect(tracker.observe('s1', running('r', 2))).toBe('first');
    expect(tracker.observe('s1', running('r', 2))).toBe('current');
    expect(tracker.observe('s1', done('r', 1))).toBe('stale');
    expect(tracker.observe('s1', done('r', 3))).toBe('replaced');
    expect(tracker.observe('s1', done('r', 3), true)).toBe('current');
    expect(tracker.observe('s1', running('r', 4))).toBe('next');
    expect(tracker.observe('s1', running('r', 3))).toBe('stale');
    expect(tracker.observe('s1', running('r', 4))).toBe('current');
    expect(tracker.observe('s2', done('r', 1))).toBe('first');
  });

  it('switches runtime only on a running status and then treats the old runtime as stale', () => {
    const tracker = createHostTurnTracker();
    tracker.observe('s1', running('old', 5));
    expect(tracker.observe('s1', done('new', 1))).toBe('unordered');
    expect(tracker.observe('s1', running('old', 5))).toBe('current');
    expect(tracker.observe('s1', running('new', 1))).toBe('replaced');
    expect(tracker.observe('s1', done('old', 5))).toBe('stale');
    expect(tracker.observe('s1', running('old', 9))).toBe('stale');
    expect(tracker.observe('s1', done('new', 1))).toBe('current');
  });

  it('reopens a turn that wakes again under the same sequence', () => {
    const tracker = createHostTurnTracker();
    tracker.observe('s1', running('r', 1));
    tracker.observe('s1', done('r', 1), true);
    expect(tracker.observe('s1', running('r', 1))).toBe('current');
    expect(tracker.observe('s1', running('r', 2))).toBe('replaced');
  });

  it('ignores stamps on event types that do not carry turn status', () => {
    const tracker = createHostTurnTracker();
    tracker.observe('s1', running('r', 1));
    expect(tracker.observe('s1', { type: 'text', data: {}, hostTurn: { runtime: 'r', seq: 9 } })).toBe('unstamped');
    expect(tracker.observe('s1', running('r', 1))).toBe('current');
  });

  it('remembers retired runtimes per session up to the cap and evicts the oldest', () => {
    const tracker = createHostTurnTracker();
    for (let restart = 0; restart <= MAX_RETIRED_HOST_TURN_RUNTIMES; restart += 1) {
      tracker.observe('s1', running(`rt${restart}`, 1));
    }
    expect(tracker.observe('s1', done('rt0', 1))).toBe('stale');
    expect(tracker.observe('s1', running('rt0', 2))).toBe('stale');
    tracker.observe('s1', running(`rt${MAX_RETIRED_HOST_TURN_RUNTIMES + 1}`, 1));
    expect(tracker.observe('s1', done('rt0', 1))).toBe('unordered');
    expect(tracker.observe('s1', done('rt1', 1))).toBe('stale');
  });

  it('forgets a session and clears everything', () => {
    const tracker = createHostTurnTracker();
    tracker.observe('s1', running('r', 1));
    tracker.observe('s1', running('r', 2));
    tracker.forget('s1');
    expect(tracker.observe('s1', running('r', 1))).toBe('first');
    tracker.observe('s2', running('x', 1));
    tracker.clear();
    expect(tracker.observe('s1', running('r', 1))).toBe('first');
    expect(tracker.observe('s2', running('x', 1))).toBe('first');
  });
});
