import { describe, expect, it } from "vitest";
import {
  AI_VIRTUAL_DISPLAY_CHANNEL,
  AI_VIRTUAL_DISPLAY_TIMEOUT_MS,
  INVOKE_TIMEOUT_OVERRIDES_MS,
  PUSH_FORWARD_ALLOWLIST,
  REMOTE_INVOKE_ALLOWLIST,
  degradeLegacyHostAiVirtualDisplayError,
  isLegacyHostChannelNotAllowed,
  parseAiVirtualDisplayRequest,
  parseAiVirtualDisplayStatus,
} from "../index.js";

describe("aiVirtualDisplay protocol", () => {
  it("registers the channel in REMOTE_INVOKE_ALLOWLIST with timeout, and never in PUSH_FORWARD_ALLOWLIST", () => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(AI_VIRTUAL_DISPLAY_CHANNEL)).toBe(true);
    expect(PUSH_FORWARD_ALLOWLIST.has(AI_VIRTUAL_DISPLAY_CHANNEL)).toBe(false);
    expect(INVOKE_TIMEOUT_OVERRIDES_MS[AI_VIRTUAL_DISPLAY_CHANNEL]).toBe(AI_VIRTUAL_DISPLAY_TIMEOUT_MS);
  });

  it("parses valid requests and rejects out-of-bounds or malformed inputs", () => {
    expect(parseAiVirtualDisplayRequest({ op: "status" })).toEqual({ op: "status" });
    expect(parseAiVirtualDisplayRequest({ op: "destroy" })).toEqual({ op: "destroy" });
    expect(
      parseAiVirtualDisplayRequest({ op: "create", width: 1920, height: 1080, label: "  AI Canvas " }),
    ).toEqual({ op: "create", width: 1920, height: 1080, label: "AI Canvas" });
    expect(parseAiVirtualDisplayRequest({ op: "route-window", target: "browser" })).toEqual({
      op: "route-window",
      target: "browser",
    });
    expect(
      parseAiVirtualDisplayRequest({ op: "route-window", target: "window", pid: 4242, title: "Chrome" }),
    ).toEqual({ op: "route-window", target: "window", pid: 4242, title: "Chrome" });

    for (const invalid of [
      null,
      {},
      { op: "unknown" },
      { op: "focus-remote-view" },
      { op: "create", width: 320, height: 1080 },
      { op: "create", width: 1920, height: 5000 },
      { op: "create", width: 1920.5 },
      { op: "create", label: "bad\nlabel" },
      { op: "route-window", target: "window" },
      { op: "route-window", target: "window", pid: -1 },
      { op: "route-window", target: "desktop" },
    ]) {
      expect(() => parseAiVirtualDisplayRequest(invalid)).toThrow("VIRTUAL_DISPLAY_INVALID_PARAMS");
    }
  });

  it("parses valid status payloads and rejects malformed geometry or backend kinds", () => {
    const valid = {
      supported: true,
      platform: "linux",
      backend: "linux-xvfb",
      active: true,
      display: {
        displayId: "xvfb::99",
        label: "Cindy AI Canvas",
        backend: "linux-xvfb",
        geometry: { x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1 },
        createdAt: 1700000000000,
        x11Display: ":99",
      },
      capabilities: {
        create: true,
        routeWindow: false,
        routeBrowser: true,
        remoteDesktopView: false,
        nonFocusStealing: true,
      },
    };
    expect(parseAiVirtualDisplayStatus(valid)).toEqual(valid);
    expect(
      parseAiVirtualDisplayStatus({
        ...valid,
        display: { ...valid.display, x11Display: "bad;display" },
      })?.display?.x11Display,
    ).toBeUndefined();
    expect(parseAiVirtualDisplayStatus({ ...valid, backend: "unknown-backend" })).toBeNull();
  });

  it("degrades legacy host CHANNEL_NOT_ALLOWED to UNSUPPORTED_BY_HOST", () => {
    const legacyErr = Object.assign(new Error("channel 'device-link:ai-virtual-display:v1' not allowed"), {
      code: "CHANNEL_NOT_ALLOWED",
    });
    expect(isLegacyHostChannelNotAllowed(legacyErr)).toBe(true);
    expect(degradeLegacyHostAiVirtualDisplayError(legacyErr)).toMatchObject({
      ok: false,
      errorCode: "UNSUPPORTED_BY_HOST",
    });

    const msgOnlyErr = new Error("[CHANNEL_NOT_ALLOWED] unsupported channel");
    expect(degradeLegacyHostAiVirtualDisplayError(msgOnlyErr)).toMatchObject({
      ok: false,
      errorCode: "UNSUPPORTED_BY_HOST",
    });

    const depErr = new Error("[VIRTUAL_DISPLAY_DEPENDENCY_MISSING] Xvfb is not installed");
    expect(degradeLegacyHostAiVirtualDisplayError(depErr)).toEqual({
      ok: false,
      errorCode: "VIRTUAL_DISPLAY_DEPENDENCY_MISSING",
      message: "Xvfb is not installed",
    });

    expect(
      isLegacyHostChannelNotAllowed({
        code: "IPC_ERROR",
        message: "[CHANNEL_NOT_ALLOWED] unsupported channel",
      }),
    ).toBe(true);
    expect(
      degradeLegacyHostAiVirtualDisplayError({
        code: "IPC_ERROR",
        message: "[CHANNEL_NOT_ALLOWED] unsupported channel",
      }),
    ).toMatchObject({
      ok: false,
      errorCode: "UNSUPPORTED_BY_HOST",
    });

    expect(
      degradeLegacyHostAiVirtualDisplayError({
        code: "IPC_ERROR",
        message: "[VIRTUAL_DISPLAY_DEPENDENCY_MISSING] Xvfb is not installed",
      }),
    ).toEqual({
      ok: false,
      errorCode: "VIRTUAL_DISPLAY_DEPENDENCY_MISSING",
      message: "Xvfb is not installed",
    });

    expect(
      degradeLegacyHostAiVirtualDisplayError({
        code: "REMOTE_DISABLED",
        message: "remote control disabled",
      }),
    ).toEqual({
      ok: false,
      errorCode: "VIRTUAL_DISPLAY_PERMISSION_REQUIRED",
      message: "remote control disabled",
    });

    expect(
      degradeLegacyHostAiVirtualDisplayError({
        code: "ACCESS_REVOKED",
        message: "access revoked by target device",
      }),
    ).toEqual({
      ok: false,
      errorCode: "VIRTUAL_DISPLAY_PERMISSION_REQUIRED",
      message: "access revoked by target device",
    });

    expect(
      degradeLegacyHostAiVirtualDisplayError({
        code: "IPC_ERROR",
        message: "Virtual display request timed out",
      }),
    ).toEqual({
      ok: false,
      errorCode: "VIRTUAL_DISPLAY_UNAVAILABLE",
      message: "Virtual display request timed out",
    });
  });
});
