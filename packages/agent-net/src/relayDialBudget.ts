import { MAX_DIAL_TIMEOUT_MS } from './types.js';

const TIMEOUT_LADDER_MS = [3_000, 6_000, 10_000] as const;
const HIGH_RTT_MS = 500;
const SLOW_RELAY_CONNECT_MS = 1_000;
const HANDSHAKE_ROUND_TRIPS = 4;
const RELAY_CONNECT_ROUND_TRIPS = 3;
const RECOVERY_WINDOW_MS = 30_000;
const MAX_UNMEASURED_TIMEOUT_MS = 20_000;
const MAX_PROBE_TIMEOUT_MS = 45_000;
export const LONGEST_LADDER_TIMEOUT_MS = TIMEOUT_LADDER_MS[TIMEOUT_LADDER_MS.length - 1]!;

export type RelayDialBasis = 'default' | 'relay-rtt' | 'peer-rtt' | 'unanswered-probe' | 'relay-connect';

export interface RelayDialEvidence {
  step: number;
  relayRttMs: number | null;
  peerRttMs: number | null;
  relayProbeAgeMs: number | null;
  relayConnectMs: number | null;
}

export interface RelayDialBudget {
  timeoutMs: number;
  basis: RelayDialBasis;
  rttMs: number | null;
}

export function relayDialBudget(evidence: RelayDialEvidence): RelayDialBudget {
  let basis: RelayDialBasis = 'default';
  let rttMs: number | null = null;
  const consider = (candidate: number | null, source: RelayDialBasis) => {
    if (candidate === null || !Number.isFinite(candidate) || candidate < 0 || (rttMs !== null && candidate <= rttMs)) return;
    rttMs = Math.round(candidate);
    basis = source;
  };
  consider(evidence.relayRttMs, 'relay-rtt');
  consider(evidence.peerRttMs, 'peer-rtt');
  const measured = rttMs !== null;
  if (evidence.relayProbeAgeMs !== null && evidence.relayProbeAgeMs >= HIGH_RTT_MS) consider(evidence.relayProbeAgeMs, 'unanswered-probe');
  if (!measured && evidence.relayConnectMs !== null && evidence.relayConnectMs >= SLOW_RELAY_CONNECT_MS) {
    consider(Math.max(HIGH_RTT_MS, evidence.relayConnectMs / RELAY_CONNECT_ROUND_TRIPS), 'relay-connect');
  }
  const slow = rttMs !== null && rttMs >= HIGH_RTT_MS;
  const tier = Math.min(TIMEOUT_LADDER_MS.length - 1, evidence.step + (slow ? 1 : 0));
  const ladderMs = TIMEOUT_LADDER_MS[tier]!;
  return {
    timeoutMs: slow ? roundTripBudgetMs(rttMs!, ladderMs, measuredBasis(basis) ? MAX_DIAL_TIMEOUT_MS : MAX_UNMEASURED_TIMEOUT_MS) : ladderMs,
    basis: slow ? basis : 'default',
    rttMs,
  };
}

function measuredBasis(basis: RelayDialBasis): boolean {
  return basis === 'relay-rtt' || basis === 'peer-rtt';
}

function roundTripBudgetMs(rttMs: number, minimumMs: number, maximumMs: number): number {
  return Math.min(maximumMs, Math.max(minimumMs, Math.round(rttMs * HANDSHAKE_ROUND_TRIPS)));
}

export function relayProbeTimeoutMs(minimumMs: number, relayRttMs: number | null, relayConnectMs: number | null): number {
  const rttMs = relayRttMs ?? (relayConnectMs === null ? null : relayConnectMs / RELAY_CONNECT_ROUND_TRIPS);
  return rttMs === null ? minimumMs : roundTripBudgetMs(rttMs, minimumMs, MAX_PROBE_TIMEOUT_MS);
}

export function peerRecoveryWindowMs(dialTimeoutMs: number): number {
  return dialTimeoutMs > LONGEST_LADDER_TIMEOUT_MS
    ? RECOVERY_WINDOW_MS + 2 * dialTimeoutMs
    : RECOVERY_WINDOW_MS;
}
