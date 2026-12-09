import type { RemoteDesktopConnectionRoute } from "./remoteDesktopIceConfig.js";

export const DESKTOP_DEGRADATION_STABLE_MIN_MS = 15_000;
export const DESKTOP_DEGRADATION_COOLDOWN_MS = 60_000;
export const DESKTOP_DEGRADATION_MAX_REROUTES_PER_HOUR = 4;
export const DESKTOP_DEGRADATION_MIN_BYTES_PER_SECOND = 30_000;
export const DESKTOP_DEGRADATION_CONSECUTIVE_SAMPLES = 5;
export const DESKTOP_DEGRADATION_BASELINE_WINDOW_MS = 10_000;
export const DESKTOP_DEGRADATION_VERIFICATION_WINDOW_MS = 10_000;
export const DESKTOP_DEGRADATION_MIN_SCORE_IMPROVEMENT_MS = 25;
const ONE_HOUR_MS = 60 * 60_000;

export interface DesktopDegradationSample {
  at: number;
  transport: "video" | "direct" | "relay";
  latencyMs: number | null;
  packetLossPercent: number | null;
  bytesPerSecond: number | null;
}

export interface DesktopDegradationGates {
  routePreference: RemoteDesktopConnectionRoute;
  visible: boolean;
  online: boolean;
}

export interface DesktopDegradationSnapshot {
  nodeId?: string;
  transport: "video" | "direct" | "relay";
  avgLossPct: number;
  avgRttMs: number;
}

export type DesktopDegradationDecision =
  | { action: "none" }
  | {
      action: "reroute";
      reason: "loss" | "rtt";
      snapshot: DesktopDegradationSnapshot;
    }
  | {
      action: "rollback";
      failedNodeId: string;
      reason: "loss" | "rtt";
    };

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function average(values: readonly number[]): number {
  if (!values.length) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export function shouldSwitchRelayNode(params: {
  currentScore: number;
  candidateScore: number;
  currentLossPct: number;
  candidateZeroLoss: boolean;
}): boolean {
  if (!Number.isFinite(params.candidateScore)) return false;
  if (!Number.isFinite(params.currentScore)) return true;
  if (
    params.candidateScore <=
    params.currentScore - DESKTOP_DEGRADATION_MIN_SCORE_IMPROVEMENT_MS
  ) {
    return true;
  }
  return params.currentLossPct >= 5 && params.candidateZeroLoss;
}

export class DesktopDegradationMonitor {
  private streamingStartedAt: number | null = null;
  private activeNodeId: string | undefined = undefined;
  private baselineSamples: number[] = [];
  private baselineRttMs: number | null = null;
  private degradedStreak = 0;
  private degradedLosses: number[] = [];
  private degradedRtts: number[] = [];
  private lastDegradedReason: "loss" | "rtt" = "loss";
  private lastRerouteAt = 0;
  private rerouteHistory: number[] = [];
  private verification: {
    startedAt: number;
    candidateNodeId: string;
    previous: DesktopDegradationSnapshot;
    losses: number[];
    rtts: number[];
  } | null = null;

  onStreamingStarted(
    now: number,
    activeNodeId?: string,
    verificationFrom?: {
      candidateNodeId: string;
      previous: DesktopDegradationSnapshot;
    },
  ): void {
    this.streamingStartedAt = now;
    this.activeNodeId = activeNodeId;
    this.baselineSamples = [];
    this.baselineRttMs = null;
    this.resetStreak();
    this.verification = verificationFrom
      ? {
          startedAt: now,
          candidateNodeId: verificationFrom.candidateNodeId,
          previous: verificationFrom.previous,
          losses: [],
          rtts: [],
        }
      : null;
  }

  onStreamingStopped(): void {
    this.streamingStartedAt = null;
    this.baselineSamples = [];
    this.baselineRttMs = null;
    this.resetStreak();
    this.verification = null;
  }

  recordReroute(now: number): void {
    this.lastRerouteAt = now;
    this.rerouteHistory = this.rerouteHistory.filter(
      (timestamp) => now - timestamp < ONE_HOUR_MS,
    );
    this.rerouteHistory.push(now);
    this.resetStreak();
  }

  recordCooldown(now: number): void {
    this.lastRerouteAt = now;
    this.resetStreak();
  }

  resetForLease(): void {
    this.onStreamingStopped();
    this.activeNodeId = undefined;
    this.lastRerouteAt = 0;
    this.rerouteHistory = [];
  }

  resetForNetworkChange(): void {
    this.resetStreak();
    this.lastRerouteAt = 0;
    this.rerouteHistory = [];
    this.verification = null;
  }

  onSample(
    sample: DesktopDegradationSample,
    gates: DesktopDegradationGates,
  ): DesktopDegradationDecision {
    if (this.streamingStartedAt === null) return { action: "none" };
    if (
      gates.routePreference === "direct" ||
      !gates.visible ||
      !gates.online
    ) {
      this.resetStreak();
      return { action: "none" };
    }
    const activeTraffic =
      sample.bytesPerSecond !== null &&
      sample.bytesPerSecond >= DESKTOP_DEGRADATION_MIN_BYTES_PER_SECOND;
    if (!activeTraffic) {
      this.resetStreak();
      return { action: "none" };
    }

    if (this.verification) {
      if (sample.packetLossPercent !== null) {
        this.verification.losses.push(sample.packetLossPercent);
      }
      if (sample.latencyMs !== null) {
        this.verification.rtts.push(sample.latencyMs);
      }
      if (
        sample.at - this.verification.startedAt >=
        DESKTOP_DEGRADATION_VERIFICATION_WINDOW_MS
      ) {
        const pending = this.verification;
        this.verification = null;
        if (pending.losses.length > 0 && pending.rtts.length > 0) {
          const avgLoss = average(pending.losses);
          const avgRtt = average(pending.rtts);
          if (
            avgLoss >= pending.previous.avgLossPct + 2 &&
            avgRtt >= pending.previous.avgRttMs + 40
          ) {
            this.resetStreak();
            return {
              action: "rollback",
              failedNodeId: pending.candidateNodeId,
              reason: avgLoss >= pending.previous.avgLossPct + 2 ? "loss" : "rtt",
            };
          }
        }
      }
    }

    if (
      sample.latencyMs !== null &&
      sample.at - this.streamingStartedAt <=
        DESKTOP_DEGRADATION_BASELINE_WINDOW_MS
    ) {
      this.baselineSamples.push(sample.latencyMs);
      this.baselineRttMs = median(this.baselineSamples);
    }

    if (
      sample.at - this.streamingStartedAt <
      DESKTOP_DEGRADATION_STABLE_MIN_MS
    ) {
      this.resetStreak();
      return { action: "none" };
    }
    if (
      this.lastRerouteAt > 0 &&
      sample.at - this.lastRerouteAt < DESKTOP_DEGRADATION_COOLDOWN_MS
    ) {
      this.resetStreak();
      return { action: "none" };
    }

    const lossThreshold =
      sample.transport === "relay" &&
      sample.latencyMs !== null &&
      sample.latencyMs < 120
        ? 4
        : 3;
    const lossDegraded =
      sample.packetLossPercent !== null &&
      sample.packetLossPercent >= lossThreshold;
    const rttDegraded =
      sample.latencyMs !== null &&
      (sample.latencyMs >= 350 ||
        (sample.latencyMs >= 220 &&
          this.baselineRttMs !== null &&
          sample.latencyMs - this.baselineRttMs >= 60));

    if (!lossDegraded && !rttDegraded) {
      this.resetStreak();
      return { action: "none" };
    }

    this.degradedStreak += 1;
    this.degradedLosses.push(sample.packetLossPercent ?? 0);
    this.degradedRtts.push(sample.latencyMs ?? 0);
    this.lastDegradedReason = lossDegraded ? "loss" : "rtt";

    if (this.degradedStreak < DESKTOP_DEGRADATION_CONSECUTIVE_SAMPLES) {
      return { action: "none" };
    }
    this.rerouteHistory = this.rerouteHistory.filter(
      (timestamp) => sample.at - timestamp < ONE_HOUR_MS,
    );
    if (
      this.rerouteHistory.length >= DESKTOP_DEGRADATION_MAX_REROUTES_PER_HOUR
    ) {
      return { action: "none" };
    }

    const snapshot: DesktopDegradationSnapshot = {
      ...(this.activeNodeId === undefined ? {} : { nodeId: this.activeNodeId }),
      transport: sample.transport,
      avgLossPct: average(this.degradedLosses),
      avgRttMs: average(this.degradedRtts),
    };
    this.resetStreak();
    return {
      action: "reroute",
      reason: this.lastDegradedReason,
      snapshot,
    };
  }

  private resetStreak(): void {
    this.degradedStreak = 0;
    this.degradedLosses = [];
    this.degradedRtts = [];
  }
}
