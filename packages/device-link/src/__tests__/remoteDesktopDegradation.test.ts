import { describe, expect, it } from "vitest";
import {
  DesktopDegradationMonitor,
  shouldSwitchRelayNode,
} from "../remoteDesktopDegradation.js";

describe("DesktopDegradationMonitor", () => {
  it("triggers reroute only after 5 consecutive active degraded samples past stable playback window", () => {
    const monitor = new DesktopDegradationMonitor();
    const gates = { routePreference: "auto" as const, visible: true, online: true };
    monitor.onStreamingStarted(0, "hk-1");

    for (let i = 1; i <= 4; i++) {
      expect(
        monitor.onSample(
          {
            at: i * 2_000,
            transport: "relay",
            latencyMs: 50,
            packetLossPercent: 0,
            bytesPerSecond: 120_000,
          },
          gates,
        ),
      ).toEqual({ action: "none" });
    }

    for (let i = 0; i < 4; i++) {
      expect(
        monitor.onSample(
          {
            at: 16_000 + i * 2_000,
            transport: "relay",
            latencyMs: 260,
            packetLossPercent: 4,
            bytesPerSecond: 100_000,
          },
          gates,
        ),
      ).toEqual({ action: "none" });
    }

    const decision = monitor.onSample(
      {
        at: 24_000,
        transport: "relay",
        latencyMs: 260,
        packetLossPercent: 4,
        bytesPerSecond: 100_000,
      },
      gates,
    );
    expect(decision).toEqual({
      action: "reroute",
      reason: "loss",
      snapshot: {
        nodeId: "hk-1",
        transport: "relay",
        avgLossPct: 4,
        avgRttMs: 260,
      },
    });
  });

  it("ignores idle low-bitrate frames, hidden windows, and direct route preference", () => {
    const monitor = new DesktopDegradationMonitor();
    monitor.onStreamingStarted(0, "hk-1");
    for (let i = 0; i < 10; i++) {
      expect(
        monitor.onSample(
          {
            at: 20_000 + i * 2_000,
            transport: "relay",
            latencyMs: 400,
            packetLossPercent: 10,
            bytesPerSecond: 5_000,
          },
          { routePreference: "auto", visible: true, online: true },
        ),
      ).toEqual({ action: "none" });
      expect(
        monitor.onSample(
          {
            at: 40_000 + i * 2_000,
            transport: "relay",
            latencyMs: 400,
            packetLossPercent: 10,
            bytesPerSecond: 100_000,
          },
          { routePreference: "direct", visible: true, online: true },
        ),
      ).toEqual({ action: "none" });
    }
  });

  it("enforces 60s cooldown and 4 reroutes per hour cap", () => {
    const monitor = new DesktopDegradationMonitor();
    const gates = { routePreference: "auto" as const, visible: true, online: true };
    monitor.onStreamingStarted(0, "hk-1");
    const feedBurst = (startAt: number) => {
      let last: ReturnType<DesktopDegradationMonitor["onSample"]> = { action: "none" };
      for (let i = 0; i < 5; i++) {
        last = monitor.onSample(
          {
            at: startAt + i * 2_000,
            transport: "relay",
            latencyMs: 400,
            packetLossPercent: 0,
            bytesPerSecond: 90_000,
          },
          gates,
        );
      }
      return last;
    };

    expect(feedBurst(20_000).action).toBe("reroute");
    monitor.recordReroute(28_000);
    expect(feedBurst(40_000).action).toBe("none");

    for (let k = 1; k <= 3; k++) {
      const t = 28_000 + k * 70_000;
      expect(feedBurst(t).action).toBe("reroute");
      monitor.recordReroute(t + 8_000);
    }
    expect(feedBurst(400_000).action).toBe("none");
  });

  it("rolls back after 10s verification if the switched node performs materially worse", () => {
    const monitor = new DesktopDegradationMonitor();
    const gates = { routePreference: "auto" as const, visible: true, online: true };
    monitor.onStreamingStarted(100_000, "jp-1", {
      candidateNodeId: "jp-1",
      previous: { nodeId: "hk-1", transport: "relay", avgLossPct: 3, avgRttMs: 120 },
    });
    for (let i = 1; i <= 4; i++) {
      expect(
        monitor.onSample(
          {
            at: 100_000 + i * 2_000,
            transport: "relay",
            latencyMs: 190,
            packetLossPercent: 6,
            bytesPerSecond: 100_000,
          },
          gates,
        ),
      ).toEqual({ action: "none" });
    }
    expect(
      monitor.onSample(
        {
          at: 110_000,
          transport: "relay",
          latencyMs: 190,
          packetLossPercent: 6,
          bytesPerSecond: 100_000,
        },
        gates,
      ),
    ).toEqual({
      action: "rollback",
      failedNodeId: "jp-1",
      reason: "loss",
    });
  });

  it("evaluates relay switch threshold accurately", () => {
    expect(
      shouldSwitchRelayNode({
        currentScore: 100,
        candidateScore: 80,
        currentLossPct: 2,
        candidateZeroLoss: true,
      }),
    ).toBe(false);
    expect(
      shouldSwitchRelayNode({
        currentScore: 100,
        candidateScore: 75,
        currentLossPct: 2,
        candidateZeroLoss: false,
      }),
    ).toBe(true);
    expect(
      shouldSwitchRelayNode({
        currentScore: 100,
        candidateScore: 95,
        currentLossPct: 5,
        candidateZeroLoss: true,
      }),
    ).toBe(true);
  });
});
