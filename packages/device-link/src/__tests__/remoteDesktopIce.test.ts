import { expect, it } from "vitest";
import { parseRemoteDesktopRequest } from "../remoteDesktop";
import {
  isLinkLocalHostIceCandidate,
  parseDesktopIceReply,
} from "../remoteDesktopIce";
const candidate = {
  candidate: "candidate:1 1 UDP 100 192.0.2.1 5000 typ host",
  sdpMid: "0",
  sdpMLineIndex: 0,
};
const request = {
  op: "ice",
  lease: "lease",
  attemptId: "attempt",
  after: 0,
  candidates: [candidate],
};
it("projects candidate fields and retains both old and incremental offer shapes", () => {
  expect(
    parseRemoteDesktopRequest({
      ...request,
      candidates: [{ ...candidate, secret: "ignored" }],
    }),
  ).toEqual(request);
  expect(
    parseRemoteDesktopRequest({ op: "offer", lease: "lease", sdp: "sdp" }),
  ).toEqual({ op: "offer", lease: "lease", sdp: "sdp" });
  for (const settings of [
    undefined,
    { fps: 30, bitrate: 0, audio: false },
    { fps: 30, quality: "auto", audio: false },
  ])
    expect(
      parseRemoteDesktopRequest({
        op: "offer",
        lease: "lease",
        sdp: "sdp",
        attemptId: "new",
        settings,
      }),
    ).toMatchObject({ attemptId: "new" });
});
it.each([
  { attemptId: "" },
  { attemptId: "a".repeat(129) },
  { lease: "" },
  { after: -1 },
  { after: 129 },
  { after: 0.5 },
  { candidates: Array(17).fill(candidate) },
  { candidates: [{ ...candidate, candidate: "a".repeat(2049) }] },
  { candidates: [{ ...candidate, sdpMid: null, sdpMLineIndex: null }] },
  { candidates: [{ ...candidate, sdpMLineIndex: 32 }] },
  { candidates: [{ ...candidate, usernameFragment: 7 }] },
])("rejects unbounded or malformed signaling %j", (bad) => {
  expect(() => parseRemoteDesktopRequest({ ...request, ...bad })).toThrow();
});
it("validates host replies independently from requests", () => {
  expect(
    parseDesktopIceReply({
      attemptId: "attempt",
      next: 1,
      complete: false,
      candidates: [candidate],
    }),
  ).toMatchObject({ next: 1 });
  expect(() =>
    parseDesktopIceReply({
      attemptId: "attempt",
      next: 129,
      complete: false,
      candidates: [],
    }),
  ).toThrow();
  expect(() =>
    parseDesktopIceReply({
      attemptId: "attempt",
      next: 0,
      complete: 1,
      candidates: [],
    }),
  ).toThrow();
});
it("identifies non-routable link-local host candidates without rejecting LAN, VPN or relay paths", () => {
  for (const skipped of [
    "candidate:1 1 udp 2122260223 169.254.49.51 60254 typ host generation 0",
    "candidate:2 1 tcp 1518280447 169.254.182.221 9 typ host tcptype active",
    "candidate:3 1 udp 2122260223 fe80::b6:9199:a91:9a4c 51234 typ host",
    "candidate:4 1 udp 2122260223 FEBF::1%en15 51234 typ host",
    "candidate:5 1 udp 2122260223 ::ffff:169.254.10.2 51234 typ host",
  ])
    expect(isLinkLocalHostIceCandidate(skipped)).toBe(true);

  for (const kept of [
    "candidate:1 1 udp 2122063615 192.168.68.59 62232 typ host generation 0",
    "candidate:2 1 udp 2121801471 100.82.251.65 57013 typ host generation 0",
    "candidate:3 1 udp 2122199807 fd7a:115c:a1e0::1601:bdb5 38403 typ host",
    "candidate:4 1 udp 2122260223 abcdef.local 5353 typ host",
    "candidate:5 1 udp 1685855999 169.254.1.2 5000 typ srflx raddr 192.168.68.59 rport 5000",
    "candidate:6 1 udp 41885439 101.132.33.83 54321 typ relay raddr 169.254.49.51 rport 60254",
    "candidate:7 1 udp 2122260223 169.254.300.1 5000 typ host",
    "not-a-candidate",
  ])
    expect(isLinkLocalHostIceCandidate(kept)).toBe(false);
});
