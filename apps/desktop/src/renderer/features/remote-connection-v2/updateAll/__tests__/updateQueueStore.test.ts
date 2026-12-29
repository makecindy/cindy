// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { startQueue, stopQueue } from '../updateQueueState';
import { changeUpdateQueue, readUpdateQueue, subscribeUpdateQueue } from '../updateQueueStore';
import { LATEST, OLD } from './fakeFleet';

const NOW = Date.parse('2026-12-25T08:00:00Z');
const run = { targets: [{ id: 'mini', from: OLD, to: LATEST }], self: null };

describe('update queue store', () => {
  let generation = 100;
  const signIn = (owner: string | null) => setDataOwnerGeneration(owner, (generation += 1));

  beforeEach(() => {
    window.localStorage.clear();
    signIn('account-a');
  });

  afterEach(() => {
    changeUpdateQueue(() => null);
    vi.restoreAllMocks();
    signIn(null);
  });

  it('keeps every account apart', () => {
    changeUpdateQueue((state) => startQueue(state, run, NOW));
    expect(readUpdateQueue()?.items).toHaveLength(1);
    signIn('account-b');
    expect(readUpdateQueue()).toBeNull();
    signIn('account-a');
    expect(readUpdateQueue()?.items).toHaveLength(1);
  });

  it('does nothing while nobody is signed in', () => {
    signIn(null);
    changeUpdateQueue((state) => startQueue(state, run, NOW));
    expect(readUpdateQueue()).toBeNull();
    expect(window.localStorage).toHaveLength(0);
  });

  it('returns the same object until something changes and removes a finished queue', () => {
    changeUpdateQueue((state) => startQueue(state, run, NOW));
    const first = readUpdateQueue();
    expect(readUpdateQueue()).toBe(first);
    const listener = vi.fn();
    const stop = subscribeUpdateQueue(listener);
    changeUpdateQueue((state) => state);
    expect(listener).not.toHaveBeenCalled();
    changeUpdateQueue((state) => state && stopQueue(state, NOW));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(readUpdateQueue()).toBeNull();
    expect(window.localStorage).toHaveLength(0);
    stop();
  });

  it('hears about changes made in another window', () => {
    changeUpdateQueue((state) => startQueue(state, run, NOW));
    const key = window.localStorage.key(0)!;
    const listener = vi.fn();
    const stop = subscribeUpdateQueue(listener);
    window.localStorage.removeItem(key);
    window.dispatchEvent(new StorageEvent('storage', { key }));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(readUpdateQueue()).toBeNull();
    stop();
  });

  it('keeps going in this window when saving fails', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('full');
    });
    changeUpdateQueue((state) => startQueue(state, run, NOW));
    expect(readUpdateQueue()?.items).toHaveLength(1);
    changeUpdateQueue(() => null);
    expect(readUpdateQueue()).toBeNull();
  });
});
