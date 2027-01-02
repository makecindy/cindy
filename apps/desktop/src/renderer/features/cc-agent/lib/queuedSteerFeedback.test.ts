import { afterEach, describe, expect, it, vi } from 'vitest';
import { settleQueuedSteerWatch, watchQueuedSteer } from './queuedSteerFeedback';

function setup() {
  vi.useFakeTimers();
  const messages: { clientId: string; delivery: 'steer' | 'turn'; isPendingPersist?: boolean }[] = [];
  const state = { messages, pendingQueue: [{ clientId: 'a' }], steeringQueueClientIds: [] as string[] };
  const notify = vi.fn();
  const listeners = new Set<() => void>();
  const start = () => watchQueuedSteer('a', () => state, check => {
    listeners.add(check);
    return () => listeners.delete(check);
  }, notify);
  return { state, notify, start, listeners, emit: () => listeners.forEach(check => check()) };
}

afterEach(() => { vi.useRealTimers(); });

describe('manual queued steer', () => {
  it('waits for persisted delivery for this message and ignores stale queue rows', () => {
    const { state, notify, start, emit, listeners } = setup();
    start();
    state.messages.push({ clientId: 'b', delivery: 'steer' },
      { clientId: 'a', delivery: 'steer', isPendingPersist: true });
    emit();
    expect(notify).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1200);
    state.messages.push({ clientId: 'a', delivery: 'steer' });
    emit();
    vi.runAllTimers();
    expect(notify.mock.calls).toEqual([['pending'], ['steered']]);
    expect(listeners.size).toBe(0);
  });

  it('reports normal turn delivery separately', () => {
    const { state, notify, start, emit } = setup();
    start();
    state.messages.push({ clientId: 'a', delivery: 'turn' });
    emit();
    vi.runAllTimers();
    expect(notify.mock.calls).toEqual([['turn']]);
  });

  it('checks the latest queue on timeout and handles a superseded click', () => {
    const { state, notify, start, listeners } = setup();
    start()();
    start();
    vi.runAllTimers();
    expect(notify.mock.calls).toEqual([['pending'], ['queued']]);
    expect(listeners.size).toBe(0);
    start();
    state.pendingQueue.length = 0;
    vi.runAllTimers();
    expect(notify).toHaveBeenLastCalledWith('unconfirmed');
  });

  it('clears the subscription and timers when the session is hidden', () => {
    const { notify, start, listeners } = setup();
    const cancel = start();
    cancel();
    vi.runAllTimers();
    expect(notify).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  it.each(['false', 'reject'] as const)('cancels pending feedback when the queued steer returns %s', async (outcome) => {
    const { notify, start, listeners } = setup();
    const cancel = vi.fn(start());
    const active = new Map([['a', cancel]]);
    const pending = outcome === 'false'
      ? Promise.resolve(false)
      : Promise.reject(new Error('steer failed'));
    await expect(settleQueuedSteerWatch(active, 'a', cancel, pending)).resolves.toBe(false);
    vi.runAllTimers();
    expect(cancel).toHaveBeenCalledOnce();
    expect(active.has('a')).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  it('keeps waiting for delivery after an accepted queued steer', async () => {
    const { state, notify, start, emit, listeners } = setup();
    const cancel = vi.fn(start());
    const active = new Map([['a', cancel]]);
    const pending = Promise.withResolvers<boolean>();
    const settled = settleQueuedSteerWatch(active, 'a', cancel, pending.promise);
    pending.resolve(true);
    await expect(settled).resolves.toBe(true);
    expect(cancel).not.toHaveBeenCalled();
    expect(active.has('a')).toBe(true);
    state.messages.push({ clientId: 'a', delivery: 'steer' });
    emit();
    expect(notify).toHaveBeenCalledExactlyOnceWith('steered');
    expect(listeners.size).toBe(0);
  });

  it('does not cancel a newer watch for the same row when an older steer finishes', async () => {
    const { notify, start, emit, listeners } = setup();
    const firstCancel = vi.fn(start());
    const active = new Map([['a', firstCancel]]);
    const first = Promise.withResolvers<boolean>();
    const settled = settleQueuedSteerWatch(active, 'a', firstCancel, first.promise);
    firstCancel();
    const secondCancel = vi.fn(start());
    active.set('a', secondCancel);
    first.resolve(false);
    await expect(settled).resolves.toBe(false);
    expect(firstCancel).toHaveBeenCalledOnce();
    expect(secondCancel).not.toHaveBeenCalled();
    expect(listeners.size).toBe(1);
    emit();
    vi.runAllTimers();
    expect(notify.mock.calls).toEqual([['pending'], ['queued']]);
  });
});
