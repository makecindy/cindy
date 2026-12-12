import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PUSH_FORWARD_ALLOWLIST,
  REMOTE_INVOKE_ALLOWLIST,
} from "../allowlist.js";
import { isBackgroundInvoke } from "../invokePolicy.js";
import {
  REMOTE_DESKTOP_THUMBNAIL_CHANNEL,
  REMOTE_DESKTOP_THUMBNAIL_MAX_BYTES,
  REMOTE_DESKTOP_THUMBNAIL_MAX_CONCURRENCY,
  REMOTE_DESKTOP_THUMBNAIL_MAX_HEIGHT,
  REMOTE_DESKTOP_THUMBNAIL_MAX_WIDTH,
  parseRemoteDesktopThumbnailRequest,
  parseRemoteDesktopThumbnailResponse,
} from "../remoteDesktopThumbnail.js";
import { RemoteDesktopThumbnailWallController } from "../remoteDesktopThumbnailWall.js";

const SMALL_JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");

describe("remote desktop thumbnail protocol", () => {
  it("registers thumbnail channel in invoke allowlist as background-priority and never in push allowlist", () => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(REMOTE_DESKTOP_THUMBNAIL_CHANNEL)).toBe(true);
    expect(PUSH_FORWARD_ALLOWLIST.has(REMOTE_DESKTOP_THUMBNAIL_CHANNEL)).toBe(false);
    expect(isBackgroundInvoke(REMOTE_DESKTOP_THUMBNAIL_CHANNEL)).toBe(true);
  });

  it("clamps requested width into [160, 640] and rejects malformed requests", () => {
    expect(parseRemoteDesktopThumbnailRequest(undefined)).toEqual({
      version: 1,
      maxWidth: REMOTE_DESKTOP_THUMBNAIL_MAX_WIDTH,
      format: "jpeg",
    });
    expect(parseRemoteDesktopThumbnailRequest({ version: 1, maxWidth: 4096, format: "webp" })).toEqual({
      version: 1,
      maxWidth: 640,
      format: "webp",
    });
    expect(parseRemoteDesktopThumbnailRequest({ version: 1, maxWidth: 40 })).toEqual({
      version: 1,
      maxWidth: 160,
      format: "jpeg",
    });
    expect(() => parseRemoteDesktopThumbnailRequest({ version: 2 })).toThrow("INVALID_REQUEST");
    expect(() => parseRemoteDesktopThumbnailRequest({ format: "png" })).toThrow("INVALID_REQUEST");
    expect(() => parseRemoteDesktopThumbnailRequest({ maxWidth: -1 })).toThrow("INVALID_REQUEST");
    expect(() =>
      parseRemoteDesktopThumbnailRequest({ version: 1, screen: { plugin: "sim", id: "phone-a" } }),
    ).toThrow("INVALID_REQUEST");
  });

  it("enforces resolution and 80 KiB ceilings on ok responses and rejects pixels on blocked statuses", () => {
    const valid = parseRemoteDesktopThumbnailResponse({
      version: 1,
      status: "ok",
      format: "jpeg",
      dataBase64: SMALL_JPEG_B64,
      width: 640,
      height: 360,
      capturedAt: "2026-12-03T00:00:00.000Z",
      attention: { pendingHandoffCount: 1, activeHandoffPassword: true },
    });
    expect(valid).toMatchObject({
      status: "ok",
      width: 640,
      height: 360,
      attention: { pendingHandoffCount: 1, activeHandoffPassword: true },
    });

    expect(
      parseRemoteDesktopThumbnailResponse({
        version: 1,
        status: "ok",
        format: "jpeg",
        dataBase64: SMALL_JPEG_B64,
        width: REMOTE_DESKTOP_THUMBNAIL_MAX_WIDTH + 1,
        height: 360,
        capturedAt: "2026-12-03T00:00:00.000Z",
      }),
    ).toBeNull();
    expect(
      parseRemoteDesktopThumbnailResponse({
        version: 1,
        status: "ok",
        format: "jpeg",
        dataBase64: SMALL_JPEG_B64,
        width: 640,
        height: REMOTE_DESKTOP_THUMBNAIL_MAX_HEIGHT + 1,
        capturedAt: "2026-12-03T00:00:00.000Z",
      }),
    ).toBeNull();

    const oversized = Buffer.alloc(REMOTE_DESKTOP_THUMBNAIL_MAX_BYTES + 1, 0xab).toString("base64");
    expect(
      parseRemoteDesktopThumbnailResponse({
        version: 1,
        status: "ok",
        format: "jpeg",
        dataBase64: oversized,
        width: 640,
        height: 360,
        capturedAt: "2026-12-03T00:00:00.000Z",
      }),
    ).toBeNull();

    for (const status of ["locked", "disabled", "privacy-covered", "permission-required"] as const) {
      expect(
        parseRemoteDesktopThumbnailResponse({
          version: 1,
          status,
          capturedAt: "2026-12-03T00:00:00.000Z",
          dataBase64: SMALL_JPEG_B64,
        }),
      ).toBeNull();
      expect(
        parseRemoteDesktopThumbnailResponse({
          version: 1,
          status,
          capturedAt: "2026-12-03T00:00:00.000Z",
        }),
      ).toEqual({
        version: 1,
        status,
        capturedAt: "2026-12-03T00:00:00.000Z",
      });
    }
  });
});

describe("RemoteDesktopThumbnailWallController", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("caps concurrency at 4, polls at configured foreground cadence, and stops + wipes memory on background or account switch", async () => {
    vi.useFakeTimers();
    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: Array<() => void> = [];
    const invoke = vi.fn(async (deviceId: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
      inFlight -= 1;
      return {
        version: 1,
        status: "ok",
        format: "jpeg",
        dataBase64: SMALL_JPEG_B64,
        width: 320,
        height: 180,
        capturedAt: `2026-12-03T00:00:00.000Z`,
        displayId: deviceId,
      };
    });

    const controller = new RemoteDesktopThumbnailWallController({
      invoke,
      intervalMs: 8_000,
    });
    const devices = ["d1", "d2", "d3", "d4", "d5", "d6"];
    controller.setContext({ visible: true, accountKey: "acct-a", deviceIds: devices });

    expect(maxInFlight).toBe(REMOTE_DESKTOP_THUMBNAIL_MAX_CONCURRENCY);
    expect(invoke).toHaveBeenCalledTimes(4);

    while (resolvers.length > 0) {
      resolvers.shift()!();
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(invoke).toHaveBeenCalledTimes(6);
    expect(maxInFlight).toBe(4);
    expect(controller.getSnapshot().d1?.image?.dataBase64).toBe(SMALL_JPEG_B64);

    controller.setContext({ visible: false, accountKey: "acct-a", deviceIds: devices });
    expect(controller.getSnapshot()).toEqual({});
    await vi.advanceTimersByTimeAsync(30_000);
    expect(invoke).toHaveBeenCalledTimes(6);

    controller.setContext({ visible: true, accountKey: "acct-b", deviceIds: ["d1"] });
    expect(invoke).toHaveBeenCalledTimes(7);
    resolvers.shift()!();
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getSnapshot().d1?.status).toBe("ok");

    controller.setContext({ visible: true, accountKey: "acct-c", deviceIds: ["d1"] });
    expect(controller.getSnapshot().d1?.image).toBeNull();
    expect(controller.getSnapshot().d1?.status).toBe("loading");

    controller.dispose();
    expect(controller.getSnapshot()).toEqual({});
    while (resolvers.length > 0) resolvers.shift()!();
    for (let i = 0; i < 4; i++) await Promise.resolve();
  });

  it("downgrades an old host returning CHANNEL_NOT_ALLOWED without affecting other cards or spamming retries", async () => {
    vi.useFakeTimers();
    const invoke = vi.fn(async (deviceId: string) => {
      if (deviceId === "legacy-mac") {
        return {
          ok: false,
          error: { code: "CHANNEL_NOT_ALLOWED", message: "channel not allowed" },
        };
      }
      return {
        ok: true,
        result: {
          version: 1,
          status: "ok",
          format: "jpeg",
          dataBase64: SMALL_JPEG_B64,
          width: 640,
          height: 360,
          capturedAt: "2026-12-03T00:00:00.000Z",
        },
      };
    });

    const controller = new RemoteDesktopThumbnailWallController({
      invoke,
      intervalMs: 6_000,
    });
    controller.setContext({
      visible: true,
      accountKey: "acct-a",
      deviceIds: ["legacy-mac", "modern-mac"],
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(controller.getSnapshot()["legacy-mac"]?.status).toBe("upgrade-required");
    expect(controller.getSnapshot()["legacy-mac"]?.image).toBeNull();
    expect(controller.getSnapshot()["modern-mac"]?.status).toBe("ok");
    expect(controller.getSnapshot()["modern-mac"]?.image?.dataBase64).toBe(SMALL_JPEG_B64);

    await vi.advanceTimersByTimeAsync(6_000);
    const legacyCalls = invoke.mock.calls.filter(([id]) => id === "legacy-mac");
    const modernCalls = invoke.mock.calls.filter(([id]) => id === "modern-mac");
    expect(legacyCalls).toHaveLength(1);
    expect(modernCalls).toHaveLength(2);

    controller.dispose();
  });

  it("coalesces manual refreshNow while a wave is in flight so live concurrency never exceeds 4", async () => {
    let active = 0;
    let peak = 0;
    const resolvers: Array<() => void> = [];
    const invoke = vi.fn(() => {
      active += 1;
      peak = Math.max(peak, active);
      return new Promise((resolve) => {
        resolvers.push(() => {
          active -= 1;
          resolve({
            version: 1,
            status: "ok",
            format: "jpeg",
            dataBase64: SMALL_JPEG_B64,
            width: 320,
            height: 180,
            capturedAt: "2026-12-03T00:00:00.000Z",
          });
        });
      });
    });

    const controller = new RemoteDesktopThumbnailWallController({
      invoke,
      maxConcurrency: 4,
    });
    controller.setContext({
      visible: true,
      accountKey: "acct-a",
      deviceIds: ["d1", "d2", "d3", "d4", "d5"],
    });
    expect(active).toBe(4);
    expect(peak).toBe(4);

    const r1 = controller.refreshNow();
    const r2 = controller.refreshNow();
    expect(active).toBe(4);
    expect(peak).toBe(4);
    expect(invoke).toHaveBeenCalledTimes(4);

    const flush = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    };
    while (resolvers.length > 0) {
      resolvers.shift()!();
      await flush();
    }
    await Promise.all([r1, r2]);
    expect(peak).toBe(4);
    expect(invoke).toHaveBeenCalledTimes(10);

    controller.dispose();
  });

  it("rejects plugin screen targets fail-closed and rejects sensitive-handoff responses carrying pixels", () => {
    expect(() =>
      parseRemoteDesktopThumbnailRequest({
        version: 1,
        maxWidth: 640,
        screen: { plugin: "sim", id: "iphone-1", pluginIdentity: "sim-id" },
      }),
    ).toThrow("INVALID_REQUEST");
    expect(() =>
      parseRemoteDesktopThumbnailRequest({ version: 1, screen: { plugin: "", id: "x" } }),
    ).toThrow("INVALID_REQUEST");

    expect(
      parseRemoteDesktopThumbnailResponse({
        version: 1,
        status: "sensitive-handoff",
        capturedAt: "2026-12-03T00:00:00.000Z",
      }),
    ).toEqual({
      version: 1,
      status: "sensitive-handoff",
      capturedAt: "2026-12-03T00:00:00.000Z",
    });
    expect(
      parseRemoteDesktopThumbnailResponse({
        version: 1,
        status: "sensitive-handoff",
        dataBase64: SMALL_JPEG_B64,
        capturedAt: "2026-12-03T00:00:00.000Z",
      }),
    ).toBeNull();
  });

  it("enforces global <=4 live concurrency even across immediate hide and re-show with 4 requests in flight", async () => {
    let active = 0;
    let peak = 0;
    const resolvers: Array<() => void> = [];
    const invoke = vi.fn(() => {
      active += 1;
      peak = Math.max(peak, active);
      return new Promise((resolve) => {
        resolvers.push(() => {
          active -= 1;
          resolve({
            version: 1,
            status: "ok",
            format: "jpeg",
            dataBase64: SMALL_JPEG_B64,
            width: 320,
            height: 180,
            capturedAt: "2026-12-03T00:00:00.000Z",
          });
        });
      });
    });

    const controller = new RemoteDesktopThumbnailWallController({
      invoke,
      maxConcurrency: 4,
    });
    const devices = ["d1", "d2", "d3", "d4"];
    controller.setContext({ visible: true, accountKey: "acct-a", deviceIds: devices });
    expect(active).toBe(4);
    expect(peak).toBe(4);

    controller.setContext({ visible: false, accountKey: "acct-a", deviceIds: devices });
    expect(controller.getSnapshot()).toEqual({});
    controller.setContext({ visible: true, accountKey: "acct-a", deviceIds: devices });
    for (let i = 0; i < 4; i++) await Promise.resolve();
    expect(active).toBe(4);
    expect(peak).toBe(4);
    expect(invoke).toHaveBeenCalledTimes(4);

    while (resolvers.length > 0) {
      resolvers.shift()!();
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(active).toBeLessThanOrEqual(4);
    }
    expect(peak).toBe(4);
    expect(invoke).toHaveBeenCalledTimes(8);
    expect(controller.getSnapshot().d1?.status).toBe("ok");

    controller.dispose();
  });
});
