import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  noteClaudeSessionRequest,
  onClaudeSessionRouteChange,
  readLatestClaudeSessionRequestId,
  readClaudeSessionRoute,
  recordClaudeRequestRoute,
  recordClaudeSessionRoute,
  resetClaudeSessionRouteRegistryForTest,
  takeClaudeRequestRoute,
} from '../claude-session-route-registry';

describe('claude-session-route-registry', () => {
  beforeEach(() => {
    resetClaudeSessionRouteRegistryForTest();
  });

  it('records and reads back the latest route per session', () => {
    expect(readClaudeSessionRoute('s1')).toBeNull();
    recordClaudeSessionRoute('s1', 'gateway');
    expect(readClaudeSessionRoute('s1')).toBe('gateway');
    recordClaudeSessionRoute('s1', 'subscription');
    expect(readClaudeSessionRoute('s1')).toBe('subscription');
    expect(readClaudeSessionRoute('s2')).toBeNull();
  });

  it('notifies listeners only when the route value changes (idempotent hot path)', () => {
    const listener = vi.fn();
    onClaudeSessionRouteChange(listener);

    recordClaudeSessionRoute('s1', 'gateway');
    recordClaudeSessionRoute('s1', 'gateway');
    recordClaudeSessionRoute('s1', 'gateway');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith('s1', 'gateway');

    recordClaudeSessionRoute('s1', 'subscription');
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenLastCalledWith('s1', 'subscription');
  });

  it('isolates listener exceptions from the routing hot path and other listeners', () => {
    const bad = vi.fn(() => { throw new Error('boom'); });
    const good = vi.fn();
    onClaudeSessionRouteChange(bad);
    onClaudeSessionRouteChange(good);

    expect(() => recordClaudeSessionRoute('s1', 'gateway')).not.toThrow();
    expect(good).toHaveBeenCalledWith('s1', 'gateway');
  });

  it('unsubscribes via the returned disposer', () => {
    const listener = vi.fn();
    const off = onClaudeSessionRouteChange(listener);
    off();
    recordClaudeSessionRoute('s1', 'gateway');
    expect(listener).not.toHaveBeenCalled();
  });

  it('keeps exact request routes separate from the mutable session-latest route', () => {
    recordClaudeRequestRoute(11, 's1', 'gateway');
    recordClaudeRequestRoute(12, 's1', 'subscription');

    expect(readLatestClaudeSessionRequestId('s1')).toBe(12);
    expect(takeClaudeRequestRoute(11)).toEqual({ sessionId: 's1', route: 'gateway' });
    expect(takeClaudeRequestRoute(12)).toEqual({ sessionId: 's1', route: 'subscription' });
    expect(takeClaudeRequestRoute(11)).toBeNull();
  });

  it('marks a later unknown-route request as latest so older evidence becomes stale', () => {
    recordClaudeRequestRoute(21, 's1', 'gateway');
    noteClaudeSessionRequest('s1', 22);

    expect(readLatestClaudeSessionRequestId('s1')).toBe(22);
    expect(takeClaudeRequestRoute(21)).toEqual({ sessionId: 's1', route: 'gateway' });
  });

  it('does not let a late async route decision move the latest request backwards', () => {
    noteClaudeSessionRequest('s1', 32);
    noteClaudeSessionRequest('s1', 31);

    expect(readLatestClaudeSessionRequestId('s1')).toBe(32);
  });

  it('bounds request-route storage when responses never arrive', () => {
    for (let reqId = 1; reqId <= 257; reqId += 1) {
      recordClaudeRequestRoute(reqId, `s${reqId}`, 'gateway');
    }

    expect(takeClaudeRequestRoute(1)).toBeNull();
    expect(takeClaudeRequestRoute(257)).toEqual({ sessionId: 's257', route: 'gateway' });
  });
});
