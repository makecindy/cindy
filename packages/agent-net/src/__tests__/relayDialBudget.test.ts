import { describe, expect, it } from 'vitest';
import { formatPeerDialReport, shouldLogPeerDial } from '../peerDialLog.js';
import { peerRecoveryWindowMs, relayDialBudget, relayProbeTimeoutMs, type RelayDialEvidence } from '../relayDialBudget.js';
import type { PeerDialReport } from '../socketPorts.js';
import { dialTimeoutMs } from '../types.js';

const evidence = (patch: Partial<RelayDialEvidence> = {}): RelayDialEvidence => ({
  step: 0, relayRttMs: null, peerRttMs: null, relayProbeAgeMs: null, relayConnectMs: null, ...patch,
});

describe('relay dial budget', () => {
  it.each([
    ['keeps the short ladder on an unmeasured first dial', {}, 3_000, 'default'],
    ['climbs the ladder on retries', { step: 1 }, 6_000, 'default'],
    ['stops the ladder at ten seconds without slow evidence', { step: 9 }, 10_000, 'default'],
    ['keeps the ladder on a healthy relay', { relayRttMs: 120, relayConnectMs: 9_000 }, 3_000, 'default'],
    ['steps up once on a moderately slow relay', { relayRttMs: 950 }, 6_000, 'relay-rtt'],
    ['waits several round trips on a very slow relay', { relayRttMs: 5_000 }, 20_000, 'relay-rtt'],
    ['caps the wait however slow the relay is', { relayRttMs: 26_500 }, 30_000, 'relay-rtt'],
    ['learns from another peer on the same relay', { peerRttMs: 4_000 }, 16_000, 'peer-rtt'],
    ['prefers an unanswered probe over an outdated fast sample', { relayRttMs: 90, relayProbeAgeMs: 3_000 }, 12_000, 'unanswered-probe'],
    ['ignores a probe that is still young', { relayRttMs: 90, relayProbeAgeMs: 300 }, 3_000, 'default'],
    ['bounds the wait when the relay may be dead rather than slow', { relayProbeAgeMs: 14_000 }, 20_000, 'unanswered-probe'],
    ['uses a slow relay connect when nothing else was measured', { relayConnectMs: 9_000 }, 12_000, 'relay-connect'],
  ] as const)('%s', (_name, patch, timeoutMs, basis) => {
    expect(relayDialBudget(evidence(patch))).toMatchObject({ timeoutMs, basis });
  });

  it('keeps the peer recovery window ahead of two extended dials', () => {
    expect(peerRecoveryWindowMs(0)).toBe(30_000);
    expect(peerRecoveryWindowMs(10_000)).toBe(30_000);
    expect(peerRecoveryWindowMs(30_000)).toBe(90_000);
  });

  it('lets a relay probe outlive its measured round trip', () => {
    expect(relayProbeTimeoutMs(15_000, null, null)).toBe(15_000);
    expect(relayProbeTimeoutMs(15_000, 80, 400)).toBe(15_000);
    expect(relayProbeTimeoutMs(15_000, 6_000, null)).toBe(24_000);
    expect(relayProbeTimeoutMs(15_000, null, 18_000)).toBe(24_000);
    expect(relayProbeTimeoutMs(15_000, 60_000, null)).toBe(45_000);
  });

  it('bounds the dial timeout accepted by every transport', () => {
    expect([undefined, Number.NaN, 0, -1, '9000'].map(dialTimeoutMs)).toEqual([3_000, 3_000, 3_000, 3_000, 3_000]);
    expect([20, 350, 20_000, 90_000].map(dialTimeoutMs)).toEqual([100, 350, 20_000, 30_000]);
  });
});

describe('peer dial log', () => {
  const report: PeerDialReport = {
    outcome: 'failed', route: 'relay', lanTried: true, elapsedMs: 20_004, timeoutMs: 20_000, timeoutBasis: 'relay-rtt', rttMs: 5_000,
    reason: 'NATIVE_CONNECT_TIMEOUT', attempt: 2, listedOnline: true, relayConnected: true,
  };

  it('states how long a dial waited, why it waited that long and why it failed', () => {
    expect(formatPeerDialReport(report)).toBe(
      'outcome=failed attempt=2 reason=NATIVE_CONNECT_TIMEOUT waited=20004ms limit=20000ms basis=relay-rtt rtt=5000ms route=relay lan=failed listed=online relay=up',
    );
    expect(formatPeerDialReport({ ...report, outcome: 'connected', route: 'lan', reason: null, attempt: null, rttMs: null, relayConnected: false })).toBe(
      'outcome=connected waited=20004ms limit=20000ms basis=relay-rtt rtt=unknown route=lan listed=online relay=down',
    );
  });

  it('thins out a long run of failures and always keeps the recovery', () => {
    const logged = Array.from({ length: 30 }, (_, index) => index + 1).filter((attempt) => shouldLogPeerDial({ ...report, attempt }));
    expect(logged).toEqual([1, 2, 3, 4, 5, 10, 20, 30]);
    expect(shouldLogPeerDial({ ...report, outcome: 'connected', attempt: null })).toBe(true);
  });
});
