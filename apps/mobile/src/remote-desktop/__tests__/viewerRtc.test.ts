import vm from "node:vm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  REMOTE_DESKTOP_NETWORK as net,
  RemoteDesktopViewerMedia,
  type DesktopViewerRequest,
} from "@cindy/device-link";
import { DESKTOP_RTC_SCRIPT } from "../viewerRtc";
import { MobileVideoRoute } from "../videoRoutePreference";

function viewer(
  trickle = true,
  autoConfig = true,
  frameCallback = true,
  network: object = net,
  desktop = false,
  userAgent?: string,
  bridge?: (message: Record<string, any>) => void,
) {
  let api: any;
  const messages: any[] = [];
  const peers: any[] = [];
  class Peer {
    connectionState = "new";
    iceGatheringState = "gathering";
    remoteDescription: any = null;
    localDescription = { sdp: "offer" };
    onconnectionstatechange = () => {};
    onicecandidate = (_event: any) => {};
    onicegatheringstatechange = () => {};
    channel = { readyState: "open", close: vi.fn(), send: vi.fn() };
    close = vi.fn(() => {
      this.connectionState = "closed";
      this.onconnectionstatechange();
    });
    addIceCandidate = vi.fn(async (_candidate: any) => {});
    setRemoteDescription = vi.fn(async (value: any) => {
      this.remoteDescription = value;
    });
    constructor(public configuration: any) {
      peers.push(this);
    }
    createDataChannel() {
      return this.channel;
    }
    addTransceiver() {}
    async createOffer() {
      return this.localDescription;
    }
    async setLocalDescription() {}
    async getStats() {
      return new Map();
    }
  }
  let callbackId = 0;
  const videoFrames = new Map<number, () => void>();
  const paints = new Map<number, () => void>();
  const video = {
    style: { display: "none", zIndex: "0" },
    srcObject: null,
    onplaying: null as null | (() => void),
    readyState: 2,
    videoWidth: 1920,
    videoHeight: 1080,
    requestVideoFrameCallback: frameCallback
      ? (callback: () => void) => {
          const id = ++callbackId;
          videoFrames.set(id, callback);
          return id;
        }
      : undefined,
    cancelVideoFrameCallback: (id: number) => videoFrames.delete(id),
    play: async () => {},
  };
  const image = { style: { display: "block" }, removeAttribute: vi.fn(), onload: null as null | (() => void) };
  const clearBackground = vi.fn();
  const fastVideo = { width: 0 };
  const retained = vi.fn();
  const release = vi.fn();
  const context = vm.createContext({
    net: network,
    config: { desktop },
    iceServers: [],
    window: { RTCPeerConnection: Peer, navigator: { userAgent } },
    MediaStream: class {
      tracks: object[] = [];
      addTrack(track: object) {
        this.tracks.push(track);
      }
    },
    RTCPeerConnection: Peer,
    video,
    image,
    document: {},
    Date,
    Map,
    Set,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (callback: () => void) => {
      const id = ++callbackId;
      paints.set(id, callback);
      return id;
    },
    cancelAnimationFrame: (id: number) => paints.delete(id),
    retainFrame: retained,
    clearBackground,
    fastVideo,
    release,
    render() {},
    receiveCursor() {},
    networkStats: () => ({ sample: null }),
    post: (message: any) => {
      messages.push(message);
      bridge?.(message);
      if (message.type === "iceConfig" && autoConfig)
        return api.config({ ...message, iceServers: [] });
    },
  });
  api = vm.runInContext(
    `
    let pc=null,dc=null,generation=0,epoch='lease';
    function stopViewer(preserveFrame) {epoch=null;closeRtc(preserveFrame);}
    ${DESKTOP_RTC_SCRIPT}
    trickleIce=${trickle};
    ({start:connect,answer:receiveAnswer,ice:receiveIce,config:receiveIceConfig,fail:failRtc,
      hidden:(value)=>{statsHidden=value;updateFirstFrameDeadline();},
      protect:()=>{protectedSession=true;epoch='lease';},
      resume:()=>{epoch='lease';},
      stop:()=>{epoch=null;closeRtc();}})
  `,
    context,
  );
  const latest = (type: string) =>
    messages.filter((m) => m.type === type).at(-1);
  return {
    api,
    context,
    peers,
    messages,
    latest,
    video,
    image,
    videoFrames,
    paints,
    frame: () => {
      const batch = [...videoFrames.values()];
      videoFrames.clear();
      batch.forEach((cb) => cb());
    },
    paint: () => {
      const batch = [...paints.values()];
      paints.clear();
      batch.forEach((cb) => cb());
    },
    retained,
    clearBackground,
    fastVideo,
    release,
    answer: async (sdp = "answer") => api.answer({ ...latest("offer"), sdp }),
    change: (state: string, peer = peers.at(-1)) => {
      peer.connectionState = state;
      peer.onconnectionstatechange();
    },
    reply: async (extra: any = {}) =>
      api.ice({
        ...latest("ice"),
        candidates: [],
        next: latest("ice").after,
        complete: false,
        ...extra,
      }),
  };
}
const candidate = {
  candidate: "candidate:1 1 UDP 100 192.0.2.1 5000 typ host",
  sdpMid: "0",
  sdpMLineIndex: 0,
};
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const sharedStreamAnswer = [
  "v=0",
  "a=msid-semantic: WMS shared",
  "m=video 9 UDP/TLS/RTP/SAVPF 96",
  "a=msid:shared screen",
  "a=ssrc:22 msid:shared screen",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "a=msid:shared sound",
  "a=ssrc:33 msid:shared sound",
  "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
  "a=ice-ufrag:shared",
  "",
].join("\r\n");

it.each(["audio", "video"])("keeps both Android tracks when %s arrives first", async (first) => {
  const h = viewer(true, true, true, net, false, "Mozilla/5.0 (Linux; Android 16)");
  await h.api.start();
  await h.answer(sharedStreamAnswer);
  const peer = h.peers[0];
  expect(peer.remoteDescription.sdp).toBe(
    sharedStreamAnswer
      .replace("WMS shared", "WMS shared cindy-a-shared")
      .replaceAll("msid:shared sound", "msid:cindy-a-shared sound"),
  );
  const tracks = [{ kind: first }, { kind: first === "audio" ? "video" : "audio" }];
  peer.ontrack({ track: tracks[0], streams: [{}] });
  const playback = h.video.srcObject;
  peer.ontrack({ track: tracks[1], streams: [{}] });
  expect(h.video.srcObject).toBe(playback);
  expect(playback).toMatchObject({ tracks });
  h.api.stop();
  expect(h.video.srcObject).toBeNull();
});

it("retries the original answer when an Android receiver rejects independent playout", async () => {
  const h = viewer(true, true, true, net, false, "Android");
  await h.api.start();
  const peer = h.peers[0];
  peer.setRemoteDescription.mockRejectedValueOnce(new Error("unsupported"));
  await h.answer(sharedStreamAnswer);
  expect(peer.setRemoteDescription).toHaveBeenCalledTimes(2);
  expect(peer.remoteDescription.sdp).toBe(sharedStreamAnswer);
  const original = {};
  peer.ontrack({ track: { kind: "video" }, streams: [original] });
  expect(h.video.srcObject).toBe(original);
  h.api.stop();
});

it.each([
  ["iPhone", sharedStreamAnswer],
  ["Android", sharedStreamAnswer.replace("m=audio 9", "m=audio 0")],
  ["Android", sharedStreamAnswer.replace("a=msid:shared sound", "a=msid:other sound")],
  ["Android", sharedStreamAnswer.replace("a=msid:shared sound", "a=inactive")],
  ["Android", sharedStreamAnswer.split("m=audio")[0]],
])("preserves the original answer outside supported Android audio and video pairs (%s)", async (ua, sdp) => {
  const h = viewer(true, true, true, net, false, ua);
  await h.api.start();
  await h.answer(sdp);
  expect(h.peers[0].remoteDescription.sdp).toBe(sdp);
  h.api.stop();
});

it("sends an early offer, then flushes candidates gathered after the answer", async () => {
  const h = viewer();
  await h.api.start();
  expect(h.latest("offer")).toMatchObject({ attemptId: "1", sdp: "offer" });
  await h.answer();
  await h.reply();
  h.peers[0].onicecandidate({ candidate });
  await vi.advanceTimersByTimeAsync(net.pollMs);
  expect(h.latest("ice").candidates).toEqual([candidate]);
  await h.reply({ candidates: [candidate], next: 1 });
  expect(h.peers[0].addIceCandidate).toHaveBeenCalledWith(candidate);
  h.api.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["channel", "disconnected", "failed", "closed"])(
  "removes protected video, cached images and pending callbacks on %s without retrying",
  async (reason) => {
    const h = viewer();
    h.api.protect();
    await h.api.start();
    await h.answer();
    const peer = h.peers[0];
    peer.ontrack({ track: { kind: "video" }, streams: [{}] });
    h.video.onplaying!();
    h.frame();
    h.paint();
    h.paint();
    h.change("connected");
    expect(h.video.style.display).toBe("block");
    expect(h.video.srcObject).not.toBeNull();
    h.image.onload = vi.fn();
    h.fastVideo.width = 1920;
    h.image.removeAttribute.mockClear();
    h.clearBackground.mockClear();
    if (reason === "channel") peer.channel.onclose();
    else h.change(reason);
    expect(peer.close).toHaveBeenCalledOnce();
    expect(h.video.srcObject).toBeNull();
    expect(h.video.style.display).toBe("none");
    expect(h.image.onload).toBeNull();
    expect(h.image.removeAttribute).toHaveBeenCalledWith("src");
    expect(h.clearBackground).toHaveBeenCalledOnce();
    expect(h.fastVideo.width).toBe(0);
    expect(h.retained).not.toHaveBeenCalled();
    expect(h.latest("channelClosed")).toMatchObject({ attemptId: "1" });
    peer.channel.onclose();
    h.change("connected", peer);
    await vi.advanceTimersByTimeAsync(30000);
    expect(h.messages.filter((m) => m.type === "channelClosed")).toHaveLength(1);
    expect(h.latest("fallback")).toBeUndefined();
    expect(h.peers).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("cancels the first frame deadline when a protected channel disconnects before video", async () => {
  const h = viewer();
  h.api.protect();
  await h.api.start();
  await h.answer();
  h.change("connected");
  await vi.advanceTimersByTimeAsync(4900);
  h.change("disconnected");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(h.latest("channelClosed")).toMatchObject({ attemptId: "1" });
  expect(h.latest("fallback")).toBeUndefined();
  expect(h.peers).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("retains video on transient disconnection and cancels the grace timeout after recovery", async () => {
  const h = viewer();
  await h.api.start();
  await h.answer();
  h.video.onplaying!();
  h.frame();
  h.paint();
  h.paint();
  h.change("connected");
  h.change("disconnected");
  expect(h.latest("reconnecting")).toBeDefined();
  await vi.advanceTimersByTimeAsync(net.disconnectedMs - 1);
  expect(h.peers[0].close).not.toHaveBeenCalled();
  expect(h.video.style.display).toBe("block");
  const shown = () => h.messages.filter(m => m.type === "streaming").length;
  const before = shown();
  h.change("connected");
  await vi.advanceTimersByTimeAsync(400);
  expect(shown()).toBe(before);
  h.frame();
  h.paint();
  h.paint();
  expect(shown()).toBe(before + 1);
  expect(h.latest("streaming")).toBeDefined();
  expect(h.peers).toHaveLength(1);
  h.api.stop();
});

it("retries a recovered connection that is still displaying only the pre-disconnect frame", async () => {
  const h = viewer();
  await h.api.start();
  await h.answer();
  h.change("connected");
  h.video.onplaying!();
  h.frame();
  h.paint();
  h.paint();
  h.change("disconnected");
  h.change("connected");
  await vi.advanceTimersByTimeAsync(5000);
  expect(h.latest("fallback")).toMatchObject({ reason: "first-frame-timeout" });
  h.api.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("retries only three times, keeps a frame, and cancels every timer on exit", async () => {
  const h = viewer();
  await h.api.start();
  for (const delay of net.retryMs) {
    h.change("failed");
    await vi.advanceTimersByTimeAsync(delay);
  }
  h.change("failed");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(h.peers).toHaveLength(4);
  expect(h.retained).toHaveBeenCalled();
  h.api.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("does not replenish retry budget from a brief connection", async () => {
  const h = viewer();
  await h.api.start();
  for (const delay of net.retryMs) {
    h.change("connected");
    await vi.advanceTimersByTimeAsync(1000);
    h.change("failed");
    await vi.advanceTimersByTimeAsync(delay);
  }
  h.change("failed");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.peers).toHaveLength(4);
  h.api.stop();
});

it("waits for local consent without consuming network retries and cancels on exit", async () => {
  const h = viewer();
  await h.api.start();
  for (let i = 0; i < 12; i++) {
    h.api.fail("capture-pending");
    await vi.advanceTimersByTimeAsync(net.retryMs.at(-1)!);
  }
  expect(h.peers).toHaveLength(13);
  await h.answer();
  for (const delay of net.retryMs) {
    h.change("failed");
    await vi.advanceTimersByTimeAsync(delay);
  }
  expect(h.peers).toHaveLength(16);
  h.api.fail("capture-pending");
  h.api.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("accepts a cold-host answer after readiness, Windows probe, sources and offer", async () => {
  const h = viewer();
  await h.api.start();
  await vi.advanceTimersByTimeAsync(10_000 + 21_000 + 5_000 + 18_000);
  expect(h.peers[0].close).not.toHaveBeenCalled();
  await h.answer();
  expect(h.peers[0].setRemoteDescription).toHaveBeenCalled();
  expect(h.peers).toHaveLength(1);
  h.api.stop();
  expect(vi.getTimerCount()).toBe(0);
});

function routedViewer(preference: "auto" | "preferDirect" | "direct", firstFailure?: "host" | "answer-timeout", delaySecondConfig = false, linkDirect: (attempt: number) => boolean = () => preference === "auto") {
  const route = new MobileVideoRoute();
  const offers: string[] = [];
  const caps = {
    version: 1 as const, enabled: true, platform: "darwin" as const, canControl: true,
    displays: [], iceTransportPolicy: true, trickleIce: true, iceRegion: true,
  };
  const h = viewer(true, false, true, net, false, undefined, (message) => {
    const event = { ...message, epoch: "lease" };
    if (message.type === "fallback") {
      if (media.fallback(event)) route.attemptEnded(message.reason);
    } else if (message.type === "streaming") {
      if (media.streaming(message.attemptId)) route.pictureShown();
    } else if (message.type === "iceConfig" || message.type === "offer") {
      void media.handle(event);
    }
  });
  const media = new RemoteDesktopViewerMedia({
    request: (async (request: Record<string, any>) => {
      if (request.retire) return { attemptId: request.attemptId, complete: true, next: 0, candidates: [] };
      offers.push((request.iceRoute ?? "auto") + (request.iceRegion ? "-" + request.iceRegion : ""));
      if (offers.length === 1 && firstFailure === "host") throw new Error("DESKTOP_VIDEO_TIMEOUT");
      return { sdp: "answer" };
    }) as DesktopViewerRequest,
    send: (raw) => {
      const message = route.receiverMessage(raw) as Record<string, any>;
      if (message.type === "iceConfig") {
        if (delaySecondConfig && offers.length === 1)
          setTimeout(() => void h.api.config(message), net.iceConfigMs + net.iceConfigBridgeMs + 1);
        else void h.api.config(message);
      }
      if (message.type === "answer" && !(offers.length === 1 && firstFailure === "answer-timeout"))
        void h.api.answer(message);
      if (message.type === "fallback") h.api.fail("host", message.retry);
    },
    current: () => ({
      lease: { lease: "lease", controlling: true, display: { id: "screen", name: "Screen", width: 800, height: 600 } },
      caps,
      settings: { fps: 30, quality: "auto", audio: false },
      route: route.route(preference, () => linkDirect(offers.length), caps),
    }),
    preferUdpRelay: () => route.preferUdpRelay,
    loadIce: async () => ({
      kind: "grouped",
      expiresAt: Date.now() + 3600_000,
      groups: ["east", "west"].map((region) => ({
        region, iceTransportPolicy: "all" as const,
        iceServers: [{ urls: ["udp", "tcp"].map((p) => "turn:" + region + ".example.test:3478?transport=" + p) }],
      })),
    }),
  });
  const reconnect = async () => {
    h.api.stop();
    media.reset();
    route.rebuild();
    h.api.resume();
    await h.api.start();
    await vi.advanceTimersByTimeAsync(0);
  };
  return { ...h, offers, reconnect };
}

it.each(["host", "answer-timeout"] as const)("reserves a relay after %s consumed the first retry", async (reason) => {
  const h = routedViewer("preferDirect", reason);
  await h.api.start();
  await vi.advanceTimersByTimeAsync((reason === "answer-timeout" ? net.answerMs : 0) + 1000 + 4000 + 1000);
  expect(h.offers).toEqual(["direct", "direct", "relay-east"]);
  expect(h.peers[2].configuration.iceServers[0].urls).toEqual(["turn:east.example.test:3478?transport=udp"]);
  await vi.advanceTimersByTimeAsync(net.connectMs + net.retryMs[1]);
  expect(h.offers.at(-1)).toBe("relay-east");
  expect(h.peers[3].configuration.iceServers[0].urls).toContain("turn:east.example.test:3478?transport=tcp");
  await vi.advanceTimersByTimeAsync(net.connectMs + net.retryMs[2]);
  expect(h.offers).toEqual(["direct", "direct", "relay-east", "relay-east", "relay-west"]);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(h.peers).toHaveLength(5);
  h.api.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("recovers over relay when a retried direct offer starts before the ICE config arrives", async () => {
  const h = routedViewer("preferDirect", "host", true);
  await h.api.start();
  await vi.advanceTimersByTimeAsync(1000 + net.iceConfigMs + net.iceConfigBridgeMs + 4000 + 1000);
  expect(h.offers).toEqual(["direct", "direct", "relay-east"]);
  expect(h.peers[2].configuration.iceTransportPolicy).toBe("relay");
  h.api.stop();
});

it("preserves the remaining relay retries after the primary UDP configuration misses its deadline", async () => {
  const h = routedViewer("preferDirect", undefined, true);
  await h.api.start();
  await vi.advanceTimersByTimeAsync(170_000);
  expect(h.offers).toEqual(["direct", "relay-east", "relay-east", "relay-west"]);
  expect(h.peers[1].configuration.iceServers.some((server: { urls: string[] }) =>
    server.urls.some((url) => url.startsWith("turn:")))).toBe(false);
  expect(h.peers[2].configuration.iceServers[0].urls).toContain("turn:east.example.test:3478?transport=tcp");
  expect(h.peers[3].configuration.iceTransportPolicy).toBe("relay");
  h.api.stop();
  expect(vi.getTimerCount()).toBe(0);
});

function presentFrame(h: ReturnType<typeof viewer>) {
  h.video.onplaying!();
  h.frame();
  h.paint();
  h.paint();
  expect(h.latest("streaming")).toBeDefined();
}

it("rebuilds the connected relay after five seconds without a first frame and keeps the screenshot", async () => {
  const h = routedViewer("preferDirect");
  await h.api.start();
  await vi.advanceTimersByTimeAsync(4000 + net.retryMs[0]);
  h.change("connected");
  h.video.onplaying!();
  const lateFrame = [...h.videoFrames.values()][0];
  await vi.advanceTimersByTimeAsync(4999);
  h.change("connected");
  expect(h.peers[1].close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(h.latest("fallback")).toMatchObject({ reason: "first-frame-timeout" });
  expect(h.peers[1].close).toHaveBeenCalledOnce();
  expect(h.image.style.display).toBe("block");
  await vi.advanceTimersByTimeAsync(net.retryMs[1]);
  expect(h.offers).toEqual(["direct", "relay-east", "relay-east"]);
  h.change("connected");
  lateFrame();
  h.paint();
  h.paint();
  expect(h.latest("streaming")).toBeUndefined();
  presentFrame(h);
  await vi.advanceTimersByTimeAsync(net.stableMs + 5000);
  expect(h.peers[2].close).not.toHaveBeenCalled();
  h.api.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("does not mark a working automatic direct route as failed on a missing first frame", () => {
  const route = new MobileVideoRoute();
  const choose = () => route.route("auto", () => true, { iceTransportPolicy: true });
  expect(choose()).toBe("direct");
  expect(route.attemptEnded("first-frame-timeout")).toBe(false);
  expect(choose()).toBe("direct");
});

it.each(["auto", "preferDirect"] as const)("moves %s to the relay after two direct connections in a row show no picture", async (preference) => {
  const h = routedViewer(preference);
  await h.api.start();
  await vi.advanceTimersByTimeAsync(0);
  for (const delay of net.retryMs.slice(0, 2)) {
    h.change("connected");
    await vi.advanceTimersByTimeAsync(5000 + delay);
  }
  expect(h.offers).toEqual(["direct", "direct", "relay-east"]);
  expect(h.peers[2].configuration.iceTransportPolicy).toBe("relay");
  h.change("connected");
  presentFrame(h);
  await vi.advanceTimersByTimeAsync(net.stableMs);
  expect(h.peers[2].close).not.toHaveBeenCalled();
  h.api.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps a direct-only choice direct when no picture arrives", async () => {
  const h = routedViewer("direct");
  await h.api.start();
  await vi.advanceTimersByTimeAsync(0);
  for (const delay of net.retryMs) {
    h.change("connected");
    await vi.advanceTimersByTimeAsync(5000 + delay);
  }
  expect(h.offers).toEqual(["direct", "direct", "direct", "direct"]);
  h.api.stop();
});

it.each([
  ["reconnecting", (route: MobileVideoRoute): void => { route.rebuild(); }],
  ["another failure", (route: MobileVideoRoute): void => { route.attemptEnded("capture-pending"); }],
  ["a manual retry", (route: MobileVideoRoute): void => { route.restart(); }],
] as const)("starts counting missing pictures again after %s", (_name, interrupt) => {
  const route = new MobileVideoRoute();
  const choose = () => route.route("auto", () => true, { iceTransportPolicy: true });
  const missing = () => route.attemptEnded("first-frame-timeout");
  choose();
  expect(missing()).toBe(false);
  choose();
  interrupt(route);
  choose();
  expect(missing()).toBe(false);
  expect(choose()).toBe("direct");
  expect(missing()).toBe(true);
  expect(choose()).toBe("relay");
});

async function missPictures(h: ReturnType<typeof routedViewer>, delays: readonly number[]) {
  for (const delay of delays) {
    h.change("connected");
    await vi.advanceTimersByTimeAsync(5000 + delay);
  }
}

const relayUrls = ["udp", "tcp"].map((protocol) => "turn:east.example.test:3478?transport=" + protocol);

it.each([
  ["auto", "auto-east"],
  ["preferDirect", "relay-west"],
] as const)("offers every relay transport at once when %s sees no picture, then continues over %s", async (preference, next) => {
  const h = routedViewer(preference);
  await h.api.start();
  await vi.advanceTimersByTimeAsync(0);
  await missPictures(h, net.retryMs.slice(0, 2));
  expect(h.offers).toEqual(["direct", "direct", "relay-east"]);
  expect(h.peers[2].configuration.iceServers[0].urls).toEqual(relayUrls);
  await vi.advanceTimersByTimeAsync(net.connectMs + net.retryMs[2]);
  expect(h.offers).toEqual(["direct", "direct", "relay-east", next]);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(h.peers).toHaveLength(4);
  h.api.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("uses every relay transport for the last retry after a refused offer and two missing pictures", async () => {
  const h = routedViewer("preferDirect", "host");
  await h.api.start();
  await vi.advanceTimersByTimeAsync(net.retryMs[0]);
  await missPictures(h, net.retryMs.slice(1));
  expect(h.offers).toEqual(["direct", "direct", "direct", "relay-east"]);
  expect(h.peers[3].configuration.iceServers[0].urls).toEqual(relayUrls);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(h.peers).toHaveLength(4);
  h.api.stop();
});

it("stops forcing Auto onto a relay that could not connect, even after reconnecting", async () => {
  const h = routedViewer("auto");
  await h.api.start();
  await vi.advanceTimersByTimeAsync(0);
  await missPictures(h, net.retryMs.slice(0, 2));
  await vi.advanceTimersByTimeAsync(net.connectMs);
  expect(h.latest("fallback")).toMatchObject({ reason: "connect-timeout" });
  await h.reconnect();
  expect(h.offers).toEqual(["direct", "direct", "relay-east", "auto-east"]);
  expect(h.peers[3].configuration.iceTransportPolicy).toBeUndefined();
  h.api.stop();
});

it("keeps Auto on a relay that showed a picture after reconnecting", async () => {
  const h = routedViewer("auto");
  await h.api.start();
  await vi.advanceTimersByTimeAsync(0);
  await missPictures(h, net.retryMs.slice(0, 2));
  h.change("connected");
  presentFrame(h);
  await vi.advanceTimersByTimeAsync(net.stableMs);
  await h.reconnect();
  expect(h.offers).toEqual(["direct", "direct", "relay-east", "relay-east"]);
  h.api.stop();
});

it.each(["disconnected", "failed"])("retries the relay after a shown picture is %s, and frees Auto only when that retry cannot connect", async (state) => {
  const h = routedViewer("auto");
  await h.api.start();
  await vi.advanceTimersByTimeAsync(0);
  await missPictures(h, net.retryMs.slice(0, 2));
  h.change("connected");
  presentFrame(h);
  await vi.advanceTimersByTimeAsync(net.stableMs);
  h.change(state);
  await vi.advanceTimersByTimeAsync((state === "disconnected" ? net.disconnectedMs : 0) + net.retryMs[0]);
  expect(h.latest("fallback")).toMatchObject({ reason: state === "failed" ? "transport" : "disconnected" });
  expect(h.offers).toEqual(["direct", "direct", "relay-east", "relay-east"]);
  await vi.advanceTimersByTimeAsync(net.connectMs + net.retryMs[1]);
  expect(h.latest("fallback")).toMatchObject({ reason: "connect-timeout" });
  expect(h.offers).toEqual(["direct", "direct", "relay-east", "relay-east", "auto-east"]);
  h.api.stop();
});

it("starts counting again when a missing picture on another route comes in between", async () => {
  const h = routedViewer("auto", undefined, false, (attempt) => attempt !== 1);
  await h.api.start();
  await vi.advanceTimersByTimeAsync(0);
  await missPictures(h, net.retryMs);
  expect(h.offers).toEqual(["direct", "auto-east", "direct", "direct"]);
  h.api.stop();
});

it.each([
  ["connect-timeout", "auto"],
  ["transport", "auto"],
  ["failed", "auto"],
  ["disconnected", "auto"],
  ["candidates", "auto"],
  ["first-frame-timeout", "relay"],
  ["host", "relay"],
  ["answer-timeout", "relay"],
] as const)("chooses the next Auto route after a relay that never showed a picture ends with %s: %s", (reason, next) => {
  const route = new MobileVideoRoute();
  const choose = () => route.route("auto", () => true, { iceTransportPolicy: true });
  for (let i = 0; i < 2; i++) {
    choose();
    route.attemptEnded("first-frame-timeout");
  }
  expect(choose()).toBe("relay");
  expect(route.attemptEnded(reason)).toBe(false);
  expect(choose()).toBe(next);
  route.rebuild();
  expect(choose()).toBe(next);
  route.restart();
  expect(choose()).toBe("direct");
});

it("leaves the automatic route alone when no direct route was chosen", () => {
  const route = new MobileVideoRoute();
  const choose = () => route.route("auto", () => false, { iceTransportPolicy: true });
  for (let i = 0; i < 3; i++) {
    expect(choose()).toBe("auto");
    expect(route.attemptEnded("first-frame-timeout")).toBe(false);
  }
});

it("bounds Android retries when every peer connects but no video is displayed", async () => {
  const h = viewer(true, true, true, { ...net, stableMs: 100 }, false, "Android");
  await h.api.start();
  for (const delay of [...net.retryMs, 60_000]) {
    await h.answer();
    h.change("connected");
    await vi.advanceTimersByTimeAsync(5000 + delay);
  }
  expect(h.peers).toHaveLength(net.retryMs.length + 1);
  expect(h.peers.every((peer) => peer.close.mock.calls.length === 1)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("resets the first frame wait after backgrounding or transient disconnection", async () => {
  const h = viewer();
  await h.api.start();
  await h.answer();
  h.change("connected");
  await vi.advanceTimersByTimeAsync(4900);
  h.api.hidden(true);
  await vi.advanceTimersByTimeAsync(10_000);
  h.api.hidden(false);
  await vi.advanceTimersByTimeAsync(4900);
  h.change("disconnected");
  await vi.advanceTimersByTimeAsync(500);
  h.change("connected");
  await vi.advanceTimersByTimeAsync(4999);
  expect(h.peers[0].close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(h.latest("fallback")).toMatchObject({ reason: "first-frame-timeout" });
  h.api.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("does not impose the mobile first frame timeout on desktop", async () => {
  const h = viewer(true, true, true, net, true);
  await h.api.start();
  await h.answer();
  h.change("connected");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.peers[0].close).not.toHaveBeenCalled();
  h.api.stop();
});

it("lets a five-second direct-only path connect on the final attempt without TURN", async () => {
  const h = routedViewer("direct");
  await h.api.start();
  await vi.advanceTimersByTimeAsync(4000 + net.retryMs[0] + 5000);
  expect(h.offers).toEqual(["direct", "direct"]);
  expect(h.peers[1].close).not.toHaveBeenCalled();
  h.change("connected");
  presentFrame(h);
  await vi.advanceTimersByTimeAsync(net.connectMs);
  expect(h.peers[1].close).not.toHaveBeenCalled();
  expect(h.peers[1].configuration.iceServers.every((server: { urls: string[] }) =>
    server.urls.every((url) => url.startsWith("stun:")))).toBe(true);
  h.api.stop();
});

it("shortens only the direct attempt after its answer and restores the usual timeout for the relay", async () => {
  const h = viewer();
  await h.api.start();
  await vi.advanceTimersByTimeAsync(5000);
  await h.api.answer({ ...h.latest("offer"), sdp: "answer", directConnectMs: 4000 });
  await vi.advanceTimersByTimeAsync(3999);
  expect(h.peers[0].close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(h.latest("fallback")).toMatchObject({ reason: "connect-timeout" });
  await vi.advanceTimersByTimeAsync(net.retryMs[0]);
  await h.answer();
  await vi.advanceTimersByTimeAsync(net.connectMs - 1);
  expect(h.peers[1].close).not.toHaveBeenCalled();
  h.change("connected");
  await vi.advanceTimersByTimeAsync(1);
  expect(h.peers[1].close).not.toHaveBeenCalled();
  h.api.stop();
});

it("keeps the full answer budget but releases a stalled automatic direct attempt when relay is ready", async () => {
  const h = viewer();
  await h.api.start();
  await vi.advanceTimersByTimeAsync(net.connectMs);
  await h.api.answer({ ...h.latest("offer"), sdp: "answer", directFallbackReady: true });
  await vi.advanceTimersByTimeAsync(net.autoDirectConnectMs - 1);
  expect(h.peers[0].close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(h.peers[0].close).toHaveBeenCalledTimes(1);
  h.api.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("separates answer wait from connection checks and drops the previous attempt answer", async () => {
  const h = viewer();
  await h.api.start();
  const old = h.latest("offer");
  await vi.advanceTimersByTimeAsync(net.answerMs - 1);
  expect(h.peers[0].close).not.toHaveBeenCalled();
  await h.answer();
  await vi.advanceTimersByTimeAsync(net.connectMs - 1);
  expect(h.peers[0].close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1 + net.retryMs[0]);
  await h.api.answer({ ...old, sdp: "stale" });
  expect(h.peers[1].setRemoteDescription).not.toHaveBeenCalled();
  h.api.stop();
});

it("does not acknowledge unsent candidates when an earlier exchange reply arrives late", async () => {
  const h = viewer();
  await h.api.start();
  await h.answer();
  const old = h.latest("ice");
  h.peers[0].onicecandidate({ candidate });
  await vi.advanceTimersByTimeAsync(4500);
  const next = h.latest("ice");
  expect(next.exchangeId).not.toBe(old.exchangeId);
  await h.api.ice({ ...old, candidates: [], next: 0, complete: true });
  await h.reply({ error: true });
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.latest("ice").candidates).toEqual([candidate]);
  await h.reply();
  await vi.advanceTimersByTimeAsync(net.pollMs);
  expect(h.latest("ice").candidates).toEqual([]);
  h.api.stop();
});

it("preserves the legacy full-SDP path when capability is absent", async () => {
  const h = viewer(false);
  const starting = h.api.start();
  await vi.advanceTimersByTimeAsync(net.legacyGatherMs - 1);
  expect(h.latest("offer")).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  await starting;
  await h.answer();
  expect(h.latest("ice")).toBeUndefined();
  h.api.stop();
});

it("cannot let a stopped viewer or stale candidate change a different viewer", async () => {
  const a = viewer(),
    b = viewer();
  await a.api.start();
  await b.api.start();
  await a.answer();
  const old = a.latest("ice");
  a.api.stop();
  await a.api.ice({ ...old, candidates: [candidate], next: 1 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(a.peers[0].addIceCandidate).not.toHaveBeenCalled();
  expect(b.peers[0].close).not.toHaveBeenCalled();
  b.api.stop();
});

it("does not retry an unavailable platform or a permanent host error", async () => {
  const h = viewer();
  await h.api.start();
  h.api.fail("host", false);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(h.peers).toHaveLength(1);
  h.api.stop();
});

it("reloads credentials on recovery and supplies the backup as well as the primary", async () => {
  const h = viewer(true, false);
  const nodes = [
    {
      urls: ["turn:primary.example.test:3478"],
      username: "old",
      credential: "test-only",
    },
    {
      urls: ["turn:backup.example.test:3478"],
      username: "old",
      credential: "test-only",
    },
  ];
  await h.api.start();
  const first = h.latest("iceConfig");
  expect(h.peers).toHaveLength(0);
  await h.api.config({ ...first, iceServers: nodes });
  expect(h.peers[0].configuration.iceServers).toEqual(nodes);
  h.change("failed");
  await vi.advanceTimersByTimeAsync(net.retryMs[0]);
  const next = h.latest("iceConfig");
  expect(next.attemptId).not.toBe(first.attemptId);
  await h.api.config({ ...first, iceServers: nodes });
  expect(h.peers).toHaveLength(1);
  const renewed = nodes.map((n) => ({ ...n, username: "renewed" }));
  await h.api.config({ ...next, iceServers: renewed });
  expect(h.peers[1].configuration.iceServers).toEqual(renewed);
  h.api.stop();
});

it("bounds bridged config wait, ignores late/duplicate config, and preserves another viewer", async () => {
  const a = viewer(true, false),
    b = viewer();
  await a.api.start();
  await b.api.start();
  const pending = a.latest("iceConfig");
  await vi.advanceTimersByTimeAsync(
    net.iceConfigMs + net.iceConfigBridgeMs - 1,
  );
  expect(a.peers).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(a.peers).toHaveLength(1);
  await a.api.config({
    ...pending,
    iceServers: [{ urls: ["turn:late.example.test:3478"] }],
  });
  expect(a.peers).toHaveLength(1);
  a.api.stop();
  await a.api.config({ ...pending, iceServers: [] });
  expect(b.peers[0].close).not.toHaveBeenCalled();
  b.api.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([true, false])(
  "keeps slow TURN configuration when budget fields are present=%s",
  async (current) => {
    const { iceConfigMs, iceConfigBridgeMs, ...legacyNet } = net;
    const h = viewer(true, false, true, current ? net : legacyNet);
    await h.api.start();
    const pending = h.latest("iceConfig");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.peers).toHaveLength(0);
    const servers = [
      {
        urls: ["turn:slow.example.test:3478"],
        username: "short-lived",
        credential: "test",
      },
    ];
    await h.api.config({ ...pending, iceServers: servers });
    expect(h.peers[0].configuration.iceServers).toEqual(servers);
    await vi.advanceTimersByTimeAsync(iceConfigMs + iceConfigBridgeMs);
    expect(h.peers).toHaveLength(1);
    h.api.stop();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("applies iceTransportPolicy from iceConfig to RTCPeerConnection only when relay", async () => {
  const h = viewer(true, false);
  const servers = [
    {
      urls: ["turns:relay.example.test:5349?transport=tcp"],
      username: "u",
      credential: "c",
    },
  ];
  await h.api.start();
  const first = h.latest("iceConfig");
  await h.api.config({ ...first, iceServers: servers, iceTransportPolicy: "relay" });
  expect(h.peers[0].configuration).toMatchObject({
    iceServers: servers,
    iceTransportPolicy: "relay",
  });
  h.change("failed");
  await vi.advanceTimersByTimeAsync(net.retryMs[0]);
  const second = h.latest("iceConfig");
  await h.api.config({ ...second, iceServers: servers });
  expect(h.peers[1].configuration).toMatchObject({ iceServers: servers });
  expect(h.peers[1].configuration).not.toHaveProperty("iceTransportPolicy");
  h.api.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("never starts media after exit while credentials are pending", async () => {
  const h = viewer(true, false);
  await h.api.start();
  const pending = h.latest("iceConfig");
  h.api.stop();
  await h.api.config({ ...pending, iceServers: [] });
  await vi.advanceTimersByTimeAsync(5000);
  expect(h.peers).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("presents a single static video frame delivered before playing", async () => {
  const h = viewer();
  await h.api.start();
  const streams = [{ id: "media" }];
  h.peers[0].ontrack({ track: { kind: "audio" }, streams });
  expect(h.videoFrames.size).toBe(0);
  h.peers[0].ontrack({ track: { kind: "video" }, streams });
  expect(h.videoFrames.size).toBe(1);
  h.frame();
  h.video.onplaying!();
  expect(h.videoFrames.size).toBe(0);
  h.paint();
  h.paint();
  expect(h.messages.filter((m) => m.type === "streaming")).toHaveLength(1);
  h.api.stop();
});

it("keeps the screenshot backing when promoting the first video frame", async () => {
  const h = viewer();
  await h.api.start();
  h.video.onplaying!();
  h.video.onplaying!();
  h.change("connected");
  expect(h.video.style.display).toBe("block");
  expect(h.video.style.zIndex).toBe("0");
  expect(h.image.style.display).toBe("block");
  expect(h.videoFrames.size).toBe(1);
  expect(h.latest("streaming")).toBeUndefined();
  h.frame();
  h.paint();
  expect(h.image.style.display).toBe("block");
  expect(h.latest("pipCapability")).toBeUndefined();
  h.paint();
  expect(h.image.style.display).toBe("block");
  expect(h.video.style.zIndex).toBe("2");
  expect(h.messages.filter((m) => m.type === "streaming")).toHaveLength(1);
  h.video.onplaying!();
  expect(h.videoFrames.size).toBe(0);
  h.api.stop();
  expect(h.video.style.zIndex).toBe("0");
  expect(h.image.style.display).toBe("block");
});

it.each(["frame", "paint"])(
  "cancels a pending %s callback and ignores it after a new attempt",
  async (phase) => {
    const h = viewer();
    await h.api.start();
    h.peers[0].ontrack({ track: { kind: "video" }, streams: [{}] });
    h.video.onplaying!();
    if (phase === "paint") h.frame();
    const stale = [
      ...(phase === "frame" ? h.videoFrames : h.paints).values(),
    ][0];
    await h.api.start();
    expect(h.videoFrames.size).toBe(0);
    expect(h.paints.size).toBe(0);
    stale();
    expect(h.paints.size).toBe(0);
    expect(h.image.style.display).toBe("block");
    expect(h.latest("streaming")).toBeUndefined();
    h.api.stop();
  },
);

it("waits for decoded dimensions before painting when video frame callbacks are unavailable", async () => {
  const h = viewer(true, true, false);
  await h.api.start();
  h.video.readyState = 1;
  h.video.videoWidth = 0;
  h.video.onplaying!();
  h.paint();
  h.paint();
  expect(h.image.style.display).toBe("block");
  h.video.readyState = 2;
  h.video.videoWidth = 1920;
  h.paint();
  h.paint();
  expect(h.latest("streaming")).toBeUndefined();
  h.paint();
  expect(h.image.style.display).toBe("block");
  expect(h.video.style.zIndex).toBe("2");
  expect(h.latest("streaming")).toBeDefined();
  h.api.stop();
  expect(h.paints.size).toBe(0);
});

it("applies low-latency receiver playout hints for video and audio tracks", async () => {
  const h = viewer();
  await h.api.start();
  const videoReceiver = { jitterBufferTarget: 100, playoutDelayHint: 0.1 };
  const audioReceiver = { jitterBufferTarget: 100, playoutDelayHint: 0.1 };
  h.peers[0].ontrack({
    track: { kind: "video" },
    receiver: videoReceiver,
    streams: [{ id: "media" }],
  });
  h.peers[0].ontrack({
    track: { kind: "audio" },
    receiver: audioReceiver,
    streams: [{ id: "media" }],
  });
  expect(videoReceiver).toEqual({ jitterBufferTarget: 0, playoutDelayHint: 0 });
  expect(audioReceiver).toEqual({ jitterBufferTarget: 20, playoutDelayHint: 0.02 });
  h.api.stop();
});

it("relaxes video receiver playout hints on high RTT or loss and restores 0ms after consecutive low-RTT clean samples", async () => {
  let statsResult: Record<string, unknown> = {
    sample: null,
    transport: "relay",
    latencyMs: 22,
    packetLossPercent: 0,
  };
  const h = viewer();
  h.context.networkStats = () => statsResult;
  await h.api.start();
  const videoReceiver: { jitterBufferTarget: number | null; playoutDelayHint: number | null } = {
    jitterBufferTarget: 100,
    playoutDelayHint: 0.1,
  };
  h.peers[0].ontrack({
    track: { kind: "video" },
    receiver: videoReceiver,
    streams: [{ id: "media" }],
  });
  h.peers[0].connectionState = "connected";
  expect(videoReceiver).toEqual({ jitterBufferTarget: 0, playoutDelayHint: 0 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(videoReceiver).toEqual({ jitterBufferTarget: 0, playoutDelayHint: 0 });
  statsResult = { sample: null, transport: "relay", latencyMs: 180, packetLossPercent: 0 };
  await vi.advanceTimersByTimeAsync(1000);
  expect(videoReceiver).toEqual({ jitterBufferTarget: null, playoutDelayHint: null });
  statsResult = { sample: null, transport: "relay", latencyMs: 25, packetLossPercent: 0 };
  await vi.advanceTimersByTimeAsync(1000);
  expect(videoReceiver).toEqual({ jitterBufferTarget: null, playoutDelayHint: null });
  await vi.advanceTimersByTimeAsync(1000);
  expect(videoReceiver).toEqual({ jitterBufferTarget: 0, playoutDelayHint: 0 });
  statsResult = { sample: null, transport: "direct", latencyMs: 15, packetLossPercent: 1.2 };
  await vi.advanceTimersByTimeAsync(1000);
  expect(videoReceiver).toEqual({ jitterBufferTarget: null, playoutDelayHint: null });
  statsResult = {
    sample: null,
    transport: "direct",
    latencyMs: 25,
    packetLossPercent: null,
    lossPending: true,
  };
  await vi.advanceTimersByTimeAsync(1000);
  expect(videoReceiver).toEqual({ jitterBufferTarget: null, playoutDelayHint: null });
  await vi.advanceTimersByTimeAsync(1000);
  expect(videoReceiver).toEqual({ jitterBufferTarget: null, playoutDelayHint: null });
  statsResult = {
    sample: null,
    transport: "direct",
    latencyMs: 25,
    packetLossPercent: 0,
    lossPending: false,
  };
  await vi.advanceTimersByTimeAsync(1000);
  expect(videoReceiver).toEqual({ jitterBufferTarget: null, playoutDelayHint: null });
  await vi.advanceTimersByTimeAsync(1000);
  expect(videoReceiver).toEqual({ jitterBufferTarget: 0, playoutDelayHint: 0 });
  h.api.stop();
});

it("bundles media on one transport, filters link-local host candidates, and caps excess local candidates", async () => {
  const h = viewer();
  await h.api.start();
  expect(h.peers[0].configuration.bundlePolicy).toBe("max-bundle");
  await h.answer();
  await h.reply();
  h.peers[0].onicecandidate({
    candidate: {
      candidate:
        "candidate:1 1 udp 2122260223 169.254.49.51 60254 typ host generation 0",
      sdpMid: "0",
      sdpMLineIndex: 0,
    },
  });
  h.peers[0].onicecandidate({
    candidate: {
      candidate:
        "candidate:2 1 udp 2122260223 fe80::1 60255 typ host generation 0",
      sdpMid: "0",
      sdpMLineIndex: 0,
    },
  });
  for (let i = 0; i < net.maxCandidates + 5; i++) {
    h.peers[0].onicecandidate({
      candidate: {
        candidate: `candidate:${i + 10} 1 udp 2122063615 192.168.68.59 ${10000 + i} typ host`,
        sdpMid: "0",
        sdpMLineIndex: 0,
      },
    });
  }
  expect(h.peers[0].close).not.toHaveBeenCalled();
  expect(h.latest("fallback")).toBeUndefined();
  const sent: any[] = [];
  for (let round = 0; round < Math.ceil(net.maxCandidates / net.batchSize) + 1; round++) {
    await vi.advanceTimersByTimeAsync(net.pollMs);
    const batch = h.latest("ice");
    sent.push(...batch.candidates);
    await h.reply({ complete: false });
  }
  expect(sent).toHaveLength(net.maxCandidates);
  expect(sent.every((c) => !c.candidate.includes("169.254."))).toBe(true);
  expect(sent.every((c) => !c.candidate.includes("fe80::"))).toBe(true);
  h.api.stop();
  expect(vi.getTimerCount()).toBe(0);
});

const reflexive = {
  ...candidate,
  candidate: "candidate:2 1 UDP 90 192.0.2.2 5001 typ srflx raddr 192.0.2.1 rport 5000",
};
const relay = {
  ...candidate,
  candidate: "candidate:3 1 UDP 80 192.0.2.3 5002 typ relay raddr 192.0.2.1 rport 5000",
};
async function configuredPeer(desktop = true, policy = "all") {
  const h = viewer(true, false, true, net, desktop);
  await h.api.start();
  await h.api.config({
    ...h.latest("iceConfig"),
    iceServers: [{ urls: ["stun:a.test:3478", "turn:a.test:3478"] }],
    iceTransportPolicy: policy,
  });
  return h;
}

it("gives desktop host candidates a head start and then flushes both fallback queues even after gathering completes", async () => {
  const h = await configuredPeer();
  const pc = h.peers[0];
  for (const c of [relay, candidate, reflexive]) pc.onicecandidate({ candidate: c });
  pc.iceGatheringState = "complete";
  await h.answer();
  expect(h.latest("ice").candidates).toEqual([candidate]);
  await h.reply({ candidates: [reflexive, relay, candidate], next: 3, complete: true });
  expect(pc.addIceCandidate.mock.calls).toEqual([[candidate]]);
  await vi.advanceTimersByTimeAsync(649);
  expect(h.latest("ice").candidates).toEqual([candidate]);
  await vi.advanceTimersByTimeAsync(1);
  expect(h.latest("ice")).toMatchObject({ candidates: [relay, reflexive], after: 3 });
  expect(pc.addIceCandidate.mock.calls).toEqual([[candidate], [reflexive], [relay]]);
  await h.reply({ complete: true });
  h.api.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([[false, "all"], [true, "relay"]] as const)(
  "keeps the original exchange for desktop=%s policy=%s",
  async (desktop, policy) => {
    const h = await configuredPeer(desktop, policy);
    const pc = h.peers[0];
    for (const c of [candidate, relay]) pc.onicecandidate({ candidate: c });
    await h.answer();
    expect(h.latest("ice").candidates).toEqual([candidate, relay]);
    await h.reply({ candidates: [relay], next: 1 });
    expect(pc.addIceCandidate).toHaveBeenCalledWith(relay);
    h.api.stop();
  },
);

it("does not wait when host candidates are unavailable", async () => {
  const h = await configuredPeer();
  h.peers[0].onicecandidate({ candidate: relay });
  await h.answer();
  expect(h.latest("ice").candidates).toEqual([relay]);
  h.api.stop();
});

it("bounds the host head start from the answer even for a late remote host", async () => {
  const h = await configuredPeer();
  const pc = h.peers[0];
  for (const c of [candidate, relay]) pc.onicecandidate({ candidate: c });
  pc.iceGatheringState = "complete";
  await h.answer();
  await vi.advanceTimersByTimeAsync(600);
  await h.reply({ candidates: [candidate, relay], next: 2, complete: true });
  await vi.advanceTimersByTimeAsync(49);
  expect(pc.addIceCandidate.mock.calls).toEqual([[candidate]]);
  await vi.advanceTimersByTimeAsync(1);
  expect(pc.addIceCandidate.mock.calls).toEqual([[candidate], [relay]]);
  expect(h.latest("ice")).toMatchObject({ candidates: [relay], after: 2 });
  h.api.stop();
});

it("releases parked candidates immediately when remote gathering ends without a host", async () => {
  const h = await configuredPeer();
  const pc = h.peers[0];
  for (const c of [candidate, relay]) pc.onicecandidate({ candidate: c });
  await h.answer();
  await h.reply({ candidates: [relay], next: 1 });
  expect(pc.addIceCandidate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(net.pollMs);
  await h.reply({ complete: true });
  expect(pc.addIceCandidate.mock.calls).toEqual([[relay]]);
  expect(h.latest("ice")).toMatchObject({ candidates: [relay], after: 1 });
  await vi.advanceTimersByTimeAsync(650);
  expect(h.messages.filter((m) => m.type === "ice")).toHaveLength(3);
  h.api.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("counts host candidates embedded in the answer before releasing relay candidates", async () => {
  const h = await configuredPeer();
  const pc = h.peers[0];
  for (const c of [candidate, relay]) pc.onicecandidate({ candidate: c });
  pc.iceGatheringState = "complete";
  await h.answer("v=0\r\na=" + candidate.candidate + "\r\n");
  await h.reply({ candidates: [relay], next: 1, complete: true });
  expect(pc.addIceCandidate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(650);
  expect(pc.addIceCandidate.mock.calls).toEqual([[relay]]);
  expect(h.latest("ice")).toMatchObject({ candidates: [relay], after: 1 });
  h.api.stop();
});

it("discards delayed candidates when the viewer closes", async () => {
  const h = await configuredPeer();
  const pc = h.peers[0];
  pc.onicecandidate({ candidate });
  await h.answer();
  await h.reply({ candidates: [relay], next: 1 });
  h.api.stop();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(1000);
  expect(pc.addIceCandidate).not.toHaveBeenCalled();
});

it("keeps a working direct path and offers parked fallbacks if it disconnects later", async () => {
  const h = await configuredPeer();
  const pc = h.peers[0];
  pc.onicecandidate({ candidate });
  pc.onicecandidate({ candidate: relay });
  pc.iceGatheringState = "complete";
  await h.answer();
  await h.reply({ candidates: [candidate, relay], next: 2, complete: true });
  h.change("connected");
  presentFrame(h);
  await vi.advanceTimersByTimeAsync(net.exchangeMs + 1);
  expect(pc.addIceCandidate.mock.calls).toEqual([[candidate]]);
  expect(h.latest("ice").candidates).toEqual([candidate]);
  h.change("disconnected");
  expect(pc.addIceCandidate.mock.calls).toEqual([[candidate], [relay]]);
  expect(h.latest("ice")).toMatchObject({ candidates: [relay], after: 2 });
  h.change("connected");
  expect(pc.close).not.toHaveBeenCalled();
  h.api.stop();
  expect(vi.getTimerCount()).toBe(0);
});
