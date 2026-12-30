import { describe, expect, it } from "vitest";
import {
  createTransferProgressMeter,
  formatTransferProgress,
  formatTransferSize,
  transferPercent,
} from "@/session/transferProgress";

describe("transfer progress", () => {
  it("omits speed until half a second of real samples exists", () => {
    let now = 0;
    const measure = createTransferProgressMeter(3000, () => now);
    expect(measure(0, 1000)).toEqual({
      loaded: 0,
      total: 1000,
      bytesPerSecond: null,
    });
    now = 300;
    expect(measure(100, 1000).bytesPerSecond).toBeNull();
    now = 1000;
    expect(measure(500, 1000).bytesPerSecond).toBe(500);
  });

  it("measures the recent window and restarts when bytes go backwards", () => {
    let now = 0;
    const measure = createTransferProgressMeter(1000, () => now);
    measure(0, 10_000);
    now = 1000;
    measure(1000, 10_000);
    now = 2000;
    expect(measure(5000, 10_000).bytesPerSecond).toBe(4000);
    now = 2100;
    expect(measure(10, 10_000).bytesPerSecond).toBeNull();
  });

  it("starts a fresh speed sample after progress goes quiet beyond the window", () => {
    let now = 0;
    const measure = createTransferProgressMeter(3000, () => now);
    measure(0, 4096);
    now = 1000;
    expect(measure(1024, 4096).bytesPerSecond).toBe(1024);
    now = 61_000;
    expect(measure(1024, 4096)).toEqual({ loaded: 1024, total: 4096, bytesPerSecond: null });
    now = 61_500;
    expect(measure(1536, 4096).bytesPerSecond).toBe(1024);
  });

  it("shows the amount alone until the total is known", () => {
    expect(formatTransferSize({ loaded: 1024, total: 4096 })).toBe("1.0 KB / 4.0 KB");
    expect(formatTransferSize({ loaded: 1024, total: 0 })).toBe("1.0 KB");
    expect(formatTransferSize({ loaded: 0, total: 4096 })).toBe("");
  });

  it("formats percent and speed, clamping the percent", () => {
    expect(transferPercent({ loaded: 999, total: 1000 })).toBe(99);
    expect(transferPercent({ loaded: 2000, total: 1000 })).toBe(100);
    expect(transferPercent({ loaded: 5, total: 0 })).toBe(0);
    expect(formatTransferProgress({ loaded: 420, total: 1000, bytesPerSecond: 0 })).toBe("42%");
    expect(formatTransferProgress({ loaded: 420, total: 1000, bytesPerSecond: 0.2 })).toBe("42%");
    expect(
      formatTransferProgress({
        loaded: 420,
        total: 1000,
        bytesPerSecond: null,
      }),
    ).toBe("42%");
    expect(
      formatTransferProgress({
        loaded: 420,
        total: 1000,
        bytesPerSecond: 2048,
      }),
    ).toMatch(/^42% · .+\/s$/);
  });
});
