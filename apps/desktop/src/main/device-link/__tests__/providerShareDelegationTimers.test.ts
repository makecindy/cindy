import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProviderShareDelegationChecks } from '../providerShareDelegationChecks.js';

const start = 10_000_000_000;
const nodeTimerLimit = 2_147_483_647;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function startChecks() {
  const request = vi.fn(async () => ({ active: true }));
  const checks = createProviderShareDelegationChecks({
    captureScope: () => ({ key: 'synthetic', isCurrent: () => true }),
    scopeChanged: () => new Error('scope changed'),
    request,
    random: () => 0,
  });
  const first = checks.run('first', request);
  await vi.advanceTimersByTimeAsync(0);
  await first;
  return { checks, request };
}

describe('provider share delegation timer waits', () => {
  it('keeps the normal 750 ms spacing and completes the next check once', async () => {
    const { checks, request } = await startChecks();
    const next = checks.run('next', request);

    await vi.advanceTimersByTimeAsync(749);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(next).resolves.toHaveProperty('active', true);
    expect(request).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rechecks the absolute due time when a normal timer wakes after rollback', async () => {
    const { checks, request } = await startChecks();
    const next = checks.run('next', request);
    vi.setSystemTime(start - 50);

    await vi.advanceTimersByTimeAsync(750);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(50);
    await expect(next).resolves.toHaveProperty('active', true);
    expect(request).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('completes a waiting delegation once when the wall clock recovers before the watchdog', async () => {
    let calledAt = 0;
    const request = vi.fn(async () => {
      calledAt = Date.now();
      return { active: true };
    });
    const checks = createProviderShareDelegationChecks({
      captureScope: () => ({ key: 'synthetic', isCurrent: () => true }),
      scopeChanged: () => new Error('scope changed'),
      request,
      random: () => 0,
    });
    const input = { shareId: 'share', memberId: 'member', guestDeviceId: 'guest', executorDeviceId: 'executor' };
    const first = checks.check(input);
    await vi.advanceTimersByTimeAsync(0);
    await first;
    const next = checks.check(input).catch((error: unknown) => error);
    vi.setSystemTime(start - nodeTimerLimit - 1);

    await vi.advanceTimersByTimeAsync(750);
    expect(request).toHaveBeenCalledTimes(1);
    vi.setSystemTime(start + 1_000);
    await vi.advanceTimersByTimeAsync(14_250);
    expect(await next).toHaveProperty('active', true);
    expect(request).toHaveBeenCalledTimes(2);
    expect(calledAt).toBeGreaterThanOrEqual(start + 1_000);
    expect(calledAt).toBeLessThanOrEqual(start + 1_750);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds rollback rechecks and clears them when the 15 s watchdog expires', async () => {
    const setTimer = vi.spyOn(globalThis, 'setTimeout');
    const { checks, request } = await startChecks();
    const outcome = checks.run('next', request).catch((error: unknown) => error);
    vi.setSystemTime(start - nodeTimerLimit - 1);
    setTimer.mockClear();

    await vi.advanceTimersByTimeAsync(750);
    expect(setTimer.mock.calls.length).toBeGreaterThan(0);
    expect(vi.getTimerCount()).toBe(2);
    expect(request).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(14_250);
    expect(setTimer.mock.calls.length).toBeLessThanOrEqual(20);
    for (const [, delay] of setTimer.mock.calls) {
      expect(delay).toBeGreaterThan(1);
      expect(delay).toBeLessThanOrEqual(750);
    }
    expect(await outcome).toHaveProperty('code', 'RATE_LIMITED');
    expect(request).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a 429 cooldown and releases the interrupted wait', async () => {
    const setTimer = vi.spyOn(globalThis, 'setTimeout');
    const { checks, request } = await startChecks();
    const retryAt = start + 90_000;
    request.mockRejectedValueOnce(Object.assign(new Error('limited'), { statusCode: 429, retryAt }));
    const limited = checks.run('limited', request).catch((error: unknown) => error);
    const waiting = checks.run('waiting', request).catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(750);
    expect(await limited).toHaveProperty('retryAt', retryAt);
    expect(await waiting).toHaveProperty('retryAt', retryAt);
    await expect(checks.run('blocked', request)).rejects.toHaveProperty('retryAt', retryAt);
    expect(request).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);

    setTimer.mockClear();
    await vi.advanceTimersByTimeAsync(89_250);
    expect(setTimer).not.toHaveBeenCalled();
    const resumed = checks.run('resumed', request);
    await vi.advanceTimersByTimeAsync(0);
    await expect(resumed).resolves.toHaveProperty('active', true);
    expect(request).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['abort', 'clear'] as const)('cancels the rollback wait on %s', async (action) => {
    const { checks, request } = await startChecks();
    const controller = new AbortController();
    const outcome = checks.run('next', request, { signal: controller.signal }).catch((error: unknown) => error);
    vi.setSystemTime(start - nodeTimerLimit - 1);

    await vi.advanceTimersByTimeAsync(750);
    if (action === 'abort') controller.abort(new Error('cancelled'));
    else checks.clear();

    expect(await outcome).toHaveProperty('message', action === 'abort' ? 'cancelled' : 'scope changed');
    expect(request).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
