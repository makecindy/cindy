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
    const failures = new AgentNetDialFailures();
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
    const failures = new AgentNetDialFailures();
    failures.note('peer', FAILED, undefined);
    failures.note('peer', { ...FAILED, outcome }, undefined);
    expect(failures.read('peer', {}).reason).toBeNull();
  });

  it('drops stale failures and reports a relay that is down now', () => {
    const failures = new AgentNetDialFailures();
    failures.note('peer', { ...FAILED, relayConnected: false }, undefined);
    const socket = { relayConnected: () => false, relayRoute: () => null, peerRoutes: () => [] };
    expect(failures.read('peer', socket)).toMatchObject({ reason: 'NATIVE_CONNECT_TIMEOUT', relay: 'down' });
    vi.advanceTimersByTime(120_001);
    expect(failures.read('peer', socket)).toEqual({ reason: null, attempt: null, relay: 'down', otherPeerLinked: false });
  });

  it('keeps the dial reason when the relay route cannot be read', () => {
    const failures = new AgentNetDialFailures();
    const socket = { relayConnected: () => true, relayRoute: () => { throw new Error('route unavailable'); }, peerRoutes: () => [] };
    expect(() => failures.note('peer', FAILED, socket)).not.toThrow();
    expect(failures.read('peer', socket)).toEqual({
      reason: 'NATIVE_CONNECT_TIMEOUT', attempt: 7, relay: null, otherPeerLinked: false,
    });
  });

  it('leaves missing evidence unknown', () => {
    const failures = new AgentNetDialFailures();
    failures.note('peer', FAILED, undefined);
    expect(failures.read('peer', {})).toEqual({
      reason: 'NATIVE_CONNECT_TIMEOUT', attempt: 7, relay: null, otherPeerLinked: null,
    });
  });
});
