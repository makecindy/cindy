import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeviceLinkError } from "../protocol";
import { RemoteDesktopViewerMedia } from "../remoteDesktopViewerMedia";
import type { DesktopViewerRequest } from "../remoteDesktopViewerSession";
import {
  RemoteDesktopAutoVideoRoute,
  directOfferResendable,
  directRouteFailed,
  remoteDesktopAttemptEndReason,
  remoteDesktopOfferErrorCode,
  resolveAutoVideoRoute,
} from "../remoteDesktopVideoRoute";
import type { RemoteDesktopConnectionRoute } from "../remoteDesktopIceConfig";

const able = { iceTransportPolicy: true };

describe("resolveAutoVideoRoute", () => {
  it("goes direct first when the device link is already direct", () => {
    expect(
      resolveAutoVideoRoute({ preference: "auto", linkDirect: true, directFailed: false, caps: able }),
    ).toBe("direct");
  });

  it("leaves the choice to the service when the device link is relayed", () => {
    expect(
      resolveAutoVideoRoute({ preference: "auto", linkDirect: false, directFailed: false, caps: able }),
    ).toBe("auto");
  });

  it("keeps the route the user picked", () => {
    for (const preference of ["direct", "relay"] as const) {
      for (const linkDirect of [true, false])
        expect(
          resolveAutoVideoRoute({ preference, linkDirect, directFailed: true, caps: null }),
        ).toBe(preference);
    }
  });

  it("stops trying direct once it failed and on computers that cannot be told the route", () => {
    expect(
      resolveAutoVideoRoute({ preference: "auto", linkDirect: true, directFailed: true, caps: able }),
    ).toBe("auto");
    for (const caps of [{ iceTransportPolicy: false }, {}, null, undefined])
      expect(
        resolveAutoVideoRoute({ preference: "auto", linkDirect: true, directFailed: false, caps }),
      ).toBe("auto");
  });
});

describe("directRouteFailed", () => {
  it("counts a failed direct attempt but not waiting for screen capture", () => {
    expect(directRouteFailed("direct", "connect-timeout")).toBe(true);
    expect(directRouteFailed("direct", "host")).toBe(true);
    expect(directRouteFailed("direct", "capture-pending")).toBe(false);
  });

  it("ignores attempts that never went direct", () => {
    expect(directRouteFailed("auto", "connect-timeout")).toBe(false);
    expect(directRouteFailed(null, "transport")).toBe(false);
  });
});

describe("directOfferResendable", () => {
  const refusal = (code: string) => new Error(code);

  it("resends a passing refusal the computer answered within two seconds", () => {
    expect(directOfferResendable("direct", refusal("DESKTOP_VIDEO_BUSY"), 300)).toBe(true);
    expect(directOfferResendable("direct", refusal("DESKTOP_VIDEO_STOPPED"), 300)).toBe(true);
    expect(directOfferResendable("direct", refusal("DESKTOP_VIDEO_UNAVAILABLE"), 2000)).toBe(true);
    expect(
      directOfferResendable(
        "direct",
        Object.assign(new Error("[IPC_ERROR] DESKTOP_VIDEO_BUSY"), { code: "IPC_ERROR", deviceAnswered: true }),
        10,
      ),
    ).toBe(true);
  });

  it("leaves refusals that will not pass alone", () => {
    for (const code of [
      "DESKTOP_SCREEN_PERMISSION_REQUIRED",
      "DESKTOP_LEASE_EXPIRED",
      "DESKTOP_STOPPED",
      "DESKTOP_CAPTURE_PENDING",
      "DESKTOP_VIDEO_TIMEOUT",
      "INVOKE_TIMEOUT",
    ])
      expect(directOfferResendable("direct", refusal(code), 300)).toBe(false);
  });

  it("does not replay an offer the computer may not have answered", () => {
    expect(
      directOfferResendable("direct", new DeviceLinkError("INVOKE_TIMEOUT", "DESKTOP_VIDEO_BUSY"), 300),
    ).toBe(false);
    expect(
      directOfferResendable(
        "direct",
        Object.assign(new Error("DESKTOP_VIDEO_BUSY"), { uncertainDelivery: true }),
        300,
      ),
    ).toBe(false);
    expect(directOfferResendable("direct", "DESKTOP_VIDEO_BUSY", 300)).toBe(false);
  });

  it("does not resend after two seconds or on a route the service chose", () => {
    expect(directOfferResendable("direct", refusal("DESKTOP_VIDEO_UNAVAILABLE"), 2001)).toBe(false);
    expect(directOfferResendable("direct", refusal("DESKTOP_VIDEO_BUSY"), -1)).toBe(false);
    expect(directOfferResendable("auto", refusal("DESKTOP_VIDEO_BUSY"), 300)).toBe(false);
    expect(directOfferResendable("relay", refusal("DESKTOP_VIDEO_BUSY"), 300)).toBe(false);
    expect(directOfferResendable(null, refusal("DESKTOP_VIDEO_BUSY"), 300)).toBe(false);
  });
});

describe("diagnostic codes", () => {
  it("names only known codes and reasons", () => {
    expect(remoteDesktopOfferErrorCode(new Error("[PRECONDITION_FAILED] DESKTOP_VIDEO_BUSY"))).toBe(
      "DESKTOP_VIDEO_BUSY",
    );
    expect(remoteDesktopOfferErrorCode(new Error("DESKTOP_BUSY"))).toBe("DESKTOP_BUSY");
    expect(remoteDesktopOfferErrorCode(new Error("/Users/someone/secret SOME_PRIVATE_CODE"))).toBe("OTHER");
    expect(remoteDesktopOfferErrorCode(undefined)).toBe("OTHER");
    expect(remoteDesktopAttemptEndReason("connect-timeout")).toBe("connect-timeout");
    expect(remoteDesktopAttemptEndReason("first-frame-timeout")).toBe("first-frame-timeout");
    expect(remoteDesktopAttemptEndReason("user@example.com")).toBe("other");
    expect(remoteDesktopAttemptEndReason(7)).toBe("other");
  });
});

describe("RemoteDesktopAutoVideoRoute", () => {
  it("tries direct until a direct attempt fails, then lets the service choose", () => {
    const route = new RemoteDesktopAutoVideoRoute();
    expect(route.route("auto", () => true, able)).toBe("direct");
    route.attemptEnded("connect-timeout");
    expect(route.route("auto", () => true, able)).toBe("auto");
    route.attemptEnded("connect-timeout");
    expect(route.route("auto", () => true, able)).toBe("auto");
  });

  it("does not count waiting for screen capture as a direct failure", () => {
    const route = new RemoteDesktopAutoVideoRoute();
    expect(route.route("auto", () => true, able)).toBe("direct");
    route.attemptEnded("capture-pending");
    expect(route.route("auto", () => true, able)).toBe("direct");
  });

  it("tries direct again after retry or a display change", () => {
    const route = new RemoteDesktopAutoVideoRoute();
    route.route("auto", () => true, able);
    route.attemptEnded("transport");
    route.rebuild();
    expect(route.route("auto", () => true, able)).toBe("auto");
    route.restart();
    expect(route.route("auto", () => true, able)).toBe("direct");
  });

  it("keeps one route per attempt and follows the link when the connection is rebuilt", () => {
    const route = new RemoteDesktopAutoVideoRoute();
    let linkDirect = true;
    const read = vi.fn(() => linkDirect);
    expect(route.route("auto", read, able)).toBe("direct");
    linkDirect = false;
    expect(route.route("auto", read, able)).toBe("direct");
    expect(read).toHaveBeenCalledOnce();
    route.rebuild();
    expect(route.route("auto", read, able)).toBe("auto");
  });

  it("follows the user's route without reading the link", () => {
    const route = new RemoteDesktopAutoVideoRoute();
    const read = vi.fn(() => true);
    expect(route.route("relay", read, able)).toBe("relay");
    expect(route.route("direct", read, able)).toBe("direct");
    route.attemptEnded("connect-timeout");
    expect(read).not.toHaveBeenCalled();
    expect(route.route("auto", read, able)).toBe("direct");
  });
});

describe("direct offer resend", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function mount(
    route: RemoteDesktopConnectionRoute,
    reply: (call: number) => Promise<unknown>,
  ) {
    let calls = 0;
    const request = vi.fn(async () => reply(++calls));
    const send = vi.fn();
    const onOfferRefused = vi.fn();
    const state: { current: ReturnType<typeof snapshot> | null } = { current: null };
    function snapshot() {
      return {
        lease: {
          lease: "lease",
          controlling: true,
          display: { id: "screen", name: "Screen", width: 800, height: 600 },
        },
        caps: {
          version: 1 as const,
          enabled: true,
          platform: "darwin" as const,
          canControl: true,
          displays: [],
          trickleIce: true,
          iceTransportPolicy: true,
        },
        settings: { fps: 30 as const, quality: "auto" as const, audio: false },
        route,
      };
    }
    state.current = snapshot();
    const media = new RemoteDesktopViewerMedia({
      request: request as unknown as DesktopViewerRequest,
      send,
      onOfferRefused,
      beginDirect: async () => {},
      loadIce: async () => ({ kind: "stun" }),
      current: () => state.current,
    });
    const offer = async (attemptId = "a1") => {
      await media.handle({ type: "iceConfig", epoch: "lease", attemptId });
      return media.handle({ type: "offer", epoch: "lease", attemptId, sdp: "offer" });
    };
    const offers = () =>
      request.mock.calls.map((call) => (call as unknown[])[0] as Record<string, unknown>);
    return { media, request, send, onOfferRefused, offer, offers, state };
  }

  for (const code of ["DESKTOP_VIDEO_BUSY", "DESKTOP_VIDEO_STOPPED", "DESKTOP_VIDEO_UNAVAILABLE"])
    it(`sends a direct offer once more 0.6s after ${code}`, async () => {
      const h = mount("direct", async (call) => {
        if (call === 1) throw new Error(code);
        return { sdp: "answer" };
      });
      const done = h.offer();
      await vi.advanceTimersByTimeAsync(599);
      expect(h.request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(h.request).toHaveBeenCalledTimes(2);
      expect(h.offers()[1]).toEqual(h.offers()[0]);
      expect(h.offers()[0]).toMatchObject({ op: "offer", iceRoute: "direct" });
      expect(h.send).toHaveBeenLastCalledWith({
        type: "answer",
        epoch: "lease",
        attemptId: "a1",
        sdp: "answer",
      });
      expect(h.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: "fallback" }));
      expect(h.onOfferRefused).toHaveBeenCalledExactlyOnceWith({ route: "direct", code, resend: true });
    });

  it("resends only once and then gives the attempt up", async () => {
    const h = mount("direct", async () => {
      throw new Error("DESKTOP_VIDEO_BUSY");
    });
    const done = h.offer();
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(h.request).toHaveBeenCalledTimes(2);
    expect(h.send).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "fallback", retry: true, capturePending: false }),
    );
    expect(h.onOfferRefused.mock.calls.map(([refusal]) => refusal.resend)).toEqual([true, false]);
  });

  it("does not resend a refusal that arrives after two seconds", async () => {
    const h = mount("direct", async () => {
      await new Promise((resolve) => setTimeout(resolve, 2100));
      throw new Error("DESKTOP_VIDEO_BUSY");
    });
    const done = h.offer();
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "fallback" }));
  });

  it("does not resend when the link failed instead of the computer answering", async () => {
    const h = mount("direct", async () => {
      throw new DeviceLinkError("NOT_CONNECTED", "DESKTOP_VIDEO_BUSY");
    });
    const done = h.offer();
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.onOfferRefused).toHaveBeenCalledExactlyOnceWith({
      route: "direct",
      code: "DESKTOP_VIDEO_BUSY",
      resend: false,
    });
  });

  for (const code of [
    "DESKTOP_SCREEN_PERMISSION_REQUIRED",
    "DESKTOP_LEASE_EXPIRED",
    "DESKTOP_STOPPED",
    "DESKTOP_CAPTURE_PENDING",
    "INVOKE_TIMEOUT",
  ])
    it(`never resends after ${code}`, async () => {
      const h = mount("direct", async () => {
        throw new Error(code);
      });
      const done = h.offer();
      await vi.advanceTimersByTimeAsync(5000);
      await done;
      expect(h.request).toHaveBeenCalledTimes(1);
      expect(h.onOfferRefused).toHaveBeenCalledExactlyOnceWith({
        route: "direct",
        code,
        resend: false,
      });
    });

  it("does not resend on the route the service chose", async () => {
    const h = mount("auto", async () => {
      throw new Error("DESKTOP_VIDEO_BUSY");
    });
    const done = h.offer();
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.onOfferRefused).not.toHaveBeenCalled();
  });

  it("cancels the resend when the viewer stops or moves to another attempt", async () => {
    const stopped = mount("direct", async () => {
      throw new Error("DESKTOP_VIDEO_BUSY");
    });
    const first = stopped.offer();
    await vi.advanceTimersByTimeAsync(100);
    stopped.state.current = null;
    stopped.media.reset();
    await vi.advanceTimersByTimeAsync(1000);
    await first;
    expect(stopped.request).toHaveBeenCalledTimes(1);
    expect(stopped.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: "fallback" }));

    const replaced = mount("direct", async (call) => {
      if (call === 1) throw new Error("DESKTOP_VIDEO_BUSY");
      return { sdp: "answer" };
    });
    const old = replaced.offer("a1");
    await vi.advanceTimersByTimeAsync(100);
    await replaced.media.handle({ type: "iceConfig", epoch: "lease", attemptId: "a2" });
    await vi.advanceTimersByTimeAsync(1000);
    await old;
    expect(replaced.request).toHaveBeenCalledTimes(1);
  });
});
