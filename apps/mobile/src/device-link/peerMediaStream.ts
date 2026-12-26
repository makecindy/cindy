import { File } from 'expo-file-system';
import { getRandomBytesAsync, randomUUID } from 'expo-crypto';
import { openNativeByteStream, toBase64Url, type NativeMediaStream } from '@cindy/agent-net/portable';
import { FILE_PEER_MAX_BYTES, FILE_PEER_START_BYTES, FILE_PEER_RANGE_BYTES, FILE_PEER_WRITE_BATCH_BYTES, validFileVersion, type DeviceFileResult, type FilePeerVideoCompat } from '@cindy/device-link';
import { registerPeerVideoDownload } from './peerVideoDownload';
import { markPeerPlaybackReporting, reportPeerPlaybackRange } from './peerPlaybackStart';
import type { VideoRangeCache } from './videoRangeCache';
import type { FastMediaRead } from './peerMediaRead';
import { MobileAgentNetEngine } from './agentNetNative';
import { tryMobilePeerFileRange, peerMediaUri, releasePeerMedia, recordPeerMediaPlayback } from './peerFileRegistry';

interface ReadActivity { background?: boolean; (state: 'queued' | 'active', loaded?: number): void; signal?: AbortSignal; }
const streams = new Set<NativeMediaStream>();
let opening = 0;

export async function openPeerMediaStream(device: string, url: string, metadata: DeviceFileResult,
  current: () => boolean, signal?: AbortSignal, videoCompat?: FilePeerVideoCompat, fastRead?: FastMediaRead, cache?: VideoRangeCache): Promise<DeviceFileResult | null> {
  if (!MobileAgentNetEngine.available() || !validFileVersion(metadata.version) ||
    !Number.isSafeInteger(metadata.size) || metadata.size <= 0 || metadata.size > FILE_PEER_MAX_BYTES ||
    !/^(video|audio)\//.test(metadata.mimeType)) return null;
  for (const stream of streams) if (!stream.isOpen()) streams.delete(stream);
  if (streams.size + opening >= 4) return null;
  opening++;
  try { return await open(device, url, metadata, current, signal, videoCompat, fastRead, cache); }
  finally { opening--; }
}

async function open(device: string, url: string, metadata: DeviceFileResult,
  current: () => boolean, signal?: AbortSignal, videoCompat?: FilePeerVideoCompat, fastRead?: FastMediaRead, cache?: VideoRangeCache): Promise<DeviceFileResult | null> {
  const guard = () => { if (!current() || signal?.aborted) throw new Error('FILE_PEER_CANCELLED'); };
  const fetchRange = async (start: number, end: number, readSignal?: AbortSignal, activity?: ReadActivity, background = false) => {
    guard();
    if (fastRead) {
      activity?.('active');
      const report = (loaded: number) => activity?.('active', loaded);
      const bytes = background ? await fastRead(start, end, readSignal, report, true) : await fastRead(start, end, readSignal, report);
      guard();
      if (readSignal?.aborted) throw new Error('FILE_PEER_CANCELLED');
      if (bytes) {
        if (bytes.length !== end - start + 1) throw new Error('FILE_PEER_SIZE');
        return bytes;
      }
    }
    const local = cache?.read(start, end);
    if (local) {
      const hit = await local.catch(() => null);
      guard();
      if (readSignal?.aborted) throw new Error('FILE_PEER_CANCELLED');
      if (hit) return hit;
    }
    const value = await tryMobilePeerFileRange(device, url, { start, end, version: metadata.version! }, readSignal,
      loaded => activity?.('active', loaded), () => activity?.('active'), videoCompat);
    if (!value) { guard(); return null; }
    const uri = peerMediaUri(value);
    try {
      guard();
      if (!uri || value.size !== end - start + 1 || value.version !== metadata.version) throw new Error('FILE_PEER_CHANGED');
      const bytes = await new File(uri).bytes(); guard();
      if (bytes.length !== value.size) throw new Error('FILE_PEER_SIZE');
      cache?.write(start, bytes);
      return bytes;
    } finally { if (uri) releasePeerMedia(uri); }
  };
  let cached: { start: number; end: number; bytes: Promise<Uint8Array | null>;
    state: 'queued' | 'active'; loaded: number; listeners: Set<ReadActivity>; controller: AbortController } | undefined;
  const read = async (start: number, end: number, readSignal?: AbortSignal, activity?: ReadActivity) => {
    guard();
    if (!cached || cached.start !== start || cached.end !== end) {
      const entry = { start, end, bytes: Promise.resolve<Uint8Array | null>(null),
        state: 'queued' as 'queued' | 'active', loaded: 0, listeners: new Set<ReadActivity>(), controller: new AbortController() };
      cached = entry;
      if (readSignal?.aborted) entry.controller.abort();
      const abort = () => entry.controller.abort();
      readSignal?.addEventListener('abort', abort, { once: true });
      entry.bytes = fetchRange(start, end, entry.controller.signal, (state, loaded = entry.loaded) => {
        entry.state = state; entry.loaded = Math.max(loaded, entry.loaded);
        for (const listener of entry.listeners) if (!listener.signal?.aborted) listener(state, entry.loaded);
      }, activity?.background).then(
        value => {
          if (!value && cached === entry) cached = undefined;
          return value;
        },
        error => {
          if (cached === entry) cached = undefined;
          throw error;
        },
      ).finally(() => readSignal?.removeEventListener('abort', abort));
    }
    const entry = cached;
    let abort: (() => void) | undefined;
    try {
      if (activity) { entry.listeners.add(activity); activity(entry.state, entry.loaded); }
      const bytes = await (activity?.signal ? Promise.race([entry.bytes, new Promise<never>((_, reject) => {
        abort = () => reject(new Error('FILE_PEER_CANCELLED'));
        if (activity.signal!.aborted) abort(); else activity.signal!.addEventListener('abort', abort, { once: true });
      })]) : entry.bytes);
      guard(); return bytes;
    } finally {
      if (abort) activity?.signal?.removeEventListener('abort', abort);
      if (activity) {
        entry.listeners.delete(activity);
        if (activity.signal?.aborted && !entry.listeners.size) {
          entry.controller.abort(); if (cached === entry) cached = undefined;
        }
      }
    }
  };
  const prefixBytes = Math.min(metadata.size, fastRead ? FILE_PEER_START_BYTES : FILE_PEER_RANGE_BYTES);
  let first = await read(0, prefixBytes - 1, signal);
  if (!first) return null;
  const engine = await MobileAgentNetEngine.create({ seed: toBase64Url(await getRandomBytesAsync(32)),
    context: 'cindy-file-player', deviceId: randomUUID(), udp: false }, guard);
  let stream: NativeMediaStream;
  const playback = new Set<Promise<unknown>>();
  let unregister: (() => void) | undefined;
  let unmarkReporting: (() => void) | undefined;
  try {
    stream = await openNativeByteStream(engine, metadata.mimeType, async options => ({
      size: metadata.size,
      ...(fastRead ? {
        prefixBytes, blockBytes: FILE_PEER_WRITE_BATCH_BYTES,
        served: (start: number, end: number) => reportPeerPlaybackRange(stream.url, start, end, metadata.size, prefixBytes),
      } : {}),
      async read(start, end, write, activity) {
        guard();
        const prefix = first?.subarray(start, end + 1);
        const offset = prefix?.length ?? 0;
        const needsRange = start + offset <= end;
        const pending = needsRange ? read(start + offset, end, options.signal, activity) : null;
        if (pending) playback.add(pending);
        let bytes;
        try { bytes = await pending; }
        finally { if (pending) playback.delete(pending); }
        guard();
        if (activity?.signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
        if (!bytes && needsRange) throw new Error('FILE_PEER_UNAVAILABLE');
        if (prefix?.length) await write(prefix, 0);
        if (bytes) await write(bytes, offset);
      },
      async close() { unregister?.(); unmarkReporting?.(); first = null; cached?.controller.abort(); cached = undefined; fastRead?.close(); cache?.close(); },
    }), { assertCurrent: guard, signal });
  } catch (error) { await engine.destroy(); throw error; }
  streams.add(stream);
  if (fastRead) unmarkReporting = markPeerPlaybackReporting(stream.url);
  if (cache && stream.isOpen()) {
    unregister = registerPeerVideoDownload(stream, cache, guard, playback, (start, end, cancel) =>
      read(start, end, signal, Object.assign(() => {}, { signal: cancel, background: true })));
  }
  const result = { ...metadata, ossKey: '' };
  recordPeerMediaPlayback(result, stream);
  return result;
}
