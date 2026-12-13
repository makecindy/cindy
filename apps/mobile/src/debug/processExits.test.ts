import { afterEach, describe, expect, it, vi } from "vitest";
import { setMobileDebugSink } from "./mobileDebugLog";
import {
  logPreviousProcessExits,
  normalizeProcessExits,
  processExitLevel,
} from "./processExits";

afterEach(() => setMobileDebugSink(undefined));

describe("previous process exits", () => {
  it("keeps native exit fields and bounds frames", () => {
    const frames = Array.from({ length: 40 }, (_, index) => `#${index} ${"x".repeat(400)}`);
    const [exit] = normalizeProcessExits([
      {
        at: 1797089394000,
        reason: "crash-native",
        status: 11,
        importance: 100,
        process: "com.example",
        pssKb: 812345,
        rssKb: 901234,
        description: "crash",
        frames,
      },
    ]);
    expect(exit).toMatchObject({
      at: 1797089394000,
      reason: "crash-native",
      status: 11,
      importance: 100,
      process: "com.example",
      pssKb: 812345,
      rssKb: 901234,
      description: "crash",
    });
    expect(exit.frames).toHaveLength(30);
    expect(exit.frames[0]).toHaveLength(300);
  });

  it("drops malformed records and fields", () => {
    expect(normalizeProcessExits(null)).toEqual([]);
    expect(
      normalizeProcessExits([
        null,
        { reason: "crash" },
        { at: Number.NaN, reason: "crash" },
        { at: 1, reason: "" },
        { at: 2, reason: "anr", status: "11", frames: [1, "main", null] },
      ]),
    ).toEqual([{ at: 2, reason: "anr", frames: ["main"] }]);
  });

  it("reports abnormal exits as errors and ordinary exits as info", () => {
    for (const reason of ["crash", "crash-native", "java-exception", "anr", "low-memory", "signaled"])
      expect(processExitLevel(reason)).toBe("error");
    for (const reason of ["user-requested", "exit-self", "package-updated", "unknown-99"])
      expect(processExitLevel(reason)).toBe("info");
  });

  it("logs each exit through the debug sink", async () => {
    const sink = vi.fn();
    setMobileDebugSink(sink);
    const count = await logPreviousProcessExits(async () => [
      { at: 1, reason: "crash-native", frames: ["signal 11 (SIGSEGV)"] },
      { at: 2, reason: "user-requested" },
    ]);
    expect(count).toBe(2);
    expect(sink.mock.calls).toEqual([
      ["error", "lifecycle", ["previous process exit", { at: 1, reason: "crash-native", frames: ["signal 11 (SIGSEGV)"] }]],
      ["info", "lifecycle", ["previous process exit", { at: 2, reason: "user-requested", frames: [] }]],
    ]);
  });

  it("treats a failing native reader as no exits", async () => {
    const sink = vi.fn();
    setMobileDebugSink(sink);
    expect(await logPreviousProcessExits(() => Promise.reject(new Error("missing")))).toBe(0);
    expect(sink).not.toHaveBeenCalled();
  });
});
