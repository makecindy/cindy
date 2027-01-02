import { describe, expect, it } from "vitest";
import { createFirstFrameWatch } from "../firstFrameEvidence";

const network = (fields: Record<string, unknown>) => ({ type: "network", attemptId: "a", ...fields });

describe("first frame evidence", () => {
  it("stays unknown until two samples can be compared", () => {
    const watch = createFirstFrameWatch();
    expect(watch.read("a")).toEqual({ path: "unknown", media: "unknown" });
    watch.observe(network({ transport: "direct" }));
    expect(watch.read("a")).toEqual({ path: "direct", media: "unknown" });
    watch.observe(network({ transport: "video", bytesPerSecond: null, decodedFps: null }));
    expect(watch.read("a")).toEqual({ path: "direct", media: "unknown" });
  });

  it.each([
    [[{ bytesPerSecond: 0, decodedFps: 0 }], "not-growing"],
    [[{ bytesPerSecond: 900, decodedFps: 0 }, { bytesPerSecond: 0, decodedFps: 0 }], "receiving"],
    [[{ bytesPerSecond: 900 }, { bytesPerSecond: 900, decodedFps: 3 }, { bytesPerSecond: 0 }], "decoding"],
  ])("keeps the furthest stage seen in %j", (samples, media) => {
    const watch = createFirstFrameWatch();
    for (const sample of samples) watch.observe(network({ transport: "relay", ...sample }));
    expect(watch.read("a")).toEqual({ path: "relay", media });
  });

  it("requires consecutive silent direct samples from the same attempt and no previous media", () => {
    const watch = createFirstFrameWatch();
    const silent = network({ transport: "direct", bytesPerSecond: 0 });
    watch.observe(silent);
    expect(watch.silentDirect("a")).toBe(false);
    watch.observe(network({ transport: "direct", bytesPerSecond: null }));
    watch.observe(silent);
    expect(watch.silentDirect("a")).toBe(false);
    watch.observe(silent);
    expect(watch.silentDirect("a")).toBe(true);
    expect(watch.silentDirect("b")).toBe(false);
    watch.observe(network({ transport: "direct", bytesPerSecond: 100 }));
    watch.observe(silent);
    watch.observe(silent);
    expect(watch.silentDirect("a")).toBe(false);
    watch.observe({ ...silent, attemptId: "b" });
    expect(watch.silentDirect("b")).toBe(false);
    watch.observe({ ...silent, attemptId: "b", transport: "relay" });
    expect(watch.silentDirect("b")).toBe(false);
  });

  it("does not carry evidence into another attempt", () => {
    const watch = createFirstFrameWatch();
    watch.observe(network({ transport: "direct", bytesPerSecond: 900 }));
    expect(watch.read("b")).toEqual({ path: "unknown", media: "unknown" });
    watch.observe({ type: "network", attemptId: "b", transport: "video" });
    expect(watch.read("b")).toEqual({ path: "unknown", media: "unknown" });
    expect(watch.read(undefined)).toEqual({ path: "unknown", media: "unknown" });
  });
});
