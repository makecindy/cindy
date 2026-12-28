import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_CONNECTION_STABLE_MS, createChatReconnectBackoff } from '../chatReconnect.js';

const random = (value: number) => vi.spyOn(Math, 'random').mockReturnValue(value);

describe('chat reconnect backoff', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it.each([[0, [250, 500, 1_000, 2_000, 2_000]], [1, [500, 1_000, 2_000, 4_000, 4_000]]])('doubles up to the limit with half of each step randomized (random %d)', (value, expected) => {
    random(value);
    const backoff = createChatReconnectBackoff({ baseMs: 500, maxMs: 4_000 });
    expect(expected.map(() => backoff.nextDelay())).toEqual(expected);
  });

  it.each([[0, 1_000], [0.5, 5_500], [1, 10_000]])('waits one to ten seconds after a service restart (random %d)', (value, expected) => {
    random(value);
    expect(createChatReconnectBackoff({ baseMs: 500, maxMs: 15_000 }).nextDelay({ closeCode: 1012 })).toBe(expected);
  });

  it('never lets a service restart shorten an accumulated backoff', () => {
    random(0);
    const backoff = createChatReconnectBackoff({ baseMs: 500, maxMs: 60_000 });
    for (let attempt = 0; attempt < 7; attempt++) backoff.nextDelay({ closeCode: 1006 });
    expect(backoff.nextDelay({ closeCode: 1012 })).toBe(30_000);
  });

  it('starts over only after a connection stayed healthy long enough', () => {
    random(1);
    const backoff = createChatReconnectBackoff({ baseMs: 500, maxMs: 15_000 });
    expect(backoff.nextDelay()).toBe(500);
    const healthySince = Date.now();
    vi.advanceTimersByTime(CHAT_CONNECTION_STABLE_MS - 1);
    expect(backoff.nextDelay({ healthySince })).toBe(1_000);
    vi.advanceTimersByTime(1);
    expect(backoff.nextDelay({ healthySince })).toBe(500);
    expect(backoff.nextDelay()).toBe(1_000);
    backoff.reset();
    expect(backoff.nextDelay()).toBe(500);
  });
});
