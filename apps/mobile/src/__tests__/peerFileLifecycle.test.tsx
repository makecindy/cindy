// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentNetSessionLinks, type SessionHandle } from "@cindy/agent-net/portable";
import { BACKGROUND_STOP_GRACE_MS } from "@/device-link/backgroundConnection";
import { PeerFileTransport } from "@/device-link/peerFileTransport";
import { createMediaReadWindow } from "@/device-link/peerReadWindow";
import { DirectLinkTransport } from "@/device-link/DirectLinkTransport";
import { createDirectRuntimeBridge, parseFilePeerRequest, parsePeerAttachmentRef, readDeviceFile } from "@cindy/device-link";
import { setMobileAuthOwner } from "@/auth/authOwnerGeneration";
import { installMobileAgentNetMedia } from "@/device-link/agentNetMediaRegistry";
import { installPeerStreamTransport, PEER_FILE_DISK_RESERVE_BYTES, resetMobilePeer } from "@/device-link/peerFileRegistry";
import { revokedDevicesStore } from "@/device-link/revokedDevicesStore";
import { rtcUploadState, subscribeRtcUploadHolds } from "@/device-link/rtcUploadHold";
import { setActiveSelfHostedRelay } from "@/device-link/selfHostedRelayRouting";
import { parseAttachmentOssRef } from "@/session/attachmentOssRef";
import { uploadMobileAttachmentFromFile } from "@/session/mobileAttachmentUpload";

const state = vi.hoisted(() => ({
  props: {} as any,
  sequence: 0,
  diskSpace: 10 * 1024 ** 3,
  sessionBound: true,
  accountGeneration: 1,
  isAuthenticated: true,
  realm: "global",
  userCloseEpoch: 0,
  status: "online",
  connectionEpoch: 1,
  mounted: false,
  app: "active",
  change: (_state: string) => {},
  upload: undefined as any,
  read: undefined as any,
  download: undefined as any,
  cache: { read: vi.fn(), store: vi.fn(), prune: vi.fn(), invalidate: vi.fn() } as Record<string, ReturnType<typeof vi.fn>>,
  adopt: vi.fn(),
  deleted: vi.fn(),
  reset: undefined as any,
  commands: [] as any[],
  rpc: vi.fn(),
  open: vi.fn(),
  stats: vi.fn(),
  holdReceive: false,
  rejectReadOnClose: null as (() => void) | null,
  rangeFile: undefined as any,
  debug: false,
  log: vi.fn(),
  written: [] as number[],
  uploadBytes: null as Uint8Array | null,
  invokeHandler: null as ((payload: any, body?: string, timeoutMs?: number) => unknown | Promise<unknown>) | null,
}));
vi.mock("@/debug/mobileDebugLog", () => ({
  mobileDebugEnabled: () => state.debug,
  mobileDebugLog: state.log,
}));
vi.mock("react-native", () => ({
  View: ({ children }: any) => children,
  AppState: {
    get currentState() {
      return state.app;
    },
    addEventListener: (_: string, callback: typeof state.change) => {
      state.change = callback;
      return { remove() {} };
    },
  },
}));
vi.mock("react-native-webview", async () => {
  const { forwardRef, useImperativeHandle, useEffect } = await import("react");
  return {
    WebView: forwardRef((props: any, ref) => {
      state.props = props;
      useEffect(() => {
        state.mounted = true;
        return () => { state.mounted = false; };
      }, []);
      useImperativeHandle(ref, () => ({
        injectJavaScript(script: string) {
          const match = /^window.filePeerMessage\((.*)\);true;$/.exec(script);
          if (!match) return;
          const message = JSON.parse(match[1]);
          state.commands.push(message);
          if (message.action === "receive" && state.holdReceive) return;
          if (message.action === "close" && state.rejectReadOnClose) {
            state.rejectReadOnClose();
            state.rejectReadOnClose = null;
          }
          const reply = (value: string) => {
            props.onMessage({
              nativeEvent: {
                data: JSON.stringify({
                  type: "reply",
                  id: message.id,
                  ok: true,
                  result: value,
                }),
              },
            });
          };
          if (message.action === "invoke" && state.invokeHandler) {
            const failReply = () => {
              props.onMessage({
                nativeEvent: {
                  data: JSON.stringify({
                    type: "reply",
                    id: message.id,
                    ok: false,
                  }),
                },
              });
            };
            try {
              const handled = state.invokeHandler(
                JSON.parse(message.args[1]),
                message.args[3],
                message.args[2],
              );
              if (handled && typeof (handled as Promise<unknown>).then === "function") {
                void (handled as Promise<unknown>).then(
                  (resolved) => {
                    reply(JSON.stringify({ ok: true, result: resolved }));
                  },
                  () => {
                    failReply();
                  },
                );
                return;
              }
              reply(JSON.stringify({ ok: true, result: handled }));
            } catch {
              failReply();
            }
            return;
          }
          const result =
            message.action === "invoke"
              ? JSON.stringify({
                  ok: true,
                  result: state.rangeFile ?? "preview",
                })
              : message.action === "stats"
                ? state.stats()
                : "v=0";
          if (result === undefined) return;
          reply(result);
        },
      }));
      return null;
    }),
  };
});
vi.mock("expo-file-system", () => ({
  Directory: class {
    exists = false;
    create() {}
  },
  File: class {
    uri = "/staging";
    exists = true;
    get size() { return state.written.reduce((sum, n) => sum + n, 0); }
    create() {}
    open() {
      let currentOffset = 0;
      return {
        get offset() { return currentOffset; },
        set offset(value: number) { currentOffset = value; },
        async readBytes(length: number) {
          const source = state.uploadBytes ?? new Uint8Array(0);
          const slice = source.subarray(currentOffset, currentOffset + length);
          currentOffset += slice.length;
          return slice;
        },
        close() {},
        writeBytesSync(bytes: Uint8Array) { state.written.push(bytes.length); },
      };
    }
    delete() { this.exists = false; state.deleted(); }
  },
  Paths: { cache: "/cache", get availableDiskSpace() { return state.diskSpace; } },
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => `id-${++state.sequence}` }));
vi.mock("@/device-link/videoRangeCache", () => ({ adoptDownloadPrefix: state.adopt }));
vi.mock("@/device-link/peerFileCache", () => ({
  createPeerFileCache: async () => state.cache,
}));
vi.mock("@/auth/AuthContext", () => ({
  useAuth: () => ({
    isAuthenticated: state.isAuthenticated,
    user: { id: "a" },
    accountGeneration: state.accountGeneration,
  }),
}));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => ({
    connectionEpoch: state.connectionEpoch,
    status: state.status,
    invoke: state.rpc,
    openLink: state.open,
    getUserCloseEpoch: (deviceId: string) => deviceId === "device" ? state.userCloseEpoch : 0,
  }),
}));
vi.mock("@/config/env", () => ({
  DEVICE_LINK_API_BASE_URL: "https://example.test",
  getOfficialDeviceLinkApiBaseUrl: () => "https://example.test",
  getActiveMobileSessionRealm: () => state.realm,
  setDeviceLinkApiBaseOverride: () => {},
}));
vi.mock("@cindy/device-link", async (original) => ({
  ...(await original<typeof import("@cindy/device-link")>()),
  resolveDesktopIceServers: async () => [],
}));
vi.mock("@/device-link/peerFileRegistry", async (original) => {
  const actual = await original<typeof import("@/device-link/peerFileRegistry")>();
  return {
    ...actual,
    installPeerFileDownload: (callback: any) => {
      state.download = callback;
      return () => { state.download = undefined; };
    },
    installPeerInvoke: (callback: any) => {
      state.read = callback;
      return () => {
        state.read = undefined;
      };
    },
    installPeerUpload: (callback: any, available?: any) => {
      state.upload = callback;
      const unregister = actual.installPeerUpload(callback, available);
      return () => {
        state.upload = undefined;
        unregister();
      };
    },
    installPeerUploadProbe: () => () => {},
    installPeerReset: (callback: any) => {
      state.reset = callback;
      const unregister = actual.installPeerReset(callback);
      return () => {
        state.reset = undefined;
        unregister();
      };
    },
  };
});
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
const message = (value: unknown) =>
  state.props.onMessage({ nativeEvent: { data: JSON.stringify(value) } });
const read = () =>
  state.read("device", "file-browser:remote-op", [{ op: "readFile" }]);
const connect = () =>
  state.upload("device", "/unused", { size: 1, sha256: "a".repeat(64) });
const offers = () =>
  state.rpc.mock.calls.filter(([, , [r]]) => r.action === "offer");
const closes = () =>
  state.rpc.mock.calls.filter(([, , [r]]) => r.action === "close");
beforeEach(() => {
  vi.useFakeTimers();
  state.sequence = 0;
  state.diskSpace = 10 * 1024 ** 3;
  state.sessionBound = true;
  state.accountGeneration = 1;
  state.isAuthenticated = true;
  state.realm = "global";
  state.userCloseEpoch = 0;
  state.status = "online";
  state.connectionEpoch = 1;
  state.mounted = false;
  state.app = "active";
  state.commands = [];
  state.holdReceive = false;
  state.rejectReadOnClose = null;
  state.rangeFile = undefined;
  state.debug = false;
  state.written = [];
  state.uploadBytes = null;
  state.invokeHandler = null;
  state.log.mockClear();
  state.stats.mockReset().mockReturnValue(JSON.stringify({ path: "relay" }));
  state.deleted.mockClear();
  state.cache.read.mockReset().mockResolvedValue(null);
  state.cache.store.mockReset().mockResolvedValue(undefined);
  state.cache.prune.mockReset().mockResolvedValue(true);
  state.open.mockReset().mockResolvedValue(undefined);
  state.rpc
    .mockReset()
    .mockImplementation(async (_device, _channel, [request]) =>
      request.action === "caps"
        ? {
            version: 1,
            streaming: true,
            rangeReads: true,
            idleMs: 300_000,
            ...(state.sessionBound ? { sessionBound: true } : {}),
          }
        : request.action === "open"
          ? { ticket: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", size: 0, mimeType: "text/html", version: "a".repeat(64) }
        : { connection: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", sdp: "v=0" },
    );
  root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(PeerFileTransport)));
  act(() => message({ type: "ready" }));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

it("releases the business direct path on background before any timer can run", async () => {
  const bridge = createDirectRuntimeBridge();
  act(() => root.render(createElement(DirectLinkTransport, { bridge, enabled: true, owner: "a" })));
  act(() => message({ type: "ready" }));
  const closed = vi.fn();
  const session = bridge.runtime.create("first-send", {
    open() {}, message() {}, drained() {}, closed,
  });
  const offered = session.offer().catch(error => error.message);
  act(() => { state.app = "inactive"; state.change("inactive"); });
  expect(closed).not.toHaveBeenCalled();
  const lateMessage = state.props.onMessage;
  act(() => { state.app = "background"; state.change("background"); });
  expect(closed).toHaveBeenCalledWith("runtime-unavailable");
  expect(await offered).toBe("DIRECT_CHANNEL_CLOSED");
  act(() => lateMessage({ nativeEvent: { data: JSON.stringify({ type: "ready" }) } }));
  expect(() => bridge.runtime.create("late", { open() {}, message() {}, drained() {}, closed() {} }))
    .toThrow("DIRECT_RUNTIME_UNAVAILABLE");
  act(() => { state.app = "active"; state.change("active"); });
  act(() => message({ type: "ready" }));
  const restored = bridge.runtime.create("restored", { open() {}, message() {}, drained() {}, closed() {} });
  restored.close();
});

it("opens lazily, keeps negotiated connection idle and releases the host on background", async () => {
  expect(await read()).toBeNull();
  await vi.advanceTimersByTimeAsync(1000);
  expect(state.rpc).not.toHaveBeenCalled();
  expect(state.open).not.toHaveBeenCalled();
  await connect();
  expect(offers()[0][2][0].sessionBound).toBe(true);
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(closes()).toHaveLength(0);
  expect(await read()).toEqual({ ok: true, result: "preview" });
  expect(offers()).toHaveLength(1);
  act(() => { state.app = "inactive"; state.change("inactive"); });
  expect(await read()).toEqual({ ok: true, result: "preview" });
  act(() => { state.app = "background"; state.change("background"); vi.advanceTimersByTime(BACKGROUND_STOP_GRACE_MS - 1); });
  act(() => { state.app = "active"; state.change("active"); });
  expect(await read()).toEqual({ ok: true, result: "preview" });
  expect(offers()).toHaveLength(1);
  act(() => {
    state.app = "background";
    state.change("background");
    vi.advanceTimersByTime(BACKGROUND_STOP_GRACE_MS);
  });
  expect(closes()).toHaveLength(1);
  expect(state.read).toBeUndefined();
  act(() => {
    state.app = "active";
    state.change("active");
  });
  act(() => message({ type: "ready" }));
  expect(await read()).toBeNull();
  expect(offers()).toHaveLength(1);
  await connect();
  expect(offers()).toHaveLength(2);
});

it("keeps legacy idle expiry when the host has not advertised sessionBound", async () => {
  state.sessionBound = false;
  await connect();
  expect(offers()[0][2][0]).not.toHaveProperty("sessionBound");
  await vi.advanceTimersByTimeAsync(300_000);
  expect(closes()).toHaveLength(1);
  expect(await read()).toBeNull();
});

it.each(["idle", "offer", "receive"])("disposes on relay loss during %s and reconnects only on demand", async (phase) => {
  let answer!: (value: unknown) => void;
  const normal = state.rpc.getMockImplementation()!;
  if (phase === "offer") state.rpc.mockImplementation((...args) =>
    args[2][0].action === "offer" ? new Promise(resolve => { answer = resolve; }) : normal(...args));
  state.holdReceive = phase === "receive";
  const operation = phase === "receive" ? state.download("device", "url") : connect();
  const result = operation.then(() => "completed", (error: Error) => error.message);
  await vi.advanceTimersByTimeAsync(0);
  const oldProps = state.props;
  const queued = phase === "idle" ? undefined : state.download("device", "queued-url");
  const queuedResult = queued?.then(() => "completed", (error: Error) => error.message);
  act(() => {
    state.status = "reconnecting";
    root.render(createElement(PeerFileTransport));
  });
  expect(state.mounted).toBe(false);
  expect(state.download).toBeUndefined();
  expect(state.read).toBeUndefined();
  if (phase === "offer") answer({ connection: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", sdp: "v=0" });
  expect(await result).toBe(phase === "idle" ? "completed" : "FILE_PEER_CANCELLED");
  if (queuedResult) expect(await queuedResult).toBe("FILE_PEER_CANCELLED");
  const count = offers().length;
  act(() => oldProps.onMessage({ nativeEvent: { data: JSON.stringify({ type: "ready" }) } }));
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(state.download).toBeUndefined();
  expect(offers()).toHaveLength(count);
  act(() => {
    state.status = "online";
    state.connectionEpoch++;
    root.render(createElement(PeerFileTransport));
  });
  expect(state.download).toBeUndefined();
  act(() => message({ type: "ready" }));
  expect(await read()).toBeNull();
  expect(offers()).toHaveLength(count);
  state.rpc.mockImplementation(normal);
  await connect();
  expect(offers()).toHaveLength(count + 1);
});

it.each(["background", "reset", "owner-change", "abort"] as const)("guards a late host answer after %s during setup", async (cause) => {
  const normal = state.rpc.getMockImplementation()!;
  let answer!: (value: unknown) => void;
  state.rpc.mockImplementation((...args) =>
    args[2][0].action === "offer"
      ? new Promise((resolve) => {
          answer = resolve;
        })
      : normal(...args),
  );
  const controller = new AbortController();
  const transfer = cause === "background" ? connect() : state.download("device", "url", controller.signal);
  const cancelled = expect(transfer).rejects.toThrow("FILE_PEER_CANCELLED");
  await vi.advanceTimersByTimeAsync(0);
  expect(offers()).toHaveLength(1);
  act(() => {
    if (cause === "background") {
      state.app = "background";
      state.change("background");
      vi.advanceTimersByTime(BACKGROUND_STOP_GRACE_MS);
    } else if (cause === "owner-change") {
      state.accountGeneration++;
      root.render(createElement(PeerFileTransport));
    } else if (cause === "reset") state.reset("device");
    else controller.abort();
  });
  answer({ connection: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", sdp: "v=0" });
  await cancelled;
  expect(closes()).toHaveLength(cause === "owner-change" ? 0 : 1);
  if (cause === "abort" || cause === "reset")
    expect(state.commands.filter((c) => c.action === "close")).toHaveLength(1);
  expect(state.commands.some((c) => c.action === "answer")).toBe(false);
});

it("rebuilds only on demand after failure and ignores delayed closure of the old connection", async () => {
  await connect();
  const id = state.commands.find((c) => c.action === "offer").args[0];
  act(() => message({ type: "closed", connection: id }));
  expect(await read()).toBeNull();
  await connect();
  expect(offers()).toHaveLength(2);
  act(() => message({ type: "closed", connection: id }));
  expect(await read()).toEqual({ ok: true, result: "preview" });
  act(() => state.reset("device"));
  expect(await read()).toBeNull();
});

it.each([
  ["background", false], ["reset", false], ["abort", false],
  ["background", true], ["reset", true], ["abort", true],
  ["offline", false], ["offline", true],
] as const)("rejects and releases a file cancelled during cache store: %s, store fails=%s", async (cause, fails) => {
  let resume!: () => void;
  state.cache.store.mockImplementation(() => new Promise<void>((resolve, reject) => {
    resume = () => fails ? reject(new Error("cache unavailable")) : resolve();
  }));
  const controller = new AbortController();
  const pending = state.download("device", "url", controller.signal, 1,
    { size: 0, mimeType: "text/html", version: "a".repeat(64) });
  const cancelled = expect(pending).rejects.toThrow("FILE_PEER_CANCELLED");
  await vi.waitFor(() => expect(state.cache.store).toHaveBeenCalledTimes(1));
  act(() => {
    if (cause === "background") {
      state.app = "background";
      state.change("background");
      vi.advanceTimersByTime(BACKGROUND_STOP_GRACE_MS);
    } else if (cause === "offline") {
      state.status = "reconnecting";
      root.render(createElement(PeerFileTransport));
    } else if (cause === "reset") state.reset("device");
    else controller.abort();
  });
  resume();
  await cancelled;
  expect(state.deleted).toHaveBeenCalledTimes(1);
});

it.each([
  ["webrtc", false], ["webrtc", true], ["stream", false], ["stream", true],
] as const)("closes once on storage fallback over %s (reuse=%s)", async (transport, reuse) => {
  const stream = transport === "stream";
  const off = installPeerStreamTransport(() => stream);
  const normal = state.rpc.getMockImplementation()!;
  const size = 4;
  const remote = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  state.rpc.mockImplementation(async (...args) => {
    const request = args[2][0];
    const reply = await normal(...args);
    if (request.action === "caps") return { ...reply, streamTransport: stream };
    if (request.action === "open") return { ...reply, size };
    return reply;
  });
  try {
    if (reuse) await connect();
    state.diskSpace = PEER_FILE_DISK_RESERVE_BYTES + 2 * size - 1;
    expect(await state.download("device", "url")).toBeNull();
    expect(state.log).toHaveBeenCalledWith("debug", "files", "direct transfer skipped",
      expect.objectContaining({ reason: "storage", size }));
    expect(state.written).toEqual([]);
    expect(state.cache.store).not.toHaveBeenCalled();
    expect(state.rpc.mock.calls.filter(([, , [r]]) => r.action === (stream ? "stream-open" : "offer"))).toHaveLength(1);
    expect.soft(closes().map(([device, , [r]]) => [device, r.connection])).toEqual([["device", remote]]);
    const localCloses = state.commands.filter((c) => c.action === "close");
    expect(localCloses.map((c) => c.args[0])).toEqual(stream ? [] : [state.commands.find((c) => c.action === "offer").args[0]]);
    expect(await read()).toBeNull();
    if (stream) {
      state.sequence = 0;
      state.rpc.mockImplementation(normal);
      await connect();
      expect(offers()).toHaveLength(1);
    }
  } finally { off(); }
});

it.each(["reset", "abort", "peer-closed"] as const)("respects %s during receive", async (cause) => {
  state.holdReceive = true;
  const controller = new AbortController();
  const transfer = state.download("device", "url", controller.signal);
  const result = cause === "peer-closed" ? expect(transfer).resolves.toBeNull() : expect(transfer).rejects.toThrow("FILE_PEER_CANCELLED");
  await vi.advanceTimersByTimeAsync(0);
  const receive = state.commands.find((c) => c.action === "receive");
  const id = receive.args[0];
  if (cause === "reset") {
    state.reset("device");
    message({ type: "reply", id: receive.id, ok: false });
  } else if (cause === "abort") controller.abort();
  else message({ type: "closed", connection: id });
  await result;
  expect(closes()).toHaveLength(cause === "reset" ? 0 : 1);
  expect(state.commands.filter((c) => c.action === "close").map((c) => c.args[0])).toEqual([id]);
});

it("falls back once per image when the peer probe stalls, without opening a late stream", async () => {
  const prepared = { size: 508321, mimeType: "image/png", transferRequired: true, ossKey: "" };
  const fallback = vi.fn(async () => ({ ...prepared, transferRequired: false, ossKey: "fallback" }));
  const start = Date.now();
  const times: number[] = [];
  state.rpc.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve({
    version: 1, streaming: true, streamTransport: true,
  }), 29_927)));
  const load = (url: string) => readDeviceFile({
    prepare: async () => prepared,
    peer: metadata => state.download("device", url, undefined, 1, metadata),
    fallback,
  }).then(result => { times.push(Date.now() - start); return result; });
  const results = Promise.all([load("one.png"), load("two.png")]);
  await vi.advanceTimersByTimeAsync(29_927);
  expect(times).toEqual([5000, 5000]);
  await expect(results).resolves.toMatchObject([{ ossKey: "fallback" }, { ossKey: "fallback" }]);
  expect(fallback).toHaveBeenCalledTimes(2);
  expect(state.rpc).toHaveBeenCalledOnce();
  expect(() => state.rpc.mock.calls[0][3].preSend()).toThrow("FILE_PEER_CANCELLED");
  expect(state.commands).toHaveLength(0);
});

it("releases a cancelled image probe immediately without penalizing the next read", async () => {
  const abort = new AbortController();
  const image = { size: 508321, mimeType: "image/png" };
  state.rpc.mockImplementationOnce(() => new Promise(() => {}));
  const cancelled = state.download("device", "one", abort.signal, 1, image);
  await vi.advanceTimersByTimeAsync(0);
  expect(state.rpc).toHaveBeenCalledOnce();
  abort.abort();
  await expect(cancelled).rejects.toThrow("FILE_PEER_CANCELLED");
  await expect(state.download("device", "two", undefined, 2, image)).resolves.toBeTruthy();
  expect(offers()).toHaveLength(1);
});

it("opens a verified cached file while the connection is still receiving another file", async () => {
  state.holdReceive = true;
  const transfer = state.download("device", "large");
  await vi.advanceTimersByTimeAsync(0);
  const receive = state.commands.find(c => c.action === "receive");
  const cached = { ossKey: "", size: 5, mimeType: "text/plain", version: "a".repeat(64) };
  state.cache.read.mockResolvedValueOnce(cached);
  const calls = state.rpc.mock.calls.length;
  const hit = await state.download("device", "cached", undefined, 1, cached);
  expect(hit).toBe(cached);
  expect(state.rpc).toHaveBeenCalledTimes(calls);
  message({ type: "reply", id: receive.id, ok: true });
  await expect(transfer).resolves.toMatchObject({ size: 0 });
  expect(closes()).toHaveLength(0);
});

it("returns a cache hit without reserving space for another transfer", async () => {
  const cached = { ossKey: "", size: 5, mimeType: "text/html" };
  state.cache.read.mockResolvedValue(cached);
  expect(await state.download("device", "url", undefined, 1, cached)).toBe(cached);
  expect(state.cache.prune).not.toHaveBeenCalled();
  expect(state.open).not.toHaveBeenCalled();
});

it("releases a cache hit invalidated just before its promise resumes", async () => {
  const { recordPeerMedia } = await import("@/device-link/peerFileRegistry");
  const cached = { ossKey: "", size: 5, mimeType: "text/html" };
  const dispose = vi.fn();
  state.cache.read.mockImplementation(async () => {
    recordPeerMedia(cached, "/cached-copy", dispose);
    state.reset("device");
    return cached;
  });
  await expect(state.download("device", "url")).rejects.toThrow("FILE_PEER_CANCELLED");
  expect(dispose).toHaveBeenCalledOnce();
  expect(state.open).not.toHaveBeenCalled();
});

it.each([
  { rateKiB: 4, remainingKiB: 257, fallback: true },
  { rateKiB: 32, remainingKiB: 257, fallback: false },
  { rateKiB: 4, remainingKiB: 256, fallback: false },
])("checks sustained $rateKiB KiB/s with $remainingKiB KiB remaining after 15 seconds", async ({ rateKiB, remainingKiB, fallback }) => {
  state.holdReceive = true;
  const size = (15 * rateKiB + remainingKiB) * 1024;
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((...args) => args[2][0].action === "open"
    ? Promise.resolve({ ticket: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", size, mimeType: "text/html" })
    : normal(...args));
  const controller = new AbortController();
  const progress = vi.fn();
  const settled = vi.fn();
  const transfer = state.download("device", "url", controller.signal, undefined, undefined, progress);
  void transfer.then(settled, settled);
  try {
    await vi.advanceTimersByTimeAsync(0);
    const receive = state.commands.find(c => c.action === "receive");
    const bytes = rateKiB * 1024;
    const chunk = Buffer.alloc(bytes).toString("base64");
    for (let second = 0; second < 15; second++) {
      act(() => message({ type: "write", id: `write-${second}`, args: [receive.args[0], second * bytes, chunk] }));
      expect(progress).toHaveBeenLastCalledWith((second + 1) * bytes, size);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
    }
    if (fallback) {
      expect(settled).toHaveBeenCalledWith(null);
      expect(state.log).toHaveBeenCalledWith("debug", "files", "slow transfer fallback", expect.objectContaining({ reason: "slow" }));
      expect(closes()).toHaveLength(1);
    } else {
      expect(settled).not.toHaveBeenCalled();
      expect(closes()).toHaveLength(0);
    }
  } finally {
    controller.abort();
    await transfer.catch(() => {});
  }
});

it.each(["unknown", "timeout", "route-change", "debug-enabled"])("samples paths after %s without interrupting progress, then detects a stall", async (initial) => {
  state.holdReceive = true;
  state.debug = initial === "debug-enabled";
  const started = Date.now();
  if (initial === "route-change") {
    state.stats.mockImplementation(() => JSON.stringify({
      path: Date.now() - started < 8000 ? "direct" : "relay",
    }));
  } else {
    state.stats.mockReturnValueOnce(initial === "timeout" ? undefined : JSON.stringify({ path: "unknown" }));
  }
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((...args) => args[2][0].action === "open"
    ? Promise.resolve({ ticket: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", size: 100_000, mimeType: "text/html" })
    : normal(...args));
  const controller = new AbortController();
  let settled = false;
  const progress = vi.fn(() => { throw new Error('observer'); });
  const transfer = state.download("device", "url", controller.signal, undefined, undefined, progress).then((result: unknown) => {
    settled = true;
    return result;
  });
  void transfer.catch(() => {});
  try {
    await vi.advanceTimersByTimeAsync(0);
    const receive = state.commands.find((c) => c.action === "receive");
    expect(receive).toBeDefined();
    expect(progress).toHaveBeenLastCalledWith(0, 100_000);
    act(() => message({ type: 'write', id: 'bad-offset', args: [receive.args[0], 2, 'YQ=='] }));
    expect(progress).toHaveBeenCalledOnce();
    for (let offset = 0; offset < 75; offset++) {
      act(() => message({ type: "write", id: `write-${offset}`, args: [receive.args[0], offset, "YQ=="] }));
      expect(progress).toHaveBeenLastCalledWith(offset + 1, 100_000);
      await vi.advanceTimersByTimeAsync(1000);
      expect(settled).toBe(false);
    }
    await vi.advanceTimersByTimeAsync(15_000);
    expect(settled).toBe(true);
    expect(await transfer).toBeNull();
    expect(state.stats.mock.calls.length).toBeGreaterThan(1);
    expect(state.log).toHaveBeenCalledWith("debug", "files", "slow transfer fallback", expect.objectContaining({ reason: "stalled", path: "relay" }));
    expect(state.log.mock.calls.some((c) => c[2] === "direct transfer progress")).toBe(state.debug);
    expect(state.deleted).toHaveBeenCalledOnce();
    expect(closes()).toHaveLength(1);
    expect(state.commands.filter((c) => c.action === "close")).toHaveLength(1);
    const samples = state.stats.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(state.stats).toHaveBeenCalledTimes(samples);
  } finally {
    controller.abort();
    await transfer.catch(() => {});
  }
});

it("cools down queued downloads after an initial write followed by silence", async () => {
  state.holdReceive = true;
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((...args) => args[2][0].action === "open"
    ? Promise.resolve({ ticket: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", size: 1024 * 1024, mimeType: "text/html" })
    : normal(...args));
  const settled = vi.fn();
  const queue = [1, 2, 3].map(n => state.download("device", `file-${n}`).then(settled));
  const results = Promise.allSettled(queue);
  await vi.advanceTimersByTimeAsync(1000);
  const receive = state.commands.find(c => c.action === "receive");
  act(() => message({ type: "write", id: "initial", args: [receive.args[0], 0, Buffer.alloc(65536).toString("base64")] }));
  await vi.advanceTimersByTimeAsync(15999);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toHaveBeenCalledTimes(3);
  await results;
  expect(settled.mock.calls).toEqual([[null], [null], [null]]);
  expect(state.commands.filter(c => c.action === "receive")).toHaveLength(1);
  expect(state.log).toHaveBeenCalledWith("debug", "files", "slow transfer fallback", expect.objectContaining({ reason: "stalled" }));
});

it.each(["alone", "queued", "pending read"])("finishes a slow playback range while bytes keep arriving (%s)", async mode => {
  const queued = mode !== "alone";
  let pendingRead: Promise<unknown> | undefined;
  state.holdReceive = true;
  const size = 1024 * 1024, version = "a".repeat(64);
  state.rangeFile = { ticket: "b".repeat(36), size, mimeType: "video/mp4", version };
  const range = { start: size, end: 2 * size - 1, version };
  const progress = vi.fn();
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((...args) => args[2][0].action === "open"
    ? Promise.resolve({ ticket: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", size, mimeType: "text/html" })
    : normal(...args));
  const download = queued && state.download("device", "url");
  await vi.advanceTimersByTimeAsync(0);
  const pending = state.download("device", "video", undefined, undefined, undefined, progress, range);
  await vi.advanceTimersByTimeAsync(0);
  if (queued) {
    const first = state.commands.find(c => c.action === "receive");
    const bytes = 20 * 1024;
    const chunk = Buffer.alloc(bytes).toString("base64");
    for (let second = 0; second < 15; second++) {
      if (mode === "pending read" && second === 13) {
        state.invokeHandler = () => new Promise((_, reject) => { state.rejectReadOnClose = reject; });
        pendingRead = read();
        await vi.advanceTimersByTimeAsync(0);
        state.invokeHandler = null;
      }
      act(() => message({ type: "write", id: `write-${second}`, args: [first.args[0], second * bytes, chunk] }));
      await vi.advanceTimersByTimeAsync(1000);
    }
    await expect(download).resolves.toBeNull();
    if (mode === "pending read") await expect(pendingRead).resolves.toBeNull();
    expect(state.log).toHaveBeenCalledWith("debug", "files", "slow transfer fallback", expect.objectContaining({ reason: "slow" }));
  }
  const receive = state.commands.filter(c => c.action === "receive")[queued ? 1 : 0];
  expect(receive).toBeDefined();
  for (let offset = 0; offset < size; offset += 20 * 1024) {
    const bytes = Math.min(20 * 1024, size - offset);
    const chunk = Buffer.alloc(bytes).toString("base64");
    act(() => message({ type: "write", id: `range-${offset}`, args: [receive.args[0], offset, chunk] }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(progress).toHaveBeenLastCalledWith(offset + bytes, size);
  }
  act(() => message({ type: "reply", id: receive.id, ok: true, result: null }));
  await expect(pending).resolves.toMatchObject({ size, version });
});

it.each(["resume", "near-end", "slow", "changed", "revoked", "offline", "twice", "cancelled"])("recovers only a matching interrupted mobile stream once (%s)", async mode => {
  const delayed = mode === "near-end" || mode === "slow";
  const size = delayed ? (64 + 64 + 64 + 256) * 1024 + Number(mode === "slow") : 256 * 1024;
  const version = "a".repeat(64), abort = new AbortController();
  const ranges: unknown[] = [], progress: number[] = [];
  let disconnected = false, opens = 0;
  const off = installPeerStreamTransport(() => mode !== "offline" || !disconnected, () => "direct", () => 320);
  state.rpc.mockImplementation(async (_device, _channel, [request]) => {
    if (request.action === "caps") return { version: 1, streaming: true, sessionBound: true, rangeReads: true, streamTransport: true };
    if (request.action === "stream-open") return { connection: String(++opens).repeat(36) };
    if (request.action === "open") return { ticket: "a".repeat(36), version, size, mimeType: "video/mp4" };
    if (request.action === "stream-rpc") {
      const range = JSON.parse(request.payload).args[0].range;
      ranges.push(range);
      return JSON.stringify({ ok: true, result: { ticket: "b".repeat(36), size: size - range.start,
        mimeType: "video/mp4", version: mode === "changed" ? "f".repeat(64) : version } });
    }
    if (request.action === "stream-read") {
      if ((!disconnected && request.offset === 65536) || (disconnected && mode === "twice")) {
        disconnected = true;
        if (mode === "cancelled") abort.abort();
        throw Object.assign(new Error("interrupted"), { code: mode === "revoked" ? "ACCESS_REVOKED" : "DEVICE_OFFLINE" });
      }
      if (delayed && request.ticket === "b".repeat(36)) {
        if (request.offset === 65536) await new Promise(resolve => setTimeout(resolve, 14500));
        if (request.offset >= 131072) await new Promise(resolve => setTimeout(resolve, 15500));
      }
      const remaining = size - (request.ticket === "b".repeat(36) ? 65536 : 0) - request.offset;
      return Buffer.alloc(Math.min(request.maxBytes, remaining), 7).toString("base64");
    }
    return { ok: true };
  });
  try {
    const job = state.download("device", "cindy-file://unit/resume.mp4", abort.signal, 1, undefined, (n: number) => progress.push(n));
    if (mode === "cancelled") {
      await expect(job).rejects.toThrow("FILE_PEER_CANCELLED");
      expect(opens).toBe(1);
      return;
    }
    if (delayed) await vi.advanceTimersByTimeAsync(16000);
    const result = await job;
    if (mode === "slow")
      expect(state.log).toHaveBeenCalledWith("debug", "files", "slow transfer fallback", expect.objectContaining({ reason: "slow" }));
    if (mode === "resume" || mode === "near-end") {
      expect(result).toMatchObject({ size, version });
      expect(state.written.reduce((sum, n) => sum + n, 0)).toBe(size);
      expect(progress).toEqual([...progress].sort((a, b) => a - b));
    } else expect(result).toBeNull();
    if (mode === "revoked" || mode === "offline") {
      expect(ranges).toEqual([]);
      expect(opens).toBe(1);
    } else {
      expect(ranges).toEqual([{ start: 65536, end: size - 1, version }]);
      expect(opens).toBe(2);
    }
  } finally { off(); }
});

it.each(["gives way", "interrupted", "cancelled"])("keeps a large download that is %s and continues only the missing part", async mode => {
  const MB = 1024 * 1024, size = 16 * MB, version = "a".repeat(64), key = `${"d".repeat(64)}-${version}-${size}`;
  const metadata = { ossKey: "", size, mimeType: "application/zip", version, yieldsToReads: true };
  const off = installPeerStreamTransport(() => true, () => "direct", () => 5);
  const abort = new AbortController();
  const opened: string[] = [];
  let preview: Promise<unknown> | undefined;
  let partial = false;
  state.adopt.mockReset().mockImplementation(() => { partial = true; return true; });
  Object.assign(state.cache, {
    partialKey: vi.fn(async (_device: string, _url: string, file: { size: number }) => file.size === size ? key : undefined),
    hasPartial: vi.fn(() => partial),
    resumeDownload: vi.fn(async (_device, _url, _file, _active, _fetch, _progress, turn) => {
      await turn(async () => { opened.push("range"); });
      return { ossKey: "", size, mimeType: "application/zip", version };
    }),
  });
  state.rpc.mockImplementation(async (_device, _channel, [request]) => {
    if (request.action === "caps") return { version: 1, streaming: true, sessionBound: true, rangeReads: true, streamTransport: true };
    if (request.action === "stream-open") return { connection: "c".repeat(36) };
    if (request.action === "open") {
      const small = request.url.endsWith("preview.png");
      opened.push(small ? "preview" : "download");
      return { ticket: (small ? "b" : "a").repeat(36), version, size: small ? 4 : size, mimeType: small ? "image/png" : "application/zip" };
    }
    if (request.action === "stream-read") {
      const total = request.ticket === "b".repeat(36) ? 4 : size;
      if (total === size && request.offset >= 6 * MB) {
        if (mode === "cancelled") abort.abort();
        if (mode !== "gives way") throw Object.assign(new Error("interrupted"), { code: "DEVICE_OFFLINE" });
        preview ??= state.download("device", "cindy-file://unit/preview.png", undefined, 2);
      }
      return Buffer.alloc(Math.max(0, Math.min(request.maxBytes, total - request.offset)), 7).toString("base64");
    }
    return { ok: true };
  });
  try {
    const job = state.download("device", "cindy-file://unit/big.zip", abort.signal, 1, metadata);
    if (mode === "cancelled") await expect(job).rejects.toThrow("FILE_PEER_CANCELLED");
    else expect(await job).toMatchObject({ size, version });
    await preview;
    expect(state.adopt).toHaveBeenCalledExactlyOnceWith(key, "/staging");
    expect(opened).toEqual({
      "gives way": ["download", "preview", "range"], interrupted: ["download", "range"], cancelled: ["download"],
    }[mode]);
  } finally {
    off();
    for (const name of ["partialKey", "hasPartial", "resumeDownload"]) delete state.cache[name];
  }
});

it.each([false, true])("downloads over the Agent-Net session when the computer offers stream transport, without WebRTC (range=%s)", async (range) => {
  const off = installPeerStreamTransport((device) => device === "device");
  const size = 300 * 1024, block = 256 * 1024;
  state.diskSpace = PEER_FILE_DISK_RESERVE_BYTES + 2 * size;
  state.rpc.mockImplementation(async (_device, _channel, [request]) => {
    if (request.action === "caps") return { version: 1, streaming: true, idleMs: 300_000, sessionBound: true, streamTransport: true, rangeReads: true };
    if (request.action === "stream-open") return { connection: "cccccccc-cccc-cccc-cccc-cccccccccccc" };
    if (request.action === "open") return { ticket: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", size, mimeType: "video/mp4", version: "a".repeat(64) };
    if (request.action === "stream-rpc") return JSON.stringify({ ok: true, result: { ticket: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", size, mimeType: "video/mp4", version: "a".repeat(64) } });
    if (request.action === "stream-read") {
      expect(request).toMatchObject({ connection: "cccccccc-cccc-cccc-cccc-cccccccccccc", ticket: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" });
      const length = request.offset >= size ? 0 : Math.min(request.maxBytes, size - request.offset);
      return Buffer.alloc(length, request.offset % 251).toString("base64");
    }
    return { ok: true };
  });
  try {
    const progress = vi.fn(), started = vi.fn();
    const result = await state.download("device", "cindy-file://unit/video.mp4", undefined, 1, undefined, progress, range ? { start: 0, end: size - 1, version: "a".repeat(64) } : undefined, started);
    expect(started).toHaveBeenCalledTimes(range ? 1 : 0);
    expect(progress.mock.calls).toEqual([[0, size], [block, size], [size, size]]);
    expect(result).toMatchObject({ size, mimeType: "video/mp4" });
    expect(offers()).toHaveLength(0);
    expect(state.commands.filter((command) => ["offer", "answer", "receive"].includes(command.action))).toEqual([]);
    const reads = state.rpc.mock.calls.filter(([, , [r]]) => r.action === "stream-read").map(([, , [r]]) => [r.offset, r.maxBytes]);
    expect(reads).toEqual([[0, block], [block, size - block], [size, 1]]);
    expect(state.written).toEqual([block, size - block]);
    expect(closes()).toHaveLength(0);
  } finally { off(); }
});

it.each([
  ["relay" as const, 2, null],
  ["direct" as const, 4, 10],
  ["direct" as const, 2, 320],
])("starts mobile stream-read on %s with %d blocks at %s ms RTT", async (routePath, expectedMaxInFlight, rtt) => {
  const off = installPeerStreamTransport(
    (device) => device === "device",
    () => routePath,
    () => rtt,
  );
  const block = 256 * 1024;
  const size = 8 * block;
  let activeReads = 0;
  let maxInFlight = 0;
  let gateOpen = false;
  const pendingReads: Array<() => void> = [];
  state.rpc.mockImplementation(async (_device, _channel, [request]) => {
    if (request.action === "caps") return { version: 1, streaming: true, idleMs: 300_000, sessionBound: true, streamTransport: true, rangeReads: true };
    if (request.action === "stream-open") return { connection: "cccccccc-cccc-cccc-cccc-cccccccccccc" };
    if (request.action === "open") return { ticket: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", size, mimeType: "video/mp4", version: "a".repeat(64) };
    if (request.action === "stream-read") {
      activeReads += 1;
      maxInFlight = Math.max(maxInFlight, activeReads);
      try {
        if (!gateOpen) {
          await new Promise<void>((resolve) => {
            pendingReads.push(resolve);
          });
        }
        const length = request.offset >= size ? 0 : Math.min(request.maxBytes, size - request.offset);
        return Buffer.alloc(length, request.offset % 251).toString("base64");
      } finally {
        activeReads -= 1;
      }
    }
    return { ok: true };
  });
  try {
    const download = state.download("device", "cindy-file://unit/pipelined.mp4");
    await vi.waitFor(() => expect(pendingReads.length).toBe(expectedMaxInFlight));
    await Promise.resolve();
    expect(pendingReads.length).toBe(expectedMaxInFlight);
    if (rtt === 320) {
      pendingReads.shift()!();
      await vi.waitFor(() => expect(pendingReads.length).toBe(6));
    }
    gateOpen = true;
    for (const release of pendingReads.splice(0)) release();
    const result = await download;
    expect(result).toMatchObject({ size, mimeType: "video/mp4" });
    expect(maxInFlight).toBe(rtt === 320 ? 6 : expectedMaxInFlight);
    if (rtt === 320) {
      expect(state.written.slice(0, 3)).toEqual([65536, 65536, 262144]);
      expect(state.written.reduce((sum, bytes) => sum + bytes, 0)).toBe(size);
      const reads = state.rpc.mock.calls.filter(([, , [r]]) => r.action === "stream-read");
      expect(reads.at(-1)?.[2][0]).toMatchObject({ offset: size, maxBytes: 1 });
    }
  } finally {
    gateOpen = true;
    for (const release of pendingReads.splice(0)) release();
    off();
  }
});

it.each([
  ["direct", 3, 4, "abort"],
  ["relay", 5, 4, "abort"],
  ["relay", 5, 1, "abort at EOF"],
  ["direct", 3, 4, "stall"],
  ["relay", 5, 4, "reset"],
  ["direct", 3, 4, "complete"],
  ["relay", 5, 4, "complete"],
] as const)("checks queued %s stream reads at dispatch (%i busy slots, %i blocks, %s)", async (path, busy, blocks, outcome) => {
  const block = 256 * 1024;
  const size = blocks * block;
  const version = "a".repeat(64);
  const range = path === "relay" ? { start: 0, end: size - 1, version } : undefined;
  const file = { ticket: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", size, mimeType: "video/mp4", version };
  const slots = Array.from({ length: busy }, () => Promise.withResolvers<void>());
  const replies = Promise.withResolvers<void>();
  const sent: number[] = [];
  const closed = vi.fn();
  const session: SessionHandle = {
    bufferedAmount: 0, closedReason: null, open: async () => ({}),
    accept: vi.fn(), reject: vi.fn(), close: vi.fn(), presence: vi.fn(), respond: vi.fn(),
    push: vi.fn(), dispose: vi.fn(), cancelRequest: vi.fn(),
    async request(channel, [arg]) {
      const ok = (result: unknown) => ({ ok: true as const, result: { ok: true, result } });
      if (channel === "file-browser:remote-op") {
        await slots[arg as number]!.promise;
        return ok(null);
      }
      const request = parseFilePeerRequest(arg);
      if (request.action === "caps") return ok({ version: 1, streaming: true, idleMs: 300_000, sessionBound: true, streamTransport: true, rangeReads: true });
      if (request.action === "stream-open") return ok({ connection: "cccccccc-cccc-cccc-cccc-cccccccccccc" });
      if (request.action === "open") return ok(file);
      if (request.action === "stream-rpc") {
        expect(JSON.parse(request.payload).args[0].range).toEqual(range);
        return ok(JSON.stringify({ ok: true, result: file }));
      }
      if (request.action === "close") return ok(closed());
      if (request.action !== "stream-read") throw new Error(request.action);
      sent.push(request.offset);
      await replies.promise;
      return ok(Buffer.alloc(Math.min(request.maxBytes, size - request.offset)).toString("base64"));
    },
  };
  const links = new AgentNetSessionLinks({
    session: () => session, connectionEpoch: () => 1, selfDeviceId: () => "mobile", path: () => path,
    log: { info() {}, debug() {}, warn() {}, error() {} },
  });
  const off = installPeerStreamTransport(() => true, () => path);
  state.rpc.mockImplementation(async (device, channel, args, options) => {
    const reply = await links.invoke(device, { channel, args }, 60_000, options);
    if (!reply.ok) throw new Error(reply.error.message);
    return reply.result;
  });
  const occupied = slots.map((_, i) => links.invoke("device", { channel: "file-browser:remote-op", args: [i] }, 60_000));
  try {
    const controller = new AbortController();
    const progress = vi.fn();
    const download = (signal?: AbortSignal) => state.download("device", "cindy-file://unit/queued.mp4", signal, 1, undefined, progress, range);
    const pending = download(controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    const initial = Array.from({ length: 6 - busy }, (_, i) => i * block);
    expect(sent).toEqual(initial);
    const reads = state.rpc.mock.calls.filter(([, , [r]]) => r.action === "stream-read");
    expect(reads.map(([, , [r]]) => r.offset)).toEqual([...initial, initial.length * block]);
    if (outcome === "complete") {
      slots[0]!.resolve();
      replies.resolve();
      await expect(pending).resolves.toMatchObject({ size });
      expect(sent).toEqual([0, block, 2 * block, 3 * block, size]);
      expect(state.written).toEqual([block, block, block, block]);
      expect(progress.mock.calls.map(([written]) => written)).toEqual([0, block, 2 * block, 3 * block, size]);
      return;
    }
    if (outcome === "stall") {
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(pending).resolves.toBeNull();
    } else if (outcome === "reset") {
      resetMobilePeer("device");
    } else {
      if (outcome === "abort at EOF") slots[0]!.resolve();
      controller.abort();
      await expect(pending).rejects.toThrow("FILE_PEER_CANCELLED");
    }
    if (outcome !== "abort at EOF") slots[0]!.resolve();
    await vi.advanceTimersByTimeAsync(0);
    const beforeReplies = [...sent];
    if (outcome !== "reset") expect(closed).toHaveBeenCalled();
    replies.resolve();
    if (outcome === "reset") await expect(pending).rejects.toThrow("FILE_PEER_CANCELLED");
    await vi.advanceTimersByTimeAsync(0);
    expect(beforeReplies).toEqual(initial);
    expect(sent).toEqual(initial);
    expect(state.written).toEqual([]);
    if (outcome === "abort") await expect(download()).resolves.toMatchObject({ size });
  } finally {
    slots.forEach(slot => slot.resolve());
    replies.resolve();
    await Promise.all(occupied);
    links.stop();
    off();
  }
});

it("keeps the playback window at two blocks when the path is unknown", () => {
  const unknown = createMediaReadWindow(null);
  for (let i = 0; i < 8; i++) unknown.observe(300);
  expect(unknown.limit).toBe(2);
});

it.each([
  ["image/jpeg", 6, 12, 120], ["application/pdf", 6, 12, 120], ["application/pdf", 6, 21, 120],
  ["image/jpeg", 2, 12, 5000], ["application/pdf", 2, 12, 5000], ["application/pdf", 2, 21, 5000],
] as const)(
  "bounds relay reads by measured speed and preserves ordered writes (%s, peak %i, %i blocks, %i ms)",
  async (mimeType, peak, count, blockMs) => {
    const off = installPeerStreamTransport(() => true, () => "relay");
    const block = 256 * 1024;
    const size = count * block + 23;
    const offsets: number[] = [];
    let active = 0, max = 0;
    state.rpc.mockImplementation(async (_device, _channel, [request]) => {
      if (request.action === "caps") return { version: 1, streaming: true, idleMs: 300_000, sessionBound: true, streamTransport: true };
      if (request.action === "stream-open") return { connection: "cccccccc-cccc-cccc-cccc-cccccccccccc" };
      if (request.action === "open") return { ticket: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", size, mimeType, version: "a".repeat(64) };
      if (request.action !== "stream-read") return { ok: true };
      offsets.push(request.offset);
      if (request.offset === size) return "";
      max = Math.max(max, ++active);
      await new Promise(resolve => setTimeout(resolve, request.offset % (block * 2) ? blockMs * 2 / 3 : blockMs));
      active--;
      return Buffer.alloc(Math.min(request.maxBytes, size - request.offset)).toString("base64");
    });
    try {
      const pending = state.download("device", "cindy-file://unit/original");
      await vi.advanceTimersByTimeAsync(blockMs / 2);
      expect(offsets).toEqual([0, block]);
      await vi.advanceTimersByTimeAsync(count * blockMs);
      expect(await pending).toMatchObject({ size, mimeType });
      expect(max).toBe(peak);
      expect(offsets).toEqual([...Array.from({ length: count + 1 }, (_, i) => i * block), size]);
      expect(state.written).toEqual([...Array(count).fill(block), 23]);
    } finally { off(); }
  },
);

it.each(["", "AQ=="])("overlaps the EOF check with the last large relay blocks and validates its response %j", async eof => {
  const off = installPeerStreamTransport(() => true, () => "relay");
  const block = 256 * 1024;
  const size = 16 * block;
  const body = Buffer.alloc(block).toString("base64");
  const eofAt: number[] = [];
  state.rpc.mockImplementation(async (_device, _channel, [request]) => {
    if (request.action === "caps") return { version: 1, streaming: true, idleMs: 300_000, sessionBound: true, streamTransport: true };
    if (request.action === "stream-open") return { connection: "cccccccc-cccc-cccc-cccc-cccccccccccc" };
    if (request.action === "open") return { ticket: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", size, mimeType: "application/octet-stream", version: "a".repeat(64) };
    if (request.action !== "stream-read") return { ok: true };
    if (request.offset < size) return body;
    eofAt.push(state.written.length);
    return eof;
  });
  try {
    const pending = state.download("device", "cindy-file://unit/binary");
    await vi.advanceTimersByTimeAsync(100);
    if (eof) expect(await pending).toBeNull();
    else expect(await pending).toMatchObject({ size });
    expect(eofAt).toEqual([10]);
    expect(state.written).toEqual(Array(16).fill(block));
  } finally { off(); }
});

it("adjusts mobile stream-read pipelining dynamically when route switches between direct and relay", async () => {
  let routePath: "direct" | "relay" = "direct";
  let pathReads = 0;
  const off = installPeerStreamTransport(
    (device) => device === "device",
    () => {
      pathReads += 1;
      return routePath;
    },
  );
  const block = 256 * 1024;
  const blocks = 10;
  const size = blocks * block;
  let gateOpen = false;
  const pendingReads: Array<() => void> = [];
  const issuedOffsets: number[] = [];
  state.rpc.mockImplementation(async (_device, _channel, [request]) => {
    if (request.action === "caps") return { version: 1, streaming: true, idleMs: 300_000, sessionBound: true, streamTransport: true, rangeReads: true };
    if (request.action === "stream-open") return { connection: "cccccccc-cccc-cccc-cccc-cccccccccccc" };
    if (request.action === "open") return { ticket: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", size, mimeType: "video/mp4", version: "a".repeat(64) };
    if (request.action === "stream-read") {
      issuedOffsets.push(request.offset);
      if (!gateOpen) {
        await new Promise<void>((resolve) => {
          pendingReads.push(resolve);
        });
      }
      const length = request.offset >= size ? 0 : Math.min(request.maxBytes, size - request.offset);
      return Buffer.alloc(length, request.offset % 251).toString("base64");
    }
    return { ok: true };
  });
  try {
    const download = state.download("device", "cindy-file://unit/pipelined-switch.mp4");
    await vi.waitFor(() => expect(pendingReads.length).toBe(4));
    expect(pathReads).toBe(1);
    expect(issuedOffsets).toEqual([0, block, 2 * block, 3 * block]);

    routePath = "relay";
    pendingReads.shift()!();
    await vi.waitFor(() => expect(pathReads).toBe(2));
    expect(pendingReads.length).toBe(3);
    expect(issuedOffsets.length).toBe(4);
    expect(state.written).toEqual([block]);

    pendingReads.shift()!();
    await vi.waitFor(() => expect(pathReads).toBe(3));
    expect(pendingReads.length).toBe(2);
    expect(issuedOffsets.length).toBe(4);
    expect(state.written).toEqual([block, block]);

    pendingReads.shift()!();
    await vi.waitFor(() => expect(pathReads).toBe(4));
    expect(pendingReads.length).toBe(2);
    expect(issuedOffsets).toEqual([0, block, 2 * block, 3 * block, 4 * block]);
    expect(state.written).toEqual([block, block, block]);

    routePath = "direct";
    pendingReads.shift()!();
    await vi.waitFor(() => expect(pathReads).toBe(5));
    expect(pendingReads.length).toBe(4);
    expect(issuedOffsets).toEqual([0, block, 2 * block, 3 * block, 4 * block, 5 * block, 6 * block, 7 * block]);

    gateOpen = true;
    for (const release of pendingReads.splice(0)) release();
    const result = await download;
    expect(result).toMatchObject({ size, mimeType: "video/mp4" });
    expect(issuedOffsets).toEqual([...Array.from({ length: blocks }, (_, i) => i * block), size]);
    expect(state.written).toEqual(Array.from({ length: blocks }, () => block));
  } finally {
    gateOpen = true;
    for (const release of pendingReads.splice(0)) release();
    off();
  }
});

it('starts range activity only after dequeue and reports actual acknowledged file bytes', async () => {
  state.holdReceive = true;
  const stalled = new AbortController();
  const first = state.download('device', 'whole-file', stalled.signal);
  void first.catch(() => {});
  await vi.advanceTimersByTimeAsync(0);
  const started = vi.fn(), progress = vi.fn();
  state.rangeFile = { ticket: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', size: 2, mimeType: 'video/mp4', version: 'a'.repeat(64) };
  const range = { start: 0, end: 1, version: 'a'.repeat(64) };
  const pending = state.download('device', 'range', undefined, undefined, undefined, progress, range, started);
  const outcome = expect(pending).resolves.toMatchObject({ size: 2 });
  await vi.advanceTimersByTimeAsync(0);
  expect(started).not.toHaveBeenCalled();
  const firstReceive = state.commands.find(c => c.action === 'receive');
  act(() => message({ type: 'reply', id: firstReceive.id, ok: true, result: null }));
  await first; await vi.advanceTimersByTimeAsync(0);
  expect(started).toHaveBeenCalledOnce();
  expect(progress).toHaveBeenLastCalledWith(0, 2);
  const receive = state.commands.filter(c => c.action === 'receive').at(-1)!;
  act(() => message({ type: 'write', id: 'range-byte', args: [receive.args[0], 0, 'YWI='] }));
  expect(progress).toHaveBeenLastCalledWith(2, 2);
  act(() => message({ type: 'reply', id: receive.id, ok: true, result: null }));
  await outcome;
});

it("encodes multi-slice binary attachment chunks losslessly over peer upload", async () => {
  const payload = new Uint8Array(8192 * 2 + 137);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;
  state.uploadBytes = payload;
  const ticket = "11111111-1111-4111-8111-111111111111";
  const writtenBase64: string[] = [];
  state.rpc.mockImplementation(async (_device, _channel, [request]) =>
    request.action === "caps"
      ? { version: 1, streaming: true, attachments: true, idleMs: 300_000, sessionBound: true }
      : { connection: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", sdp: "v=0" },
  );
  state.invokeHandler = (rpc) => {
    const req = rpc.args?.[0]?.request;
    if (req?.op === "begin") return { ticket };
    if (req?.op === "write") {
      writtenBase64.push(req.data);
      return { ok: true };
    }
    if (req?.op === "finish") return { ok: true };
    return { ok: true };
  };

  const ref = await state.upload("device", "file:///cache/clip.mp4", {
    size: payload.length,
    sha256: "a".repeat(64),
    mimeType: "video/mp4",
    originalName: "clip.mp4",
  });

  expect(ref).toMatch(/^cindy-peer-attach:\/\//);
  expect(writtenBase64).toHaveLength(1);
  expect(Buffer.from(writtenBase64[0]!, "base64").equals(Buffer.from(payload))).toBe(true);
});

it("streams peer attachment uploads with a 3-chunk window, separate body, and ordered progress over WebRTC when desktop supports streamAttachments", async () => {
  const chunk = 1024 * 1024;
  const payload = new Uint8Array(chunk * 4 + 123);
  for (let i = 0; i < payload.length; i += 4096) payload[i] = (i / 4096) & 0xff;
  state.uploadBytes = payload;
  const ticket = "22222222-2222-4222-8222-222222222222";
  state.rpc.mockImplementation(async (_device, _channel, [request]) =>
    request.action === "caps"
      ? { version: 1, streaming: true, attachments: true, streamAttachments: true, idleMs: 300_000, sessionBound: true }
      : { connection: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", sdp: "v=0" },
  );
  let activeWrites = 0;
  let maxInFlight = 0;
  let gateOpen = false;
  const pendingWrites: Array<() => void> = [];
  const receivedChunks = new Map<number, Buffer>();
  const writeTimeouts: Array<number | undefined> = [];
  state.invokeHandler = async (rpc, body, timeoutMs) => {
    const req = rpc.args?.[0]?.request;
    if (req?.op === "begin") return { ticket };
    if (req?.op === "write") {
      expect(req.data).toBeUndefined();
      expect(typeof body).toBe("string");
      writeTimeouts.push(timeoutMs);
      activeWrites += 1;
      maxInFlight = Math.max(maxInFlight, activeWrites);
      try {
        if (!gateOpen) {
          await new Promise<void>((resolve) => { pendingWrites.push(resolve); });
        }
        receivedChunks.set(req.offset, Buffer.from(body!, "base64"));
        return { ok: true };
      } finally {
        activeWrites -= 1;
      }
    }
    if (req?.op === "finish") return { ok: true };
    return { ok: true };
  };

  const progress = vi.fn();
  const upload = state.upload(
    "device",
    "file:///cache/stream.mp4",
    {
      size: payload.length,
      sha256: "b".repeat(64),
      mimeType: "video/mp4",
      originalName: "stream.mp4",
    },
    undefined,
    progress,
  );
  await vi.waitFor(() => expect(pendingWrites.length).toBe(3));
  await Promise.resolve();
  expect(pendingWrites.length).toBe(3);
  gateOpen = true;
  for (const release of pendingWrites.splice(0)) release();

  const ref = await upload;
  expect(ref).toMatch(/^cindy-peer-attach:\/\//);
  expect(maxInFlight).toBe(3);
  expect(writeTimeouts).toEqual([45_000, 45_000, 45_000, 45_000, 45_000]);
  expect(progress.mock.calls).toEqual([
    [chunk, payload.length],
    [chunk * 2, payload.length],
    [chunk * 3, payload.length],
    [chunk * 4, payload.length],
    [payload.length, payload.length],
  ]);
  const reassembled = Buffer.concat(
    [...receivedChunks.entries()].sort((a, b) => a[0] - b[0]).map(([, bytes]) => bytes),
  );
  expect(reassembled.equals(Buffer.from(payload))).toBe(true);
});

it("forwards separate body and 3-chunk window over Agent-Net stream-rpc and aborts cleanly mid-upload", async () => {
  const off = installPeerStreamTransport((device) => device === "device", () => "direct");
  const offRtc = subscribeRtcUploadHolds(() => {});
  const chunk = 1024 * 1024;
  const payload = new Uint8Array(chunk * 3 + 64);
  state.uploadBytes = payload;
  const ticket = "33333333-3333-4333-8333-333333333333";
  let activeWrites = 0;
  let maxInFlight = 0;
  let gateOpen = false;
  const pendingWrites: Array<() => void> = [];
  const seenBodies: number[] = [];
  const cancelledTickets: string[] = [];
  state.rpc.mockImplementation(async (_device, _channel, [request]) => {
    if (request.action === "caps") {
      return {
        version: 1,
        streaming: true,
        attachments: true,
        streamAttachments: true,
        streamTransport: true,
        idleMs: 300_000,
        sessionBound: true,
      };
    }
    if (request.action === "stream-open") return { connection: "dddddddd-dddd-dddd-dddd-dddddddddddd" };
    if (request.action === "stream-rpc") {
      const parsed = JSON.parse(request.payload);
      const req = parsed.args?.[0]?.request;
      if (req?.op === "begin") return JSON.stringify({ ok: true, result: { ticket } });
      if (req?.op === "cancel") {
        cancelledTickets.push(req.ticket);
        return JSON.stringify({ ok: true, result: { ok: true } });
      }
      if (req?.op === "write") {
        expect(req.data).toBeUndefined();
        expect(typeof request.body).toBe("string");
        seenBodies.push(Buffer.from(request.body, "base64").length);
        activeWrites += 1;
        maxInFlight = Math.max(maxInFlight, activeWrites);
        try {
          if (!gateOpen) {
            await new Promise<void>((resolve) => { pendingWrites.push(resolve); });
          }
          return JSON.stringify({ ok: true, result: { ok: true } });
        } finally {
          activeWrites -= 1;
        }
      }
      if (req?.op === "finish") return JSON.stringify({ ok: true, result: { ok: true } });
      return JSON.stringify({ ok: true, result: { ok: true } });
    }
    return { ok: true };
  });

  try {
    const progress = vi.fn();
    const upload = state.upload(
      "device",
      "file:///cache/agent-net-stream.mp4",
      { size: payload.length, sha256: "c".repeat(64), mimeType: "video/mp4" },
      undefined,
      progress,
    );
    await vi.waitFor(() => expect(pendingWrites.length).toBe(3));
    expect(rtcUploadState("device")).toBe("pending");
    gateOpen = true;
    for (const release of pendingWrites.splice(0)) release();
    const ref = await upload;
    expect(rtcUploadState("device")).toBe("none");
    expect(ref).toMatch(/^cindy-peer-attach:\/\//);
    expect(maxInFlight).toBe(3);
    expect(seenBodies).toEqual([chunk, chunk, chunk, 64]);
    expect(progress.mock.calls).toEqual([
      [chunk, payload.length],
      [chunk * 2, payload.length],
      [chunk * 3, payload.length],
      [payload.length, payload.length],
    ]);

    gateOpen = false;
    pendingWrites.length = 0;
    const abort = new AbortController();
    const cancelled = state.upload(
      "device",
      "file:///cache/agent-net-stream.mp4",
      { size: payload.length, sha256: "c".repeat(64), mimeType: "video/mp4" },
      abort.signal,
    );
    await vi.waitFor(() => expect(pendingWrites.length).toBe(3));
    expect(rtcUploadState("device")).toBe("pending");
    abort.abort();
    expect(rtcUploadState("device")).toBe("none");
    await expect(cancelled).rejects.toThrow("FILE_PEER_CANCELLED");
    await vi.waitFor(() => expect(cancelledTickets).toEqual([ticket]));
  } finally {
    gateOpen = true;
    for (const release of pendingWrites.splice(0)) release();
    offRtc();
    off();
  }
});

it("shares the 4-RPC per-connection budget across cancelled streamed uploads, queued uploads, and concurrent ordinary peer invokes", async () => {
  const chunk = 1024 * 1024;
  const payload = new Uint8Array(chunk * 4);
  state.uploadBytes = payload;
  let ticketSeq = 0;
  let activeRpcs = 0;
  let maxActiveRpcs = 0;
  let blockWrites = true;
  let blockCancels = true;
  let blockReads = true;
  const pendingWrites: Array<() => void> = [];
  const pendingCancels: Array<() => void> = [];
  const pendingReads: Array<() => void> = [];
  const cancelledTickets: string[] = [];

  state.rpc.mockImplementation(async (_device, _channel, [request]) =>
    request.action === "caps"
      ? {
          version: 1,
          streaming: true,
          attachments: true,
          largeAttachments: true,
          streamAttachments: true,
          idleMs: 300_000,
          sessionBound: true,
        }
      : { connection: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", sdp: "v=0" },
  );

  state.invokeHandler = async (rpc) => {
    if (activeRpcs >= 4) throw new Error("FILE_PEER_UNAVAILABLE");
    activeRpcs += 1;
    maxActiveRpcs = Math.max(maxActiveRpcs, activeRpcs);
    try {
      const req = rpc.args?.[0]?.request;
      if (req?.op === "begin") {
        ticketSeq += 1;
        return { ticket: `44444444-4444-4444-8444-44444444440${ticketSeq}` };
      }
      if (req?.op === "write") {
        if (blockWrites) {
          await new Promise<void>((resolve) => { pendingWrites.push(resolve); });
        }
        return { ok: true };
      }
      if (req?.op === "cancel") {
        cancelledTickets.push(req.ticket);
        if (blockCancels) {
          await new Promise<void>((resolve) => { pendingCancels.push(resolve); });
        }
        return { ok: true };
      }
      if (req?.op === "finish") return { ok: true };
      if (rpc.channel === "file-browser:remote-op") {
        if (blockReads) {
          await new Promise<void>((resolve) => { pendingReads.push(resolve); });
        }
        return "preview";
      }
      return { ok: true };
    } finally {
      activeRpcs -= 1;
    }
  };

  try {
    const firstAbort = new AbortController();
    const firstUpload = state.upload(
      "device",
      "file:///cache/first.bin",
      { size: payload.length, sha256: "d".repeat(64), mimeType: "application/octet-stream" },
      firstAbort.signal,
    );
    const queuedUpload = state.upload(
      "device",
      "file:///cache/second.bin",
      { size: payload.length, sha256: "e".repeat(64), mimeType: "application/octet-stream" },
    );

    await vi.waitFor(() => expect(pendingWrites.length).toBe(3));
    firstAbort.abort();
    await expect(firstUpload).rejects.toThrow("FILE_PEER_CANCELLED");
    await vi.waitFor(() => expect(pendingCancels.length).toBe(1));
    expect(activeRpcs).toBe(4);
    expect(maxActiveRpcs).toBe(4);

    blockWrites = false;
    blockCancels = false;
    for (const release of pendingWrites.splice(0)) release();
    for (const release of pendingCancels.splice(0)) release();

    const secondRef = await queuedUpload;
    expect(secondRef).toMatch(/^cindy-peer-attach:\/\//);
    expect(cancelledTickets).toEqual(["44444444-4444-4444-8444-444444444401"]);
    expect(offers()).toHaveLength(1);
    expect(closes()).toHaveLength(0);

    blockWrites = true;
    blockReads = true;
    const read1 = read();
    const read2 = read();
    await vi.waitFor(() => expect(pendingReads.length).toBe(2));

    const thirdUpload = state.upload(
      "device",
      "file:///cache/third.bin",
      { size: payload.length, sha256: "f".repeat(64), mimeType: "application/octet-stream" },
    );
    await vi.waitFor(() => expect(pendingWrites.length).toBe(2));
    const read3 = read();
    await Promise.resolve();
    expect(activeRpcs).toBe(4);
    expect(maxActiveRpcs).toBe(4);

    blockReads = false;
    for (const release of pendingReads.splice(0)) release();
    await expect(read1).resolves.toEqual({ ok: true, result: "preview" });
    await expect(read2).resolves.toEqual({ ok: true, result: "preview" });

    blockWrites = false;
    for (const release of pendingWrites.splice(0)) release();
    await expect(read3).resolves.toEqual({ ok: true, result: "preview" });
    const thirdRef = await thirdUpload;
    expect(thirdRef).toMatch(/^cindy-peer-attach:\/\//);
    expect(maxActiveRpcs).toBe(4);
    expect(offers()).toHaveLength(1);
    expect(closes()).toHaveLength(0);
  } finally {
    blockWrites = false;
    blockCancels = false;
    blockReads = false;
    for (const release of pendingWrites.splice(0)) release();
    for (const release of pendingCancels.splice(0)) release();
    for (const release of pendingReads.splice(0)) release();
  }
});

it.each(["caps", "stream-open", "stream-rpc"])("stops an expired encrypted upload before dispatching %s without blocking the current owner", async stage => {
  const off = installPeerStreamTransport(() => true, () => "relay");
  let expired = false;
  let first = true;
  const dispatched: string[] = [];
  const metadata = { size: 4, sha256: "a".repeat(64), mimeType: "application/octet-stream" };
  state.uploadBytes = new Uint8Array([1, 2, 3, 4]);
  state.rpc.mockImplementation(async (_device, _channel, [request], opts?: { preSend?: () => void }) => {
    if (first && request.action === stage) expired = true;
    opts?.preSend?.();
    dispatched.push(request.action);
    if (request.action === "caps") return { version: 1, streaming: true, attachments: true, streamTransport: true, streamAttachments: true };
    if (request.action === "stream-open") return { connection: "33333333-4444-5555-6666-777777777777" };
    if (request.action === "stream-rpc") return JSON.stringify({ ok: true, result: { ok: true, ticket: "55555555-5555-4555-8555-555555555555" } });
    return { ok: true };
  });
  try {
    const upload = () => state.upload("device", "file:///cache/test.bin", metadata, undefined, undefined, {
      requireAgentNetStream: true,
      assertCurrent: () => { if (expired) throw new Error("AGENT_NET_OWNER_CHANGED"); },
    });
    await expect(upload()).rejects.toThrow("AGENT_NET_OWNER_CHANGED");
    expect(dispatched).not.toContain(stage);
    first = false;
    expired = false;
    await expect(upload()).resolves.toMatch(/^cindy-peer-attach:/);
  } finally {
    off();
  }
});

it("requireDirectStream uploads over Agent-Net direct stream and never downgrades to WebRTC or sets cooldown on legacy host or path change", async () => {
  let path: "direct" | "relay" | null = "direct";
  let streamSupported = false;
  let switchPathDuring: "none" | "caps" | "stream-open" = "none";
  const off = installPeerStreamTransport(
    (device) => device === "device",
    () => path,
  );
  const payload = new Uint8Array([1, 2, 3, 4]);
  state.uploadBytes = payload;
  const ticket = "55555555-5555-4555-8555-555555555555";
  state.rpc.mockImplementation(async (_device, _channel, [request]) => {
    if (request.action === "caps") {
      if (switchPathDuring === "caps") path = "relay";
      return {
        version: 1,
        streaming: true,
        attachments: true,
        streamAttachments: true,
        ...(streamSupported ? { streamTransport: true } : {}),
        idleMs: 300_000,
        sessionBound: true,
      };
    }
    if (request.action === "stream-open") {
      if (switchPathDuring === "stream-open") path = "relay";
      return { connection: "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee" };
    }
    if (request.action === "stream-rpc") {
      const parsed = JSON.parse(request.payload);
      const req = parsed.args?.[0]?.request;
      if (req?.op === "begin") return JSON.stringify({ ok: true, result: { ticket } });
      return JSON.stringify({ ok: true, result: { ok: true } });
    }
    if (request.action === "close") return { ok: true };
    return { connection: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", sdp: "v=0" };
  });

  try {
    const metadata = { size: payload.length, sha256: "a".repeat(64), mimeType: "application/octet-stream" };

    expect(
      await state.upload("device", "file:///cache/legacy.bin", metadata, undefined, undefined, { requireDirectStream: true }),
    ).toBeNull();
    expect(offers()).toHaveLength(0);

    path = "relay";
    expect(await state.upload("device", "file:///cache/legacy.bin", metadata, undefined, undefined,
      { requireAgentNetStream: true })).toBeNull();
    expect(offers()).toHaveLength(0);
    path = "direct";
    streamSupported = true;
    switchPathDuring = "caps";
    expect(
      await state.upload("device", "file:///cache/caps-relay.bin", metadata, undefined, undefined, { requireDirectStream: true }),
    ).toBeNull();
    expect(offers()).toHaveLength(0);

    path = "direct";
    switchPathDuring = "stream-open";
    expect(
      await state.upload("device", "file:///cache/open-relay.bin", metadata, undefined, undefined, { requireDirectStream: true }),
    ).toBeNull();
    expect(offers()).toHaveLength(0);
    expect(closes()).toHaveLength(1);
    expect(state.commands.filter((c) => c.action === "close")).toEqual([]);

    path = "direct";
    switchPathDuring = "none";
    path = "relay";
    const viaRelay = await state.upload("device", "file:///cache/small.bin", metadata, undefined, undefined, { requireAgentNetStream: true });
    expect(viaRelay).toMatch(/^cindy-peer-attach:/);
    for (const event of ["direct transfer connected", "peer attachment uploaded"]) {
      expect(state.log).toHaveBeenCalledWith("debug", "files", event, expect.objectContaining({
        path: "relay", requireDirectStream: false,
      }));
    }
    path = "direct";
    const ref = await state.upload("device", "file:///cache/direct.bin", metadata, undefined, undefined, { requireDirectStream: true });
    expect(state.log).toHaveBeenCalledWith("debug", "files", "peer attachment uploaded", expect.objectContaining({
      path: "direct", requireDirectStream: true,
    }));
    expect(ref).toMatch(/^cindy-peer-attach:\/\//);
    expect(offers()).toHaveLength(0);
  } finally {
    off();
  }
});

it("requireDirectStream never reuses an existing WebRTC connection when direct stream is unavailable", async () => {
  state.rpc.mockImplementation(async (_device, _channel, [request]) => {
    if (request.action === "caps") {
      return {
        version: 1,
        streaming: true,
        attachments: true,
        idleMs: 300_000,
        sessionBound: true,
      };
    }
    if (request.action === "close") return { ok: true };
    return { connection: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", sdp: "v=0" };
  });
  state.uploadBytes = new Uint8Array([1, 2, 3, 4]);
  state.invokeHandler = (rpc) => {
    const req = rpc.args?.[0]?.request;
    if (req?.op === "begin") return { ticket: "66666666-6666-4666-8666-666666666666" };
    return { ok: true };
  };
  await connect();
  expect(offers()).toHaveLength(1);
  const webRtcInvoke = vi.fn((rpc) => {
    const req = rpc.args?.[0]?.request;
    if (req?.op === "begin") return { ticket: "77777777-7777-4777-8777-777777777777" };
    return { ok: true };
  });
  state.invokeHandler = webRtcInvoke;

  const off = installPeerStreamTransport(
    (device) => device === "device",
    () => "direct",
  );

  try {
    const result = await state.upload(
      "device",
      "file:///cache/no-webrtc-reuse.bin",
      { size: 4, sha256: "b".repeat(64), mimeType: "application/octet-stream" },
      undefined,
      undefined,
      { requireDirectStream: true },
    );
    expect(result).toBeNull();
    expect(offers()).toHaveLength(1);
    expect(webRtcInvoke).not.toHaveBeenCalled();
  } finally {
    off();
  }
});

it("stops sending data chunks, cleans up the created ticket, and falls back to encrypted cloud OSS when path switches from direct to relay after begin", async () => {
  setMobileAuthOwner("alice");
  let path: "direct" | "relay" | null = "direct";
  const offStream = installPeerStreamTransport(
    (device) => device === "device",
    () => path,
  );
  const ticket = "88888888-8888-4888-8888-888888888888";
  const seenOps: string[] = [];
  const cancelledTickets: string[] = [];
  const legacy = vi.fn();
  const cloudUpload = vi.fn(async (options) => {
    expect(await options.read(0, 4)).toEqual(new Uint8Array([0x78, 0x78, 0x78, 0x78]));
    return { key: "agent-net-v3/relay-fallback", sha256: "f".repeat(64) };
  });
  const offMedia = installMobileAgentNetMedia({
    available: (device) => device === "device",
    requiresEncryption: () => true,
    upload: cloudUpload,
  });
  state.uploadBytes = new Uint8Array([0x78, 0x78, 0x78, 0x78]);
  state.rpc.mockImplementation(async (_device, _channel, [request]) => {
    if (request.action === "caps") {
      return {
        version: 1,
        streaming: true,
        attachments: true,
        streamAttachments: true,
        streamTransport: true,
        idleMs: 300_000,
        sessionBound: true,
      };
    }
    if (request.action === "stream-open") {
      return { connection: "ffffffff-ffff-ffff-ffff-ffffffffffff" };
    }
    if (request.action === "stream-rpc") {
      const parsed = JSON.parse(request.payload);
      const req = parsed.args?.[0]?.request;
      if (req?.op) seenOps.push(req.op);
      if (req?.op === "begin") {
        path = "relay";
        return JSON.stringify({ ok: true, result: { ticket } });
      }
      if (req?.op === "cancel") {
        cancelledTickets.push(req.ticket);
        return JSON.stringify({ ok: true, result: { ok: true } });
      }
      return JSON.stringify({ ok: true, result: { ok: true } });
    }
    return { ok: true };
  });

  try {
    const attachment = await uploadMobileAttachmentFromFile(
      { name: "photo.bin", size: 4, mimeType: "application/octet-stream" },
      "file:///cache/photo.bin",
      {
        deviceId: "device",
        token: "unit-unused-token",
        deps: {
          apiFetch: legacy,
          readFileChunk: async (_uri, _position, length) =>
            Buffer.alloc(length, 0x78).toString("base64"),
        },
      },
    );
    await vi.waitFor(() => expect(cancelledTickets).toEqual([ticket]));
    expect(seenOps).toEqual(["begin", "cancel"]);
    expect(offers()).toHaveLength(0);
    expect(cloudUpload).toHaveBeenCalledOnce();
    expect(parseAttachmentOssRef(attachment.path)?.ossKey).toBe("agent-net-v3/relay-fallback");
    expect(legacy).not.toHaveBeenCalled();
  } finally {
    offMedia();
    offStream();
  }
});

it("rechecks direct path after waiting for an RPC slot so queued chunks never go over relay while best-effort cancel still cleans up", async () => {
  let path: "direct" | "relay" | null = "direct";
  const offStream = installPeerStreamTransport(
    (device) => device === "device",
    () => path,
  );
  const chunk = 1024 * 1024;
  const payload = new Uint8Array(chunk * 3);
  state.uploadBytes = payload;
  const ticket = "99999999-9999-4999-8999-999999999999";
  const sentOffsets: number[] = [];
  const cancelledTickets: string[] = [];
  const pendingReads: Array<() => void> = [];
  const pendingWrites: Array<() => void> = [];
  state.rpc.mockImplementation(async (_device, _channel, [request]) => {
    if (request.action === "caps") {
      return {
        version: 1,
        streaming: true,
        attachments: true,
        streamAttachments: true,
        streamTransport: true,
        idleMs: 300_000,
        sessionBound: true,
      };
    }
    if (request.action === "stream-open") {
      return { connection: "11111111-2222-3333-4444-555555555555" };
    }
    if (request.action === "stream-rpc") {
      const parsed = JSON.parse(request.payload);
      if (parsed.channel === "file-browser:remote-op") {
        await new Promise<void>((resolve) => { pendingReads.push(resolve); });
        return JSON.stringify({ ok: true, result: "preview" });
      }
      const req = parsed.args?.[0]?.request;
      if (req?.op === "begin") return JSON.stringify({ ok: true, result: { ticket } });
      if (req?.op === "write") {
        sentOffsets.push(req.offset);
        await new Promise<void>((resolve) => { pendingWrites.push(resolve); });
        return JSON.stringify({ ok: true, result: { ok: true } });
      }
      if (req?.op === "cancel") {
        cancelledTickets.push(req.ticket);
        return JSON.stringify({ ok: true, result: { ok: true } });
      }
      return JSON.stringify({ ok: true, result: { ok: true } });
    }
    return { ok: true };
  });

  try {
    const metadata = { size: payload.length, sha256: "c".repeat(64), mimeType: "application/octet-stream" };
    const upload = state.upload(
      "device",
      "file:///cache/slot-queued.bin",
      metadata,
      undefined,
      undefined,
      { requireDirectStream: true },
    );
    await vi.waitFor(() => expect(pendingWrites).toHaveLength(3));
    const firstWriteDone = pendingWrites.shift()!;
    firstWriteDone();
    await Promise.resolve();
    const read1 = read();
    const read2 = read();
    await vi.waitFor(() => expect(pendingReads).toHaveLength(2));
    expect(sentOffsets).toEqual([0, chunk, chunk * 2]);

    for (const release of pendingWrites.splice(0)) release();
    for (const release of pendingReads.splice(0)) release();
    await expect(read1).resolves.toEqual({ ok: true, result: "preview" });
    await expect(read2).resolves.toEqual({ ok: true, result: "preview" });
    expect(await upload).toMatch(/^cindy-peer-attach:\/\//);

    sentOffsets.length = 0;
    cancelledTickets.length = 0;
    const readA = read();
    const readB = read();
    await vi.waitFor(() => expect(pendingReads).toHaveLength(2));

    const queuedUpload = state.upload(
      "device",
      "file:///cache/slot-queued-2.bin",
      metadata,
      undefined,
      undefined,
      { requireDirectStream: true },
    );
    await vi.waitFor(() => expect(pendingWrites).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(sentOffsets).toEqual([0, chunk]);

    path = "relay";
    for (const release of pendingReads.splice(0)) release();
    for (const release of pendingWrites.splice(0)) release();
    await expect(readA).resolves.toEqual({ ok: true, result: "preview" });
    await expect(readB).resolves.toEqual({ ok: true, result: "preview" });

    expect(await queuedUpload).toBeNull();
    await vi.waitFor(() => expect(cancelledTickets).toEqual([ticket]));
    expect(sentOffsets).toEqual([0, chunk]);
    expect(offers()).toHaveLength(0);
  } finally {
    for (const release of pendingReads.splice(0)) release();
    for (const release of pendingWrites.splice(0)) release();
    offStream();
  }
});

it.each(["session-reset", "user-abort", "owner-changed", "relay-changed"] as const)(
  "falls back to encrypted OSS on mid-upload resetMobilePeer while preserving abort for %s",
  async (scenario) => {
    setMobileAuthOwner("alice");
    setActiveSelfHostedRelay(null);
    const observed: string[] = [];
    const offRtc = subscribeRtcUploadHolds(() => { observed.push(rtcUploadState("device")); });
    const offStream = installPeerStreamTransport(
      (device) => device === "device",
      () => "direct",
    );
    const seenOps: string[] = [];
    const legacy = vi.fn();
    const cloudUpload = vi.fn(async (options) => {
      expect(await options.read(0, 4)).toEqual(new Uint8Array([0x78, 0x78, 0x78, 0x78]));
      return { key: "agent-net-v3/reset-fallback", sha256: "a".repeat(64) };
    });
    const offMedia = installMobileAgentNetMedia({
      available: (device) => device === "device",
      requiresEncryption: () => true,
      upload: cloudUpload,
    });
    const abort = new AbortController();
    state.uploadBytes = new Uint8Array([0x78, 0x78, 0x78, 0x78]);
    state.rpc.mockImplementation(async (_device, _channel, [request]) => {
      if (request.action === "caps") {
        return {
          version: 1,
          streaming: true,
          attachments: true,
          streamAttachments: true,
          streamTransport: true,
          idleMs: 300_000,
          sessionBound: true,
        };
      }
      if (request.action === "stream-open") {
        return { connection: "22222222-3333-4444-5555-666666666666" };
      }
      if (request.action === "stream-rpc") {
        const parsed = JSON.parse(request.payload);
        const req = parsed.args?.[0]?.request;
        if (req?.op) seenOps.push(req.op);
        if (req?.op === "begin") {
          resetMobilePeer("device");
          if (scenario === "user-abort") abort.abort();
          if (scenario === "owner-changed") setMobileAuthOwner("bob");
          if (scenario === "relay-changed") {
            setActiveSelfHostedRelay({
              relayId: "relay-switched",
              name: "Relay Switched",
              baseUrl: "https://relay-switched.example",
              credential: null,
              signing: null,
            });
          }
          return JSON.stringify({
            ok: true,
            result: { ticket: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" },
          });
        }
        return JSON.stringify({ ok: true, result: { ok: true } });
      }
      return { ok: true };
    });

    try {
      const work = uploadMobileAttachmentFromFile(
        { name: "reset.bin", size: 4, mimeType: "application/octet-stream" },
        "file:///cache/reset.bin",
        {
          deviceId: "device",
          token: "unit-unused-token",
          signal: abort.signal,
          deps: {
            apiFetch: legacy,
            readFileChunk: async (_uri, _position, length) =>
              Buffer.alloc(length, 0x78).toString("base64"),
          },
        },
      );
      if (scenario === "session-reset") {
        const attachment = await work;
        expect(observed).toEqual(["pending", "none"]);
        expect(seenOps).toEqual(["begin"]);
        expect(cloudUpload).toHaveBeenCalledOnce();
        expect(parseAttachmentOssRef(attachment.path)?.ossKey).toBe("agent-net-v3/reset-fallback");
      } else {
        await expect(work).rejects.toThrow(
          scenario === "user-abort" ? "FILE_PEER_CANCELLED" : "AGENT_NET_OWNER_CHANGED",
        );
        expect(seenOps).toEqual(["begin"]);
        expect(cloudUpload).not.toHaveBeenCalled();
      }
      expect(offers()).toHaveLength(0);
      expect(legacy).not.toHaveBeenCalled();
    } finally {
      setActiveSelfHostedRelay(null);
      offRtc();
      offMedia();
      offStream();
    }
  },
);

it.each(["relay-switch", "user-abort"] as const)(
  "forwards direct-path and cancel guards to link.invoke preSend while keeping cancel preSend allowed (%s)",
  async (cause) => {
    let path: "direct" | "relay" | null = "direct";
    const offStream = installPeerStreamTransport(
      (device) => device === "device",
      () => path,
    );
    const ticket = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    const dispatchedOps: string[] = [];
    const abort = new AbortController();
    let releaseWrite!: () => void;
    state.uploadBytes = new Uint8Array([1, 2, 3, 4]);
    state.rpc.mockImplementation(async (_device, _channel, [request], opts?: { preSend?: () => void }) => {
      if (request.action === "caps") {
        return {
          version: 1,
          streaming: true,
          attachments: true,
          streamAttachments: true,
          streamTransport: true,
          idleMs: 300_000,
          sessionBound: true,
        };
      }
      if (request.action === "stream-open") {
        return { connection: "33333333-4444-5555-6666-777777777777" };
      }
      if (request.action === "stream-rpc") {
        const parsed = JSON.parse(request.payload);
        const req = parsed.args?.[0]?.request;
        if (req?.op === "begin") {
          opts?.preSend?.();
          dispatchedOps.push("begin");
          return JSON.stringify({ ok: true, result: { ticket } });
        }
        if (req?.op === "write") {
          await new Promise<void>((resolve) => { releaseWrite = resolve; });
          opts?.preSend?.();
          dispatchedOps.push("write");
          return JSON.stringify({ ok: true, result: { ok: true } });
        }
        if (req?.op === "cancel") {
          opts?.preSend?.();
          dispatchedOps.push("cancel");
          return JSON.stringify({ ok: true, result: { ok: true } });
        }
      }
      return { ok: true };
    });

    try {
      const pending = state.upload(
        "device",
        "file:///cache/presend.bin",
        { size: 4, sha256: "d".repeat(64), mimeType: "application/octet-stream" },
        abort.signal,
        undefined,
        { requireDirectStream: true },
      );
      await vi.waitFor(() => expect(releaseWrite).toBeTypeOf("function"));
      if (cause === "relay-switch") path = "relay";
      else abort.abort();
      releaseWrite();
      if (cause === "relay-switch") {
        expect(await pending).toBeNull();
      } else {
        await expect(pending).rejects.toThrow("FILE_PEER_CANCELLED");
      }
      await vi.waitFor(() => expect(dispatchedOps).toEqual(["begin", "cancel"]));
      expect(offers()).toHaveLength(0);
    } finally {
      offStream();
    }
  },
);

it.each(["stream", "webrtc"] as const)(
  "keeps a peer attachment whose finish was accepted before a peer link reset (%s)",
  async (transport) => {
    setMobileAuthOwner("alice");
    setActiveSelfHostedRelay(null);
    const offStream = transport === "stream"
      ? installPeerStreamTransport(
          (device) => device === "device",
          () => "direct",
        )
      : undefined;
    const failure = Object.assign(new Error("AGENT_NET_NETWORK_ERROR"), {
      status: 0,
      code: "AGENT_NET_NETWORK_ERROR",
    });
    const cloudUpload = vi.fn(async () => { throw failure; });
    const offMedia = transport === "stream"
      ? installMobileAgentNetMedia({
          available: (device) => device === "device",
          requiresEncryption: () => true,
          upload: cloudUpload,
        })
      : undefined;
    const legacy = vi.fn();
    state.uploadBytes = new Uint8Array([0x78, 0x78, 0x78, 0x78]);
    const ticket = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const ops: string[] = [];
    const cancelled: string[] = [];
    let finishAccepted = false;
    const handleRequest = (req: any) => {
      if (!req) return { ok: true };
      ops.push(req.op);
      if (req.op === "begin") return { ticket };
      if (req.op === "write") return { ok: true };
      if (req.op === "finish") {
        finishAccepted = true;
        resetMobilePeer("device");
        return { ok: true };
      }
      if (req.op === "cancel") {
        cancelled.push(req.ticket);
        return { ok: true };
      }
      return { ok: true };
    };
    if (transport === "stream") {
      state.rpc.mockImplementation(async (_device, _channel, [request]) => {
        if (request.action === "caps") {
          return {
            version: 1,
            streaming: true,
            attachments: true,
            streamAttachments: true,
            streamTransport: true,
            idleMs: 300_000,
            sessionBound: true,
          };
        }
        if (request.action === "stream-open") {
          return { connection: "dddddddd-1111-4111-8111-111111111111" };
        }
        if (request.action === "stream-rpc") {
          const parsed = JSON.parse(request.payload);
          return JSON.stringify({
            ok: true,
            result: handleRequest(parsed.args?.[0]?.request),
          });
        }
        return { ok: true };
      });
    } else {
      state.rpc.mockImplementation(async (_device, _channel, [request]) => {
        if (request.action === "caps") {
          return {
            version: 1,
            streaming: true,
            attachments: true,
            idleMs: 300_000,
            sessionBound: true,
          };
        }
        if (request.action === "offer") {
          return { connection: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", sdp: "v=0" };
        }
        if (request.action === "close") return { ok: true };
        return { ok: true };
      });
      state.invokeHandler = (rpc) => {
        const req = rpc.args?.[0]?.request;
        return handleRequest(req);
      };
    }
    try {
      const attachment = await uploadMobileAttachmentFromFile(
        { name: "report.pdf", size: 4, mimeType: "application/pdf" },
        "file:///cache/report.pdf",
        {
          deviceId: "device",
          token: "unit-unused-token",
          deps: {
            apiFetch: legacy,
            readFileChunk: async (_uri, _position, length) =>
              Buffer.alloc(length, 0x78).toString("base64"),
          },
        },
      );
      expect(finishAccepted).toBe(true);
      expect(parsePeerAttachmentRef(attachment.path)?.ticket).toBe(ticket);
      expect(ops).toEqual(["begin", "write", "finish"]);
      expect(cancelled).toEqual([]);
      expect(cloudUpload).not.toHaveBeenCalled();
      expect(legacy).not.toHaveBeenCalled();
    } finally {
      state.invokeHandler = null;
      offMedia?.();
      offStream?.();
      setActiveSelfHostedRelay(null);
    }
  },
);

type FinishTransport = "stream" | "webrtc";

async function runFinishUpload(
  transport: FinishTransport,
  onFinish: () => void,
  options?: { isActive?: () => boolean; direct?: boolean },
) {
  setMobileAuthOwner("alice");
  setActiveSelfHostedRelay(null);
  const offStream = transport === "stream"
    ? installPeerStreamTransport(
        (device) => device === "device",
        () => "direct",
      )
    : undefined;
  const failure = Object.assign(new Error("AGENT_NET_NETWORK_ERROR"), {
    status: 0,
    code: "AGENT_NET_NETWORK_ERROR",
  });
  const cloudUpload = vi.fn(async () => { throw failure; });
  const offMedia = transport === "stream"
    ? installMobileAgentNetMedia({
        available: (device) => device === "device",
        requiresEncryption: () => true,
        upload: cloudUpload,
      })
    : undefined;
  const legacy = vi.fn();
  state.uploadBytes = new Uint8Array([0x78, 0x78, 0x78, 0x78]);
  const ticket = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const ops: string[] = [];
  const cancelled: string[] = [];
  let finishAccepted = false;
  const handleRequest = (req: any) => {
    if (!req) return { ok: true };
    ops.push(req.op);
    if (req.op === "begin") return { ticket };
    if (req.op === "write") return { ok: true };
    if (req.op === "finish") {
      finishAccepted = true;
      void Promise.resolve().then(onFinish);
      return { ok: true };
    }
    if (req.op === "cancel") {
      cancelled.push(req.ticket);
      return { ok: true };
    }
    return { ok: true };
  };
  if (transport === "stream") {
    state.rpc.mockImplementation(async (_device, _channel, [request]) => {
      if (request.action === "caps") {
        return {
          version: 1,
          streaming: true,
          attachments: true,
          streamAttachments: true,
          streamTransport: true,
          idleMs: 300_000,
          sessionBound: true,
        };
      }
      if (request.action === "stream-open") {
        return { connection: "dddddddd-1111-4111-8111-111111111111" };
      }
      if (request.action === "stream-rpc") {
        const parsed = JSON.parse(request.payload);
        return JSON.stringify({
          ok: true,
          result: handleRequest(parsed.args?.[0]?.request),
        });
      }
      return { ok: true };
    });
  } else {
    state.rpc.mockImplementation(async (_device, _channel, [request]) => {
      if (request.action === "caps") {
        return {
          version: 1,
          streaming: true,
          attachments: true,
          idleMs: 300_000,
          sessionBound: true,
        };
      }
      if (request.action === "offer") {
        return { connection: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", sdp: "v=0" };
      }
      if (request.action === "close") return { ok: true };
      return { ok: true };
    });
    state.invokeHandler = (rpc) => handleRequest(rpc.args?.[0]?.request);
  }
  try {
    const pending = options?.direct
      ? state.upload(
          "device",
          "file:///cache/report.pdf",
          { size: 4, sha256: "a".repeat(64), mimeType: "application/pdf", originalName: "report.pdf" },
          undefined,
          undefined,
          transport === "stream" ? { requireDirectStream: true } : undefined,
        )
      : uploadMobileAttachmentFromFile(
          { name: "report.pdf", size: 4, mimeType: "application/pdf" },
          "file:///cache/report.pdf",
          {
            deviceId: "device",
            token: "unit-unused-token",
            ...(options?.isActive ? { isActive: options.isActive } : {}),
            deps: {
              apiFetch: legacy,
              readFileChunk: async (_uri: string, _position: number, length: number) =>
                Buffer.alloc(length, 0x78).toString("base64"),
            },
          },
        );
    const settled = await pending.then(
      (attachment: any) => ({ ok: true as const, attachment }),
      (error: Error) => ({ ok: false as const, error }),
    );
    return { settled, finishAccepted, ops, cancelled, cloudUpload, legacy };
  } finally {
    state.invokeHandler = null;
    revokedDevicesStore.clearRevoked("device");
    offMedia?.();
    offStream?.();
    setActiveSelfHostedRelay(null);
    setMobileAuthOwner("alice");
  }
}

function mutateAfterFinish(scenario: string, setInactive: () => void) {
  if (scenario === "account-switch") {
    state.accountGeneration += 1;
    act(() => root.render(createElement(PeerFileTransport)));
  } else if (scenario === "logout") {
    state.isAuthenticated = false;
    act(() => root.render(createElement(PeerFileTransport)));
  } else if (scenario === "realm-switch") {
    state.realm = "cn";
    act(() => root.render(createElement(PeerFileTransport)));
  } else if (scenario === "owner-switch") {
    setMobileAuthOwner("bob");
  } else if (scenario === "relay-switch") {
    setActiveSelfHostedRelay({
      relayId: "relay-switched",
      name: "Relay Switched",
      baseUrl: "https://relay-switched.example",
      credential: null,
      signing: null,
    });
  } else if (scenario === "inactive") {
    setInactive();
  } else if (scenario === "revoked") {
    revokedDevicesStore.markRevoked("device");
    resetMobilePeer("device");
  } else {
    state.userCloseEpoch += 1;
    resetMobilePeer("device");
  }
}

const finishRejectionCases = (
  [
    ["account-switch", "FILE_PEER_CANCELLED"],
    ["logout", "FILE_PEER_CANCELLED"],
    ["realm-switch", "FILE_PEER_CANCELLED"],
    ["owner-switch", "AGENT_NET_OWNER_CHANGED"],
    ["relay-switch", "AGENT_NET_OWNER_CHANGED"],
    ["inactive", "AGENT_NET_OWNER_CHANGED"],
    ["revoked", "FILE_PEER_CANCELLED"],
    ["user-close", "FILE_PEER_CANCELLED"],
  ] as const
).flatMap(([scenario, expectedError]) =>
  (["stream", "webrtc"] as const).map((transport) => [transport, scenario, expectedError] as const),
);

it.each(finishRejectionCases)(
  "rejects a finished peer attachment on %s after %s (%s)",
  async (transport, scenario, expectedError) => {
    let active = true;
    const outcome = await runFinishUpload(
      transport,
      () => mutateAfterFinish(scenario, () => { active = false; }),
      { isActive: () => active },
    );
    expect(outcome.finishAccepted).toBe(true);
    expect(outcome.settled.ok).toBe(false);
    if (!outcome.settled.ok) expect(outcome.settled.error.message).toBe(expectedError);
    expect(outcome.cancelled).toEqual([]);
    expect(outcome.cloudUpload).not.toHaveBeenCalled();
    expect(outcome.legacy).not.toHaveBeenCalled();
  },
);

const directRejectionCases = (
  [
    ["account-switch", "FILE_PEER_CANCELLED"],
    ["owner-switch", "FILE_PEER_CANCELLED"],
    ["relay-switch", "FILE_PEER_CANCELLED"],
    ["revoked", "FILE_PEER_CANCELLED"],
    ["user-close", "FILE_PEER_CANCELLED"],
  ] as const
).flatMap(([scenario, expectedError]) =>
  (["stream", "webrtc"] as const).map((transport) => [transport, scenario, expectedError] as const),
);

it.each(directRejectionCases)(
  "enforces the transport account and device boundary after finish on %s without caller options (%s)",
  async (transport, scenario, expectedError) => {
    const outcome = await runFinishUpload(
      transport,
      () => mutateAfterFinish(scenario, () => {}),
      { direct: true },
    );
    expect(outcome.finishAccepted).toBe(true);
    expect(outcome.settled.ok).toBe(false);
    if (!outcome.settled.ok) expect(outcome.settled.error.message).toBe(expectedError);
    expect(outcome.cancelled).toEqual([]);
    expect(outcome.legacy).not.toHaveBeenCalled();
  },
);
