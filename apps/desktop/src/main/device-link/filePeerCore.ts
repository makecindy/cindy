import { parsePeerInvoke, consumePeerBlock, settlePeerReply, writePeerBlock } from './filePeerIngressCore.js';
import { randomUUID, createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  createFileReadQueue,
  isScopedPeer,
  createPeerTransferCooldown,
  canUsePeerInvoke,
  type InvokeResultPayload,
  uploadPeerAttachment,
  parsePeerAttachmentRef,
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
  createFileStreamReadWindow,
  FILE_PEER_RANGE_BYTES,
  isInterruptedFileRead,
  validFileVersion,
  type FileTransferPath,
  FILE_PEER_CHANNEL,
  parseFilePeerPreview,
  parseFilePeerRequest,
  parseFilePeerFile,
  type FilePeerFile,
  type FilePeerPreview,
  type FilePeerRequest,
  type NormalizedFilePeerPreview,
  shortDeviceRef,
} from '@cindy/device-link';
import { FILE_PEER_LOCAL, type FilePeerCommand } from '../../shared/filePeer';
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
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from './broadcast-tap';
import { captureFilePeerScope, invalidateFilePeerScopes } from './filePeerScope';
import { createLogger } from '../logger.js';
import { readFileBytes, readFileVersion } from './fileVersion';
import { createSourceFileAccessError, isSourceFileAccessError, withSourceFileHandleContext } from './sourceFileError';
import {
  ensureCompatMp4,
  isWebmVideoSource,
  VIDEO_COMPAT_TRANSCODE_TIMEOUT_MS,
} from './videoCompatCacheCore.js';

import type { DesktopIceServer } from '@cindy/device-link';
import type { DeviceFileResult } from '@cindy/device-link';
import type { createPeerAttachmentStore } from './peerAttachmentStoreCore.js';
import { pinTransferEntry, openTransferStage, type TransferGuard } from './remoteAttachmentCore.js';

type FileVersionMetadata = Pick<DeviceFileResult, 'version' | 'size' | 'mimeType'> & {
  skipCache?: boolean;
  assertCacheCurrent?: () => void;
};

export interface PartialDownload {
  yieldsToReads?: boolean;
  keep(file: string, received: number, source: { version?: string; size: number }): Promise<unknown>;
}
const YIELD_AFTER_BYTES = 4 * FILE_PEER_RANGE_BYTES;
const YIELD_MIN_REMAINING_BYTES = 8 * FILE_PEER_RANGE_BYTES;

export interface FilePeerPorts {
  tempRoot(): string;
  readDeviceLinkSettings(): { remoteControlEnabled: boolean; revokedControllers: readonly string[] };
  resolveAuthorizedMedia(arg: { url: string }, limit: number): Promise<{
    absPath: string; mimeType?: string; maxBytes?: number | null; sourceVersion?: string; uploadExtHint?: string;
  }>;
  handlePeerAttachment: ReturnType<typeof createPeerAttachmentStore>['handlePeerAttachment'];
  remoteFileVersionCache?(peer: string, url: string, metadata: FileVersionMetadata): {
    get(): Promise<string | null>;
    invalidate(): Promise<void>;
    put(file: string): Promise<void>;
  } | null;
  captureGuard?(peer: string): TransferGuard;
  transport?: {
    readonly contents: { isDestroyed(): boolean; send(channel: string, id: string, command: FilePeerCommand): void } | null | undefined;
    start(): Promise<void>;
    dispose(): void;
    loadIceServers(): Promise<DesktopIceServer[]>;
  };
}

function protect(guard: TransferGuard | undefined, signal?: AbortSignal) {
  if (!guard) return;
  const cancel = () => {
    guard.signal?.throwIfAborted();
    guard.assertDeliveryCurrent();
  };
  const deliver = () => {
    signal?.throwIfAborted();
    cancel();
  };
  const write = () => {
    deliver();
    guard.assertCurrent();
  };
  write();
  return { write, deliver, cancel };
}

export function createFilePeerCore(ports: FilePeerPorts) {
const { transport: host, resolveAuthorizedMedia, readDeviceLinkSettings, handlePeerAttachment, remoteFileVersionCache } = ports;
function iceServers() {
  if (!host) throw new Error('FILE_PEER_UNAVAILABLE');
  return host.loadIceServers();
}

function captureReceive(peer: string, signal?: AbortSignal) {
  const access = protect(ports.captureGuard?.(peer), signal);
  if (!access) return;
  const root = ports.tempRoot();
  const verify = pinTransferEntry(root, true);
  return {
    root,
    write() { access.write(); verify(); },
    deliver() { access.deliver(); verify(); },
  };
}

const log = createLogger('device-link:filePeer');
const short = (id: string | undefined) => (id ? shortDeviceRef(id) : '?');
const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200);

type Owner = ReturnType<typeof captureDataOwnerBroadcastScope>;
interface Connection {
  peer: string;
  owner: Owner;
  abort: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  incoming: boolean;
  opening?: boolean;
  idleMs?: number | null;
  invoke?: (channel: string, args: unknown[]) => Promise<unknown>;
  stream?: boolean;
  remote?: string;
  send?: Invoke;
}
interface Source {
  fileSize: number;
  start: number;
  connection: string;
  file?: FileHandle;
  previewBytes?: Buffer;
  size: number;
  absPath: string;
  version: string;
  sourceVersion?: string;
  offset: number;
  busy: boolean;
  openedAt: number;
  chain?: Promise<unknown>;
}
interface PendingFileResume {
  partial?: PartialDownload;
  staged?: { path: string; received: number; source: FilePeerFile; dispose(): Promise<void> };
  blocks: string[];
  range?: FilePeerRange;
  mimeType?: string;
}
interface Sink {
  connection: string;
  savedBlocks?: string[];
  file: FileHandle;
  size: number;
  offset: number;
  busy: boolean;
  access?: Pick<NonNullable<ReturnType<typeof protect>>, 'write' | 'deliver'>;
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
  taskCopy?: boolean;
  largeAttachments?: boolean;
  streamAttachments?: boolean;
  rangeReads?: boolean;
  path?: FileTransferPath;
  reprobeAt?: number;
  rpcActive?: number;
  stream?: boolean;
  closeNotified?: boolean;
  sessionClosed?: boolean;
}
const outgoing = new Map<string, Outgoing>();
let streamTransport: (peer: string) => boolean = () => false;
let streamRtt: (peer: string) => number | null = () => null;
let streamPath: (peer: string) => FileTransferPath | null = () => null;
function setFilePeerStreamTransport(
  check: (peer: string) => boolean,
  pathOf: (peer: string) => FileTransferPath | null = () => null,
  rttOf: (peer: string) => number | null = () => null,
): void {
  streamTransport = check;
  streamPath = pathOf;
  streamRtt = rttOf;
}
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
const taskCopyCooldownKey = (peer: string) => `task-copy\u0000${peer}`;
type ReceivedFile = {
  path: string;
  size: number;
  mimeType: string;
  version?: string;
  preview?: boolean;
  dispose(): Promise<void>;
};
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
interface TranscodeHandle {
  file: FileHandle;
  size?: number;
  closed: boolean;
  pending: number;
  onDrain?: () => void;
}
const TRANSCODE_CONNECTION_ID = '00000000-0000-0000-0000-000000000000';
const transcodeSources = new Map<string, TranscodeHandle>();
const transcodeSinks = new Map<string, TranscodeHandle>();
const transcodeJobs = new Set<string>();
const replies = new Map<
  string,
  {
    connection: string;
    resolve(value?: string): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
    probe?: boolean;
    current(): boolean;
  }
>();
let starting: Promise<void> | null = null;
const PROGRESS_SAMPLE_MS = 1_000;
const DRAIN_SAMPLE_MS = 30_000;
const monitors = new Map<string, { connection: string; stop(): void }>();

function probeStats(connection: string, budgetMs = 5_000): Promise<string | null> {
  const contents = host?.contents;
  if (!connections.has(connection) || connections.get(connection)!.stream || !contents || contents.isDestroyed())
    return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = randomUUID();
    const timer = setTimeout(() => {
      replies.delete(id);
      resolve(null);
    }, budgetMs);
    timer.unref();
    const original = connections.get(connection);
    replies.set(id, {
      current: () => !!original && connections.get(connection) === original && isDataOwnerBroadcastScopeCurrent(original.owner),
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
function monitorSend(ticket: string, s: Source) {
  const tag = `conn=${short(s.connection)}`;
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
      if (s.offset < s.size || !connections.has(s.connection)) return false;
      eofAt ??= Date.now();
    }
    const stats = await probeStats(s.connection);
    const now = Date.now();
    if (!stats) {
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
  connections.set(id, {
    peer,
    incoming,
    owner: captureDataOwnerBroadcastScope(),
    abort: new AbortController(),
    timer,
  });
}
function notifyPeerClose(invoke: Invoke, peer: string, remote: string): void {
  try {
    void invoke(peer, FILE_PEER_CHANNEL, [{ action: 'close', connection: remote }]).catch(
      () => {},
    );
  } catch {
  }
}
function notifyOutgoingClose(out: Outgoing, invoke: Invoke, peer: string, remote: string): void {
  if (out.closeNotified) return;
  out.closeNotified = true;
  notifyPeerClose(invoke, peer, remote);
}
function raceConnectionAbort<T>(conn: Connection, work: Promise<T>): Promise<T> {
  const signal = conn.abort.signal;
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.reject(new Error('FILE_PEER_CLOSED'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('FILE_PEER_CLOSED'));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}
function stopConnection(id: string, reason: string) {
  const c = connections.get(id);
  if (!c) return;
  connections.delete(id);
  c.abort.abort(new Error('FILE_PEER_CLOSED'));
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
    if (reason === 'session-closed') {
      out.sessionClosed = true;
      out.closeNotified = true;
    } else if (out.remote && isDataOwnerBroadcastScopeCurrent(c.owner)) {
      notifyOutgoingClose(out, out.invoke, c.peer, out.remote);
    }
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
  if (connections.size) {
    try {
      const contents = host?.contents;
      if (contents && !contents.isDestroyed())
        contents.send(FILE_PEER_LOCAL.COMMAND, randomUUID(), { action: 'close', connection: id });
    } catch {
    }
  }
  for (const [key, p] of replies)
    if (p.connection === id) {
      replies.delete(key);
      clearTimeout(p.timer);
      p.reject(new Error('FILE_PEER_CLOSED'));
    }
  if (!connections.size && !transcodeJobs.size) {
    try {
      host?.dispose();
    } finally {
      for (const p of replies.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('FILE_PEER_CLOSED'));
      }
      replies.clear();
    }
  }
}
function stopFilePeers(peer?: string) {
  invalidateFilePeerScopes(peer);
  if (!peer) {
    previewCache.clear();
    previewCacheOwner = undefined;
    for (const [key, p] of [...replies]) {
      if (p.connection !== TRANSCODE_CONNECTION_ID) continue;
      replies.delete(key);
      clearTimeout(p.timer);
      p.reject(new Error('FILE_PEER_CLOSED'));
    }
    if (!connections.size && transcodeJobs.size) {
      host?.dispose();
    }
  }
  for (const [id, c] of [...connections]) if (!peer || peer === c.peer) stopConnection(id, 'stop');
}
function stopFilePeerStreams(peer: string): void {
  for (const [id, c] of connections) if (c.peer === peer && c.stream) stopConnection(id, 'session-closed');
}
async function prepareHost(connection: string): Promise<void> {
  touch(connection);
  if (!host) throw new Error('FILE_PEER_UNAVAILABLE');
  if (!host.contents) {
    if (!starting)
      starting = host.start().finally(() => {
        starting = null;
      });
    await starting;
  } else if (starting) await starting;
  touch(connection);
}
async function command(c: FilePeerCommand, beforeSend?: () => void): Promise<string | undefined> {
  if (connections.get(c.connection)?.stream) return streamCommand(c);
  await prepareHost(c.connection);
  const stopKeepAlive = c.action === 'invoke' ? keepAlive(c.connection) : undefined;
  try {
    beforeSend?.();
    return await sendCommand(c);
  } finally {
    stopKeepAlive?.();
  }
}
async function streamCommand(c: FilePeerCommand): Promise<string | undefined> {
  const conn = touch(c.connection);
  if (c.action === 'close' || c.action === 'stats') return undefined;
  if (!conn.remote || !conn.send) throw new Error('FILE_PEER_UNAVAILABLE');
  if (c.action === 'invoke') {
    const stopKeepAlive = keepAlive(c.connection);
    try {
      const response = await raceConnectionAbort(
        conn,
        conn.send(conn.peer, FILE_PEER_CHANNEL, [{ action: 'stream-rpc', connection: conn.remote, payload: c.payload,
          ...(c.body !== undefined ? { body: c.body } : {}), ...(c.timeoutMs ? { timeoutMs: c.timeoutMs } : {}) }]),
      );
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
  const baseOffset = sinks.get(c.sink)?.offset ?? 0;
  let window: ReturnType<typeof createFileStreamReadWindow> | undefined;
  const pending: Array<{ offset: number; bytes: number; data: Promise<string> }> = [];
  let next = 0, queuedEnd = false;
  const fill = () => {
    if (conn.abort.signal.aborted) return;
    const path = streamPath(conn.peer);
    if (!window || window.path !== path) window = createFileStreamReadWindow(path, streamRtt(conn.peer));
    const active = window;
    while (pending.length < active.limit && !queuedEnd && !conn.abort.signal.aborted) {
      const { limit } = active;
      const bytes = Math.min(active.bytes, c.size - next);
      const started = performance.now();
      const data = read(next, Math.max(1, bytes)).then(result => {
        active.observe(bytes, performance.now() - started, limit);
        return result;
      });
      data.catch(() => undefined);
      pending.push({ offset: next, bytes, data });
      next += bytes;
      if (bytes === 0) queuedEnd = true;
    }
  };
  fill();
  while (pending.length) {
    const block = pending.shift()!;
    const base64 = await raceConnectionAbort(conn, block.data);
    if (block.bytes === 0) {
      if (base64 !== '') throw new Error('FILE_PEER_BLOCK');
      return;
    }
    if (Buffer.byteLength(base64, 'base64') !== block.bytes) throw new Error('FILE_PEER_BLOCK');
    await writeSink(c.sink, baseOffset + block.offset, base64);
    fill();
  }
}

function sendCommand(c: FilePeerCommand): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const contents = host?.contents;
    if (!contents || contents.isDestroyed()) {
      reject(new Error('FILE_PEER_CLOSED'));
      return;
    }
    const id = randomUUID();
    const timer = setTimeout(
      () => {
        replies.delete(id);
        log.warn(`host ${c.action} timed out conn=${short(c.connection)}`);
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
    const original = connections.get(c.connection);
    replies.set(id, { connection: c.connection, resolve, reject, timer,
      current: () => !!original && connections.get(c.connection) === original && isDataOwnerBroadcastScopeCurrent(original.owner),
    });
    try {
      contents.send(FILE_PEER_LOCAL.COMMAND, id, c);
    } catch {
      replies.delete(id);
      clearTimeout(timer);
      reject(new Error('FILE_PEER_CLOSED'));
    }
  });
}

async function requestFilePeer(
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
      const readyStartedAt = Date.now();
      const [, servers] = await Promise.all([prepareHost(id), iceServers()]);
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
  if (r.action === 'attachment') {
    const access = protect(ports.captureGuard?.(peer));
    if (!access) return handlePeerAttachment(peer, r.request);
    const verify = (guard: () => void) => {
      guard();
      if (touch(r.connection) !== c) throw new Error('FILE_PEER_CLOSED');
    };
    const result = await handlePeerAttachment(peer, r.request, () => verify(access.write), () => verify(access.deliver));
    verify(access.deliver);
    return result;
  }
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
      const ext = (authorized.uploadExtHint ?? path.extname(authorized.absPath)).replace(/^\./, '').toLowerCase();
      let mimeType = authorized.mimeType ??
        (ext === 'html' || ext === 'htm' ? 'text/html' : mimeOf(ext));
      let activePath = authorized.absPath;
      let activeSourceVersion = authorized.sourceVersion;
      if (r.videoCompat === 'mp4' && isWebmVideoSource(mimeType, authorized.absPath)) {
        const stopCompatKeepAlive = keepAlive(r.connection);
        const compat = await ensureCompatMp4({
          absPath: authorized.absPath,
          sourceVersion: version,
          size: stat.size,
          mimeType,
        }).finally(stopCompatKeepAlive);
        touch(r.connection);
        if (compat && compat.size <= FILE_PEER_MAX_BYTES) {
          let compatFile: FileHandle | null = null;
          try {
            compatFile = await fs.open(compat.absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
            const compatStat = await compatFile.stat();
            if (!compatStat.isFile() || compatStat.size !== compat.size || compatStat.size > FILE_PEER_MAX_BYTES) {
              throw new Error('FILE_PEER_SIZE');
            }
            const nextFile = compatFile;
            compatFile = null;
            await file.close();
            file = nextFile;
            stat = compatStat;
            version = compat.version;
            mimeType = compat.mimeType;
            activePath = compat.absPath;
            activeSourceVersion = compat.sourceVersion;
          } catch {
            if (compatFile) await compatFile.close().catch(() => {});
          }
        }
      }
      if (r.range && (r.range.version !== version || r.range.end >= stat.size))
        throw new Error('FILE_PEER_CHANGED');
      const ticket = randomUUID();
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
        absPath: activePath,
        version,
        sourceVersion: activeSourceVersion,
        offset: 0,
        busy: false,
        openedAt: Date.now(),
      };
      const live = touch(r.connection, true);
      sources.set(ticket, source);
      file = null;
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

async function serveRpc(id: unknown, text: unknown, body: unknown, check?: () => void): Promise<string> {
  if (typeof id !== 'string') throw new Error('FILE_PEER_DENIED');
  const c = touch(id);
  if (!c.incoming || !c.invoke) throw new Error('FILE_PEER_DENIED');
  const payload = parsePeerInvoke(text, body);
  const stopKeepAlive = keepAlive(id);
  let result: unknown;
  try {
    check?.();
    result = await c.invoke(payload.channel, payload.args);
  } finally {
    stopKeepAlive();
  }
  check?.();
  if (connections.get(id) !== c) throw new Error('FILE_PEER_CLOSED');
  touch(id);
  return JSON.stringify(result);
}

async function readSource(connection: unknown, ticket: unknown, offset: unknown, requestedBytes: unknown = FILE_PEER_CHUNK_BYTES, check?: () => void): Promise<string> {
  if (
    typeof connection !== 'string' ||
    typeof ticket !== 'string' ||
    !Number.isSafeInteger(offset) || !Number.isSafeInteger(requestedBytes) ||
    (requestedBytes as number) < 1 || (requestedBytes as number) > FILE_PEER_WRITE_BATCH_BYTES
  )
    throw new Error('FILE_PEER_BLOCK');
  if (connection === TRANSCODE_CONNECTION_ID && typeof ticket === 'string') {
    const jobSource = transcodeSources.get(ticket);
    const sourceSize = jobSource?.size ?? -1;
    if (!jobSource || jobSource.closed || (offset as number) < 0 || (offset as number) > sourceSize) {
      throw new Error('FILE_PEER_BLOCK');
    }
    const remaining = sourceSize - (offset as number);
    if (remaining <= 0) return '';
    const count = Math.min(requestedBytes as number, remaining);
    const buffer = Buffer.alloc(count);
    jobSource.pending += 1;
    try {
      const { bytesRead } = await jobSource.file.read(buffer, 0, count, offset as number);
      check?.();
      return buffer.subarray(0, bytesRead).toString('base64');
    } finally {
      jobSource.pending -= 1;
      if (jobSource.closed && jobSource.pending === 0) jobSource.onDrain?.();
    }
  }
  const s = sources.get(ticket);
  if (!s || s.connection !== connection || s.busy || offset !== s.offset)
    throw new Error('FILE_PEER_BLOCK');
  const original = touch(connection);
  const assertCurrent = () => {
    check?.();
    if (sources.get(ticket) !== s || connections.get(connection) !== original)
      throw new Error('FILE_PEER_CLOSED');
    touch(connection);
  };
  try {
    return await consumePeerBlock(s, offset, requestedBytes as number, assertCurrent, async eof => {
      for (const pending of replies.values())
        if (pending.connection === s.connection && !pending.probe) pending.timer.refresh();
      if (eof) {
        sources.delete(ticket);
        s.previewBytes = undefined;
        touch(connection);
        if (s.file) await s.file.close();
        log.debug(`send done conn=${short(connection)} size=${s.size} ms=${Date.now() - s.openedAt}`);
      }
    }, () => {
      check?.();
      if (connections.get(connection) !== original || !isDataOwnerBroadcastScopeCurrent(original.owner))
        throw new Error('FILE_PEER_CLOSED');
    });
  } catch (error) {
    log.warn(
      `send failed conn=${short(connection)} sent=${s.offset}/${s.size}B error=${errorText(error)}`,
    );
    if (connections.get(connection) === original) stopConnection(connection, 'read-failed');
    throw error;
  }
}

function readStreamBlock(connection: string, ticket: string, offset: number, maxBytes: number): Promise<string> {
  const s = sources.get(ticket);
  if (!s || s.connection !== connection) return Promise.reject(new Error('FILE_PEER_BLOCK'));
  const block = (s.chain ?? Promise.resolve()).catch(() => undefined).then(() => readSource(connection, ticket, offset, maxBytes));
  s.chain = block;
  return block;
}

async function writeSink(id: unknown, offset: unknown, base64: unknown, check?: () => void): Promise<void> {
  if (typeof id !== 'string') throw new Error('FILE_PEER_BLOCK');
  const transcodeSink = transcodeSinks.get(id);
  if (transcodeSink) {
    if (transcodeSink.closed || !Number.isSafeInteger(offset) || (offset as number) < 0 || typeof base64 !== 'string') {
      throw new Error('FILE_PEER_BLOCK');
    }
    const bytes = Buffer.from(base64, 'base64');
    transcodeSink.pending += 1;
    try {
      await transcodeSink.file.write(bytes, 0, bytes.byteLength, offset as number);
      check?.();
      return;
    } finally {
      transcodeSink.pending -= 1;
      if (transcodeSink.closed && transcodeSink.pending === 0) transcodeSink.onDrain?.();
    }
  }
  const s = sinks.get(id);
  if (!s) throw new Error('FILE_PEER_BLOCK');
  const original = connections.get(s.connection);
  const assertCurrent = () => {
    check?.();
    if (sinks.get(id) !== s || original !== connections.get(s.connection)) throw new Error('FILE_PEER_CLOSED');
    touch(s.connection);
  };
  await writePeerBlock(s, offset, base64,
    () => { assertCurrent(); s.access?.write(); },
    () => { assertCurrent(); s.access?.deliver(); });
  s.access?.deliver();
  assertCurrent();
  if (s.savedBlocks && typeof base64 === 'string') s.savedBlocks.push(base64);
  s.reportProgress();
  for (const pending of replies.values())
    if (pending.connection === s.connection && !pending.probe) pending.timer.refresh();
}

async function ensureTranscodeHost(): Promise<void> {
  if (!host) throw new Error('FILE_PEER_UNAVAILABLE');
  if (!host.contents) {
    if (!starting) {
      starting = host.start().finally(() => {
        starting = null;
      });
    }
    await starting;
  } else if (starting) {
    await starting;
  }
}

async function closeTranscodeHandle(entry: TranscodeHandle | undefined, handle: FileHandle | undefined): Promise<void> {
  if (entry) {
    entry.closed = true;
    if (entry.pending > 0) {
      await new Promise<void>((resolve) => {
        entry.onDrain = resolve;
      });
    }
  }
  if (handle) await handle.close().catch(() => {});
}

async function transcodeWebmViaFilePeerHost(
  inputPath: string,
  outputPath: string,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) throw new Error('VIDEO_COMPAT_ABORTED');
  const jobId = randomUUID();
  const ticket = randomUUID();
  const sink = randomUUID();
  let readHandle: FileHandle | undefined;
  let writeHandle: FileHandle | undefined;
  let sourceEntry: TranscodeHandle | undefined;
  let sinkEntry: TranscodeHandle | undefined;
  transcodeJobs.add(jobId);
  try {
    readHandle = await fs.open(inputPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    writeHandle = await fs.open(
      outputPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    const st = await readHandle.stat();
    if (!st.isFile() || st.size <= 0) throw new Error('FILE_PEER_SIZE');
    sourceEntry = { file: readHandle, size: st.size, closed: false, pending: 0 };
    sinkEntry = { file: writeHandle, closed: false, pending: 0 };
    transcodeSources.set(ticket, sourceEntry);
    transcodeSinks.set(sink, sinkEntry);
    await ensureTranscodeHost();
    if (signal.aborted) throw new Error('VIDEO_COMPAT_ABORTED');
    const contents = host?.contents;
    if (!contents || contents.isDestroyed()) throw new Error('FILE_PEER_CLOSED');
    await new Promise<void>((resolve, reject) => {
      const id = randomUUID();
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        replies.delete(id);
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(() => finish(new Error('FILE_PEER_TIMEOUT')), VIDEO_COMPAT_TRANSCODE_TIMEOUT_MS);
      timer.unref();
      const onAbort = () => finish(new Error('VIDEO_COMPAT_ABORTED'));
      signal.addEventListener('abort', onAbort, { once: true });
      replies.set(id, {
        connection: TRANSCODE_CONNECTION_ID,
        current: () => !signal.aborted && transcodeJobs.has(jobId),
        resolve: () => finish(),
        reject: (err) => finish(err instanceof Error ? err : new Error(String(err))),
        timer,
      });
      try {
        contents.send(FILE_PEER_LOCAL.COMMAND, id, {
          action: 'transcode-webm',
          connection: TRANSCODE_CONNECTION_ID,
          ticket,
          size: st.size,
          sink,
        });
      } catch {
        finish(new Error('FILE_PEER_CLOSED'));
      }
    });
  } finally {
    transcodeSources.delete(ticket);
    transcodeSinks.delete(sink);
    transcodeJobs.delete(jobId);
    await Promise.all([
      closeTranscodeHandle(sourceEntry, readHandle),
      closeTranscodeHandle(sinkEntry, writeHandle),
    ]);
    if (!connections.size && !transcodeJobs.size) {
      host?.dispose();
    }
  }
}

type Invoke = (
  peer: string,
  channel: string,
  args: unknown[],
) => Promise<{ ok: boolean; result?: unknown }>;
const queueRead = createFileReadQueue();
const waitingReads = new Map<string, number>();
function queuePeerRead<T>(peer: string, read: () => Promise<T>, signal?: AbortSignal, yieldsToReads = false): Promise<T> {
  if (yieldsToReads) return queueRead(peer, read, signal);
  let waiting = true;
  waitingReads.set(peer, (waitingReads.get(peer) ?? 0) + 1);
  const settle = () => {
    if (!waiting) return;
    waiting = false;
    const left = waitingReads.get(peer)! - 1;
    if (left) waitingReads.set(peer, left);
    else waitingReads.delete(peer);
  };
  const result = queueRead(peer, () => { settle(); return read(); }, signal);
  result.then(settle, settle);
  return result;
}
async function tryPeerFile(
  peer: string,
  url: string,
  invoke: Invoke,
  signal?: AbortSignal,
  onProgress?: (received: number, total: number) => void,
  metadata?: FileVersionMetadata,
  preview?: FilePeerPreview,
  partial?: PartialDownload,
) {
  const normalizedPreview = parseFilePeerPreview(preview);
  const access = captureReceive(peer, signal);
  const isCurrent = captureFilePeerScope(peer);
  refreshCooldownOwner();
  const resume: PendingFileResume = { blocks: [], ...(normalizedPreview ? {} : { partial }) };
  const openCache = () => {
    if (access || !metadata || !validFileVersion(metadata.version)) return null;
    try { return remoteFileVersionCache?.(peer, url, metadata) ?? null; }
    catch { return null; }
  };
  const readCached = async (cache: ReturnType<typeof openCache>) => {
    if (!cache || !metadata || metadata.skipCache) return null;
    const cached = await cache.get().catch(() => null);
    if (!cached || signal?.aborted || !isCurrent()) return null;
    const copy = await copyReceivedFile({ ...metadata, path: cached, dispose: async () => {} }).catch(() => null);
    if (!copy) return null;
    try {
      if (signal?.aborted || !isCurrent()) throw new Error('FILE_PEER_CANCELLED');
      metadata.assertCacheCurrent?.();
    } catch (error) { await copy.dispose(); throw error; }
    try { onProgress?.(copy.size, copy.size); } catch { }
    log.debug(`cache hit peer=${short(peer)} size=${copy.size}`);
    return copy;
  };
  if (outgoing.get(peer)?.busy && !access && !isScopedPeer(peer) && !metadata?.skipCache &&
      validFileVersion(metadata?.version) && isCurrent() && !signal?.aborted) {
    const hit = await readCached(openCache());
    if (hit) return hit;
  }
  const received = queuePeerRead(
    peer,
    async () => {
      if (!isCurrent()) throw new Error('FILE_PEER_CANCELLED');
      const cache = openCache();
      if (metadata?.skipCache) await cache?.invalidate().catch(() => undefined);
      const hit = await readCached(cache);
      if (hit) return hit;
      if (signal?.aborted || !isCurrent()) throw new Error('FILE_PEER_CANCELLED');
      let result = await receivePeerFile(
        peer,
        url,
        invoke,
        signal,
        onProgress,
        undefined,
        undefined,
        false,
        access,
        normalizedPreview,
        resume,
      );
      if (!result && resume.range && isCurrent() && !signal?.aborted && streamTransport(peer)) {
        access?.write();
        result = await receivePeerFile(peer, url, invoke, signal, onProgress, undefined, resume.range, false, access, undefined, resume);
      }
      try { access?.deliver(); } catch (error) { await result?.dispose(); throw error; }
      if (result && !result.preview && cache && metadata && !signal?.aborted && isCurrent() &&
        result.version === metadata.version && result.size === metadata.size)
        await cache.put(result.path).catch(() => undefined);
      if (signal?.aborted || !isCurrent()) {
        await result?.dispose();
        throw new Error('FILE_PEER_CANCELLED');
      }
      return result;
    },
    signal,
    partial?.yieldsToReads,
  );
  return partial ? received.finally(async () => {
    const { staged } = resume;
    if (!staged) return;
    resume.staged = undefined;
    try {
      if (isCurrent()) await partial.keep(staged.path, staged.received, staged.source);
    } catch (error) {
      log.debug(`download not kept peer=${short(peer)} reason=${errorText(error)}`);
    } finally { await staged.dispose(); }
  }) : received;
}
async function copyReceivedFile(source: ReceivedFile, peer?: string): Promise<ReceivedFile> {
  if (ports.captureGuard) {
    if (!peer) throw new Error('FILE_PEER_DENIED');
    const access = captureReceive(peer)!;
    access.write();
    const dir = await fs.mkdtemp(path.join(access.root, 'cindy-file-peer-'));
    const directory = pinTransferEntry(dir, true);
    const file = path.join(dir, 'file');
    let stage: Awaited<ReturnType<typeof openTransferStage>> | undefined;
    const dispose = async () => {
      await stage?.discard();
      directory();
      await fs.rmdir(dir);
    };
    try {
      access.write();
      stage = await openTransferStage(file, directory);
      const input = await fs.open(source.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        for await (const data of input.createReadStream()) {
          access.write();
          stage.verify();
          await stage.handle.writeFile(data);
        }
      } finally { await input.close(); }
      await stage.handle.close();
      access.deliver();
      stage.verify();
      return { ...source, path: file, dispose };
    } catch (error) { await dispose(); throw error; }
  }
  const directory = await fs.mkdtemp(path.join(ports.tempRoot(), 'cindy-file-peer-'));
  const destination = path.join(directory, 'file');
  const dispose = () => fs.rm(directory, { recursive: true, force: true });
  try {
    await fs.copyFile(source.path, destination, constants.COPYFILE_FICLONE);
    return { ...source, path: destination, dispose };
  } catch (error) { await dispose(); throw error; }
}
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
    if (out.remote) notifyOutgoingClose(out, out.invoke, peer, out.remote);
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
        notifyOutgoingClose(candidate, invoke, peer, candidate.remote);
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
  pluginPackage: boolean | 'task-copy' = false,
  access?: ReturnType<typeof captureReceive>,
  preview?: NormalizedFilePeerPreview,
  resume?: PendingFileResume,
) {
  access?.write();
  let stage: Awaited<ReturnType<typeof openTransferStage>> | undefined;
  let verifyDirectory: (() => void) | undefined;
  const discard = async (dir: string) => {
    if (!access) return fs.rm(dir, { recursive: true, force: true });
    await stage?.discard();
    if (verifyDirectory) {
      verifyDirectory();
      await fs.rmdir(dir);
    }
  };
  refreshCooldownOwner();
  if (signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
  const taskCopy = pluginPackage === 'task-copy';
  const coolKey = taskCopy ? taskCopyCooldownKey(peer) : peer;
  const remaining = cooldown.remaining(coolKey);
  if (remaining && !candidate) {
    log.debug(`fallback peer=${short(peer)} reason=cooldown remainingMs=${remaining}`);
    return null;
  }
  const startedAt = Date.now();
  let resumeSource: { file: FilePeerFile; sink: Sink } | undefined;
  let staged: { path: string; file: FilePeerFile; sink: Sink } | undefined;
  let yielded = false;
  let step = 'setup';
  const owner = captureDataOwnerBroadcastScope();
  const isCurrent = captureFilePeerScope(peer);
  let out = candidate ?? outgoing.get(peer);
  if (out?.busy || (out?.pluginPackages && pluginPackage !== true) || (out?.taskCopy && !taskCopy)) return null;
  if (out && !candidate) out = await reprobeFilePath(peer, out, invoke, signal);
  if (!out) {
    out = { id: randomUUID(), busy: false, invoke };
    outgoing.set(peer, out);
  }
  out.busy = true;
  const id = out.id;
  const reused = connections.get(id);
  if (reused?.stream) reused.send = invoke;
  let remote = out.remote,
    directory: string | undefined,
    complete = false;
  const cancel = () => stopConnection(id, 'aborted');
  try {
    signal?.addEventListener('abort', cancel, { once: true });
    if (!remote) {
      const caps = await invoke(peer, FILE_PEER_CHANNEL, [{ action: 'caps', ...(taskCopy ? { purpose: 'task-copy' } : {}) }]);
      if (signal?.aborted || !isCurrent())
        throw new Error('FILE_PEER_CANCELLED');
      if (!caps.ok || (caps.result as { version?: unknown })?.version !== 1) {
        if (!candidate) cooldown.fail(coolKey);
        log.debug(`fallback peer=${short(peer)} reason=unsupported`);
        return null;
      }
      out.rangeReads = (caps.result as { rangeReads?: unknown }).rangeReads === true;
      if (range && !out.rangeReads) return null;
      out.taskCopy = taskCopy && (caps.result as { purpose?: unknown }).purpose === 'task-copy';
      out.pluginPackages = !out.taskCopy && (caps.result as { pluginPackages?: unknown }).pluginPackages === true;
      if (out.pluginPackages && pluginPackage !== true) return null;
      out.rpc = (caps.result as { streaming?: unknown }).streaming === true;
      out.attachments = (caps.result as { attachments?: unknown }).attachments === true;
      out.largeAttachments =
        (caps.result as { largeAttachments?: unknown }).largeAttachments === true;
      out.streamAttachments =
        (caps.result as { streamAttachments?: unknown }).streamAttachments === true;
      track(id, peer, false);
      const lifetime = caps.result as { idleMs?: unknown; sessionBound?: unknown };
      connections.get(id)!.idleMs = filePeerReuseMs(lifetime.idleMs, lifetime.sessionBound);
      const sessionStream = streamTransport(peer);
      const useStream = (caps.result as { streamTransport?: unknown }).streamTransport === true
        && (sessionStream || (out.taskCopy && out.rpc && !isScopedPeer(peer)));
      if (resume?.range && (!useStream || !out.rpc)) return null;
      if (out.taskCopy && !useStream) return null;
      if (useStream) {
        const response = await invoke(peer, FILE_PEER_CHANNEL, [{ action: 'stream-open',
          ...(lifetime.sessionBound === true ? { sessionBound: true } : {}),
          ...(taskCopy ? { purpose: 'task-copy' } : {}) }]);
        const r = response.result as { connection?: string };
        if (!response.ok || !r || typeof r.connection !== 'string' || !/^[a-f0-9-]{36}$/.test(r.connection))
          throw new Error('FILE_PEER_ANSWER');
        remote = r.connection;
        out.remote = remote;
        out.stream = true;
        Object.assign(connections.get(id)!, { stream: true, remote, send: invoke });
        if (signal?.aborted || !isCurrent()) throw new Error('FILE_PEER_CANCELLED');
        log.debug(`connected peer=${short(peer)} setupMs=${Date.now() - startedAt} transport=${sessionStream ? 'agent-net-session' : 'device-link'}`);
      } else {
        const [, servers] = await Promise.all([prepareHost(id), iceServers()]);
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
    void probeStats(id).then((stats) => {
      if (outgoing.get(peer) === out && stats) out.path = fileTransferPath(stats);
    });
    if (url === null) {
      complete = true;
      if (!candidate) cooldown.success(coolKey);
      return null;
    }
    if (range && !out.rangeReads) { complete = true; return null; }
    if (resume?.range && (!out.stream || !out.rpc)) return null;
    const request = {
      action: 'open',
      connection: remote,
      url,
      ...(range ? { range } : preview ? { preview } : {}),
    };
    const opened: InvokeResultPayload = range ? JSON.parse(String(await command({ action: 'invoke', connection: id,
      payload: JSON.stringify({ channel: FILE_PEER_CHANNEL, args: [request] }) })))
      : await invoke(peer, FILE_PEER_CHANNEL, [request]);
    if (!opened.ok) throw new Error('FILE_PEER_OPEN');
    const file: FilePeerFile = parseFilePeerFile(opened.result);
    if (range && (file.version !== range.version || file.size !== range.end - range.start + 1))
      throw new Error('FILE_PEER_CHANGED');
    const transferSize = file.size;
    if (resume?.range) {
      if (file.preview || file.mimeType !== resume.mimeType) throw new Error('FILE_PEER_CHANGED');
      file.size += resume.range.start;
    }
    touch(id);
    const root = access?.root ?? ports.tempRoot();
    access?.write();
    const space = await fs.statfs(root);
    if (space.bavail * space.bsize < 2 * file.size + 256 * 1024 * 1024) return null;
    access?.write();
    directory = await fs.mkdtemp(path.join(root, 'cindy-file-peer-'));
    const destination = path.join(directory, 'file');
    if (access) {
      verifyDirectory = pinTransferEntry(directory, true);
      access.write();
      stage = await openTransferStage(destination, verifyDirectory);
    }
    const handle = stage?.handle ?? await fs.open(destination, 'wx', 0o600),
      sink = randomUUID();
    const receiving: Sink = {
      access: access && {
        write() { access.write(); stage?.verify(); },
        deliver() { access.deliver(); stage?.verify(); },
      },
      connection: id,
      file: handle,
      offset: 0,
      size: file.size,
      busy: false,
      reportProgress: () => {
        if (signal?.aborted || !isCurrent() || (resume?.range && receiving.offset <= resume.range.start)) return;
        try {
          onProgress?.(receiving.offset, receiving.size);
        } catch {
        }
        if (!yielded && staged && resume?.partial?.yieldsToReads && out.stream && out.rangeReads && out.rpc
          && waitingReads.has(peer) && receiving.offset >= YIELD_AFTER_BYTES
          && receiving.size - receiving.offset >= YIELD_MIN_REMAINING_BYTES) {
          yielded = true;
          stopConnection(id, 'yield');
        }
      },
    };
    if (resume?.partial && !range && !access && !file.preview) staged = { path: destination, file, sink: receiving };
    if (resume && !range && !preview && !file.preview && out.stream && out.rangeReads && out.rpc
      && file.version && file.size <= FILE_PEER_RANGE_BYTES) {
      receiving.savedBlocks = resume.blocks;
      resumeSource = { file, sink: receiving };
    }
    sinks.set(sink, receiving);
    if (!resume?.range) receiving.reportProgress();
    step = 'receive';
    const transferStartedAt = Date.now();
    const watch = createFileTransferWatchdog(Date.now, { totalBytes: file.size });
    const watchdog = setInterval(() => {
      if (signal?.aborted || !isCurrent()) return;
      const reason = watch(receiving.offset);
      if (reason) {
        const activePath = out.stream ? (streamPath(peer) ?? 'unknown') : (out.path ?? 'unknown');
        log.debug(`slow file fallback peer=${short(peer)} path=${activePath} reason=${reason} written=${receiving.offset}/${file.size}`);
        stopConnection(id, reason);
      }
    }, FILE_PEER_PROGRESS_SAMPLE_MS);
    watchdog.unref();
    const stopProgress = startMonitor(`receive:${sink}`, id, async () => {
      const stats = await probeStats(id);
      if (!stats) return sinks.has(sink);
      out.path = fileTransferPath(stats);
      log.debug(
        `receive progress peer=${short(peer)} conn=${short(id)} written=${sinks.get(sink)?.offset ?? '?'}/${file.size}B elapsedMs=${Date.now() - transferStartedAt} stats=${stats}`,
      );
      return sinks.has(sink);
    });
    try {
      if (resume?.range) {
        for (const block of resume.blocks) {
          if (signal?.aborted || !isCurrent()) throw new Error('FILE_PEER_CANCELLED');
          await writeSink(sink, receiving.offset, block);
        }
        if (receiving.offset !== resume.range.start) throw new Error('FILE_PEER_SIZE');
      }
      await command({
        action: 'receive',
        connection: id,
        ticket: file.ticket,
        size: transferSize,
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
    receiving.access?.deliver();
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
      ...(file.preview ? { preview: true } : {}),
      dispose: () => discard(ownedDirectory),
    };
  } catch (error) {
    if (staged && directory && step === 'receive' && isCurrent() && staged.sink.offset >= FILE_PEER_RANGE_BYTES) {
      const left = directory;
      directory = undefined;
      resume!.staged = { path: staged.path, received: staged.sink.offset, source: staged.file, dispose: () => discard(left) };
    }
    if (signal?.aborted || !isCurrent())
      throw new Error('FILE_PEER_CANCELLED');
    if (resume?.staged && (yielded || isInterruptedFileRead(error) || out.sessionClosed) && streamTransport(peer)) {
      log.debug(`download paused peer=${short(peer)} received=${resume.staged.received}/${resume.staged.source.size} yielded=${yielded}`);
      return null;
    }
    if (resume && resumeSource?.file.version && step === 'receive'
      && (isInterruptedFileRead(error) || (out.sessionClosed && error instanceof Error && error.message === 'FILE_PEER_CLOSED'))
      && streamTransport(peer) && isDataOwnerBroadcastScopeCurrent(owner)) {
      const { file, sink } = resumeSource;
      if (!sink.busy && sink.offset > 0 && sink.offset < file.size) {
        access?.write();
        resume.range = { start: sink.offset, end: file.size - 1, version: resumeSource.file.version };
        resume.mimeType = file.mimeType;
        return null;
      }
    }
    if (access) throw error;
    const delay = candidate || step === 'open' ? 0 : cooldown.fail(coolKey);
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
      if (remote && isDataOwnerBroadcastScopeCurrent(owner)) notifyOutgoingClose(out, invoke, peer, remote);
    }
    if (directory) await discard(directory);
  }
}

function tryPeerFileRange(peer: string, url: string, invoke: Invoke, range: FilePeerRange, signal?: AbortSignal,
  yieldsToReads = false) {
  const current = captureFilePeerScope(peer);
  const access = captureReceive(peer, signal);
  return queuePeerRead(peer, async () => {
    if (!current()) throw new Error('FILE_PEER_CANCELLED');
    return receivePeerFile(peer, url, invoke, signal, undefined, undefined, range, false, access);
  }, signal, yieldsToReads);
}

interface PeerAttachmentCaps {
  attachments?: boolean;
  pluginPackages?: boolean;
  taskCopy?: boolean;
  taskMaxBytes?: number;
  largeAttachments?: boolean;
}
async function peerAttachmentCaps(
  peer: string,
  invoke: Invoke,
  taskCopy = false,
): Promise<PeerAttachmentCaps | undefined> {
  const existing = outgoing.get(peer);
  if (existing?.remote) return existing;
  return requestPeerAttachmentCaps(peer, invoke, taskCopy);
}

async function requestPeerAttachmentCaps(
  peer: string,
  invoke: Invoke,
  taskCopy: boolean,
): Promise<PeerAttachmentCaps | undefined> {
  const caps = await invoke(peer, FILE_PEER_CHANNEL, [{ action: 'caps', ...(taskCopy ? { purpose: 'task-copy' } : {}) }]);
  const result = caps.ok
    ? (caps.result as { version?: unknown; attachments?: unknown; largeAttachments?: unknown; pluginPackages?: unknown;
        purpose?: unknown; taskAttachmentMaxBytes?: unknown })
    : undefined;
  if (result?.version !== 1) return undefined;
  const taskReply = taskCopy && result.purpose === 'task-copy';
  const taskMaxBytes = taskReply && Number.isSafeInteger(result.taskAttachmentMaxBytes)
    && (result.taskAttachmentMaxBytes as number) > 0 ? result.taskAttachmentMaxBytes as number : undefined;
  return {
    attachments: result.attachments === true,
    pluginPackages: !taskReply && result.pluginPackages === true,
    taskCopy: taskReply,
    ...(taskMaxBytes ? { taskMaxBytes } : {}),
    largeAttachments: result.largeAttachments === true,
  };
}

async function taskCopyPeerPartLimit(peer: string, invoke: Invoke, signal?: AbortSignal): Promise<number | null> {
  refreshCooldownOwner();
  if (cooldown.remaining(taskCopyCooldownKey(peer))) return null;
  const caps = await untilAborted(requestPeerAttachmentCaps(peer, invoke, true), signal).catch(() => undefined);
  return caps?.taskCopy && caps.taskMaxBytes ? caps.taskMaxBytes : null;
}

function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('FILE_PEER_CANCELLED'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function tryUploadPeerAttachment(
  peer: string,
  source: string | Buffer,
  mimeType: string | undefined,
  invoke: Invoke,
  onProgress?: (bytes: number) => void,
  signal?: AbortSignal,
  purpose?: 'plugin-package' | 'task-copy',
): Promise<string | null> {
  refreshCooldownOwner();
  const isCurrent = captureFilePeerScope(peer);
  const check = () => {
    if (!isCurrent()) throw new Error('FILE_PEER_CANCELLED');
  };
  const access = protect(ports.captureGuard?.(peer), signal);
  const checkActive = () => {
    access?.write();
    check();
    if (signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
  };
  const coolKey = purpose === 'task-copy' ? taskCopyCooldownKey(peer) : peer;
  const supports = (caps: PeerAttachmentCaps | undefined, size: number) =>
    (purpose === 'plugin-package' && caps?.pluginPackages)
    || ((!caps?.taskCopy || (purpose === 'task-copy' && (!caps.taskMaxBytes || size <= caps.taskMaxBytes)))
      && canSendPeerAttachment(caps, size));
  const upload = async () => {
    checkActive();
    if (cooldown.remaining(coolKey)) return null;
    let handle: FileHandle | undefined;
    let active: Outgoing | undefined;
    try {
      if (typeof source === 'string')
        handle = await fs.open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const size = handle
        ? (await withSourceFileHandleContext(source, () => handle!.stat())).size
        : (source as Buffer).length;
      if (!size) return null;
      const caps = await untilAborted(peerAttachmentCaps(peer, invoke, purpose === 'task-copy'), signal);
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
      const hash = createHash('sha256');
      for (let offset = 0; offset < size; offset += 1024 * 1024)
        hash.update(await read(offset, Math.min(1024 * 1024, size - offset)));
      const sha256 = hash.digest('hex');
      await untilAborted(receivePeerFile(peer, null, invoke, signal, undefined, undefined, undefined,
        purpose === 'task-copy' ? 'task-copy' : purpose === 'plugin-package'), signal);
      const out = outgoing.get(peer);
      if (out?.taskCopy || out?.pluginPackages) active = out;
      checkActive();
      if (!out?.remote || !supports(out, size)) return null;
      active = out;
      out.busy = true;
      const transferStartedAt = Date.now();
      const result = await uploadPeerAttachment(
        { size, sha256, mimeType },
        async (offset, length) => (await read(offset, length)).toString('base64'),
        async (request, timeoutMs, body) => {
          check();
          if (request.op === 'cancel') access?.cancel();
          else access?.write();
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
            }, r.op === 'cancel' ? access?.cancel : access?.write);
          const sent = send(request);
          if (request.op === 'begin')
            void sent
              .then((raw) => {
                const ticket = signal?.aborted ? JSON.parse(raw!)?.result?.ticket : undefined;
                if (typeof ticket === 'string') {
                  check();
                  access?.cancel();
                  return send({ op: 'cancel', ticket });
                }
              })
              .catch(() => {});
          const response = JSON.parse((await untilAborted(sent, signal))!);
          if (!access || request.op !== 'finish') check();
          if (!response.ok) throw new Error('FILE_PEER_UPLOAD');
          return response.result;
        },
        checkActive,
        onProgress,
        out.streamAttachments === true,
        access && (() => { check(); access.deliver(); }),
      );
      const ms = Date.now() - transferStartedAt;
      log.debug(
        `uploaded peer=${short(peer)} bytes=${size} transferMs=${ms} bytesPerSecond=${Math.round((size * 1000) / Math.max(1, ms))}`,
      );
      return result;
    } catch (error) {
      check();
      if (signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
      if (access) throw error;
      if (isSourceFileAccessError(error, source)) throw createSourceFileAccessError();
      cooldown.fail(coolKey);
      const failed = outgoing.get(peer);
      if (failed) stopConnection(failed.id, 'upload-failed');
      return null;
    } finally {
      if (active) {
        active.busy = false;
        if (active.pluginPackages) stopConnection(active.id, 'plugin-upload-finished');
        else if (active.taskCopy) stopConnection(active.id, 'task-copy-upload-finished');
      }
      await handle?.close();
    }
  };
  const result = await queuePeerRead(peer, upload, signal);
  if (access) { check(); access.deliver(); }
  return result;
}
async function releaseUploadedPeerAttachment(peer: string, ref: string): Promise<void> {
  const ticket = parsePeerAttachmentRef(ref)?.ticket;
  if (!ticket || !outgoing.get(peer)?.remote) return;
  const isCurrent = captureFilePeerScope(peer);
  try {
    const access = protect(ports.captureGuard?.(peer));
    await queuePeerRead(peer, async () => {
      const out = outgoing.get(peer);
      if (!isCurrent() || !out?.remote) return;
      await command({
        action: 'invoke',
        connection: out.id,
        payload: JSON.stringify({
          channel: FILE_PEER_CHANNEL,
          args: [{ action: 'attachment', connection: out.remote, request: { op: 'cancel', ticket } }],
        }),
      }, access?.cancel);
    });
  } catch (error) {
    log.debug(`release upload failed peer=${short(peer)} error=${errorText(error)}`);
  }
}
async function tryPeerInvoke(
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

const __filePeerTesting = {
  FILE_PEER_PREVIEW_MIN_SOURCE_BYTES,
  previewCache,
  openSourceCount: () => sources.size,
  setPreviewRenderer(renderer: ChatThumbnailRenderer<Buffer> | null): void {
    previewRenderer = renderer ?? renderChatThumbnailSharp;
  },
};

return {
  setFilePeerStreamTransport,
  stopFilePeers,
  stopFilePeerStreams,
  requestFilePeer,
  tryPeerFile,
  copyReceivedFile,
  tryPeerFileRange,
  tryUploadPeerAttachment,
  releaseUploadedPeerAttachment,
  taskCopyPeerPartLimit,
  tryPeerInvoke,
  __filePeerTesting,
  ipc: {
    serveRpc, stopConnection, readSource, writeSink, transcodeWebmViaFilePeerHost,
    reply: (id: unknown, ok: unknown, value: unknown) => settlePeerReply(replies, id, ok, value),
  },
};
}
