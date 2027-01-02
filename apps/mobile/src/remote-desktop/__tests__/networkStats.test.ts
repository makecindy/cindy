import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  DESKTOP_NETWORK_STATS_SCRIPT,
  formatReceiveRate,
} from "../networkStats";

const measure = vm.runInNewContext(`(${DESKTOP_NETWORK_STATS_SCRIPT})`);
const report = (
  bytes = 1000,
  time = 1000,
  candidateType = "host",
  path = "pair",
) =>
  new Map([
    [
      "video",
      {
        id: "video",
        type: "inbound-rtp",
        kind: "video",
        bytesReceived: bytes,
        timestamp: time,
      },
    ],
    ["transport", { type: "transport", selectedCandidatePairId: path }],
    [
      path,
      {
        id: path,
        type: "candidate-pair",
        localCandidateId: "local",
        remoteCandidateId: "remote",
        currentRoundTripTime: 0.042,
      },
    ],
    ["local", { candidateType }],
    ["remote", { candidateType: "srflx" }],
  ] as [string, Record<string, unknown>][]);

describe("remote desktop receive statistics", () => {
  it("measures media bytes over the report interval and converts RTT to ms", () => {
    const first = measure(report());
    expect(first.bytesPerSecond).toBeNull();
    expect(measure(report(5000, 3000), first.sample)).toMatchObject({
      transport: "direct",
      bytesPerSecond: 2000,
      latencyMs: 42,
    });
  });
  it("distinguishes relay from unknown paths without assuming direct", () => {
    expect(measure(report(1000, 1000, "relay")).transport).toBe("relay");
    expect(measure(report(1000, 1000, "unknown")).transport).toBe("video");
    const partial = report();
    partial.delete("remote");
    expect(measure(partial).transport).toBe("video");
    expect(measure(new Map())).toMatchObject({
      transport: "video",
      bytesPerSecond: null,
      latencyMs: null,
    });
  });
  it("discards baselines after path changes, counter resets or duplicate timestamps", () => {
    const previous = measure(report()).sample;
    for (const next of [
      report(5000, 2000, "host", "new-pair"),
      report(500, 2000),
      report(5000, 1000),
    ]) {
      expect(measure(next, previous).bytesPerSecond).toBeNull();
    }
    expect(measure(report(1000, 2000), previous).bytesPerSecond).toBe(0);
  });
  it("measures decoded frames and signed packet loss independently", () => {
    const video = (time: number, values: Record<string, unknown>, path = "pair") => {
      const stats = report(NaN, time, "host", path);
      Object.assign(stats.get("video")!, values);
      return stats;
    };
    const previous = measure(video(1000, { framesDecoded: 13, packetsReceived: 3000, packetsLost: -2 })).sample;
    for (const [time, values, fps, loss, path] of [
      [2500, { framesDecoded: 15, packetsReceived: 3099, packetsLost: -1 }, 4 / 3, 1],
      [2500, { framesDecoded: 13, packetsReceived: 3010, packetsLost: -2 }, 0, 0],
      [2500, { framesDecoded: 10, packetsReceived: 3099, packetsLost: -1 }, null, 1],
      [2500, { framesDecoded: 15, packetsReceived: 3099, packetsLost: -3 }, 4 / 3, null],
      [2500, { framesDecoded: 15, packetsReceived: 3000, packetsLost: -2 }, 4 / 3, null],
      [2500, { packetsReceived: 3099, packetsLost: -1 }, null, 1],
      [2500, { framesDecoded: 15 }, 4 / 3, null],
      [1000, { framesDecoded: 15, packetsReceived: 3099, packetsLost: -1 }, null, null],
      [6500, { framesDecoded: 15, packetsReceived: 3099, packetsLost: -1 }, null, null],
      [2500, { framesDecoded: 15, packetsReceived: 3099, packetsLost: -1 }, null, null, "new-path"],
      [2500, { ssrc: 23, framesDecoded: 15, packetsReceived: 3099, packetsLost: -1 }, null, null],
    ] as const) {
      expect(measure(video(time, values, path), previous)).toMatchObject({
        decodedFps: fps, packetLossPercent: loss,
      });
    }
    const noPath = video(2500, { framesDecoded: 15, packetsReceived: 3099, packetsLost: -1 });
    noPath.delete("transport");
    expect(measure(noPath, previous)).toMatchObject({ decodedFps: null, packetLossPercent: null });
  });
  it("accumulates small low-traffic loss intervals to suppress single-packet spikes without hiding sustained loss", () => {
    const video = (time: number, packetsReceived: number, packetsLost: number) => {
      const stats = report(1000, time, "host", "pair");
      Object.assign(stats.get("video")!, { framesDecoded: 10, packetsReceived, packetsLost });
      return stats;
    };
    const base = measure(video(1000, 3000, 0)).sample;
    const reordered = measure(video(2000, 3009, 1), base);
    expect(reordered).toMatchObject({ packetLossPercent: null, lossPending: true });
    const resolved = measure(video(3000, 3020, 0), reordered.sample);
    expect(resolved).toMatchObject({ packetLossPercent: 0, lossPending: false });

    const firstLoss = measure(video(4000, 3028, 2), resolved.sample);
    expect(firstLoss).toMatchObject({ packetLossPercent: null, lossPending: true });
    const sustained = measure(video(5000, 3036, 4), firstLoss.sample);
    expect(sustained).toMatchObject({ packetLossPercent: 20, lossPending: false });
  });
  it("falls back to the latest interval when a carried loss baseline expires", () => {
    const video = (time: number, packetsReceived: number, packetsLost: number) => {
      const stats = report(1000, time, "host", "pair");
      Object.assign(stats.get("video")!, { framesDecoded: 10, packetsReceived, packetsLost });
      return stats;
    };
    const base = measure(video(1000, 3000, 0)).sample;
    const first = measure(video(2000, 3005, 1), base);
    expect(first.packetLossPercent).toBeNull();
    const carried = measure(video(6000, 3008, 1), first.sample);
    expect(carried.packetLossPercent).toBeNull();

    const heavyLatest = measure(video(7000, 3108, 101), carried.sample);
    expect(heavyLatest.packetLossPercent).toBe(50);

    const lightLatest = measure(video(7000, 3012, 2), carried.sample);
    expect(lightLatest.packetLossPercent).toBeNull();
    const accumulated = measure(video(8000, 3027, 2), lightLatest.sample);
    expect(accumulated.packetLossPercent).toBe(5);
  });
  it("rejects unavailable statistics and formats compact byte units", () => {
    const invalid = report(NaN);
    invalid.get("pair")!.currentRoundTripTime = -1;
    expect(measure(invalid)).toMatchObject({ sample: null, latencyMs: null });
    expect([null, 0, 125000, 1500000].map(formatReceiveRate)).toEqual([
      "— KB/s",
      "0 KB/s",
      "125 KB/s",
      "1.5 MB/s",
    ]);
  });
  it("extracts privacy-safe route enums without leaking addresses or unknown values", () => {
    const relay = report(1000, 1000, "relay");
    relay.set("local", {
      candidateType: "relay",
      networkType: "ethernet",
      protocol: "udp",
      relayProtocol: "tls",
      address: "101.132.33.83",
      relatedAddress: "169.254.49.51",
    });
    relay.set("remote", {
      candidateType: "srflx",
      address: "161.29.200.234",
    });
    expect(measure(relay).route).toEqual({
      localType: "relay",
      remoteType: "srflx",
      localNetwork: "ethernet",
      protocol: "udp",
      relayProtocol: "tls",
    });
    const unexpected = report(1000, 1000, "unknown");
    unexpected.set("local", {
      candidateType: "custom",
      networkType: "169.254.49.51",
      protocol: "sctp",
      relayProtocol: "http",
    });
    expect(measure(unexpected).route).toEqual({
      localType: null,
      remoteType: "srflx",
      localNetwork: null,
      protocol: null,
      relayProtocol: null,
    });
    expect(measure(new Map()).route).toBeNull();
  });
});
