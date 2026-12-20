import {
  assertFileReadActive, FILE_PEER_RANGE_BYTES, FILE_PEER_START_BYTES,
  FILE_PEER_STREAM_READS_DIRECT,
  FILE_PEER_WRITE_BATCH_BYTES as BLOCK, validFileVersion,
  type DeviceFileResult, type FilePeerRange,
} from '@cindy/device-link';
import type { VideoRangeCache } from './videoRangeCache';
import { decodePeerAttachmentChunkBase64 } from './peerFileBase64';
import { playbackRateSampler } from './peerVideoQuality';
import { createMediaReadWindow } from './peerReadWindow';
import { peerStreamPath } from './peerFileRegistry';
import { mobileDebugLog } from '@/debug/mobileDebugLog';

export interface FastMediaRead {
  (start: number, end: number, signal?: AbortSignal, progress?: (loaded: number) => void, background?: boolean): Promise<Uint8Array | null>;
  close(): void;
}

function decodeBlock(result: DeviceFileResult, offset: number, length: number) {
  const data = result.playbackBase64;
  if (result.playbackOffset !== offset || typeof data !== 'string' || data.length !== Math.ceil(length / 3) * 4)
    throw new Error('FILE_PEER_BLOCK');
  const bytes = decodePeerAttachmentChunkBase64(data);
  if (bytes?.length !== length) throw new Error('FILE_PEER_BLOCK');
  return bytes;
}

type Block = { demand(): void; controller: AbortController; bytes: Promise<Uint8Array | null>; readers: number };

export function createPlaybackReader(
  device: string, prepared: DeviceFileResult, trace: number,
  current: () => boolean, fetch: (range: FilePeerRange, signal: AbortSignal, background?: boolean, dispatched?: () => void, demand?: () => boolean) => Promise<DeviceFileResult>,
  cache?: VideoRangeCache, cachedPrefix?: Uint8Array,
): FastMediaRead | undefined {
  const { version, size } = prepared;
  if (!validFileVersion(version)) return;
  const length = Math.min(size, FILE_PEER_START_BYTES);
  const prefix = prepared.playbackBase64 !== undefined ? decodeBlock(prepared, 0, length) : cachedPrefix;
  if (!prefix || prefix.length !== length) return;
  cache?.write(0, prefix);
  const blocks = new Map<number, Block>();
  const probes = new Set<number>();
  const replay = new Map<number, Uint8Array>();
  const initialPath = peerStreamPath(device);
  let window = createMediaReadWindow(initialPath);
  let measure = playbackRateSampler(device, initialPath);
  let closed = false, legacy = false;
  const check = (signal?: AbortSignal) => {
    assertFileReadActive(signal);
    if (closed || !current()) throw new Error('FILE_PEER_CANCELLED');
  };
  const load = (start: number, purpose: 'play' | 'ahead' | 'download', probe = false) => {
    const existing = blocks.get(start);
    if (existing) {
      if (purpose === 'play') existing.demand();
      return existing;
    }
    let demanded = purpose === 'play';
    const controller = new AbortController();
    const end = Math.min(start + BLOCK, size) - 1;
    const sample = window;
    const { path, limit } = sample;
    const background = path === 'relay' ? purpose !== 'play' : undefined;
    const hit = replay.get(start);
    if (hit) { replay.delete(start); replay.set(start, hit); }
    const dispatched = probe && path === 'relay' ? () => {
      if (probes.size < 2 && !controller.signal.aborted) probes.add(start);
    } : undefined;
    const request = () => {
      check(controller.signal);
      const started = Date.now();
      return fetch({ start, end, version }, controller.signal, background, dispatched,
        background ? () => demanded : undefined).then(result => {
        check(controller.signal);
        if (result.size !== size || result.version !== version || result.playbackPreview !== prepared.playbackPreview) throw new Error('FILE_PEER_CHANGED');
        if (result.playbackBase64 === undefined && result.playbackOffset === undefined && result.transferRequired === true) {
          legacy = true;
          return null;
        }
        const data = decodeBlock(result, start, end - start + 1);
        const ms = Date.now() - started;
        if (purpose !== 'download' && sample === window && data.length === BLOCK && peerStreamPath(device) === path) {
          sample.observe(ms, background);
          if (path) measure(data.length, started, started + ms);
        }
        if (purpose !== 'download' && replay.size >= 12) {
          for (const offset of replay.keys()) {
            if (offset < prefix.length + 2 * BLOCK || offset + BLOCK >= size) continue;
            replay.delete(offset);
            break;
          }
        }
        if (purpose !== 'download') replay.set(start, data);
        cache?.write(start, data);
        mobileDebugLog('debug', 'files', 'playback block', {
          trace, path, size: data.length, offset: start, ms, limit, quality: prepared.playbackPreview ?? 'original',
        });
        return data;
      }).finally(() => { if (dispatched) probes.delete(start); });
    };
    const local = hit ? Promise.resolve(hit) : cache?.read(start, end);
    const bytes = local ? local.catch(request) : request();
    const entry = { bytes, controller, readers: 0, demand: () => { demanded = true; } };
    blocks.set(start, entry);
    void bytes.catch(() => {
      if (blocks.get(start) !== entry) return;
      blocks.delete(start);
      if (sample === window) window = createMediaReadWindow(path);
    });
    return entry;
  };
  const trim = (start: number) => {
    for (const [offset, block] of blocks) {
      if (block.readers || probes.has(offset) || (offset >= start && offset < start + FILE_PEER_STREAM_READS_DIRECT * BLOCK)) continue;
      blocks.delete(offset);
      block.controller.abort();
    }
  };
  const read: FastMediaRead = async (start, end, signal, progress, background) => {
    check(signal);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start ||
        end >= size || end - start >= FILE_PEER_RANGE_BYTES) throw new Error('FILE_PEER_RANGE');
    if (end < prefix.length) return prefix.subarray(start, end + 1);
    if (legacy) return null;
    const result = new Uint8Array(end - start + 1);
    if (start < prefix.length) result.set(prefix.subarray(start));
    let cursor = Math.max(start, prefix.length);
    while (cursor <= end) {
      check(signal);
      const offset = cursor - (cursor - prefix.length) % BLOCK;
      const path = peerStreamPath(device);
      if (path !== window.path) { window = createMediaReadWindow(path); measure = playbackRateSampler(device, path); }
      const { limit } = window;
      if (!background) trim(offset);
      const entry = load(offset, background ? 'download' : 'play', !background && end - cursor < 32 * 1024);
      entry.readers++;
      const cancel = () => {
        if (entry.readers === 1 && !probes.has(offset) && blocks.get(offset) === entry) {
          blocks.delete(offset);
          entry.controller.abort();
        }
      };
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        if (!background && cursor === offset && end - cursor + 1 >= BLOCK) {
          for (let i = 1; i < limit && offset + i * BLOCK < size && blocks.size < limit; i++) load(offset + i * BLOCK, 'ahead');
        }
        const block = await entry.bytes;
        check(signal);
        if (!block) return null;
        const chunk = block.subarray(cursor - offset, end - offset + 1);
        result.set(chunk, cursor - start);
        cursor += chunk.length;
        progress?.(cursor - start);
      } finally {
        signal?.removeEventListener('abort', cancel);
        entry.readers--;
        if (background && !entry.readers && blocks.get(offset) === entry) blocks.delete(offset);
      }
    }
    return result;
  };
  read.close = () => {
    closed = true;
    for (const block of blocks.values()) block.controller.abort();
    blocks.clear();
    replay.clear();
    probes.clear();
  };
  return read;
}
