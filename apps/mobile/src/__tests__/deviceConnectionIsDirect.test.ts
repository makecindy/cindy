import { describe, expect, it } from "vitest";
import { deviceConnectionIsDirect } from "@/device-link/deviceManagementConnection";

describe("deviceConnectionIsDirect", () => {
  it("treats Agent-Net direct and WebRTC Device Link as direct", () => {
    expect(deviceConnectionIsDirect({ path: "direct", transport: "udp", rttMs: 6 })).toBe(true);
    expect(deviceConnectionIsDirect({ path: "deviceLink", transport: "webrtc", rttMs: 6 })).toBe(true);
  });

  it("treats relays, WebSocket Device Link and unknown links as not direct", () => {
    expect(deviceConnectionIsDirect({ path: "relay", transport: "udp", rttMs: 480 })).toBe(false);
    expect(deviceConnectionIsDirect({ path: "deviceLink", transport: "websocket", rttMs: 80 })).toBe(false);
    expect(deviceConnectionIsDirect(undefined)).toBe(false);
  });
});
