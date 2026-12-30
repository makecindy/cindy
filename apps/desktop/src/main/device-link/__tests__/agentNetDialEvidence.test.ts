import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PeerDialReport } from '@cindy/agent-net';
import { AgentNetDialFailures } from '../agentNetDialEvidence';

beforeEach(() => vi.useFakeTimers({ toFake: ['performance'] }));
afterEach(() => vi.useRealTimers());

const FAILED: PeerDialReport = {
  outcome: 'failed', route: 'relay', lanTried: false, elapsedMs: 10_000, timeoutMs: 10_000, timeoutBasis: 'default',
  rttMs: null, reason: 'NATIVE_CONNECT_TIMEOUT', attempt: 7, listedOnline: true, relayConnected: true,
};
const route = (deviceId: string, path: 'direct' | 'relay' | 'connecting') => ({ deviceId, path, rttMs: null });

describe('AgentNetDialFailures', () => {
  it('keeps the relay route seen when the dial failed', () => {
    const failures = new AgentNetDialFailures(vi.fn());
    let via: 'udp' | 'websocket' = 'udp';
    const socket = {
      relayConnected: () => true, relayRoute: () => ({ via, rttMs: null }),
      peerRoutes: () => [route('peer', 'connecting'), route('other', 'relay')],
    };
    failures.note('peer', FAILED, socket);
    via = 'websocket';
    expect(failures.read('peer', socket)).toEqual({
      reason: 'NATIVE_CONNECT_TIMEOUT', attempt: 7, relay: 'udp', otherPeerLinked: true,
    });
    expect(failures.read('other', socket)).toEqual({
      reason: null, attempt: null, relay: 'websocket', otherPeerLinked: false,
    });
  });

  it.each(['connected', 'superseded'] as const)('forgets the failure once the peer is linked (%s)', (outcome) => {
    const failures = new AgentNetDialFailures(vi.fn());
    failures.note('peer', FAILED, undefined);
    failures.note('peer', { ...FAILED, outcome }, undefined);
    expect(failures.read('peer', {}).reason).toBeNull();
  });

  it('drops stale failures and reports a relay that is down now', () => {
    const failures = new AgentNetDialFailures(vi.fn());
    failures.note('peer', { ...FAILED, relayConnected: false }, undefined);
    const socket = { relayConnected: () => false, relayRoute: () => null, peerRoutes: () => [] };
    expect(failures.read('peer', socket)).toMatchObject({ reason: 'NATIVE_CONNECT_TIMEOUT', relay: 'down' });
    vi.advanceTimersByTime(120_001);
    expect(failures.read('peer', socket)).toEqual({ reason: null, attempt: null, relay: 'down', otherPeerLinked: false });
  });

  it('drops expired failures of other peers when a new one is recorded', () => {
    const failures = new AgentNetDialFailures(vi.fn());
    for (let index = 0; index < 50; index++) failures.note(`old-${index}`, FAILED, {});
    vi.advanceTimersByTime(60_000);
    failures.note('recent', FAILED, {});
    expect(failures.size).toBe(51);
    vi.advanceTimersByTime(60_001);
    failures.note('peer', FAILED, {});
    expect(failures.size).toBe(2);
    expect(failures.read('recent', {}).reason).toBe('NATIVE_CONNECT_TIMEOUT');
  });

  it('does not turn a relay that dropped after the report into a relay that was down during the dial', () => {
    const failures = new AgentNetDialFailures(vi.fn());
    const socket = { relayConnected: () => false, relayRoute: () => null, peerRoutes: () => [] };
    failures.note('peer', FAILED, socket);
    expect(failures.read('peer', socket).relay).toBeNull();
  });

  it('contains unreadable evidence and warns once per stage without the raw error', () => {
    const warn = vi.fn();
    const failures = new AgentNetDialFailures(warn);
    const unreadable = (): never => { throw new Error('PRIVATE_ROUTE'); };
    const socket = { relayConnected: () => true, relayRoute: unreadable, peerRoutes: unreadable };
    for (let count = 0; count < 3; count++) {
      expect(() => failures.note('peer', FAILED, socket)).not.toThrow();
      expect(failures.read('peer', socket)).toEqual({
        reason: 'NATIVE_CONNECT_TIMEOUT', attempt: 7, relay: null, otherPeerLinked: null,
      });
    }
    expect(warn.mock.calls).toEqual([
      ['agent-net dial evidence unavailable stage=relay-route'], ['agent-net dial evidence unavailable stage=peer-routes'],
    ]);
  });

  it('stays contained when both the evidence and the local log throw', () => {
    const warn = vi.fn(() => { throw new Error('log unavailable'); });
    const failures = new AgentNetDialFailures(warn);
    const socket = { relayRoute: () => { throw new Error('route unavailable'); } };
    expect(() => failures.note('peer', FAILED, socket)).not.toThrow();
    expect(warn).toHaveBeenCalledOnce();
    expect(failures.read('peer', socket)).toMatchObject({ reason: 'NATIVE_CONNECT_TIMEOUT', relay: null });
  });

  it('leaves missing evidence unknown', () => {
    const failures = new AgentNetDialFailures(vi.fn());
    failures.note('peer', FAILED, undefined);
    expect(failures.read('peer', {})).toEqual({
      reason: 'NATIVE_CONNECT_TIMEOUT', attempt: 7, relay: null, otherPeerLinked: null,
    });
  });
});
