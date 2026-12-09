import { describe, expect, it } from "vitest";
import type { DesktopIceNodeCatalog } from "../remoteDesktopIceConfig.js";
import {
  computeDesktopIceLegCost,
  DesktopIceFailureBackoff,
  rankDesktopIceNodes,
} from "../remoteDesktopNodeSelector.js";

const catalog: DesktopIceNodeCatalog = {
  version: 1,
  ttlSec: 300,
  nodes: [
    {
      id: "cn-sh-1",
      probe: {
        stun: "sh1.turn.cindy.app:3478",
        https: "https://sh1.turn.cindy.app/probe",
      },
      transports: ["udp", "tcp", "tls"],
      status: "healthy",
      loadPenaltyMs: 0,
    },
    {
      id: "hk-1",
      probe: {
        stun: "hk1.turn.cindy.app:3478",
        https: "https://hk1.turn.cindy.app/probe",
      },
      transports: ["udp", "tcp", "tls"],
      status: "healthy",
      loadPenaltyMs: 0,
    },
    {
      id: "jp-1",
      probe: {
        stun: "jp1.turn.cindy.app:3478",
        https: "https://jp1.turn.cindy.app/probe",
      },
      transports: ["udp", "tcp", "tls"],
      status: "degraded",
      loadPenaltyMs: 20,
    },
    {
      id: "sg-1",
      probe: {
        stun: "sg1.turn.cindy.app:3478",
        https: "https://sg1.turn.cindy.app/probe",
      },
      transports: ["udp", "tcp", "tls"],
      status: "healthy",
      loadPenaltyMs: 0,
    },
  ],
};

describe("computeDesktopIceLegCost", () => {
  it("weights UDP loss and jitter and penalizes TLS fallback only when UDP probing is supported", () => {
    expect(
      computeDesktopIceLegCost(
        { id: "hk-1", udpMs: 30, udpLoss: 5, udpJitterMs: 4, bigUdpOk: true },
        false,
      ),
    ).toBe(30 + 40 + 8);
    expect(
      computeDesktopIceLegCost(
        { id: "hk-1", udpMs: 30, udpLoss: 0, bigUdpOk: false, tlsMs: 42 },
        false,
      ),
    ).toBe(87);
    expect(
      computeDesktopIceLegCost({ id: "hk-1", tlsMs: 42 }, true),
    ).toBe(42);
    expect(
      computeDesktopIceLegCost({ id: "hk-1", udpMs: 20, udpLoss: 100 }, false),
    ).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("rankDesktopIceNodes", () => {
  it("ranks nodes by bilateral cost plus degraded and load penalties and caps to Top 3", () => {
    const result = rankDesktopIceNodes({
      catalog,
      viewerHttpsOnly: false,
      viewerProbes: [
        { id: "cn-sh-1", udpMs: 85, udpLoss: 0, udpJitterMs: 2, bigUdpOk: true },
        { id: "hk-1", udpMs: 28, udpLoss: 0, udpJitterMs: 1, bigUdpOk: true },
        { id: "jp-1", udpMs: 25, udpLoss: 0, udpJitterMs: 1, bigUdpOk: true },
        { id: "sg-1", udpMs: 50, udpLoss: 0, udpJitterMs: 2, bigUdpOk: true },
      ],
      hostProbes: {
        ageMs: 5_000,
        nodes: [
          { id: "cn-sh-1", udpMs: 20, udpLoss: 0, udpJitterMs: 1, bigUdpOk: true },
          { id: "hk-1", udpMs: 32, udpLoss: 0, udpJitterMs: 2, bigUdpOk: true },
          { id: "jp-1", udpMs: 30, udpLoss: 0, udpJitterMs: 1, bigUdpOk: true },
          { id: "sg-1", udpMs: 40, udpLoss: 0, udpJitterMs: 1, bigUdpOk: true },
        ],
      },
    });
    expect(result.usedHostProbes).toBe(true);
    expect(result.candidateIds).toEqual(["hk-1", "sg-1", "cn-sh-1"]);
    expect(result.initialAutoRoute).toBe("relay");
  });

  it("picks initialAutoRoute=all for low combined RTT or LAN direct, unless direct was degraded", () => {
    const backoff = new DesktopIceFailureBackoff();
    const now = 1_000_000;
    const lowRtt = rankDesktopIceNodes({
      catalog,
      viewerHttpsOnly: false,
      viewerProbes: [{ id: "cn-sh-1", udpMs: 12, udpLoss: 0, bigUdpOk: true }],
      hostProbes: {
        ageMs: 1_000,
        nodes: [{ id: "cn-sh-1", udpMs: 15, udpLoss: 0, bigUdpOk: true }],
      },
      backoff,
      now,
    });
    expect(lowRtt.initialAutoRoute).toBe("all");

    const httpsLowRtt = rankDesktopIceNodes({
      catalog,
      viewerHttpsOnly: true,
      viewerProbes: [{ id: "cn-sh-1", tlsMs: 35 }],
      hostProbes: {
        ageMs: 1_000,
        nodes: [{ id: "cn-sh-1", udpMs: 20, udpLoss: 0, bigUdpOk: true }],
      },
      backoff,
      now,
    });
    expect(httpsLowRtt.initialAutoRoute).toBe("all");

    backoff.recordDirectDegraded(now);
    const afterDegraded = rankDesktopIceNodes({
      catalog,
      viewerHttpsOnly: false,
      viewerProbes: [{ id: "cn-sh-1", udpMs: 12, udpLoss: 0, bigUdpOk: true }],
      hostProbes: {
        ageMs: 1_000,
        nodes: [{ id: "cn-sh-1", udpMs: 15, udpLoss: 0, bigUdpOk: true }],
      },
      backoff,
      knownLanDirect: true,
      now: now + 10_000,
    });
    expect(afterDegraded.initialAutoRoute).toBe("relay");
  });

  it("applies escalating backoff penalties and clears them to prevent deadlock when all reachable nodes fail", () => {
    const backoff = new DesktopIceFailureBackoff();
    const t0 = 10_000;
    backoff.recordFailure("hk-1", t0);
    expect(backoff.penaltyMs("hk-1", t0 + 1000)).toBe(1000);
    backoff.recordFailure("hk-1", t0 + 1000);
    expect(backoff.penaltyMs("hk-1", t0 + 2000)).toBe(2000);
    backoff.recordFailure("hk-1", t0 + 2000);
    expect(backoff.penaltyMs("hk-1", t0 + 3000)).toBe(4000);

    const singleFail = rankDesktopIceNodes({
      catalog,
      viewerHttpsOnly: false,
      viewerProbes: [
        { id: "hk-1", udpMs: 20, udpLoss: 0, bigUdpOk: true },
        { id: "sg-1", udpMs: 60, udpLoss: 0, bigUdpOk: true },
      ],
      backoff,
      now: t0 + 5_000,
    });
    expect(singleFail.clearedBackoff).toBe(false);
    expect(singleFail.candidateIds).toEqual(["sg-1", "hk-1"]);

    backoff.recordFailure("sg-1", t0 + 5_000);
    const allFailed = rankDesktopIceNodes({
      catalog,
      viewerHttpsOnly: false,
      viewerProbes: [
        { id: "hk-1", udpMs: 20, udpLoss: 0, bigUdpOk: true },
        { id: "sg-1", udpMs: 60, udpLoss: 0, bigUdpOk: true },
      ],
      backoff,
      now: t0 + 6_000,
    });
    expect(allFailed.clearedBackoff).toBe(true);
    expect(allFailed.candidateIds).toEqual(["hk-1", "sg-1"]);
    expect(backoff.isPenalized("hk-1", t0 + 6_000)).toBe(false);
  });

  it("ignores stale host probes over 300s and falls back to viewer-only ranking", () => {
    const result = rankDesktopIceNodes({
      catalog,
      viewerHttpsOnly: false,
      viewerProbes: [
        { id: "sg-1", udpMs: 40, udpLoss: 0, bigUdpOk: true },
        { id: "hk-1", udpMs: 20, udpLoss: 0, bigUdpOk: true },
      ],
      hostProbes: {
        ageMs: 301_000,
        nodes: [{ id: "sg-1", udpMs: 5, udpLoss: 0, bigUdpOk: true }],
      },
    });
    expect(result.usedHostProbes).toBe(false);
    expect(result.candidateIds).toEqual(["hk-1", "sg-1"]);
  });
});
