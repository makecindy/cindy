import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ inherited: 0 }));
vi.mock('../../device-link/providerShareReserveRuntime.js', () => ({ readInheritedAutoReservePercent: () => h.inherited }));

import { accountReserveOf, accountReserveView } from '../accountReserve.js';
import { reservedWindow } from '../../../shared/accountReserve.js';
import {
  grantReserveForRequest, isReserveGranted, revokeReserveGrant, revokeReserveGrantForAutomation, withReserveGrant,
} from '../reserveGrantCore.js';
import { hostSessionIdFor } from '../../remote-agent/host/sessionIdentity.js';

beforeEach(() => { h.inherited = 0; vi.useFakeTimers(); });
afterEach(() => { revokeReserveGrant('task-1'); vi.useRealTimers(); });

describe('reserve of one account', () => {
  it('uses the provider value saved earlier until the account has its own', () => {
    h.inherited = 15;
    expect(accountReserveOf({}, 'anthropic').percent).toBe(15);
    expect(accountReserveView({}, 'anthropic')).toEqual({ reservePercent: 15 });
    expect(accountReserveOf({ reservePercent: 0 }, 'anthropic').percent).toBe(0);
    expect(accountReserveView({ reservePercent: 0 }, 'anthropic')).toEqual({});
    expect(accountReserveView({ reserveUntilReset: true }, 'anthropic')).toEqual({ reservePercent: 15, reserveUntilReset: true });
    expect(accountReserveOf({ reservePercent: 40 }, 'anthropic').percent).toBe(40);
  });

  it('keeps every explicit floor, and lets the account’s own percent replace only the provider value', () => {
    h.inherited = 15;
    expect(accountReserveOf({ reservePercent: 0 }, 'anthropic')).toEqual({ percent: 0 });
    expect(accountReserveOf({ reservePercent: 5 }, 'anthropic')).toEqual({ percent: 5 });
    expect(accountReserveOf({ reservePercent: 0 }, 'anthropic', 15)).toEqual({ percent: 15, always: 15 });
    expect(accountReserveOf({ reservePercent: 0 }, 'anthropic', 30)).toEqual({ percent: 30, always: 30 });
    expect(accountReserveOf({}, 'anthropic')).toEqual({ percent: 15 });
    expect(accountReserveOf({}, 'anthropic', 30)).toEqual({ percent: 30, always: 30 });
  });

  it('stops an account without its own percent at the provider value before the reset', () => {
    h.inherited = 15;
    const window = { usedPercent: 90, resetAtMs: Date.now() + 3 * 24 * 3_600_000, windowMs: 7 * 24 * 3_600_000 };
    expect(reservedWindow([window], accountReserveOf({}, 'anthropic'), Date.now())).toBe(window);
    expect(reservedWindow([{ ...window, usedPercent: 80 }], accountReserveOf({}, 'anthropic'), Date.now())).toBeNull();
  });

  it('opens the reserve only for the task the user allowed', () => {
    grantReserveForRequest('task-1');
    expect(accountReserveOf({ reservePercent: 20 }, 'anthropic', 0, 'task-1').percent).toBe(0);
    expect(accountReserveOf({ reservePercent: 20 }, 'anthropic', 0, 'task-2').percent).toBe(20);
    expect(accountReserveOf({ reservePercent: 20 }, 'anthropic').percent).toBe(20);
  });

  it('waives only the account reserve for the allowed task and keeps every explicit floor', () => {
    h.inherited = 15;
    grantReserveForRequest('task-1');
    expect(accountReserveOf({ reservePercent: 20 }, 'anthropic', 0, 'task-1')).toEqual({ percent: 0 });
    expect(accountReserveOf({}, 'anthropic', 0, 'task-1')).toEqual({ percent: 0 });
    expect(accountReserveOf({ reservePercent: 20 }, 'anthropic', 30, 'task-1')).toEqual({ percent: 30, always: 30 });
    expect(accountReserveOf({ reservePercent: 0 }, 'anthropic', 15, 'task-1')).toEqual({ percent: 15, always: 15 });
    expect(accountReserveOf({ reservePercent: 20 }, 'anthropic', 30, 'task-2')).toEqual({ percent: 30, always: 30 });
  });
});

describe('permission to use the reserve', () => {
  it('lasts 24 hours and also covers the same task started from another of the user’s computers', () => {
    grantReserveForRequest('task-1', 'own-mac');
    expect(isReserveGranted(hostSessionIdFor('own-mac', 'task-1'))).toBe(true);
    revokeReserveGrant(hostSessionIdFor('own-mac', 'task-1'));
    vi.advanceTimersByTime(24 * 3_600_000 - 1);
    expect(isReserveGranted('task-1')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(isReserveGranted('task-1')).toBe(false);
  });

  it('ends when something other than the user sends in that task', () => {
    grantReserveForRequest('task-1');
    revokeReserveGrantForAutomation('task-1', undefined);
    revokeReserveGrantForAutomation('task-1', { kind: 'user' });
    expect(isReserveGranted('task-1')).toBe(true);
    revokeReserveGrantForAutomation('task-1', { kind: 'scheduler' });
    expect(isReserveGranted('task-1')).toBe(false);
  });

  it('lets the user continue a message that automation sent, once', () => {
    grantReserveForRequest('task-1');
    revokeReserveGrantForAutomation('task-1', { kind: 'scheduler' });
    expect(isReserveGranted('task-1')).toBe(true);
    revokeReserveGrantForAutomation('task-1', { kind: 'scheduler' });
    expect(isReserveGranted('task-1')).toBe(false);
    grantReserveForRequest('task-1');
    vi.advanceTimersByTime(60_000);
    revokeReserveGrantForAutomation('task-1', { kind: 'scheduler' });
    expect(isReserveGranted('task-1')).toBe(false);
  });

  it('tries accounts above their reserve first', async () => {
    const attempt = vi.fn(async (useReserve: boolean) => {
      if (!useReserve) throw new Error('held');
      return 'reserve';
    });
    const isHeld = (error: unknown) => (error as Error).message === 'held';
    await expect(withReserveGrant('task-1', isHeld, attempt)).rejects.toThrow('held');
    expect(attempt).toHaveBeenCalledTimes(1);
    grantReserveForRequest('task-1');
    await expect(withReserveGrant('task-1', isHeld, attempt)).resolves.toBe('reserve');
    await expect(withReserveGrant('task-1', isHeld, async () => { throw new Error('offline'); })).rejects.toThrow('offline');
  });
});
