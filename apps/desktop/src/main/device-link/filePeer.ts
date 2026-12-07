import { app, ipcMain } from 'electron';
import { randomUUID, createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  createFileReadQueue,
  createPeerTransferCooldown,
  canUsePeerInvoke,
  canServePeerInvoke,
  type InvokeResultPayload,
  uploadPeerAttachment,
  FILE_PEER_CHUNK_BYTES,
  FILE_PEER_MAX_BYTES,
  type FilePeerRange,
  RPC_BODY_MAX_BYTES,
  canSendPeerAttachment,
  FILE_PEER_IDLE_MS,
  FILE_PEER_WRITE_BATCH_BYTES,
  FILE_PEER_COMMAND_TIMEOUT_MS,
  FILE_PEER_RECEIVE_TIMEOUT_MS,
  FILE_PEER_PROGRESS_SAMPLE_MS,
  createFileTransferWatchdog,
  fileTransferPath,
  filePeerReuseMs,
  validFileVersion,
  type FileTransferPath,
  FILE_PEER_CHANNEL,
  parseFilePeerRequest,
  parseFilePeerFile,
  type FilePeerFile,
  type FilePeerRequest,
  shortDeviceRef,
} from '@cindy/device-link';
import { FILE_PEER_LOCAL, type FilePeerCommand } from '../../shared/filePeer';
import { registerRtcTraffic } from './linkTraffic.desktop';
import { DesktopCaptureWindow } from '../remote-desktop/captureWindow';
import { loadDesktopIceServers } from '../remote-desktop/iceConfig';
import { resolveAuthorizedMedia } from './mediaFetch';
import {
  THUMB_INPUT_MAX_BYTES,
  THUMB_RENDER_TIMEOUT_MS,
  canThumbnailImage,
  createImagePreviewCache,
  renderChatThumbnailSharp,
  withThumbnailRenderTimeout,
  type ChatThumbnailRenderer,
} from './chatThumbnail';
import { mimeOf } from './mediaMime';
import { readDeviceLinkSettings } from './settings-store.desktop';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from './broadcast-tap';
import { captureFilePeerScope, invalidateFilePeerScopes } from './filePeerScope';
import { createLogger } from '../logger.js';
import { handlePeerAttachment } from './peerAttachmentStore';
import { readFileBytes, readFileVersion } from './fileVersion';
import { remoteFileVersionCache, type FileVersionMetadata } from './remoteFileVersionCache';
import { createSourceFileAccessError, isSourceFileAccessError, withSourceFileHandleContext } from './sourceFileError';

// Local-only diagnostics (scope is not upload-allowlisted): stages, sizes and timings, never paths.
const log = createLogger('device-link:filePeer');
const short = (id: string | undefined) => (id ? shortDeviceRef(id) : '?');
const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200);

type Owner = ReturnType<typeof captureDataOwnerBroadcastScope>;
interface Connection {
  peer: string;
  owner: Owner;
  timer?: ReturnType<typeof setTimeout>;
  incoming: boolean;
  opening?: boolean;
  idleMs?: number | null;
  invoke?: (channel: string, args: unknown[]) => Promise<unknown>;
  /**
   * The bytes go on the invoke channel (the Agent-Net session) instead of WebRTC: no capture window, no ICE. Both
   * directions keep every check of the data channel path (they run the same handlers).
   */
  stream?: boolean;
  /** Outgoing stream connection: the peer's connection id and the invoke that reaches it. */
  remote?: string;
  send?: Invoke;
}
interface Source {
  fileSize: number;
  start: number;
  connection: string;
  file?: FileHandle;
  /** Transcoded WebP preview bytes held for the lifetime of this ticket (mutually exclusive with disk `file`). */
  previewBytes?: Buffer;
  size: number;
  absPath: string;
  version: string;
  sourceVersion?: string;
  offset: number;
  busy: boolean;
  openedAt: number;
  /** `stream-read` blocks of this ticket, served one after another in the order they arrived. */
  chain?: Promise<unknown>;
}
interface Sink {
  connection: string;
  file: FileHandle;
  size: number;
  offset: number;
  busy: boolean;
  reportProgress(): void;
}
interface Outgoing {
  id: string;
  remote?: string;
  busy: boolean;
  invoke: Invoke;
  rpc?: boolean;
  attachments?: boolean;
  pluginPackages?: boolean;
  /** 对端接收直连附件不设固定上限(只看磁盘空间);旧端仍按 OSS 上限拒收更大的附件。 */
  largeAttachments?: boolean;
  /** 对端接受多块在途与二进制写入;旧端仍逐块等确认、按 base64 发送。 */
  streamAttachments?: boolean;
  rangeReads?: boolean;
  path?: FileTransferPath;
  /** Earliest between-file route check, only set after a slow relayed transfer. */
  reprobeAt?: number;
  rpcActive?: number;
  /** The bytes go on the Agent-Net session (see Connection.stream). */
  stream?: boolean;
}
const outgoing = new Map<string, Outgoing>();
/** Blocks in flight while receiving over the session: 4 × 256 KiB, the data channel's 1 MiB window. */
const STREAM_READS_IN_FLIGHT = 4;
let streamTransport: (peer: string) => boolean = () => false;
/**
 * index.ts: whether file bytes to this peer may go on the invoke channel, i.e. a same-account Agent-Net session exists.
 * Both ends must also advertise `streamTransport`; otherwise (phones, older Desktops) WebRTC as before.
 */
export function setFilePeerStreamTransport(check: (peer: string) => boolean): void { streamTransport = check; }
/** Images that already fit inside a single 16 KiB wire chunk skip WebP transcoding. */
const FILE_PEER_PREVIEW_MIN_SOURCE_BYTES = FILE_PEER_CHUNK_BYTES;
const previewCache = createImagePreviewCache();
let previewCacheOwner: Owner | undefined;
let previewRenderer: ChatThumbnailRenderer<Buffer> = renderChatThumbnailSharp;
function refreshPreviewCacheOwner() {
  if (!previewCacheOwner || !isDataOwnerBroadcastScopeCurrent(previewCacheOwner)) {
    previewCache.clear();
    previewCacheOwner = captureDataOwnerBroadcastScope();
  }
}
const cooldown = createPeerTransferCooldown();
type ReceivedFile = { path: string; size: number; mimeType: string; version?: string; dispose(): Promise<void> };
let cooldownOwner: Owner | undefined;
function refreshCooldownOwner() {
  if (!cooldownOwner || !isDataOwnerBroadcastScopeCurrent(cooldownOwner)) {
    cooldown.clear();
    cooldownOwner = captureDataOwnerBroadcastScope();
  }
}
const connections = new Map<string, Connection>();
const sources = new Map<string, Source>();
const sinks = new Map<string, Sink>();
const replies = new Map<
  string,
  {
    connection: string;
    resolve(value?: string): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
    /** Diagnostics probe: transfer progress must never refresh its timeout. */
    probe?: boolean;
  }
>();
let finishDataTraffic: ReturnType<typeof registerRtcTraffic> | undefined;
const host = new DesktopCaptureWindow(() => stopFilePeers(), 'files');
let starting: Promise<void> | null = null;
/** Transfers slower than one sample interval log runtime stats once per interval. */
const PROGRESS_SAMPLE_MS = 1_000;
/** After EOF, keep sampling until the data channel buffer drains, at most this long. */
const DRAIN_SAMPLE_MS = 30_000;
const monitors = new Map<string, { connection: string; stop(): void }>();

/**
 * Diagnostics-only stats probe. Unlike command(), it neither renews the idle timer nor
 * stops the connection on timeout, and its pending entry is marked `probe` so transfer
 * chunks cannot stretch the 5s budget. Sampling can neither keep alive nor break a
 * transfer.
 */
function probeStats(connection: string, budgetMs = 5_000): Promise<string | null> {
  // A session connection has no WebRTC statistics (its route is the Agent-Net route).
  const contents = host.contents;
  if (!connections.has(connection) || connections.get(connection)!.stream || !contents || contents.isDestroyed())
    return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = randomUUID();
    const timer = setTimeout(() => {
      replies.delete(id);
      resolve(null);
    }, budgetMs);
    timer.unref();
    replies.set(id, {
      connection,
      resolve: (value) => resolve(value ?? null),
      reject: () => resolve(null),
      timer,
      probe: true,
    });
    try {
      contents.send(FILE_PEER_LOCAL.COMMAND, id, { action: 'stats', connection });
    } catch {
      replies.delete(id);
      clearTimeout(timer);
      resolve(null);
    }
  });
}
function bufferedAmountOf(stats: string | null): number | null {
  try {
    const value = stats ? JSON.parse(stats)?.channel?.bufferedAmount : undefined;
    return typeof value === 'number' ? value : null;
  } catch {
    return null;
  }
}
function startMonitor(key: string, connection: string, sample: () => Promise<boolean>) {
  monitors.get(key)?.stop();
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void sample()
      .then((keep) => {
        if (!keep) stop();
      }, stop)
      .finally(() => {
        busy = false;
      });
  }, PROGRESS_SAMPLE_MS);
  timer.unref();
  const stop = () => {
    clearInterval(timer);
    if (monitors.get(key)?.stop === stop) monitors.delete(key);
  };
  monitors.set(key, { connection, stop });
  return stop;
}
/** Host → controller send: progress while reading, then SCTP buffer drain after EOF. */
function monitorSend(ticket: string, s: Source) {
  const tag = `conn=${short(s.connection)}`;
  // Only one file drains a connection at a time: bufferedAmount covers the whole
  // channel, so a previous file's monitor cannot attribute the next transfer's
  // buffered bytes once its send starts.
  for (const [key, monitor] of [...monitors])
    if (key.startsWith('send:') && monitor.connection === s.connection) {
      log.debug(`send drain superseded ${tag} ticket=${short(ticket)}`);
      monitor.stop();
    }
  void probeStats(s.connection).then((stats) =>
    log.debug(`send start ${tag} size=${s.size} stats=${stats ?? 'unavailable'}`),
  );
  let eofAt: number | undefined;
  startMonitor(`send:${ticket}`, s.connection, async () => {
    if (sources.get(ticket) !== s) {
      // Closed before EOF: stopConnection already logged the unfinished byte count.
      if (s.offset < s.size || !connections.has(s.connection)) return false;
      eofAt ??= Date.now();
    }
    const stats = await probeStats(s.connection);
    const now = Date.now();
    if (!stats) {
      // One failed probe skips its sample only; monitoring continues while the
      // transfer (or the bounded drain phase) is still active.
      if (eofAt !== undefined && now - eofAt >= DRAIN_SAMPLE_MS) {
        log.debug(`send drain unobserved ${tag} buffered=unknown afterEofMs=${now - eofAt}`);
        return false;
      }
      return true;
    }
    log.debug(
      `send progress ${tag} sent=${s.offset}/${s.size}B elapsedMs=${now - s.openedAt}` +
        (eofAt === undefined ? '' : ` afterEofMs=${now - eofAt}`) +
        ` stats=${stats}`,
    );
    if (eofAt === undefined) return true;
    const buffered = bufferedAmountOf(stats);
    if (buffered === 0) {
      log.debug(`send drained ${tag} ms=${now - s.openedAt} afterEofMs=${now - eofAt}`);
      return false;
    }
    if (buffered === null || now - eofAt >= DRAIN_SAMPLE_MS) {
      log.debug(
        `send drain unobserved ${tag} buffered=${buffered ?? 'unknown'} afterEofMs=${now - eofAt}`,
      );
      return false;
    }
    return true;
  });
}

function touch(id: string, startingTransfer = false) {
  const c = connections.get(id);
  if (!c || !isDataOwnerBroadcastScopeCurrent(c.owner)) throw new Error('FILE_PEER_CLOSED');
  const settings = readDeviceLinkSettings();
  if (
    c.incoming &&
    (!settings.remoteControlEnabled || settings.revokedControllers.includes(c.peer))
  ) {
    stopConnection(id, 'revoked');
    throw new Error('FILE_PEER_REVOKED');
  }
  clearTimeout(c.timer);
  const transferring = startingTransfer || [...sources.values(), ...sinks.values()].some((file) => file.connection === id);
  if (c.idleMs === null && !transferring && !c.opening) {
    c.timer = undefined;
    return c;
  }
  const idleMs = c.idleMs ?? FILE_PEER_IDLE_MS;
  c.timer = setTimeout(() => stopConnection(id, 'idle'), transferring ? Math.min(idleMs, FILE_PEER_RECEIVE_TIMEOUT_MS) : idleMs);
  c.timer.unref();
  return c;
}
/**
 * 等待单次请求期间按空闲时限的一半刷新连接:大附件的摘要校验可能超过空闲时限,
 * 进行中的请求不能被当成空闲关掉。连接已关闭或被撤权时停止刷新。
 */
function keepAlive(id: string): () => void {
  const timer = setInterval(() => {
    try {
      touch(id);
    } catch {
      clearInterval(timer);
    }
  }, Math.min(30_000, (connections.get(id)?.idleMs ?? FILE_PEER_IDLE_MS) / 2));
  timer.unref();
  return () => clearInterval(timer);
}
function track(id: string, peer: string, incoming: boolean) {
  if (connections.size >= 4) throw new Error('FILE_PEER_BUSY');
  const timer = setTimeout(() => stopConnection(id, 'idle'), FILE_PEER_IDLE_MS);
  timer.unref();
  connections.set(id, { peer, incoming, owner: captureDataOwnerBroadcastScope(), timer });
}
/**
 * Best-effort close notice. The stored invoke may belong to a caller that has since gone
 * away (e.g. a stopped remote desktop) and throw synchronously; that must neither skip the
 * local cleanup nor escape from a timer as an uncaughtException.
 */
function notifyPeerClose(invoke: Invoke, peer: string, remote: string): void {
  try {
    void invoke(peer, FILE_PEER_CHANNEL, [{ action: 'close', connection: remote }]).catch(
      () => {},
    );
  } catch {
    // Local teardown still closes WebRTC; the peer observes that transport loss.
  }
}
function stopConnection(id: string, reason: string) {
  const c = connections.get(id);
  if (!c) return;
  connections.delete(id);
  const unfinished = [...sources.values()].filter((s) => s.connection === id && s.offset < s.size);
  const detail = `conn=${short(id)} peer=${short(c.peer)} incoming=${c.incoming} reason=${reason}`;
  if (unfinished.length)
    log.warn(
      `closed with unfinished send ${detail} sent=${unfinished.map((s) => `${s.offset}/${s.size}B`).join(',')}`,
    );
  else log.debug(`closed ${detail}`);
  clearTimeout(c.timer);
  for (const monitor of [...monitors.values()]) if (monitor.connection === id) monitor.stop();
  const out = outgoing.get(c.peer);
  if (out?.id === id) {
    outgoing.delete(c.peer);
    // The session it ran on is gone: the other end closes its side too (stopFilePeerStreams), no notice to send.
    if (out.remote && isDataOwnerBroadcastScopeCurrent(c.owner) && reason !== 'session-closed')
      notifyPeerClose(out.invoke, c.peer, out.remote);
  }
  for (const [ticket, source] of sources)
    if (source.connection === id) {
      sources.delete(ticket);
      source.previewBytes = undefined;
      if (source.file) void source.file.close().catch(() => {});
    }
  for (const [ticket, sink] of sinks)
    if (sink.connection === id) {
      sinks.delete(ticket);
      void sink.file.close().catch(() => {});
    }
  // The last connection closes with the entire runtime in its final traffic request.
  if (connections.size) {
    try {
      const contents = host.contents;
      if (contents && !contents.isDestroyed())
        contents.send(FILE_PEER_LOCAL.COMMAND, randomUUID(), { action: 'close', connection: id });
    } catch {
      // Best-effort notice: a destroyed or closing capture window must never abort cleanup.
    }
  }
  for (const [key, p] of replies)
    if (p.connection === id) {
      replies.delete(key);
      clearTimeout(p.timer);
      p.reject(new Error('FILE_PEER_CLOSED'));
    }
  if (!connections.size) {
    try {
      host.dispose(finishDataTraffic);
    } finally {
      for (const p of replies.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('FILE_PEER_CLOSED'));
      }
      replies.clear();
    }
  }
}
export function stopFilePeers(peer?: string) {
  invalidateFilePeerScopes(peer);
  if (!peer) {
    previewCache.clear();
    previewCacheOwner = undefined;
  }
  for (const [id, c] of [...connections]) if (!peer || peer === c.peer) stopConnection(id, 'stop');
}
/**
 * The Agent-Net session with this peer closed: its file connections on that session end with it, both ways. A session-bound one
 * has no idle timer (WebRTC's closes with its data channel), so without this a controller that restarts or loses the session
 * left it behind on the host, and four of them made every later transfer FILE_PEER_BUSY (2026-11-17 review).
 */
export function stopFilePeerStreams(peer: string): void {
  for (const [id, c] of connections) if (c.peer === peer && c.stream) stopConnection(id, 'session-closed');
}
async function prepareHost(connection: string): Promise<void> {
  touch(connection);
  if (!host.contents) {
    if (!starting)
      starting = host.start().finally(() => {
        starting = null;
      });
    await starting;
  } else if (starting) await starting;
  touch(connection);
}
async function command(c: FilePeerCommand): Promise<string | undefined> {
  if (connections.get(c.connection)?.stream) return streamCommand(c);
  await prepareHost(c.connection);
  const stopKeepAlive = c.action === 'invoke' ? keepAlive(c.connection) : undefined;
  try {
    return await sendCommand(c);
  } finally {
    stopKeepAlive?.();
  }
}
/**
 * The capture window's commands for a session connection, on the invoke channel: `invoke` is the data channel RPC as a
 * `stream-rpc`; `receive` pulls the ticket's blocks with `stream-read` (STREAM_READS_IN_FLIGHT at a time, written in order
 * through the same sink checks); `close` and `stats` are local only. WebRTC setup never runs on one.
 */
async function streamCommand(c: FilePeerCommand): Promise<string | undefined> {
  const conn = touch(c.connection);
  if (c.action === 'close' || c.action === 'stats') return undefined;
  if (!conn.remote || !conn.send) throw new Error('FILE_PEER_UNAVAILABLE');
  if (c.action === 'invoke') {
    const stopKeepAlive = keepAlive(c.connection);
    try {
      const response = await conn.send(conn.peer, FILE_PEER_CHANNEL, [{ action: 'stream-rpc', connection: conn.remote, payload: c.payload,
        ...(c.body !== undefined ? { body: c.body } : {}), ...(c.timeoutMs ? { timeoutMs: c.timeoutMs } : {}) }]);
      touch(c.connection);
      if (!response.ok || typeof response.result !== 'string') throw new Error('FILE_PEER_UNAVAILABLE');
      return response.result;
    } finally {
      stopKeepAlive();
    }
  }
  if (c.action === 'receive') {
    await streamReceive(conn, c);
    return undefined;
  }
  throw new Error('FILE_PEER_UNAVAILABLE');
}

async function streamReceive(conn: Connection, c: { connection: string; ticket: string; size: number; sink: string }): Promise<void> {
  const read = (offset: number, maxBytes: number) => conn.send!(conn.peer, FILE_PEER_CHANNEL,
    [{ action: 'stream-read', connection: conn.remote, ticket: c.ticket, offset, maxBytes }]).then((response) => {
    if (!response.ok || typeof response.result !== 'string') throw new Error('FILE_PEER_BLOCK');
    return response.result;
  });
  // The last read (0 bytes at the end) lets the sender close the source, as the data channel's end of stream does.
  const pending: Array<{ offset: number; bytes: number; data: Promise<string> }> = [];
  let next = 0, queuedEnd = false;
  const fill = () => {
    while (pending.length < STREAM_READS_IN_FLIGHT && !queuedEnd) {
      const bytes = Math.min(FILE_PEER_WRITE_BATCH_BYTES, c.size - next);
      const data = read(next, Math.max(1, bytes));
      data.catch(() => undefined); // awaited below in order; a later block's failure must not surface unhandled
      pending.push({ offset: next, bytes, data });
      next += bytes;
      if (bytes === 0) queuedEnd = true;
    }
  };
  fill();
  while (pending.length) {
    const block = pending.shift()!;
    const base64 = await block.data;
    if (block.bytes === 0) {
      if (base64 !== '') throw new Error('FILE_PEER_BLOCK');
      return;
    }
    if (Buffer.byteLength(base64, 'base64') !== block.bytes) throw new Error('FILE_PEER_BLOCK');
    await writeSink(c.sink, block.offset, base64);
    fill();
  }
}

function sendCommand(c: FilePeerCommand): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const contents = host.contents;
    if (!contents || contents.isDestroyed()) {
      reject(new Error('FILE_PEER_CLOSED'));
      return;
    }
    const id = randomUUID();
    const timer = setTimeout(
      () => {
        replies.delete(id);
        log.warn(`host ${c.action} timed out conn=${short(c.connection)}`);
        // An RPC timeout must not cancel a concurrent file transfer on this peer.
        if (c.action !== 'invoke') stopConnection(c.connection, `${c.action}-timeout`);
        reject(new Error('FILE_PEER_TIMEOUT'));
      },
      c.action === 'receive'
        ? FILE_PEER_RECEIVE_TIMEOUT_MS
        : c.action === 'invoke' && c.timeoutMs && c.timeoutMs > FILE_PEER_COMMAND_TIMEOUT_MS
          ? c.timeoutMs
          : FILE_PEER_COMMAND_TIMEOUT_MS,
    );
    timer.unref();
    replies.set(id, { connection: c.connection, resolve, reject, timer });
    try {
      contents.send(FILE_PEER_LOCAL.COMMAND, id, c);
    } catch {
      replies.delete(id);
      clearTimeout(timer);
      reject(new Error('FILE_PEER_CLOSED'));
    }
  });
}

export async function requestFilePeer(
  peer: string,
  value: unknown,
  invoke?: Connection['invoke'],
): Promise<unknown> {
  const startedAt = Date.now();
  let action = 'invalid';
  try {
    const r = parseFilePeerRequest(value);
    action = r.action;
    const result = await handleFilePeerRequest(peer, r, invoke);
    const opened = r.action === 'open' ? (result as { size?: number; mimeType?: string }) : null;
    const connection =
      r.action === 'offer'
        ? (result as { connection?: string }).connection
        : 'connection' in r
          ? r.connection
          : undefined;
    // One line per 256 KiB block would be thousands per file; the transfer's own start and end lines cover it.
    if (action !== 'stream-read') log.debug(
      `request ${action} ok peer=${short(peer)} ms=${Date.now() - startedAt}` +
        (connection ? ` conn=${short(connection)}` : '') +
        (opened ? ` size=${opened.size} mime=${opened.mimeType}` : ''),
    );
    return result;
  } catch (error) {
    log.warn(
      `request ${action} failed peer=${short(peer)} ms=${Date.now() - startedAt} error=${errorText(error)}`,
    );
    throw error;
  }
}

async function handleFilePeerRequest(
  peer: string,
  r: FilePeerRequest,
  invoke?: Connection['invoke'],
): Promise<unknown> {
  if (r.action === 'caps')
    return {
      version: 1,
      maxBytes: FILE_PEER_MAX_BYTES,
      streaming: true,
      attachments: true,
      largeAttachments: true,
      streamAttachments: true,
      rangeReads: true,
      idleMs: FILE_PEER_IDLE_MS,
      sessionBound: true,
      // The bytes may also go on this invoke channel (stream-open / stream-rpc / stream-read), used only when the caller
      // has an Agent-Net session with this Desktop.
      streamTransport: true,
    };
  if (r.action === 'stream-open') {
    const id = randomUUID();
    track(id, peer, true);
    const opened = connections.get(id)!;
    opened.invoke = invoke;
    opened.stream = true;
    if (r.sessionBound === true) opened.idleMs = null;
    touch(id);
    return { connection: id };
  }
  if (r.action === 'offer') {
    const id = randomUUID();
    track(id, peer, true);
    connections.get(id)!.invoke = invoke;
    if (r.sessionBound === true) connections.get(id)!.idleMs = null;
    try {
      // Cold host readiness and TURN configuration share the outer 30s RPC
      // budget: max(10s, 8s) + 15s command leaves transport headroom.
      const readyStartedAt = Date.now();
      const [, servers] = await Promise.all([prepareHost(id), loadDesktopIceServers()]);
      log.debug(
        `offer host ready conn=${short(id)} ms=${Date.now() - readyStartedAt} iceServers=${servers.length}`,
      );
      const sdp = await command({
        action: 'accept',
        connection: id,
        servers,
        sdp: r.sdp,
      });
      touch(id);
      return { connection: id, sdp };
    } catch (error) {
      stopConnection(id, 'offer-failed');
      throw error;
    }
  }
  const c = touch(r.connection);
  if (!c.incoming || c.peer !== peer) throw new Error('FILE_PEER_DENIED');
  if (r.action === 'stream-rpc' || r.action === 'stream-read') {
    if (!c.stream) throw new Error('FILE_PEER_DENIED');
    if (r.action === 'stream-read') return readStreamBlock(r.connection, r.ticket, r.offset, r.maxBytes);
    let body: Uint8Array | undefined;
    if (r.body !== undefined) {
      const bytes = Buffer.from(r.body, 'base64');
      if (bytes.toString('base64') !== r.body) throw new Error('FILE_PEER_DENIED');
      body = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    return serveRpc(r.connection, r.payload, body);
  }
  if (r.action === 'attachment') return handlePeerAttachment(peer, r.request);
  if (r.action === 'close') {
    stopConnection(r.connection, 'peer-close');
    return { ok: true };
  }
  if (c.opening || [...sources.values()].some((s) => s.connection === r.connection))
    throw new Error('FILE_PEER_BUSY');
  c.opening = true;
  try {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const authorized = await Promise.race([
      resolveAuthorizedMedia({ url: r.url }, FILE_PEER_MAX_BYTES),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => {
          stopConnection(r.connection, 'open-timeout');
          reject(new Error('FILE_PEER_TIMEOUT'));
        }, 20_000);
        deadline.unref();
      }),
    ]).finally(() => clearTimeout(deadline));
    touch(r.connection);
    let file: FileHandle | null = await fs.open(
      authorized.absPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      let stat = await file.stat();
      touch(r.connection);
      const maxBytes = authorized.maxBytes ?? FILE_PEER_MAX_BYTES;
      if (!stat.isFile() || stat.size > maxBytes)
        throw new Error('FILE_PEER_SIZE');
      const identity = await readFileVersion(file, authorized.absPath, stat, authorized.sourceVersion);
      let version = identity.version;
      touch(r.connection);
      if (r.range && (r.range.version !== version || r.range.end >= stat.size))
        throw new Error('FILE_PEER_CHANGED');
      const ticket = randomUUID();
      const ext = (authorized.uploadExtHint ?? path.extname(authorized.absPath)).replace(/^\./, '').toLowerCase();
      // Keep direct downloads aligned with mediaFetch, including video/audio.
      const mimeType = authorized.mimeType ??
        (ext === 'html' || ext === 'htm' ? 'text/html' : mimeOf(ext));
      if (
        r.preview &&
        !r.range &&
        canThumbnailImage(authorized.absPath, mimeType) &&
        stat.size > FILE_PEER_PREVIEW_MIN_SOURCE_BYTES &&
        stat.size <= THUMB_INPUT_MAX_BYTES
      ) {
        let previewBytes: Buffer | null | undefined;
        let uncachedPreviewKey: string | undefined;
        try {
          const input = identity.bytes ?? await readFileBytes(file, stat.size);
          touch(r.connection);
          refreshPreviewCacheOwner();
          const cacheKey = JSON.stringify([
            version,
            identity.bytes ? null : createHash('sha256').update(input).digest('hex'),
            mimeType,
            r.preview.maxWidth,
            r.preview.format,
          ]);
          previewBytes = previewCache.get(cacheKey);
          if (!previewBytes) {
            previewBytes = await withThumbnailRenderTimeout(
              previewRenderer(input, { maxEdge: r.preview.maxWidth, mimeType }),
              THUMB_RENDER_TIMEOUT_MS,
            );
            uncachedPreviewKey = cacheKey;
          }
        } catch (error) {
          if (error instanceof Error && (error.message === 'FILE_PEER_CLOSED' || error.message === 'FILE_PEER_REVOKED')) {
            throw error;
          }
          log.warn(
            `preview render failed, falling back to original conn=${short(r.connection)} size=${stat.size} error=${errorText(error)}`,
          );
        }
        touch(r.connection);
        stat = await file.stat();
        if (!stat.isFile() || stat.size > maxBytes) throw new Error('FILE_PEER_SIZE');
        const afterVersion = (await readFileVersion(file, authorized.absPath, stat, authorized.sourceVersion)).version;
        if (previewBytes && previewBytes.byteLength > 0 && previewBytes.byteLength < stat.size && afterVersion === version) {
          await file.close();
          file = null;
          const live = touch(r.connection, true);
          if (uncachedPreviewKey) previewCache.set(uncachedPreviewKey, previewBytes);
          const source: Source = {
            connection: r.connection,
            previewBytes,
            size: previewBytes.byteLength,
            start: 0,
            fileSize: previewBytes.byteLength,
            absPath: authorized.absPath,
            version,
            sourceVersion: authorized.sourceVersion,
            offset: 0,
            busy: false,
            openedAt: Date.now(),
          };
          sources.set(ticket, source);
          if (!live.stream) monitorSend(ticket, source);
          log.debug(
            `open preview ok conn=${short(r.connection)} origSize=${stat.size} previewSize=${previewBytes.byteLength} maxWidth=${r.preview.maxWidth}`,
          );
          return {
            ticket,
            size: source.size,
            mimeType: 'image/webp',
            preview: true,
          };
        }
        version = afterVersion;
      }
      const source: Source = {
        connection: r.connection,
        file,
        size: r.range ? r.range.end - r.range.start + 1 : stat.size,
        start: r.range?.start ?? 0,
        fileSize: stat.size,
        absPath: authorized.absPath,
        version,
        sourceVersion: authorized.sourceVersion,
        offset: 0,
        busy: false,
        openedAt: Date.now(),
      };
      const live = touch(r.connection, true);
      sources.set(ticket, source);
      file = null;
      // A stream connection has no data channel buffer to watch drain; its blocks leave as replies and "send done" is the end.
      if (!live.stream) monitorSend(ticket, source);
      return {
        ticket, size: source.size, mimeType, version,
      };
    } catch (error) {
      if (file) await file.close().catch(() => {});
      throw error;
    }
  } finally {
    c.opening = false;
  }
}

/**
 * An RPC from the peer on a file connection, from the capture window (data channel) or `stream-rpc` (session): only an
 * incoming connection, only the channels a peer may call this way, the body only for an attachment block write.
 */
async function serveRpc(id: unknown, text: unknown, body: unknown): Promise<string> {
  if (
    typeof id !== 'string' ||
    typeof text !== 'string' ||
    text.length > 4 * 1024 * 1024 ||
    (body !== undefined &&
      (!(body instanceof Uint8Array) || !body.length || body.length > RPC_BODY_MAX_BYTES))
  )
    throw new Error('FILE_PEER_DENIED');
  const c = touch(id);
  const payload = JSON.parse(text);
  if (
    !c.incoming ||
    !c.invoke ||
    typeof payload.channel !== 'string' ||
    !Array.isArray(payload.args) ||
    !canServePeerInvoke(payload.channel, payload.args)
  )
    throw new Error('FILE_PEER_DENIED');
  if (body !== undefined) {
    // Only an attachment block write carries a body; it replaces the base64 `data` field.
    const request = (payload.args[0] as { action?: unknown; request?: unknown }).request as
      Record<string, unknown> | undefined;
    if (
      payload.channel !== FILE_PEER_CHANNEL ||
      !request ||
      typeof request !== 'object' ||
      request.op !== 'write' ||
      request.data !== undefined
    )
      throw new Error('FILE_PEER_DENIED');
    request.data = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  const stopKeepAlive = keepAlive(id);
  let result: unknown;
  try {
    result = await c.invoke(payload.channel, payload.args);
  } finally {
    stopKeepAlive();
  }
  touch(id);
  return JSON.stringify(result);
}

/** The next block of a ticket this Desktop sends, for the capture window (data channel) or `stream-read` (session). */
async function readSource(connection: unknown, ticket: unknown, offset: unknown, requestedBytes: unknown = FILE_PEER_CHUNK_BYTES): Promise<string> {
  if (
    typeof connection !== 'string' ||
    typeof ticket !== 'string' ||
    !Number.isSafeInteger(offset) || !Number.isSafeInteger(requestedBytes) ||
    (requestedBytes as number) < 1 || (requestedBytes as number) > FILE_PEER_WRITE_BATCH_BYTES
  )
    throw new Error('FILE_PEER_BLOCK');
  const s = sources.get(ticket);
  if (!s || s.connection !== connection || s.busy || offset !== s.offset)
    throw new Error('FILE_PEER_BLOCK');
  touch(connection);
  s.busy = true;
  try {
    const bytes = Buffer.alloc(Math.min(requestedBytes as number, s.size - s.offset));
    if (s.previewBytes) {
      if (bytes.length) {
        s.previewBytes.copy(bytes, 0, s.offset, s.offset + bytes.length);
      }
    } else {
      const file = s.file;
      if (!file) throw new Error('FILE_PEER_CLOSED');
      const stat = await file.stat();
      if (stat.size !== s.fileSize) throw new Error('FILE_PEER_CHANGED');
      // Reuse the same version rule as prepare/open, including SSH LRU semantics.
      const current = await readFileVersion(file, s.absPath, stat, s.sourceVersion);
      if (current.version !== s.version) throw new Error('FILE_PEER_CHANGED');
      if (bytes.length) {
        if (current.bytes) {
          // Deliver the bytes we just checked, not a second possibly changed read.
          current.bytes.copy(bytes, 0, s.start + s.offset, s.start + s.offset + bytes.length);
        } else {
          const read = await file.read(bytes, 0, bytes.length, s.start + s.offset);
          if (read.bytesRead !== bytes.length) throw new Error('FILE_PEER_CHANGED');
        }
      }
    }
    touch(connection);
    if (sources.get(ticket) !== s) throw new Error('FILE_PEER_CLOSED');
    s.offset += bytes.length;
    // Receive deadlines measure stalled disk/network progress, not total file
    // duration. Diagnostic probes keep their own 5s budget instead: chunk
    // refreshes must not stretch a stalled getStats() past its timeout.
    for (const pending of replies.values())
      if (pending.connection === s.connection && !pending.probe) pending.timer.refresh();
    if (!bytes.length) {
      sources.delete(ticket);
      s.previewBytes = undefined;
      touch(connection);
      if (s.file) await s.file.close();
      log.debug(
        `send done conn=${short(connection)} size=${s.size} ms=${Date.now() - s.openedAt}`,
      );
    }
    return bytes.toString('base64');
  } catch (error) {
    log.warn(
      `send failed conn=${short(connection)} sent=${s.offset}/${s.size}B error=${errorText(error)}`,
    );
    stopConnection(connection, 'read-failed');
    throw error;
  } finally {
    s.busy = false;
  }
}

/** `stream-read`: blocks of one ticket are served in the order they arrived (the receiver keeps several in flight). */
function readStreamBlock(connection: string, ticket: string, offset: number, maxBytes: number): Promise<string> {
  const s = sources.get(ticket);
  if (!s || s.connection !== connection) return Promise.reject(new Error('FILE_PEER_BLOCK'));
  const block = (s.chain ?? Promise.resolve()).catch(() => undefined).then(() => readSource(connection, ticket, offset, maxBytes));
  s.chain = block;
  return block;
}

/** A received block into one of this Desktop's sinks, from the capture window (data channel) or the session receiver. */
async function writeSink(id: unknown, offset: unknown, base64: unknown): Promise<void> {
  if (typeof id !== 'string' || typeof base64 !== 'string' || base64.length > Math.ceil(FILE_PEER_WRITE_BATCH_BYTES / 3) * 4)
    throw new Error('FILE_PEER_BLOCK');
  const s = sinks.get(id),
    bytes = Buffer.from(base64, 'base64');
  if (
    !s ||
    s.busy ||
    offset !== s.offset ||
    bytes.length > FILE_PEER_WRITE_BATCH_BYTES ||
    s.offset + bytes.length > s.size ||
    bytes.toString('base64') !== base64
  )
    throw new Error('FILE_PEER_BLOCK');
  touch(s.connection);
  s.busy = true;
  try {
    const written = await s.file.write(bytes, 0, bytes.length, s.offset);
    touch(s.connection);
    if (written.bytesWritten !== bytes.length || sinks.get(id) !== s)
      throw new Error('FILE_PEER_CLOSED');
    s.offset += bytes.length;
    s.reportProgress();
    // Same as READ: transfer progress never refreshes diagnostic probe timers.
    for (const pending of replies.values())
      if (pending.connection === s.connection && !pending.probe) pending.timer.refresh();
  } finally {
    s.busy = false;
  }
}

export function registerFilePeerIpc() {
  ipcMain.handle(FILE_PEER_LOCAL.INVOKE, async (e, id: unknown, text: unknown, body: unknown) => {
    host.assertSender(e);
    return serveRpc(id, text, body);
  });
  finishDataTraffic = registerRtcTraffic(host, FILE_PEER_LOCAL);
  ipcMain.handle(FILE_PEER_LOCAL.CLOSED, (e, id: unknown, reason: unknown) => {
    host.assertSender(e);
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new Error('FILE_PEER_CLOSED');
    stopConnection(id, reason === 'failed' || reason === 'closed' || reason === 'disconnect-timeout'
      ? `transport-${reason}` : 'transport-closed');
  });
  ipcMain.handle(FILE_PEER_LOCAL.REPLY, (e, id: unknown, ok: unknown, value: unknown) => {
    host.assertSender(e);
    if (
      typeof id !== 'string' ||
      typeof ok !== 'boolean' ||
      (value !== undefined && (typeof value !== 'string' || value.length > 4 * 1024 * 1024))
    )
      throw new Error('FILE_PEER_REPLY');
    const pending = replies.get(id);
    if (!pending) return;
    replies.delete(id);
    clearTimeout(pending.timer);
    if (ok) pending.resolve(value as string | undefined);
    else pending.reject(new Error('FILE_PEER_UNAVAILABLE'));
  });
  ipcMain.handle(
    FILE_PEER_LOCAL.READ,
    async (e, connection: unknown, ticket: unknown, offset: unknown, requestedBytes: unknown = FILE_PEER_CHUNK_BYTES) => {
      host.assertSender(e);
      return readSource(connection, ticket, offset, requestedBytes);
    },
  );
  ipcMain.handle(
    FILE_PEER_LOCAL.WRITE,
    async (e, id: unknown, offset: unknown, base64: unknown) => {
      host.assertSender(e);
      return writeSink(id, offset, base64);
    },
  );
  app.on('before-quit', () => stopFilePeers());
}

type Invoke = (
  peer: string,
  channel: string,
  args: unknown[],
) => Promise<{ ok: boolean; result?: unknown }>;
/** A caller owns the returned temporary file and must dispose it after consuming it. */
const queuePeerRead = createFileReadQueue();
export function tryPeerFile(
  peer: string,
  url: string,
  invoke: Invoke,
  signal?: AbortSignal,
  onProgress?: (received: number, total: number) => void,
  metadata?: FileVersionMetadata,
) {
  const isCurrent = captureFilePeerScope(peer);
  refreshCooldownOwner();
  return queuePeerRead(
    peer,
    async () => {
      if (!isCurrent()) throw new Error('FILE_PEER_CANCELLED');
      let cache = null;
      try {
        cache = metadata && validFileVersion(metadata.version)
          ? remoteFileVersionCache(peer, url, metadata) : null;
      } catch { /* Cache availability must not prevent a fresh transfer. */ }
      if (metadata?.skipCache) await cache?.invalidate().catch(() => undefined);
      const cached = metadata?.skipCache ? null : await cache?.get().catch(() => null);
      if (cached && metadata) {
        const copy = await copyReceivedFile({ ...metadata, path: cached, dispose: async () => {} }).catch(() => null);
        if (copy) {
          if (signal?.aborted || !isCurrent()) {
            await copy.dispose(); throw new Error('FILE_PEER_CANCELLED');
          }
          try { onProgress?.(copy.size, copy.size); } catch { /* observer only */ }
          log.debug(`cache hit peer=${short(peer)} size=${copy.size}`);
          return copy;
        }
      }
      if (!isCurrent()) throw new Error('FILE_PEER_CANCELLED');
      const result = await receivePeerFile(peer, url, invoke, signal, onProgress);
      if (result && cache && metadata && !signal?.aborted && isCurrent() &&
        result.version === metadata.version && result.size === metadata.size)
        await cache.put(result.path).catch(() => undefined);
      if (signal?.aborted || !isCurrent()) {
        await result?.dispose();
        throw new Error('FILE_PEER_CANCELLED');
      }
      return result;
    },
    signal,
  );
}
export async function copyReceivedFile(source: ReceivedFile): Promise<ReceivedFile> {
  const directory = await fs.mkdtemp(path.join(app.getPath('temp'), 'cindy-file-peer-'));
  const destination = path.join(directory, 'file');
  const dispose = () => fs.rm(directory, { recursive: true, force: true });
  try {
    await fs.copyFile(source.path, destination, constants.COPYFILE_FICLONE);
    return { ...source, path: destination, dispose };
  } catch (error) { await dispose(); throw error; }
}
/** Probe a replacement without discarding the usable connection or any file bytes.
 * It uses the same authorized caps/offer flow and existing four-connection bound.
 * Only a confirmed direct candidate replaces the old path; no file is raced or uploaded. */
async function reprobeFilePath(peer: string, out: Outgoing, invoke: Invoke, signal?: AbortSignal): Promise<Outgoing> {
  if (out.path !== 'relay' || out.reprobeAt === undefined || Date.now() < out.reprobeAt || out.rpcActive || connections.size >= 4)
    return out;
  out.reprobeAt = Date.now() + FILE_PEER_RECEIVE_TIMEOUT_MS;
  out.busy = true;
  const candidate: Outgoing = { id: randomUUID(), busy: false, invoke };
  const isCurrent = captureFilePeerScope(peer);
  const owner = captureDataOwnerBroadcastScope();
  let promoted = false;
  try {
    await receivePeerFile(peer, null, invoke, signal, undefined, candidate);
    const stats = candidate.remote && connections.has(candidate.id) ? await probeStats(candidate.id) : null;
    candidate.path = fileTransferPath(stats);
    if (signal?.aborted || !isCurrent() || outgoing.get(peer) !== out || !connections.has(out.id))
      throw new Error('FILE_PEER_CANCELLED');
    if (candidate.path !== 'direct' || out.rpcActive || !connections.has(candidate.id)) {
      log.debug(`route reprobe retained peer=${short(peer)} path=${candidate.path}`);
      return out;
    }
    outgoing.set(peer, candidate);
    promoted = true;
    stopConnection(out.id, 'better-file-path');
    if (out.remote) notifyPeerClose(out.invoke, peer, out.remote);
    log.debug(`route reprobe promoted peer=${short(peer)} path=direct`);
    return candidate;
  } catch (error) {
    if (signal?.aborted || !isCurrent() || outgoing.get(peer) !== out || !connections.has(out.id))
      throw new Error('FILE_PEER_CANCELLED');
    log.debug(`route reprobe retained peer=${short(peer)} reason=${errorText(error)}`);
    return out;
  } finally {
    out.busy = false;
    if (!promoted) {
      stopConnection(candidate.id, 'route-probe-finished');
      if (candidate.remote && isDataOwnerBroadcastScopeCurrent(owner))
        notifyPeerClose(invoke, peer, candidate.remote);
    }
  }
}

async function receivePeerFile(
  peer: string,
  url: string | null,
  invoke: Invoke,
  signal?: AbortSignal,
  onProgress?: (received: number, total: number) => void,
  candidate?: Outgoing,
  range?: FilePeerRange,
  pluginPackage = false,
) {
  refreshCooldownOwner();
  if (signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
  const remaining = cooldown.remaining(peer);
  if (remaining && !candidate) {
    log.debug(`fallback peer=${short(peer)} reason=cooldown remainingMs=${remaining}`);
    return null;
  }
  const startedAt = Date.now();
  let step = 'setup';
  const owner = captureDataOwnerBroadcastScope();
  const isCurrent = captureFilePeerScope(peer);
  let out = candidate ?? outgoing.get(peer);
  if (out?.busy || (out?.pluginPackages && !pluginPackage)) return null;
  if (out && !candidate) out = await reprobeFilePath(peer, out, invoke, signal);
  if (!out) {
    out = { id: randomUUID(), busy: false, invoke };
    outgoing.set(peer, out);
  }
  out.busy = true;
  const id = out.id;
  // A session connection carries its bytes on this transfer's own calls. The ones it was opened with belong to an earlier
  // transfer, which may have finished or been cancelled since (2026-11-17 real-machine retest: a second download right after
  // the first failed FILE_PEER_CANCELLED on the reused connection, went into the 30 s cooldown and fell back to the cloud relay).
  const reused = connections.get(id);
  if (reused?.stream) reused.send = invoke;
  let remote = out.remote,
    directory: string | undefined,
    complete = false;
  const cancel = () => stopConnection(id, 'aborted');
  try {
    signal?.addEventListener('abort', cancel, { once: true });
    if (!remote) {
      const caps = await invoke(peer, FILE_PEER_CHANNEL, [{ action: 'caps' }]);
      if (signal?.aborted || !isCurrent())
        throw new Error('FILE_PEER_CANCELLED');
      if (!caps.ok || (caps.result as { version?: unknown })?.version !== 1) {
        if (!candidate) cooldown.fail(peer);
        log.debug(`fallback peer=${short(peer)} reason=unsupported`);
        return null;
      }
      out.rangeReads = (caps.result as { rangeReads?: unknown }).rangeReads === true;
      if (range && !out.rangeReads) return null;
      out.pluginPackages = (caps.result as { pluginPackages?: unknown }).pluginPackages === true;
      if (out.pluginPackages && !pluginPackage) return null;
      out.rpc = (caps.result as { streaming?: unknown }).streaming === true;
      out.attachments = (caps.result as { attachments?: unknown }).attachments === true;
      out.largeAttachments =
        (caps.result as { largeAttachments?: unknown }).largeAttachments === true;
      out.streamAttachments =
        (caps.result as { streamAttachments?: unknown }).streamAttachments === true;
      track(id, peer, false);
      const lifetime = caps.result as { idleMs?: unknown; sessionBound?: unknown };
      connections.get(id)!.idleMs = filePeerReuseMs(lifetime.idleMs, lifetime.sessionBound);
      if ((caps.result as { streamTransport?: unknown }).streamTransport === true && streamTransport(peer)) {
        // Both Desktops on Agent-Net: the bytes go on the session, no WebRTC, no TURN.
        const response = await invoke(peer, FILE_PEER_CHANNEL, [{ action: 'stream-open',
          ...(lifetime.sessionBound === true ? { sessionBound: true } : {}) }]);
        const r = response.result as { connection?: string };
        if (!response.ok || !r || typeof r.connection !== 'string' || !/^[a-f0-9-]{36}$/.test(r.connection))
          throw new Error('FILE_PEER_ANSWER');
        remote = r.connection;
        out.remote = remote;
        out.stream = true;
        Object.assign(connections.get(id)!, { stream: true, remote, send: invoke });
        if (signal?.aborted || !isCurrent()) throw new Error('FILE_PEER_CANCELLED');
        log.debug(`connected peer=${short(peer)} setupMs=${Date.now() - startedAt} transport=agent-net-session`);
      } else {
        const [, servers] = await Promise.all([prepareHost(id), loadDesktopIceServers()]);
        const offer = await command({
          action: 'offer',
          connection: id,
          servers,
          streaming: (caps.result as { streaming?: unknown }).streaming === true,
        });
        const response = await invoke(peer, FILE_PEER_CHANNEL, [{ action: 'offer', sdp: offer,
          ...(lifetime.sessionBound === true ? { sessionBound: true } : {}),
          ...(out.pluginPackages ? { purpose: 'plugin-package' } : {}),
        }]);
        const r = response.result as { connection?: string; sdp?: string };
        if (
          !response.ok ||
          !r ||
          typeof r.connection !== 'string' ||
          !/^[a-f0-9-]{36}$/.test(r.connection) ||
          typeof r.sdp !== 'string' ||
          r.sdp.length > 128 * 1024
        )
          throw new Error('FILE_PEER_ANSWER');
        remote = r.connection;
        out.remote = remote;
        if (signal?.aborted || !isCurrent()) throw new Error('FILE_PEER_CANCELLED');
        await command({ action: 'answer', connection: id, sdp: r.sdp });
        log.debug(
          `connected peer=${short(peer)} setupMs=${Date.now() - startedAt}`,
        );
      }
    }
    step = 'open';
    touch(id);
    // Advisory path sampling runs alongside open/receive, never ahead of file bytes.
    void probeStats(id).then((stats) => {
      if (outgoing.get(peer) === out && stats) out.path = fileTransferPath(stats);
    });
    if (url === null) {
      complete = true;
      if (!candidate) cooldown.success(peer);
      return null;
    }
    if (range && !out.rangeReads) { complete = true; return null; }
    const request = { action: 'open', connection: remote, url, ...(range ? { range } : {}) };
    const opened: InvokeResultPayload = range ? JSON.parse(String(await command({ action: 'invoke', connection: id,
      payload: JSON.stringify({ channel: FILE_PEER_CHANNEL, args: [request] }) })))
      : await invoke(peer, FILE_PEER_CHANNEL, [request]);
    if (!opened.ok) throw new Error('FILE_PEER_OPEN');
    const file: FilePeerFile = parseFilePeerFile(opened.result);
    if (range && (file.version !== range.version || file.size !== range.end - range.start + 1))
      throw new Error('FILE_PEER_CHANGED');
    touch(id);
    const space = await fs.statfs(app.getPath('temp'));
    if (space.bavail * space.bsize < 2 * file.size + 256 * 1024 * 1024) return null;
    directory = await fs.mkdtemp(path.join(app.getPath('temp'), 'cindy-file-peer-'));
    const destination = path.join(directory, 'file');
    const handle = await fs.open(destination, 'wx', 0o600),
      sink = randomUUID();
    const receiving: Sink = {
      connection: id,
      file: handle,
      offset: 0,
      size: file.size,
      busy: false,
      reportProgress: () => {
        if (signal?.aborted || !isCurrent()) return;
        // An observer must never fail a disk write or trigger a transport fallback.
        try {
          onProgress?.(receiving.offset, receiving.size);
        } catch {
          /* observer only */
        }
      },
    };
    sinks.set(sink, receiving);
    receiving.reportProgress();
    step = 'receive';
    const transferStartedAt = Date.now();
    const watch = createFileTransferWatchdog();
    const watchdog = setInterval(() => {
      if (signal?.aborted || !isCurrent()) return;
      const reason = watch(receiving.offset);
      if (reason) {
        log.debug(`slow file fallback peer=${short(peer)} path=${out.path ?? 'unknown'} reason=${reason} written=${receiving.offset}/${file.size}`);
        stopConnection(id, reason);
      }
    }, FILE_PEER_PROGRESS_SAMPLE_MS);
    watchdog.unref();
    const stopProgress = startMonitor(`receive:${sink}`, id, async () => {
      const stats = await probeStats(id);
      // One failed probe skips its sample only; stopProgress() below bounds the
      // monitor, so a stats hiccup cannot silence the rest of the transfer.
      if (!stats) return sinks.has(sink);
      out.path = fileTransferPath(stats);
      log.debug(
        `receive progress peer=${short(peer)} conn=${short(id)} written=${sinks.get(sink)?.offset ?? '?'}/${file.size}B elapsedMs=${Date.now() - transferStartedAt} stats=${stats}`,
      );
      return sinks.has(sink);
    });
    try {
      await command({
        action: 'receive',
        connection: id,
        ticket: file.ticket,
        size: file.size,
        sink,
      });
      if (
        sinks.get(sink)?.offset !== file.size ||
        signal?.aborted ||
        !isCurrent()
      )
        throw new Error('FILE_PEER_SIZE');
    } finally {
      clearInterval(watchdog);
      stopProgress();
      sinks.delete(sink);
      await handle.close().catch(() => {});
    }
    if (signal?.aborted || !isCurrent())
      throw new Error('FILE_PEER_CLOSED');
    touch(id);
    const ownedDirectory = directory;
    directory = undefined;
    complete = true;
    cooldown.success(peer);
    const transferMs = Date.now() - transferStartedAt;
    if (out.path === 'relay' && transferMs >= FILE_PEER_COMMAND_TIMEOUT_MS
      && file.size * 1000 / transferMs < 128 * 1024) {
      out.reprobeAt ??= Date.now();
    }
    log.debug(
      `received peer=${short(peer)} bytes=${file.size} transferMs=${transferMs} totalMs=${Date.now() - startedAt} bytesPerSecond=${Math.round((file.size * 1000) / Math.max(1, transferMs))}`,
    );
    return {
      path: destination,
      size: file.size,
      mimeType: file.mimeType,
      version: file.version,
      dispose: () => fs.rm(ownedDirectory, { recursive: true, force: true }),
    };
  } catch (error) {
    if (signal?.aborted || !isCurrent())
      throw new Error('FILE_PEER_CANCELLED');
    const delay = candidate || step === 'open' ? 0 : cooldown.fail(peer);
    log.debug(
      `fallback peer=${short(peer)} stage=${step} cooldownMs=${delay} reason=${errorText(error)}`,
    );
    return null;
  } finally {
    signal?.removeEventListener('abort', cancel);
    out.busy = false;
    if (!complete) {
      stopConnection(id, 'incomplete');
      if (outgoing.get(peer) === out) outgoing.delete(peer);
      if (remote && isDataOwnerBroadcastScopeCurrent(owner)) notifyPeerClose(invoke, peer, remote);
    }
    if (directory) await fs.rm(directory, { recursive: true, force: true });
  }
}

/** Range bytes use the ordinary file receiver, never an invoke response body. */
export function tryPeerFileRange(peer: string, url: string, invoke: Invoke, range: FilePeerRange, signal?: AbortSignal) {
  const current = captureFilePeerScope(peer);
  return queuePeerRead(peer, async () => {
    if (!current()) throw new Error('FILE_PEER_CANCELLED');
    return receivePeerFile(peer, url, invoke, signal, undefined, undefined, range);
  }, signal);
}

interface PeerAttachmentCaps {
  attachments?: boolean;
  pluginPackages?: boolean;
  largeAttachments?: boolean;
}
/** 已有连接直接复用其能力;否则只发一次 caps 查询(走既有通道,不建 WebRTC 连接)。 */
async function peerAttachmentCaps(
  peer: string,
  invoke: Invoke,
): Promise<PeerAttachmentCaps | undefined> {
  const existing = outgoing.get(peer);
  if (existing?.remote) return existing;
  const caps = await invoke(peer, FILE_PEER_CHANNEL, [{ action: 'caps' }]);
  const result = caps.ok
    ? (caps.result as { version?: unknown; attachments?: unknown; largeAttachments?: unknown; pluginPackages?: unknown })
    : undefined;
  if (result?.version !== 1) return undefined;
  return {
    attachments: result.attachments === true,
    pluginPackages: result.pluginPackages === true,
    largeAttachments: result.largeAttachments === true,
  };
}

/** Settles with `promise`, or rejects FILE_PEER_CANCELLED as soon as `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('FILE_PEER_CANCELLED'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * Upload only bytes; the eventual message still uses its original WSS acceptance semantics.
 * Aborting `signal` stops hashing or sending within one block, discards the receiver's partial
 * staging and rejects with FILE_PEER_CANCELLED instead of returning null (no OSS fallback, no
 * failure cooldown).
 */
export async function tryUploadPeerAttachment(
  peer: string,
  source: string | Buffer,
  mimeType: string | undefined,
  invoke: Invoke,
  onProgress?: (bytes: number) => void,
  signal?: AbortSignal,
  purpose?: 'plugin-package',
): Promise<string | null> {
  refreshCooldownOwner();
  const isCurrent = captureFilePeerScope(peer);
  const check = () => {
    if (!isCurrent()) throw new Error('FILE_PEER_CANCELLED');
  };
  // Block-level checkpoints also honour the caller's cancellation; the cleanup RPC below
  // (uploadPeerAttachment's `cancel`) needs the same owner/session, but ignores that signal.
  const checkActive = () => {
    check();
    if (signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
  };
  const supports = (caps: PeerAttachmentCaps | undefined, size: number) =>
    (purpose === 'plugin-package' && caps?.pluginPackages) || canSendPeerAttachment(caps, size);
  const upload = async () => {
    checkActive();
    if (cooldown.remaining(peer)) return null;
    let handle: FileHandle | undefined;
    let active: Outgoing | undefined;
    try {
      if (typeof source === 'string')
        handle = await fs.open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const size = handle
        ? (await withSourceFileHandleContext(source, () => handle!.stat())).size
        : (source as Buffer).length;
      if (!size) return null;
      // 读整份文件算摘要之前先确认对端能收:对端离线、旧版或不支持时不白读一遍(随后还要走 OSS)。
      // The probe is the one wait with no checkpoint of its own; a late answer is ignored.
      const caps = await untilAborted(peerAttachmentCaps(peer, invoke), signal);
      checkActive();
      if (!supports(caps, size)) return null;
      const read = async (offset: number, length: number) => {
        checkActive();
        if (!handle) return (source as Buffer).subarray(offset, offset + length);
        const bytes = Buffer.alloc(length);
        const result = await withSourceFileHandleContext(source, () =>
          handle!.read(bytes, 0, length, offset));
        if (result.bytesRead !== length)
          throw new Error('FILE_PEER_CHANGED');
        return bytes;
      };
      // 能力确认后先算摘要再建链:大文件摘要可能超过连接空闲时限,建好的连接不能在 begin 前被闲置关掉。
      const hash = createHash('sha256');
      for (let offset = 0; offset < size; offset += 1024 * 1024)
        hash.update(await read(offset, Math.min(1024 * 1024, size - offset)));
      const sha256 = hash.digest('hex');
      // Cancelling during connection setup stops that setup (without a failure cooldown) and does
      // not wait for its signalling RPC; that late answer is ignored. Only this peer's connection
      // being set up is torn down — other peers and their transfers are untouched.
      await untilAborted(receivePeerFile(peer, null, invoke, signal, undefined, undefined, undefined, purpose === 'plugin-package'), signal);
      checkActive();
      const out = outgoing.get(peer);
      if (!out?.remote || !supports(out, size)) return null;
      active = out;
      out.busy = true;
      const transferStartedAt = Date.now();
      const result = await uploadPeerAttachment(
        { size, sha256, mimeType },
        async (offset, length) => (await read(offset, length)).toString('base64'),
        async (request, timeoutMs, body) => {
          check();
          const send = (r: Record<string, unknown>) =>
            command({
              action: 'invoke',
              connection: out.id,
              ...(timeoutMs ? { timeoutMs } : {}),
              ...(body === undefined ? {} : { body }),
              payload: JSON.stringify({
                channel: FILE_PEER_CHANNEL,
                args: [{ action: 'attachment', connection: out.remote, request: r }],
              }),
            });
          const sent = send(request);
          // A begin answered only after cancellation: the target created a ticket nobody will
          // cancel, so drop it here (cleanup otherwise starts once the ticket is known).
          if (request.op === 'begin')
            void sent
              .then((raw) => {
                const ticket = signal?.aborted ? JSON.parse(raw!)?.result?.ticket : undefined;
                if (typeof ticket === 'string') return send({ op: 'cancel', ticket });
              })
              .catch(() => {});
          // A cancelled upload stops waiting for in-flight blocks at once; their late replies are
          // ignored and the connection stays up, so the `cancel` request still reaches the target.
          const response = JSON.parse((await untilAborted(sent, signal))!);
          check();
          if (!response.ok) throw new Error('FILE_PEER_UPLOAD');
          return response.result;
        },
        checkActive,
        onProgress,
        out.streamAttachments === true,
      );
      const ms = Date.now() - transferStartedAt;
      log.debug(
        `uploaded peer=${short(peer)} bytes=${size} transferMs=${ms} bytesPerSecond=${Math.round((size * 1000) / Math.max(1, ms))}`,
      );
      return result;
    } catch (error) {
      check();
      if (signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
      // The source is unreadable on this computer; another transport cannot fix it.
      // Leave the healthy peer connection and its cooldown untouched.
      if (isSourceFileAccessError(error, source)) throw createSourceFileAccessError();
      cooldown.fail(peer);
      const failed = outgoing.get(peer);
      if (failed) stopConnection(failed.id, 'upload-failed');
      return null;
    } finally {
      if (active) {
        active.busy = false;
        if (active.pluginPackages) stopConnection(active.id, 'plugin-upload-finished');
      }
      await handle?.close();
    }
  };
  // Cancellation is prompt because every wait inside `upload` honours the signal (queue, probe,
  // hashing, setup, blocks) — never by racing the caller ahead: the call settles only after its
  // `finally` has closed the source file, so the caller may delete it straight away (Windows).
  return queuePeerRead(peer, upload, signal);
}
/** Reads may reuse a file connection, but never create one before a file is needed. */
export async function tryPeerInvoke(
  peer: string,
  channel: string,
  args: unknown[],
  invoke: Invoke,
): Promise<InvokeResultPayload | null> {
  refreshCooldownOwner();
  if (!canUsePeerInvoke(channel, args)) return null;
  if (cooldown.remaining(peer)) return null;
  const isCurrent = captureFilePeerScope(peer);
  const out = outgoing.get(peer);
  // A session-backed file connection is the invoke channel itself: the call goes there directly.
  if (!out?.remote || !out.rpc || out.stream) {
    return null;
  }
  out.rpcActive = (out.rpcActive ?? 0) + 1;
  try {
    const result = await command({
      action: 'invoke',
      connection: out.id,
      payload: JSON.stringify({ channel, args }),
    });
    if (!isCurrent()) throw new Error('FILE_PEER_CANCELLED');
    const response = JSON.parse(result!);
    if (!response || typeof response.ok !== 'boolean') throw new Error('FILE_PEER_REPLY');
    return response;
  } catch {
    if (!isCurrent()) throw new Error('FILE_PEER_CANCELLED');
    cooldown.fail(peer);
    if (!out.busy) stopConnection(out.id, 'rpc-failed');
    return null;
  } finally {
    out.rpcActive!--;
  }
}

export const __filePeerTesting = {
  FILE_PEER_PREVIEW_MIN_SOURCE_BYTES,
  previewCache,
  openSourceCount: () => sources.size,
  setPreviewRenderer(renderer: ChatThumbnailRenderer<Buffer> | null): void {
    previewRenderer = renderer ?? renderChatThumbnailSharp;
  },
};
