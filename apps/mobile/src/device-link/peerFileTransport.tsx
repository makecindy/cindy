import { BASE64_ALPHABET, decodePeerAttachmentChunkBase64 } from "./peerFileBase64";
export { decodePeerAttachmentChunkBase64 } from "./peerFileBase64";
import { canStagePeerMedia, peerStreamPath, peerStreamRtt, peerStreamTransport } from "./peerFileRegistry";
import {
  createFileReadQueue,
  createPeerTransferCooldown,
  createFileTransferWatchdog,
  fileTransferPath,
  filePeerReuseMs,
  createFileStreamReadWindow,
  isScopedPeer,
  isInterruptedFileRead,
  FILE_PEER_RANGE_BYTES,
  FILE_PEER_WRITE_BATCH_BYTES,
  FILE_PEER_COMMAND_TIMEOUT_MS,
  FILE_PEER_RECEIVE_TIMEOUT_MS,
  FILE_PEER_PROGRESS_SAMPLE_MS,
  MOBILE_MEDIA_FETCH_TRANSFER_TIMEOUT_MS,
  parseFilePeerPreview,
  validFileVersion,
  type FileTransferPath,
  type FilePeerRange,
  type FilePeerVideoCompat,
  type NormalizedFilePeerPreview,
  canUsePeerInvoke,
  uploadPeerAttachment,
  canSendPeerAttachment,
  type InvokeResultPayload,
} from "@cindy/device-link";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPeerFileCache } from './peerFileCache';
import { peerDownloadResumes } from './peerFileResume';
import { adoptDownloadPrefix } from './videoRangeCache';
import { observeTransportAppState } from "./transportAppState";
import { backgroundTransfersHeld, onBackgroundTransfersReleased } from "./backgroundTransferHold";
import { holdRtcUpload } from "./rtcUploadHold";
import { getEffectiveAppState } from "@/platform/appForegroundState";
import { View } from "react-native";
import { WebView } from "react-native-webview";
import { Directory, File, Paths } from "expo-file-system";
import { randomUUID } from "expo-crypto";
import {
  FILE_PEER_RUNTIME_SOURCE,
  FILE_PEER_CHANNEL,
  parseFilePeerFile,
  resolveDesktopIceServers,
  REMOTE_DESKTOP_ICE_CONFIG_PATH,
  REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
} from "@cindy/device-link";
import { DEVICE_LINK_MEDIA_FETCH_CHANNEL } from "@cindy/maker-shared/device-link-contract";
import { useAuth } from "@/auth/AuthContext";
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from "@/auth/authOwnerGeneration";
import { errorText, nextFileTrace } from "@/debug/fileDiagnostics";
import { mobileDebugEnabled, mobileDebugLog } from "@/debug/mobileDebugLog";
import { useDeviceLinkPeerConnection } from "./deviceLinkStateStore";
import { useDeviceLinkActions } from "./useDeviceLinkActions";
import { revokedDevicesStore } from "./revokedDevicesStore";
import { getSelfHostedRelayRouteGeneration } from "./selfHostedRelayRouting";
import {
  DEVICE_LINK_API_BASE_URL,
  getActiveMobileSessionRealm,
} from "@/config/env";

import {
  installPeerFileDownload,
  installPeerInvoke,
  installPeerUpload,
  installPeerUploadProbe,
  installPeerReset,
  recordPeerMedia,
  peerMediaUri,
  releasePeerMedia,
  clearPeerMedia,
  type LocalPeerMedia as LocalMedia,
  type PeerUploadOptions,
} from "./peerFileRegistry";

let swept = false;
const origin = "https://cindy-file-peer.invalid";
const PROGRESS_SAMPLE_MS = FILE_PEER_PROGRESS_SAMPLE_MS;
const PROBE_BUDGET_MS = 5000;
const PEER_RPC_MAX_IN_FLIGHT = 4;
const YIELD_AFTER_BYTES = 4 * FILE_PEER_RANGE_BYTES;
const YIELD_MIN_REMAINING_BYTES = 8 * FILE_PEER_RANGE_BYTES;
const PARTIAL_KEY_SUFFIX = ".partial";
const CONTINUE_PARTIAL: unique symbol = Symbol("continue-partial");

function reclaimStagedFiles(dir: Directory) {
  if (!dir.exists) return;
  const files = dir.list().filter((entry): entry is File => entry instanceof File);
  for (const note of files.filter(file => file.name.endsWith(PARTIAL_KEY_SUFFIX))) {
    try {
      const staged = new File(dir, note.name.slice(0, -PARTIAL_KEY_SUFFIX.length));
      if (staged.exists) adoptDownloadPrefix(note.textSync(), staged.uri);
    } catch {}
    try { note.delete(); } catch {}
  }
  for (const entry of files) {
    if (!/^[a-f0-9-]{36}$/.test(entry.name)) continue;
    try { if (entry.exists) entry.delete(); } catch {}
  }
}
function parseTransportStats(raw: unknown): unknown {
  try {
    return typeof raw === "string" ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; connect-src 'none';"><script>
const pending=new Map();let seq=0;
function call(type,args){return new Promise((resolve,reject)=>{const id=String(++seq);pending.set(id,{resolve,reject});window.ReactNativeWebView.postMessage(JSON.stringify({type,id,args}));});}
${FILE_PEER_RUNTIME_SOURCE}
const runtime=CindyFilePeerRuntime.createFilePeerRuntime({read:()=>Promise.reject(new Error('denied')),write:(...args)=>call('write',args),writeBatch:(...args)=>call('write',args),closed:connection=>window.ReactNativeWebView.postMessage(JSON.stringify({type:'closed',connection}))});
window.filePeerMessage=async function(m){
 if(m.type==='writeReply'){const p=pending.get(m.id);if(p){pending.delete(m.id);m.ok?p.resolve():p.reject(new Error('write'));}return;}
 try{const result=await runtime[m.action](...m.args);window.ReactNativeWebView.postMessage(JSON.stringify({type:'reply',id:m.id,ok:true,result}));}
 catch{window.ReactNativeWebView.postMessage(JSON.stringify({type:'reply',id:m.id,ok:false}));}
};
window.ReactNativeWebView.postMessage(JSON.stringify({type:'ready'}));
</script>`;

const BASE64_ENCODE_SLICE_BYTES = 8192;
export function encodePeerAttachmentChunkBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  if (typeof btoa === "function") {
    const parts: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += BASE64_ENCODE_SLICE_BYTES) {
      parts.push(
        String.fromCharCode(
          ...bytes.subarray(offset, offset + BASE64_ENCODE_SLICE_BYTES),
        ),
      );
    }
    return btoa(parts.join(""));
  }
  const parts: string[] = [];
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index]!;
    const b1 = index + 1 < bytes.length ? bytes[index + 1]! : 0;
    const b2 = index + 2 < bytes.length ? bytes[index + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    parts.push(
      BASE64_ALPHABET[(triple >> 18) & 63]! +
        BASE64_ALPHABET[(triple >> 12) & 63]! +
        (index + 1 < bytes.length ? BASE64_ALPHABET[(triple >> 6) & 63]! : "=") +
        (index + 2 < bytes.length ? BASE64_ALPHABET[triple & 63]! : "="),
    );
  }
  return parts.join("");
}

export function PeerFileTransport() {
  const auth = useAuth(),
    link = useDeviceLinkActions(),
    { status, connectionEpoch } = useDeviceLinkPeerConnection();
  const view = useRef<WebView>(null);
  const peerClosed = useRef<((id: string) => void) | null>(null);
  const [foreground, setForeground] = useState(
    getEffectiveAppState() === "active",
  );
  const available = useRef(foreground);
  const [lifecycle, setLifecycle] = useState(0);
  const [ready, setReady] = useState<string | null>(null);
  const [crashes, setCrashes] = useState(0);
  const pending = useRef(
    new Map<
      string,
      {
        resolve(value: unknown): void;
        reject(error: Error): void;
        timer: ReturnType<typeof setTimeout>;
        action: string;
        connection: unknown;
        refresh?(): void;
      }
    >(),
  );
  const sinks = useRef(
    new Map<
      string,
      {
        handle: ReturnType<File["open"]>;
        size: number;
        offset: number;
        originalImage: boolean;
        largeFile: boolean;
        baseOffset: number;
        totalSize: number;
        onProgress?: (loaded: number, total: number) => void;
      }
    >(),
  );
  const streams = useRef(new Map<string, { device: string; remote: string; path?: string | null }>());
  const epoch = useRef(0);
  const cooldown = useRef(createPeerTransferCooldown());
  const cacheOwner = JSON.stringify([getActiveMobileSessionRealm(), auth.user?.id]);
  const fileCache = useMemo(() => createPeerFileCache(cacheOwner).catch(() => null), [cacheOwner]);
  const account = `${auth.user?.id ?? ""}:${getActiveMobileSessionRealm()}:${auth.isAuthenticated}:${auth.accountGeneration}`;
  const liveAccount = useRef(account);
  liveAccount.current = account;
  useEffect(() => () => {
    peerDownloadResumes.clearAll();
  }, [account]);
  const owner = `${account}:${connectionEpoch}:${status}`;
  const enabled = foreground && auth.isAuthenticated && status === "online";
  const transportOwner = `${owner}:${crashes}`;
  const liveOwner = useRef(transportOwner);
  liveOwner.current = transportOwner;
  const viewKey = `${transportOwner}:${lifecycle}`;
  const liveView = useRef(viewKey);
  liveView.current = viewKey;
  function send(message: unknown) {
    view.current?.injectJavaScript(
      `window.filePeerMessage(${JSON.stringify(message)});true;`,
    );
  }
  function writeSink(id: unknown, offset: unknown, base64: unknown): boolean {
    const sink = typeof id === "string" ? sinks.current.get(id) : undefined;
    if (!sink || offset !== sink.offset || typeof base64 !== "string"
      || base64.length > Math.ceil(FILE_PEER_WRITE_BATCH_BYTES / 3) * 4) return false;
    const bytes = decodePeerAttachmentChunkBase64(base64);
    if (!bytes || bytes.length > FILE_PEER_WRITE_BATCH_BYTES || sink.offset + bytes.length > sink.size) return false;
    sink.handle.writeBytesSync(bytes);
    sink.offset += bytes.length;
    try { sink.onProgress?.(sink.baseOffset + sink.offset, sink.totalSize); } catch { }
    for (const operation of pending.current.values()) operation.refresh?.();
    return true;
  }
  function streamCommand(
    stream: { device: string; remote: string; path?: string | null },
    action: string,
    args: unknown[],
    preSend?: () => void,
  ): Promise<unknown> {
    if (action === "close") { streams.current.delete(String(args[0])); return Promise.resolve(undefined); }
    if (action === "stats") {
      const path = stream.path ?? "unknown";
      const sink = typeof args[0] === "string" ? sinks.current.get(args[0]) : undefined;
      return Promise.resolve(
        JSON.stringify({
          transport: "agent-net-session",
          path,
          written: sink?.offset ?? 0,
        }),
      );
    }
    if (action === "invoke") {
      const [, payload, timeoutMs, body] = args as [string, string, number | undefined, string | undefined];
      return link.invoke<unknown>(
        stream.device,
        FILE_PEER_CHANNEL,
        [{ action: "stream-rpc", connection: stream.remote, payload,
          ...(body !== undefined ? { body } : {}),
          ...(timeoutMs ? { timeoutMs } : {}) }],
        preSend ? { preSend } : undefined,
      ).then((result) => {
        if (typeof result !== "string") throw new Error("FILE_PEER_UNAVAILABLE");
        return result;
      });
    }
    if (action === "receive") return streamReceive(stream, args as [string, string, number, string]);
    return Promise.reject(new Error("FILE_PEER_UNAVAILABLE"));
  }
  function streamReceive(stream: { device: string; remote: string; path?: string | null }, [id, ticket, size, sink]: [string, string, number, string]) {
    return new Promise<void>((resolve, reject) => {
      const key = randomUUID();
      let done = false;
      const fail = (error: Error) => {
        if (done) return;
        done = true; clearTimeout(entry.timer); pending.current.delete(key); reject(error);
      };
      const entry = {
        resolve: () => undefined, reject: fail, action: "receive", connection: id as unknown,
        timer: setTimeout(() => fail(new Error("FILE_PEER_TIMEOUT")), FILE_PEER_RECEIVE_TIMEOUT_MS),
        refresh: () => {
          clearTimeout(entry.timer);
          entry.timer = setTimeout(() => fail(new Error("FILE_PEER_TIMEOUT")), FILE_PEER_RECEIVE_TIMEOUT_MS);
        },
      };
      pending.current.set(key, entry);
      const assertReceiving = () => {
        if (done || streams.current.get(id) !== stream) throw new Error("FILE_PEER_CANCELLED");
      };
      const read = (offset: number, maxBytes: number) => link.invoke<unknown>(stream.device, FILE_PEER_CHANNEL,
        [{ action: "stream-read", connection: stream.remote, ticket, offset, maxBytes }],
        { preSend: assertReceiving }).then((result) => {
        if (typeof result !== "string") throw new Error("FILE_PEER_BLOCK");
        return result;
      });
      void (async () => {
        const target = sinks.current.get(sink);
        const largeFile = target?.largeFile && !target.originalImage;
        let transfer: ReturnType<typeof createFileStreamReadWindow> | undefined;
        const queue: Array<{ offset: number; bytes: number; data: Promise<string> }> = [];
        let next = 0, queuedEnd = false;
        const fill = () => {
          const observedPath = peerStreamPath(stream.device);
          stream.path = observedPath;
          if (!transfer || transfer.path !== observedPath)
            transfer = createFileStreamReadWindow(observedPath, peerStreamRtt(stream.device));
          const active = transfer;
          const { limit } = active;
          const pipelineEof = largeFile && observedPath === "relay";
          while (!queuedEnd && !done && (queue.length < limit || (pipelineEof && next === size && queue.length === limit))) {
            const bytes = Math.min(active.bytes, size - next);
            const started = performance.now();
            const data = read(next, Math.max(1, bytes)).then(result => {
              active.observe(bytes, performance.now() - started, limit);
              return result;
            });
            data.catch(() => undefined);
            queue.push({ offset: next, bytes, data });
            next += bytes;
            if (bytes === 0) queuedEnd = true;
          }
        };
        fill();
        while (queue.length) {
          const block = queue.shift()!;
          const base64 = await block.data;
          assertReceiving();
          if (block.bytes === 0) { if (base64 !== "") throw new Error("FILE_PEER_BLOCK"); break; }
          if (!writeSink(sink, block.offset, base64) || sinks.current.get(sink)?.offset !== block.offset + block.bytes)
            throw new Error("FILE_PEER_BLOCK");
          fill();
        }
        if (done) return;
        done = true; clearTimeout(entry.timer); pending.current.delete(key); resolve();
      })().catch((error) => fail(error instanceof Error ? error : new Error("FILE_PEER_BLOCK")));
    });
  }
  async function command(action: string, args: unknown[], timeoutMs?: number, preSend?: () => void) {
    const stream = typeof args[0] === "string" ? streams.current.get(args[0]) : undefined;
    if (stream) return streamCommand(stream, action, args, preSend);
    return new Promise<unknown>((resolve, reject) => {
      const id = randomUUID();
      let timer = setTimeout(
        () => {
          pending.current.delete(id);
          reject(new Error("FILE_PEER_TIMEOUT"));
        },
        action === "receive"
          ? FILE_PEER_RECEIVE_TIMEOUT_MS
          : action === 'stats' ? PROBE_BUDGET_MS
          : timeoutMs && timeoutMs > FILE_PEER_COMMAND_TIMEOUT_MS
            ? timeoutMs
            : FILE_PEER_COMMAND_TIMEOUT_MS,
      );
      const entry = {
        resolve,
        reject,
        timer,
        action,
        connection: args[0],
        refresh:
          action === "receive"
            ? () => {
                clearTimeout(timer);
                timer = setTimeout(() => {
                  pending.current.delete(id);
                  reject(new Error("FILE_PEER_TIMEOUT"));
                }, FILE_PEER_RECEIVE_TIMEOUT_MS);
                entry.timer = timer;
              }
            : undefined,
      };
      pending.current.set(id, entry);
      send({ id, action, args });
    });
  }
  function rejectReceive(connection: string, reason: string) {
    for (const [id, operation] of pending.current) {
      if (operation.action !== 'receive' || operation.connection !== connection) continue;
      pending.current.delete(id);
      clearTimeout(operation.timer);
      operation.reject(new Error(reason));
    }
  }
  useEffect(() => {
    const unsubscribe = observeTransportAppState((next) => {
      available.current = next;
      setForeground(next);
      if (!next) {
        setLifecycle(n => n + 1);
        setReady(null);
      }
    }, undefined, { isHeld: backgroundTransfersHeld, onReleased: onBackgroundTransfersReleased });
    return () => { available.current = false; unsubscribe(); };
  }, []);
  useEffect(
    () => () => {
      clearPeerMedia();
      cooldown.current.clear();
    },
    [account],
  );
  useEffect(() => {
    if (!enabled || ready !== viewKey) return;
    if (!swept) {
      swept = true;
      try {
        reclaimStagedFiles(new Directory(Paths.cache, "remote-media-share", "file-peer"));
      } catch {
      }
    }
    const generation = ++epoch.current;
    const current = () =>
      epoch.current === generation &&
      liveView.current === viewKey &&
      available.current;
    let busy = false;
    const imageProbeCooldown = createPeerTransferCooldown();
    const deviceGenerations = new Map<string, object>();
    const captureDevice = (device: string) => {
      const generation = deviceGenerations.get(device);
      return () => current() && deviceGenerations.get(device) === generation;
    };
    let connection: {
      id: string;
      closeLocal: () => void;
      slowFallback?: boolean;
      remote: string;
      device: string;
      rpc: boolean;
      attachments: boolean;
      largeAttachments: boolean;
      streamAttachments: boolean;
      rangeReads: boolean;
      path: FileTransferPath;
      reuseMs: number | null;
    } | null = null;
    let idle: ReturnType<typeof setTimeout> | undefined;
    type RpcWaiter = {
      resolve: () => void;
      reject: (error: Error) => void;
      signal?: AbortSignal;
      onAbort?: () => void;
    };
    const rpcSlots = new Map<string, { active: number; waiters: RpcWaiter[] }>();
    const clearRpcSlots = (id?: string) => {
      const ids = id === undefined ? [...rpcSlots.keys()] : [id];
      for (const target of ids) {
        const slot = rpcSlots.get(target);
        if (!slot) continue;
        rpcSlots.delete(target);
        for (const waiter of slot.waiters.splice(0)) {
          if (waiter.onAbort) waiter.signal?.removeEventListener("abort", waiter.onAbort);
          waiter.reject(new Error("FILE_PEER_UNAVAILABLE"));
        }
      }
    };
    const invokePeerRpc = async (
      id: string,
      payload: string,
      timeoutMs?: number,
      body?: string,
      signal?: AbortSignal,
      beforeSend?: () => void,
    ): Promise<unknown> => {
      if (signal?.aborted) throw new Error("FILE_PEER_CANCELLED");
      if (connection?.id !== id) throw new Error("FILE_PEER_UNAVAILABLE");
      beforeSend?.();
      let slot = rpcSlots.get(id);
      if (!slot) {
        slot = { active: 0, waiters: [] };
        rpcSlots.set(id, slot);
      }
      if (slot.active < PEER_RPC_MAX_IN_FLIGHT) {
        slot.active += 1;
      } else {
        await new Promise<void>((resolve, reject) => {
          const waiter: RpcWaiter = { resolve, reject, signal };
          if (signal) {
            const onAbort = () => {
              const idx = slot!.waiters.indexOf(waiter);
              if (idx !== -1) slot!.waiters.splice(idx, 1);
              reject(new Error("FILE_PEER_CANCELLED"));
            };
            waiter.onAbort = onAbort;
            signal.addEventListener("abort", onAbort, { once: true });
          }
          slot!.waiters.push(waiter);
        });
      }
      try {
        if (signal?.aborted) throw new Error("FILE_PEER_CANCELLED");
        if (connection?.id !== id) throw new Error("FILE_PEER_UNAVAILABLE");
        beforeSend?.();
        const invokeArgs = body === undefined
          ? (timeoutMs === undefined ? [id, payload] : [id, payload, timeoutMs])
          : [id, payload, timeoutMs, body];
        return await command("invoke", invokeArgs, timeoutMs, beforeSend);
      } finally {
        let handedOff = false;
        while (slot.waiters.length > 0) {
          const next = slot.waiters.shift()!;
          if (next.onAbort) next.signal?.removeEventListener("abort", next.onAbort);
          if (next.signal?.aborted) {
            next.reject(new Error("FILE_PEER_CANCELLED"));
            continue;
          }
          handedOff = true;
          next.resolve();
          break;
        }
        if (!handedOff) {
          slot.active -= 1;
          if (slot.active === 0 && rpcSlots.get(id) === slot) {
            rpcSlots.delete(id);
          }
        }
      }
    };
    const createLocalClose = (id: string) => {
      let closed = false;
      return () => {
        if (closed) return;
        closed = true;
        if (!current()) streams.current.delete(id);
        else void command("close", [id]).catch(() => {});
      };
    };
    const close = (notify = true) => {
      clearTimeout(idle);
      const old = connection;
      connection = null;
      if (old) {
        clearRpcSlots(old.id);
        old.closeLocal();
        if (notify && epoch.current === generation && liveOwner.current === transportOwner)
          void link
            .invoke(old.device, FILE_PEER_CHANNEL, [
              { action: "close", connection: old.remote },
            ])
            .catch(() => {});
      }
    };
    const scheduleIdle = () => {
      clearTimeout(idle);
      if (connection && connection.reuseMs !== null) idle = setTimeout(close, connection.reuseMs);
    };
    peerClosed.current = (id) => {
      if (connection?.id !== id) return;
      close();
      for (const [key, p] of pending.current) {
        if (p.connection !== id) continue;
        pending.current.delete(key);
        clearTimeout(p.timer);
        p.reject(new Error('FILE_PEER_UNAVAILABLE'));
      }
    };
    let activeRtcUpload: { device: string; release(): void } | undefined;
    const unregisterReset = installPeerReset((device) => {
      deviceGenerations.set(device, {});
      if (activeRtcUpload?.device === device) activeRtcUpload.release();
      peerDownloadResumes.clearForDevice(device);
      if (connection?.device === device) close(false);
    });
    const transfer = async (
      device: string,
      url: string | null,
      signal?: AbortSignal,
      readTrace?: number,
      onProgress?: (loaded: number, total: number) => void,
      range?: FilePeerRange,
      preview?: NormalizedFilePeerPreview,
      videoCompat?: FilePeerVideoCompat,
      setup?: { image?: boolean; requireStream?: () => boolean; requireDirectStream?: boolean; assertUploadCurrent?: () => void;
        onInterrupted?: () => void; resumeOnly?: boolean;
        partial?: { key: string; shouldYield?: () => boolean; onKept: () => void } },
    ): Promise<LocalMedia | null> => {
      const { image, requireStream, assertUploadCurrent } = setup ?? {};
      const current = captureDevice(device);
      if (!current() || signal?.aborted) throw new Error("FILE_PEER_CANCELLED");
      const trace = readTrace ?? nextFileTrace();
      const remaining = cooldown.current.remaining(device) ||
        (image && connection?.device !== device ? imageProbeCooldown.remaining(device) : 0);
      if (remaining) {
        mobileDebugLog("debug", "files", "direct transfer skipped", {
          trace,
          reason: "cooldown",
          remainingMs: remaining,
        });
        return null;
      }
      if (requireStream && !requireStream()) {
        mobileDebugLog("debug", "files", "direct transfer skipped", {
          trace,
          reason: "direct-stream-required",
        });
        return null;
      }
      if (busy) {
        mobileDebugLog("debug", "files", "direct transfer skipped", {
          trace,
          reason: "busy",
        });
        return null;
      }
      busy = true;
      const startedAt = Date.now();
      let step = "link";
      let received = 0;
      let resumeBase = 0;
      let totalSize = 0;
      let partialNote: File | undefined;
      let partialKey: string | undefined;
      let yielding = false;
      let fileVersion: string | undefined;
      let fileMimeType = "";
      let lastProgress: Record<string, unknown> | undefined;
      const cancelReason = () =>
        signal?.aborted
          ? "aborted"
          : epoch.current !== generation
            ? "runtime-reset"
            : liveView.current !== viewKey
              ? "connection-changed"
              : !available.current
                ? "background"
                : null;
      if (
        connection &&
        (connection.device !== device ||
          (requireStream && !streams.current.has(connection.id)))
      )
        close();
      clearTimeout(idle);
      let transferConnection = connection;
      const id = connection?.id ?? randomUUID();
      let closeLocal = connection?.closeLocal;
      let remote = connection?.remote,
        target: File | undefined,
        complete = false;
      mobileDebugLog("debug", "files", "direct transfer start", {
        trace,
        reuseConnection: !!remote,
      });
      const cancel = () => {
        rejectReceive(id, 'FILE_PEER_CANCELLED');
        if (current()) closeLocal?.();
      };
      signal?.addEventListener("abort", cancel, { once: true });
      const assertStreamSetup = () => {
        if (!current() || signal?.aborted) throw new Error("FILE_PEER_CANCELLED");
        assertUploadCurrent?.();
        if (requireStream && !requireStream()) throw new Error("FILE_PEER_UNAVAILABLE");
      };
      const invoke = (request: unknown) => {
        assertStreamSetup();
        if (requireStream) return link.invoke<unknown>(device, FILE_PEER_CHANNEL, [request], { preSend: assertStreamSetup });
        return link.invoke<unknown>(device, FILE_PEER_CHANNEL, [request]);
      };
      let probeTimedOut = false;
      let watchdogReason: "stalled" | "slow" | undefined;
      const probe = async () => {
        if (!image) return invoke({ action: "caps" });
        let pending = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let cancelProbe: (() => void) | undefined;
        const preSend = () => {
          if (!pending) throw new Error("FILE_PEER_CANCELLED");
          assertStreamSetup();
        };
        try {
          preSend();
          const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              probeTimedOut = true;
              reject(new Error("FILE_PEER_TIMEOUT"));
            }, PROBE_BUDGET_MS);
            cancelProbe = () => reject(new Error("FILE_PEER_CANCELLED"));
            signal?.addEventListener("abort", cancelProbe, { once: true });
          });
          const result = await Promise.race([
            link.invoke<unknown>(device, FILE_PEER_CHANNEL, [{ action: "caps" }], { preSend }),
            deadline,
          ]);
          preSend();
          imageProbeCooldown.success(device);
          return result;
        } finally {
          pending = false;
          clearTimeout(timer);
          if (cancelProbe) signal?.removeEventListener("abort", cancelProbe);
        }
      };
      try {
        await link.openLink(device);
        if (!current() || signal?.aborted)
          throw new Error("FILE_PEER_CANCELLED");
        if (requireStream && !requireStream()) {
          if (remote && connection?.id === id) complete = true;
          return null;
        }
        if (!remote) {
          step = "caps";
          const caps = (await probe()) as {
            version?: number;
            streaming?: boolean;
            attachments?: boolean;
            largeAttachments?: boolean;
            streamAttachments?: boolean;
            rangeReads?: boolean;
            idleMs?: number;
            sessionBound?: boolean;
          };
          if (!current() || signal?.aborted)
            throw new Error("FILE_PEER_CANCELLED");
          if (caps?.version !== 1) {
            if (!requireStream) cooldown.current.fail(device);
            mobileDebugLog("debug", "files", "direct transfer skipped", {
              trace,
              reason: "host-version",
              version: typeof caps?.version === "number" ? caps.version : null,
            });
            return null;
          }
          if (range && caps.rangeReads !== true) return null;
          const canStream =
            (caps as { streamTransport?: unknown }).streamTransport === true &&
            (requireStream
              ? requireStream()
              : peerStreamTransport(device));
          if (canStream) {
            step = "stream-open";
            const opened = (await invoke({ action: "stream-open",
              ...(caps.sessionBound === true ? { sessionBound: true } : {}) })) as { connection?: unknown } | null;
            if (!opened || typeof opened.connection !== "string" || !/^[a-f0-9-]{36}$/.test(opened.connection))
              throw new Error("FILE_PEER_ANSWER");
            remote = opened.connection;
            if (!current() || signal?.aborted) throw new Error("FILE_PEER_CANCELLED");
            if (requireStream && !requireStream()) return null;
            streams.current.set(id, { device, remote });
            closeLocal = createLocalClose(id);
          } else if (requireStream) {
            mobileDebugLog("debug", "files", "direct transfer skipped", {
              trace,
              reason: "direct-stream-required",
            });
            return null;
          } else {
          step = "ice-config";
          const servers = await resolveDesktopIceServers(
            () =>
              auth.apiFetch(REMOTE_DESKTOP_ICE_CONFIG_PATH, {
                baseUrl: DEVICE_LINK_API_BASE_URL,
                timeoutMs: REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
                cache: "no-store",
              }),
            (diagnostic) =>
              mobileDebugLog("debug", "files", "direct transfer ice config", {
                trace,
                ...diagnostic,
              }),
          );
          if (!current() || signal?.aborted)
            throw new Error("FILE_PEER_CANCELLED");
          step = "offer";
          closeLocal = createLocalClose(id);
          const sdp = await command("offer", [
            id,
            servers,
            caps.streaming === true,
          ]);
          step = "host-answer";
          const answer = (await invoke({ action: "offer", sdp,
            ...(caps.sessionBound === true ? { sessionBound: true } : {}),
          })) as {
            connection?: string;
            sdp?: string;
          };
          if (
            !answer ||
            typeof answer.connection !== "string" ||
            !/^[a-f0-9-]{36}$/.test(answer.connection) ||
            typeof answer.sdp !== "string" ||
            answer.sdp.length > 128 * 1024
          )
            throw new Error("FILE_PEER_ANSWER");
          remote = answer.connection;
          if (!current() || signal?.aborted)
            throw new Error("FILE_PEER_CLOSED");
          step = "answer";
          await command("answer", [id, answer.sdp]);
          if (!current() || signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
          }
          connection = {
            id,
            closeLocal,
            remote,
            device,
            rpc: caps.streaming === true,
            attachments: caps.attachments === true,
            largeAttachments: caps.largeAttachments === true,
            streamAttachments: caps.streamAttachments === true,
            rangeReads: caps.rangeReads === true,
            path: 'unknown',
            reuseMs: filePeerReuseMs(caps.idleMs, caps.sessionBound),
          };
          transferConnection = connection;
          mobileDebugLog("debug", "files", "direct transfer connected", {
            trace,
            ms: Date.now() - startedAt,
            transport: streams.current.has(id) ? "agent-net-session" : "webrtc",
            ...(url === null && {
              path: streams.current.has(id) ? peerStreamPath(device) ?? "unknown" : connection.path,
              requireDirectStream: setup?.requireDirectStream === true,
            }),
          });
        }
        void command('stats', [id]).then((raw) => {
          if (current() && connection?.id === id) connection.path = fileTransferPath(raw);
        }).catch(() => {});
        if (url === null) {
          complete = true;
          cooldown.current.success(device);
          return null;
        }
        if (range && !connection?.rangeReads) { complete = true; return null; }
        const resumeUrl = videoCompat ? `${url}\u0000videoCompat=${videoCompat}` : url;
        const openRpcTimeoutMs = videoCompat ? MOBILE_MEDIA_FETCH_TRANSFER_TIMEOUT_MS : undefined;
        let resumeCandidate = !range && !preview ? peerDownloadResumes.take(cacheOwner, device, resumeUrl) : null;
        if (resumeCandidate && (!connection?.rangeReads || !connection?.rpc)) {
          resumeCandidate.dispose();
          resumeCandidate = null;
        }
        let resumedFile: File | undefined;
        let file: ReturnType<typeof parseFilePeerFile> | undefined;
        if (resumeCandidate) {
          const candidateFile = new File(resumeCandidate.uri);
          if (candidateFile.exists && candidateFile.size === resumeCandidate.received) {
            try {
              step = "open";
              const resumeRange: FilePeerRange = {
                start: resumeCandidate.received,
                end: resumeCandidate.totalSize - 1,
                version: resumeCandidate.version,
              };
              const resumeRequest = {
                action: "open",
                connection: remote,
                url,
                range: resumeRange,
                ...(videoCompat ? { videoCompat } : {}),
              };
              const resumeReply = JSON.parse(String(await invokePeerRpc(
                id,
                JSON.stringify({ channel: FILE_PEER_CHANNEL, args: [resumeRequest] }),
                openRpcTimeoutMs,
                undefined,
                signal,
              ))) as InvokeResultPayload;
              if (!resumeReply?.ok) throw new Error('FILE_PEER_CHANGED');
              const parsedResume = parseFilePeerFile(resumeReply.result);
              if (!current() || signal?.aborted) throw new Error("FILE_PEER_CLOSED");
              if (parsedResume.version !== resumeRange.version
                || (setup?.resumeOnly && (parsedResume.preview || parsedResume.mimeType !== resumeCandidate.mimeType))
                || parsedResume.size !== resumeRange.end - resumeRange.start + 1) {
                throw new Error('FILE_PEER_CHANGED');
              }
              resumedFile = candidateFile;
              resumeBase = resumeCandidate.received;
              totalSize = resumeCandidate.totalSize;
              file = parsedResume;
              mobileDebugLog("debug", "files", "direct transfer resume", {
                trace,
                resumeFrom: resumeBase,
                remaining: parsedResume.size,
                totalSize,
              });
            } catch (resumeError) {
              if (!current() || signal?.aborted) {
                if (signal?.aborted && current()) peerDownloadResumes.save(resumeCandidate);
                else resumeCandidate.dispose();
                throw resumeError;
              }
              resumeCandidate.dispose();
              resumeCandidate = null;
            }
          } else {
            resumeCandidate.dispose();
            resumeCandidate = null;
          }
        }
        if (!file && setup?.resumeOnly) return null;
        if (!file) {
          step = "open";
          const request = {
            action: "open",
            connection: remote,
            url,
            ...(range ? { range } : {}),
            ...(!range && preview ? { preview } : {}),
            ...(videoCompat ? { videoCompat } : {}),
          };
          const reply = range ? JSON.parse(String(await invokePeerRpc(
            id,
            JSON.stringify({ channel: FILE_PEER_CHANNEL, args: [request] }),
            openRpcTimeoutMs,
            undefined,
            signal,
          ))) as InvokeResultPayload : null;
          if (range && !reply?.ok) throw new Error('FILE_PEER_OPEN');
          file = parseFilePeerFile(reply?.ok ? reply.result : await invoke(request));
          if (!current() || signal?.aborted) throw new Error("FILE_PEER_CLOSED");
          if (range && (file.version !== range.version || file.size !== range.end - range.start + 1))
            throw new Error('FILE_PEER_CHANGED');
          totalSize = file.size;
        }
        fileVersion = file.version;
        fileMimeType = file.mimeType;
        if (resumedFile) target = resumedFile;
        if (!canStagePeerMedia(file.size, Paths.availableDiskSpace)) {
          mobileDebugLog("debug", "files", "direct transfer skipped", {
            trace,
            reason: "storage",
            size: file.size,
          });
          return null;
        }
        step = "receive";
        const transferStartedAt = Date.now();
        if (!target) {
          const directory = new Directory(
            Paths.cache,
            "remote-media-share",
            "file-peer",
          );
          directory.create({ intermediates: true, idempotent: true });
          const name = randomUUID();
          target = new File(directory, name);
          target.create();
          const key = setup?.partial?.key;
          if (key?.endsWith(`-${file.version}-${file.size}`) && !file.preview) {
            partialKey = key;
            try {
              partialNote = new File(directory, name + PARTIAL_KEY_SUFFIX);
              partialNote.writeSync(key);
            } catch {}
          }
        }
        const handle = target.open();
        if (resumeBase > 0) handle.offset = resumeBase;
        sinks.current.set(id, {
          handle,
          size: file.size,
          offset: 0,
          largeFile: !preview && !range && !file.preview && file.size >= 4 * 1024 * 1024,
          originalImage: !preview && !range && !file.preview && /^image\//i.test(file.mimeType),
          baseOffset: resumeBase,
          totalSize,
          onProgress: partialKey ? (loaded, total) => {
            if (!yielding && loaded >= YIELD_AFTER_BYTES && total - loaded >= YIELD_MIN_REMAINING_BYTES
              && setup?.partial?.shouldYield?.()) {
              yielding = true;
              rejectReceive(id, 'FILE_PEER_YIELD');
            }
            onProgress?.(loaded, total);
          } : onProgress,
        });
        try { onProgress?.(resumeBase, totalSize); } catch { }
        let sampling = false;
        let ended = false;
        const watchStall = createFileTransferWatchdog(Date.now);
        const watchRate = range ? undefined : createFileTransferWatchdog(Date.now, { totalBytes: file.size });
        let sampledBytes = 0;
        const sampler = setInterval(() => {
          if (ended || !current()) return;
          const written = sinks.current.get(id)?.offset ?? 0;
          const reason = watchStall(written) ?? (sampledBytes > 0 && written > sampledBytes ? watchRate?.(written) : null);
          sampledBytes = written;
          if (reason && !watchdogReason) {
            watchdogReason = reason;
            if (reason === "slow" && transferConnection) transferConnection.slowFallback = true;
            mobileDebugLog('debug', 'files', 'slow transfer fallback', { trace, reason, path: connection?.path });
            rejectReceive(id, 'FILE_PEER_SLOW');
            closeLocal?.();
          }
          if (watchdogReason || sampling) return;
          sampling = true;
          let settled = false;
          const budget = setTimeout(() => {
            if (settled) return;
            settled = true;
            sampling = false;
          }, PROBE_BUDGET_MS);
          void command("stats", [id])
            .then((raw) => {
              if (settled || ended) return;
              if (connection?.id === id) connection.path = fileTransferPath(raw);
              if (!mobileDebugEnabled()) return;
              lastProgress = {
                elapsedMs: Date.now() - transferStartedAt,
                written: sinks.current.get(id)?.offset ?? null,
                size: file.size,
                stats: parseTransportStats(raw),
              };
              mobileDebugLog("debug", "files", "direct transfer progress", {
                trace,
                ...lastProgress,
              });
            })
            .catch(() => {})
            .finally(() => {
              if (settled) return;
              settled = true;
              clearTimeout(budget);
              sampling = false;
            });
        }, PROGRESS_SAMPLE_MS);
        try {
          await command("receive", [id, file.ticket, file.size, id]);
          if (
            !current() ||
            signal?.aborted ||
            sinks.current.get(id)?.offset !== file.size
          )
            throw new Error("FILE_PEER_SIZE");
        } finally {
          ended = true;
          clearInterval(sampler);
          received = sinks.current.get(id)?.offset ?? received;
          sinks.current.delete(id);
          try {
            handle.close();
          } catch {}
        }
        if (resumeBase > 0 && target.size !== totalSize) throw new Error("FILE_PEER_SIZE");
        const result: LocalMedia = {
          ossKey: "",
          size: totalSize,
          mimeType: file.mimeType,
          version: file.version,
          ...(file.preview ? { preview: true } : {}),
        };
        const completed = target;
        if (
          !recordPeerMedia(result, target.uri, () => {
            if (completed.exists) completed.delete();
          })
        ) {
          mobileDebugLog("debug", "files", "direct transfer skipped", {
            trace,
            reason: "staging-budget",
            size: totalSize,
          });
          return null;
        }
        target = undefined;
        complete = true;
        cooldown.current.success(device);
        mobileDebugLog("debug", "files", "direct transfer done", {
          trace,
          ms: Date.now() - startedAt,
          size: totalSize,
          ...(resumeBase > 0 ? { resumedFrom: resumeBase } : {}),
          mime: file.mimeType,
          transferMs: Date.now() - transferStartedAt,
          bytesPerSecond: Math.round(
            (file.size * 1000) / Math.max(1, Date.now() - transferStartedAt),
          ),
          lastProgress,
        });
        return result;
      } catch (error) {
        const cancelled = cancelReason();
        const totalReceived = resumeBase + received;
        const reconnectable = !!setup?.onInterrupted && step === "receive" && !signal?.aborted
          && isInterruptedFileRead(error) && streams.current.has(id) && peerStreamTransport(device);
        const interrupted = reconnectable && totalSize - totalReceived <= FILE_PEER_RANGE_BYTES;
        const kept = !!partialKey && !!target?.exists && target.size === totalReceived
          && liveAccount.current === account && adoptDownloadPrefix(partialKey, target.uri);
        if (kept) target = undefined;
        let retainedForResume = false;
        if (
          !range
          && !preview
          && url !== null
          && (signal?.aborted || interrupted)
          && current()
          && target?.exists
          && totalReceived > 0
          && totalReceived < totalSize
          && target.size === totalReceived
          && fileVersion
          && connection?.rangeReads
          && connection?.rpc
        ) {
          const staged = target;
          const resumeKeyUrl = videoCompat ? `${url}\u0000videoCompat=${videoCompat}` : url;
          retainedForResume = peerDownloadResumes.save({
            owner: cacheOwner,
            device,
            url: resumeKeyUrl,
            uri: staged.uri,
            received: totalReceived,
            totalSize,
            mimeType: fileMimeType,
            version: fileVersion,
            dispose: () => {
              try {
                if (staged.exists) staged.delete();
              } catch {
              }
            },
          });
          if (retainedForResume) target = undefined;
        }
        mobileDebugLog("warn", "files", "direct transfer failed", {
          trace,
          step,
          ms: Date.now() - startedAt,
          received: totalReceived,
          ...(retainedForResume || kept ? { retainedForResume: true } : {}),
          error: errorText(error),
          cancelled,
          lastProgress,
        });
        if (!current() || signal?.aborted)
          throw new Error("FILE_PEER_CANCELLED");
        assertUploadCurrent?.();
        if (kept && (yielding || reconnectable)) {
          setup?.partial?.onKept();
          return null;
        }
        if (interrupted && (retainedForResume || range)) {
          setup?.onInterrupted?.();
          return null;
        }
        if (probeTimedOut) imageProbeCooldown.fail(device);
        else if (watchdogReason !== "slow" && step !== "open" && !(requireStream && !requireStream()))
          cooldown.current.fail(device);
        return null;
      } finally {
        busy = false;
        signal?.removeEventListener("abort", cancel);
        try {
          if (target?.exists) target.delete();
        } catch {
        }
        try {
          if (partialNote?.exists) partialNote.delete();
        } catch {
        }
        if (transferConnection) {
          if (connection === transferConnection) {
            if (complete && current()) scheduleIdle();
            else close();
          }
        } else {
          closeLocal?.();
          if (remote && liveOwner.current === transportOwner)
            void link.invoke(device, FILE_PEER_CHANNEL, [
              { action: 'close', connection: remote },
            ]).catch(() => {});
        }
      }
    };
    const queueRead = createFileReadQueue();
    let waitingReads = 0;
    const takeTurn = <T,>(read: () => Promise<T>, signal?: AbortSignal, yields = false): Promise<T> => {
      if (yields) return queueRead("connection", read, signal);
      let waiting = true;
      waitingReads += 1;
      const settle = () => {
        if (waiting) waitingReads -= 1;
        waiting = false;
      };
      const result = queueRead("connection", () => { settle(); return read(); }, signal);
      result.then(settle, settle);
      return result;
    };
    const unregister = installPeerFileDownload(
      async (device, url, signal, readTrace, metadata, onProgress, range, onStart, preview, videoCompat) => {
        const normalizedPreview = !range ? parseFilePeerPreview(preview) : undefined;
        const cacheUrl = videoCompat ? `${url}\u0000videoCompat=${videoCompat}` : url;
        const active = captureDevice(device);
        const yields = metadata?.yieldsToReads === true;
        const resumable = !!metadata && !metadata.skipCache && !range && !normalizedPreview && !videoCompat;
        const live = () => active() && !signal?.aborted;
        const check = (result?: LocalMedia | null) => {
          if (live()) return;
          const uri = result && peerMediaUri(result);
          if (uri) releasePeerMedia(uri);
          throw new Error("FILE_PEER_CANCELLED");
        };
        const readCached = async (cache: Awaited<typeof fileCache>) => {
          if (!cache || metadata?.skipCache) return null;
          const cached = normalizedPreview
            ? (await cache.readImagePreview?.(device, cacheUrl, normalizedPreview, metadata, live).catch(() => null))
              ?? (await cache.read(device, cacheUrl, metadata, live).catch(() => null))
            : await cache.read(device, cacheUrl, metadata, live).catch(() => null);
          check(cached);
          if (cached) {
            try { onProgress?.(cached.size, cached.size); } catch { }
            mobileDebugLog('debug', 'files', 'file cache hit', { trace: readTrace, size: cached.size });
          }
          return cached;
        };
        if (busy && !range && !metadata?.skipCache && validFileVersion(metadata?.version) && !isScopedPeer(device)) {
          check();
          const hit = await readCached(await fileCache);
          if (hit) return hit;
        }
        const readWhole = (firstAttempt: boolean) => takeTurn<LocalMedia | null | typeof CONTINUE_PARTIAL>(
          async () => {
            check();
            if (range) {
              onStart?.();
              const result = await transfer(device, url, signal, readTrace, onProgress, range, undefined, videoCompat);
              check(result);
              return result;
            }
            const cache = await fileCache;
            if (metadata?.skipCache) {
              if (normalizedPreview) {
                await cache?.invalidateImagePreview?.(device, cacheUrl, normalizedPreview).catch(() => undefined);
              } else {
                peerDownloadResumes.discard(cacheOwner, device, cacheUrl);
                await cache?.invalidate(device, cacheUrl).catch(() => undefined);
              }
            }
            const cached = await readCached(cache);
            if (cached) return cached;
            const partialKey = resumable
              ? await cache?.partialKey?.(device, cacheUrl, metadata).catch(() => undefined) : undefined;
            if (firstAttempt && partialKey && cache?.hasPartial(partialKey)) return CONTINUE_PARTIAL;
            if (metadata && !normalizedPreview) await cache?.prune(device, cacheUrl, metadata.size).catch(() => false);
            check();
            let interrupted = false;
            let kept = false;
            let result = await transfer(device, url, signal, readTrace, onProgress, undefined, normalizedPreview, videoCompat, {
              image: !!normalizedPreview || /^image\//i.test(metadata?.mimeType ?? ""),
              onInterrupted: () => { interrupted = true; },
              ...(partialKey ? { partial: {
                key: partialKey,
                onKept: () => { kept = true; },
                ...(yields && firstAttempt ? { shouldYield: () => waitingReads > 0 } : {}),
              } } : {}),
            });
            check(result);
            if (kept) return firstAttempt ? CONTINUE_PARTIAL : null;
            if (interrupted) {
              try {
                check();
                result = await transfer(device, url, signal, readTrace, onProgress, undefined, undefined, videoCompat, {
                  requireStream: () => active() && peerStreamTransport(device), resumeOnly: true,
                });
              } finally {
                if (active() && !signal?.aborted) peerDownloadResumes.discard(cacheOwner, device, cacheUrl);
              }
            }
            let previewMetadata = metadata;
            if (url.startsWith("xdt-file://") && normalizedPreview && validFileVersion(metadata?.version)) {
              for (let attempt = 0; result?.preview && !validFileVersion(result.version); attempt++) {
                check(result);
                const after = await link.invoke<{ version?: string; size: number; mimeType: string }>(
                  device, DEVICE_LINK_MEDIA_FETCH_CHANNEL, [{ url, prepareOnly: true, metadataOnly: true }],
                ).catch(error => {
                  const uri = result && peerMediaUri(result);
                  if (uri) releasePeerMedia(uri);
                  throw error;
                });
                check(result);
                if (validFileVersion(after?.version) && after.version === previewMetadata?.version && after.size === previewMetadata.size) {
                  result.version = after.version;
                  break;
                }
                const uri = peerMediaUri(result);
                if (uri) releasePeerMedia(uri);
                if (attempt || !validFileVersion(after?.version)) throw new Error("FILE_PEER_CHANGED");
                previewMetadata = after;
                result = await transfer(device, url, signal, readTrace, onProgress, undefined, normalizedPreview, videoCompat, { image: true });
              }
            }
            if (result && active() && !signal?.aborted) {
              if (result.preview && normalizedPreview) {
                if (!validFileVersion(result.version) || result.version === previewMetadata?.version) {
                  await cache?.storeImagePreview?.(device, cacheUrl, normalizedPreview, previewMetadata, result).catch(() => undefined);
                }
              } else if (!result.preview) {
                await cache?.store(device, cacheUrl, metadata, result).catch(() => undefined);
              }
            }
            check(result);
            return result;
          },
          signal,
          yields,
        );
        const readMissing = async () => {
          const cache = await fileCache;
          if (!cache || !metadata) return undefined;
          return cache.resumeDownload(device, cacheUrl, metadata, live, async missing => {
            for (let retry = 0; ; retry++) {
              let interrupted = false;
              const part = await transfer(device, url, signal, readTrace, undefined, missing, undefined, undefined, {
                onInterrupted: () => { interrupted = true; },
              });
              if (!part && interrupted && retry < 2) continue;
              const uri = part && peerMediaUri(part);
              if (!uri) return null;
              try {
                check();
                return await new File(uri).bytes();
              } finally { releasePeerMedia(uri); }
            }
          }, onProgress, read => takeTurn(read, signal, yields)).catch(() => null);
        };
        const whole = await readWhole(true);
        if (whole !== CONTINUE_PARTIAL) return whole;
        const completed = await readMissing();
        check(completed);
        if (completed !== undefined) return completed;
        const again = await readWhole(false);
        return again === CONTINUE_PARTIAL ? null : again;
      },
    );
    const unregisterUploadProbe = installPeerUploadProbe(async (device, size) => {
      const current = captureDevice(device);
      if (!current() || cooldown.current.remaining(device)) return false;
      if (connection?.device === device)
        return canSendPeerAttachment(connection, size);
      await link.openLink(device);
      if (!current()) return false;
      const caps = (await link.invoke<unknown>(device, FILE_PEER_CHANNEL, [
        { action: "caps" },
      ])) as {
        version?: number;
        attachments?: boolean;
        largeAttachments?: boolean;
      } | null;
      return (
        current() &&
        caps?.version === 1 &&
        canSendPeerAttachment(
          {
            attachments: caps.attachments === true,
            largeAttachments: caps.largeAttachments === true,
          },
          size,
        )
      );
    });
    const unregisterUpload = installPeerUpload(
      (device, uri, metadata, signal, onProgress, options?: PeerUploadOptions) => {
        const requireStream = options?.requireDirectStream || options?.requireAgentNetStream
          ? () => {
              if (!peerStreamTransport(device)) return false;
              const path = peerStreamPath(device);
              return path === "direct" || (!options.requireDirectStream && path === "relay");
            }
          : undefined;
        const current = captureDevice(device);
        return takeTurn(
          async () => {
            const deliveryAccount = liveAccount.current;
            const deliveryRealm = getActiveMobileSessionRealm();
            const deliveryOwner = getMobileAuthOwner();
            const deliveryRoute = getSelfHostedRelayRouteGeneration();
            const deliveryRevocation = revokedDevicesStore.getRevocationToken(device);
            const deliveryUserClose = link.getUserCloseEpoch?.(device) ?? 0;
            const deliveryScopeCurrent = () =>
              liveAccount.current === deliveryAccount &&
              getActiveMobileSessionRealm() === deliveryRealm &&
              isMobileAuthOwnerCurrent(deliveryOwner) &&
              getSelfHostedRelayRouteGeneration() === deliveryRoute &&
              !revokedDevicesStore.has(device) &&
              revokedDevicesStore.getRevocationToken(device) === deliveryRevocation &&
              (link.getUserCloseEpoch?.(device) ?? 0) === deliveryUserClose;
            options?.onScopeCheck?.(deliveryScopeCurrent);
            const check = () => {
              if (signal?.aborted) throw new Error("FILE_PEER_CANCELLED");
              options?.assertCurrent?.();
              if (!current()) {
                throw new Error(
                  requireStream ? "FILE_PEER_RESET" : "FILE_PEER_CANCELLED",
                );
              }
            };
            const awaitUpload = <T,>(work: Promise<T>): Promise<T> => {
              if (!signal) return work;
              if (signal.aborted) return Promise.reject(new Error("FILE_PEER_CANCELLED"));
              return new Promise<T>((resolve, reject) => {
                const onAbort = () => reject(new Error("FILE_PEER_CANCELLED"));
                signal.addEventListener("abort", onAbort, { once: true });
                work.then(
                  (value) => {
                    signal.removeEventListener("abort", onAbort);
                    resolve(value);
                  },
                  (error) => {
                    signal.removeEventListener("abort", onAbort);
                    reject(error);
                  },
                );
              });
            };
            if (signal?.aborted) throw new Error("FILE_PEER_CANCELLED");
            if (!current()) {
              if (requireStream) return null;
              throw new Error("FILE_PEER_CANCELLED");
            }
            if (cooldown.current.remaining(device)) return null;
            options?.assertCurrent?.();
            if (requireStream && !requireStream()) return null;
            let handle: ReturnType<File["open"]> | undefined;
            let deliveryRejected: unknown;
            let rtcUpload: typeof activeRtcUpload;
            const holdDirectUpload = () => {
              if (rtcUpload || peerStreamPath(device) !== "direct") return;
              rtcUpload = { device, release: holdRtcUpload(device) };
              activeRtcUpload = rtcUpload;
              signal?.addEventListener("abort", rtcUpload.release, { once: true });
            };
            try {
              if (requireStream) holdDirectUpload();
              const trace = options?.trace ?? nextFileTrace();
              await transfer(
                device,
                null,
                signal,
                trace,
                undefined,
                undefined,
                undefined,
                undefined,
                { requireStream, requireDirectStream: options?.requireDirectStream, assertUploadCurrent: options?.assertCurrent },
              );
              check();
              const active = connection;
              if (
                !active ||
                active.device !== device ||
                (requireStream &&
                  (!streams.current.has(active.id) || !requireStream())) ||
                !canSendPeerAttachment(active, metadata.size)
              )
                return null;
              clearTimeout(idle);
              busy = true;
              handle = new File(uri).open();
              const transferStartedAt = Date.now();
              const sessionStream = streams.current.get(active.id);
              if (sessionStream) holdDirectUpload();
              const ensureStreamDataAllowed = () => {
                check();
                if (
                  requireStream &&
                  (!streams.current.has(active.id) || !requireStream())
                ) {
                  throw new Error("FILE_PEER_UNAVAILABLE");
                }
              };
              const ensureStreamCancelAllowed = () => {
                if (!current()) throw new Error("FILE_PEER_CANCELLED");
                if (!signal?.aborted) options?.assertCurrent?.();
                if (
                  requireStream &&
                  (!streams.current.has(active.id) || !peerStreamTransport(device))
                ) {
                  throw new Error("FILE_PEER_UNAVAILABLE");
                }
              };
              const sendAttachment = (
                request: Record<string, unknown>,
                timeoutMs?: number,
                body?: string,
                rpcSignal?: AbortSignal,
              ) => {
                const beforeSend =
                  request.op === "cancel"
                    ? ensureStreamCancelAllowed
                    : ensureStreamDataAllowed;
                beforeSend();
                const payload = JSON.stringify({
                  channel: FILE_PEER_CHANNEL,
                  args: [
                    {
                      action: "attachment",
                      connection: active.remote,
                      request,
                    },
                  ],
                });
                return invokePeerRpc(
                  active.id,
                  payload,
                  timeoutMs,
                  body,
                  rpcSignal,
                  beforeSend,
                );
              };
              const result = await uploadPeerAttachment(
                metadata,
                async (offset, length) => {
                  ensureStreamDataAllowed();
                  handle!.offset = offset;
                  const bytes = await handle!.readBytes(length);
                  if (bytes.length !== length)
                    throw new Error("FILE_PEER_CHANGED");
                  ensureStreamDataAllowed();
                  return encodePeerAttachmentChunkBase64(bytes);
                },
                async (request, timeoutMs, body) => {
                  if (request.op === "cancel") {
                    if (!current()) throw new Error("FILE_PEER_CANCELLED");
                    const raw = await sendAttachment(request, timeoutMs);
                    const response = JSON.parse(String(raw));
                    if (!response.ok) throw new Error("FILE_PEER_UPLOAD");
                    return response.result;
                  }
                  check();
                  const sent = sendAttachment(request, timeoutMs, body, signal);
                  if (request.op === "begin") {
                    void sent
                      .then((raw) => {
                        const ticket = signal?.aborted
                          ? JSON.parse(String(raw))?.result?.ticket
                          : undefined;
                        if (typeof ticket === "string" && current()) {
                          return sendAttachment({ op: "cancel", ticket });
                        }
                        return undefined;
                      })
                      .catch(() => {});
                  }
                  const raw = await awaitUpload(sent);
                  if (request.op !== "finish") check();
                  const response = JSON.parse(String(raw));
                  if (!response.ok) throw new Error("FILE_PEER_UPLOAD");
                  return response.result;
                },
                check,
                onProgress
                  ? (bytes) => {
                      try {
                        onProgress(bytes, metadata.size);
                      } catch {}
                    }
                  : undefined,
                active.streamAttachments === true,
                () => {
                  try {
                    if (signal?.aborted) throw new Error("FILE_PEER_CANCELLED");
                    options?.assertCurrent?.();
                    if (!available.current || !deliveryScopeCurrent()) {
                      throw new Error("FILE_PEER_CANCELLED");
                    }
                  } catch (error) {
                    deliveryRejected = error ?? new Error("FILE_PEER_CANCELLED");
                    throw deliveryRejected;
                  }
                },
              );
              const ms = Date.now() - transferStartedAt;
              mobileDebugLog("debug", "files", "peer attachment uploaded", {
                trace,
                transport: sessionStream ? "agent-net-session" : "webrtc",
                path: sessionStream && streams.current.get(active.id) === sessionStream
                  ? peerStreamPath(device) ?? "unknown"
                  : active.path,
                requireDirectStream: options?.requireDirectStream === true,
                bytes: metadata.size,
                transferMs: ms,
                stream: active.streamAttachments === true,
                bytesPerSecond: Math.round(
                  (metadata.size * 1000) / Math.max(1, ms),
                ),
              });
              return result;
            } catch (error) {
              if (deliveryRejected) throw deliveryRejected;
              if (signal?.aborted) throw new Error("FILE_PEER_CANCELLED");
              if (!current()) {
                if (requireStream) return null;
                throw new Error("FILE_PEER_CANCELLED");
              }
              options?.assertCurrent?.();
              const requiredPathLost = requireStream && !requireStream();
              if (!requiredPathLost) {
                cooldown.current.fail(device);
                if (connection?.device === device) close();
              } else if (
                connection?.device === device &&
                (!streams.current.has(connection.id) || !peerStreamTransport(device))
              ) {
                close();
              }
              return null;
            } finally {
              if (rtcUpload) {
                signal?.removeEventListener("abort", rtcUpload.release);
                rtcUpload.release();
                if (activeRtcUpload === rtcUpload) activeRtcUpload = undefined;
              }
              try {
                handle?.close();
              } catch {}
              busy = false;
              if (current()) scheduleIdle();
            }
          },
          signal,
        );
      },
      (device, size) => {
        if (!current() || cooldown.current.remaining(device)) return false;
        if (connection?.device === device) return canSendPeerAttachment(connection, size);
        return true;
      },
    );
    const unregisterInvoke = installPeerInvoke(
      async (device, channel, args) => {
        const current = captureDevice(device);
        if (!canUsePeerInvoke(channel, args)) return null;
        if (!current()) throw new Error("FILE_PEER_CANCELLED");
        if (cooldown.current.remaining(device)) return null;
        if (connection?.device !== device || !connection.rpc) {
          return null;
        }
        const rpcConnection = connection;
        const id = rpcConnection.id;
        clearTimeout(idle);
        try {
          const raw = await invokePeerRpc(
            id,
            JSON.stringify({ channel, args }),
          );
          if (!current()) throw new Error("FILE_PEER_CANCELLED");
          const result = JSON.parse(String(raw)) as InvokeResultPayload;
          if (!result || typeof result.ok !== "boolean")
            throw new Error("FILE_PEER_REPLY");
          return result;
        } catch {
          if (!current()) throw new Error("FILE_PEER_CANCELLED");
          if (!rpcConnection.slowFallback) cooldown.current.fail(device);
          if (!busy && connection?.id === id) close();
          return null;
        } finally {
          if (current() && !busy) scheduleIdle();
        }
      },
    );
    mobileDebugLog("debug", "files", "direct transfer ready");
    return () => {
      mobileDebugLog("debug", "files", "direct transfer reset", {
        busy,
        pendingCommands: pending.current.size,
      });
      close();
      clearRpcSlots();
      peerClosed.current = null;
      ++epoch.current;
      unregister();
      unregisterInvoke();
      unregisterUpload();
      unregisterUploadProbe();
      unregisterReset();
      activeRtcUpload?.release();
      for (const p of pending.current.values()) {
        clearTimeout(p.timer);
        p.reject(new Error("FILE_PEER_CLOSED"));
      }
      pending.current.clear();
      for (const sink of sinks.current.values()) {
        try {
          sink.handle.close();
        } catch {}
      }
      sinks.current.clear();
      streams.current.clear();
      view.current?.injectJavaScript(
        "if (typeof runtime !== 'undefined') runtime.dispose();true;",
      );
    };
  }, [enabled, ready, viewKey]);
  const handleProcessTerminated = () => {
    if (!available.current || liveView.current !== viewKey) return;
    mobileDebugLog("warn", "files", "direct transfer runtime terminated", {
      crashes,
    });
    setReady(null);
    if (getEffectiveAppState() !== "active") {
      available.current = false;
      setForeground(false);
      setLifecycle(n => n + 1);
      return;
    }
    setCrashes((n) => Math.min(2, n + 1));
  };
  if (!enabled) return null;
  return (
    <View
      pointerEvents="none"
      accessible={false}
      style={{ position: "absolute", width: 1, height: 1, opacity: 0 }}
    >
      <WebView
        ref={view}
        key={viewKey}
        source={{ html, baseUrl: origin }}
        javaScriptEnabled
        originWhitelist={[origin]}
        onShouldStartLoadWithRequest={(r) =>
          r.url === origin || r.url === origin + "/" || r.url === "about:blank"
        }
        allowFileAccess={false}
        allowFileAccessFromFileURLs={false}
        allowUniversalAccessFromFileURLs={false}
        setSupportMultipleWindows={false}
        mixedContentMode="never"
        mediaCapturePermissionGrantType="deny"
        incognito
        onContentProcessDidTerminate={handleProcessTerminated}
        onRenderProcessGone={handleProcessTerminated}
        onMessage={(event) => {
          try {
            if (!available.current || liveView.current !== viewKey) return;
            if (event.nativeEvent.data.length > 8 * 1024 * 1024) return;
            const m = JSON.parse(event.nativeEvent.data);
            if (m.type === "ready") {
              setReady(viewKey);
              return;
            }
            if (m.type === 'closed' && typeof m.connection === 'string') {
              peerClosed.current?.(m.connection);
              return;
            }
            if (m.type === "reply") {
              const p = pending.current.get(m.id);
              if (!p) return;
              pending.current.delete(m.id);
              clearTimeout(p.timer);
              if (m.ok === true) p.resolve(m.result);
              else p.reject(new Error("FILE_PEER_UNAVAILABLE"));
            } else if (m.type === "write") {
              let ok = false;
              try {
                const [id, offset, base64] = m.args;
                ok = writeSink(id, offset, base64);
              } catch {}
              send({ type: "writeReply", id: m.id, ok });
            }
          } catch {}
        }}
      />
    </View>
  );
}
