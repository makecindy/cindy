import { promises as fs } from 'node:fs';
import {
  FILE_PEER_MAX_BYTES,
  FILE_PEER_RANGE_BYTES,
  FILE_PEER_WRITE_BATCH_BYTES,
  validFileVersion,
  type DeviceFileResult,
} from '@cindy/device-link';
import { parseRangeHeader } from '../httpRange';
import type { VideoRangeCache } from './remoteVideoCacheCore';
import { tryPeerFileRange } from './filePeer';

export const PEER_STREAM_INITIAL_PROBE_BYTES = FILE_PEER_WRITE_BATCH_BYTES;

export type PeerStreamFallback = (
  rangeHeader: string,
  signal: AbortSignal,
  metadata: DeviceFileResult,
) => Promise<ReadableStream<Uint8Array> | null>;

export interface PeerStreamFileResult extends DeviceFileResult {
  kind: 'peer-stream';
  isAvailable(): boolean;
  serve(range: string | null, signal?: AbortSignal): Promise<Response>;
}
export async function openRemotePeerMediaStream(device: string, url: string,
  invoke: Parameters<typeof tryPeerFileRange>[2], metadata: DeviceFileResult,
  current: () => boolean, signal?: AbortSignal,
  fallbackStream?: PeerStreamFallback, cache?: VideoRangeCache, yieldsToReads = false): Promise<PeerStreamFileResult | null> {
  if (!validFileVersion(metadata.version) || !Number.isSafeInteger(metadata.size) ||
    metadata.size <= 0 || metadata.size > FILE_PEER_MAX_BYTES) return null;
  const fetch = async (start: number, end: number, readSignal?: AbortSignal) => {
    if (!current() || readSignal?.aborted) throw new Error('FILE_PEER_CANCELLED');
    const range = { start, end, version: metadata.version! };
    const file = await (yieldsToReads
      ? tryPeerFileRange(device, url, invoke, range, readSignal, true)
      : tryPeerFileRange(device, url, invoke, range, readSignal));
    if (!file) return null;
    try {
      if (!current() || readSignal?.aborted) throw new Error('FILE_PEER_CANCELLED');
      const bytes = await fs.readFile(file.path);
      if (!current() || readSignal?.aborted) throw new Error('FILE_PEER_CANCELLED');
      if (bytes.length !== end - start + 1) throw new Error('FILE_PEER_SIZE');
      return bytes;
    } finally { await file.dispose(); }
  };
  const read = async (start: number, end: number, readSignal?: AbortSignal) => {
    if (!current() || readSignal?.aborted) throw new Error('FILE_PEER_CANCELLED');
    if (!cache) return fetch(start, end, readSignal);
    const bytes = await cache.read(start, end, (from, to) => fetch(from, to, readSignal));
    if (!current() || readSignal?.aborted) throw new Error('FILE_PEER_CANCELLED');
    return bytes;
  };
  let first = await read(0, Math.min(metadata.size, PEER_STREAM_INITIAL_PROBE_BYTES) - 1, signal);
  if (!first) return null;
  let available = true;
  return { ...metadata, kind: 'peer-stream', ossKey: '',
    isAvailable: () => available && current() && !signal?.aborted,
    async serve(header, serveSignal) {
      if (!current() || serveSignal?.aborted) throw new Error('FILE_PEER_CANCELLED');
      if (!available) throw new Error('FILE_PEER_UNAVAILABLE');
      const range = parseRangeHeader(header, metadata.size);
      const headers = { 'Content-Type': metadata.mimeType, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
      if (range?.kind === 'unsatisfiable') return new Response(null, { status: 416,
        headers: { ...headers, 'Content-Range': `bytes */${metadata.size}` } });
      let offset = range?.kind === 'range' ? range.start : 0;
      const end = range?.kind === 'range' ? range.end : metadata.size - 1;
      let remaining = end - offset + 1;
      const abort = new AbortController();
      const combined = serveSignal ? AbortSignal.any([serveSignal, abort.signal]) : abort.signal;
      let fallbackReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      let prefetched: {
        start: number;
        end: number;
        result: Promise<{ ok: true; bytes: Buffer | null } | { ok: false; error: unknown }>;
      } | null = null;
      const closeFallbackReader = (reason?: unknown): Promise<void> => {
        if (!fallbackReader) return Promise.resolve();
        const reader = fallbackReader;
        fallbackReader = null;
        return reader.cancel(reason).catch(() => undefined);
      };
      const pullFromFallback = async (
        controller: ReadableStreamDefaultController<Uint8Array>,
      ): Promise<void> => {
        while (fallbackReader) {
          const { done, value } = await fallbackReader.read();
          if (combined.aborted || !current()) throw new Error('FILE_PEER_CANCELLED');
          if (done) {
            fallbackReader = null;
            if (remaining !== 0) throw new Error('FILE_PEER_SIZE');
            controller.close();
            return;
          }
          if (!value || value.byteLength === 0) continue;
          if (value.byteLength > remaining) throw new Error('FILE_PEER_SIZE');
          remaining -= value.byteLength;
          offset += value.byteLength;
          controller.enqueue(value);
          if (remaining === 0) {
            await closeFallbackReader();
            controller.close();
          }
          return;
        }
      };
      const startPrefetch = (nextStart: number) => {
        if (nextStart > end || combined.aborted || !current() || !available) return;
        const nextEnd = Math.min(end, nextStart + FILE_PEER_RANGE_BYTES - 1);
        const result = read(nextStart, nextEnd, combined).then(
          (bytes) => ({ ok: true as const, bytes }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        prefetched = { start: nextStart, end: nextEnd, result };
      };
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            if (combined.aborted || !current()) throw new Error('FILE_PEER_CANCELLED');
            if (fallbackReader) {
              await pullFromFallback(controller);
              return;
            }
            if (!available) {
              if (fallbackStream) {
                const stream = await fallbackStream(`bytes=${offset}-${end}`, combined, metadata);
                if (combined.aborted || !current()) {
                  void stream?.cancel().catch(() => undefined);
                  throw new Error('FILE_PEER_CANCELLED');
                }
                if (stream) {
                  fallbackReader = stream.getReader();
                  await pullFromFallback(controller);
                  return;
                }
              }
              throw new Error('FILE_PEER_UNAVAILABLE');
            }
            if (first && offset < first.length) {
              const sliceEnd = Math.min(end, first.length - 1);
              const slice = first.subarray(offset, sliceEnd + 1);
              remaining -= slice.byteLength;
              controller.enqueue(slice);
              offset = sliceEnd + 1;
              if (offset > end) controller.close();
              return;
            }
            const to = Math.min(end, offset + FILE_PEER_RANGE_BYTES - 1);
            let bytes: Buffer | null;
            if (prefetched && prefetched.start === offset && prefetched.end === to) {
              const pending = prefetched;
              prefetched = null;
              const settled = await pending.result;
              if (!settled.ok) throw settled.error;
              bytes = settled.bytes;
            } else {
              prefetched = null;
              bytes = await read(offset, to, combined);
            }
            if (!bytes) {
              if (!combined.aborted && current()) { available = false; first = null; }
              if (fallbackStream && !combined.aborted && current()) {
                const stream = await fallbackStream(`bytes=${offset}-${end}`, combined, metadata);
                if (combined.aborted || !current()) {
                  void stream?.cancel().catch(() => undefined);
                  throw new Error('FILE_PEER_CANCELLED');
                }
                if (stream) {
                  fallbackReader = stream.getReader();
                  await pullFromFallback(controller);
                  return;
                }
              }
              throw new Error('FILE_PEER_UNAVAILABLE');
            }
            if (combined.aborted || !current()) throw new Error('FILE_PEER_CANCELLED');
            remaining -= bytes.byteLength;
            controller.enqueue(bytes);
            offset = to + 1;
            if (offset > end) controller.close();
            else startPrefetch(offset);
          } catch (error) {
            prefetched = null;
            await closeFallbackReader(error);
            if (!combined.aborted && current()) { available = false; first = null; }
            controller.error(error);
          }
        },
        cancel(reason) {
          prefetched = null;
          abort.abort();
          return closeFallbackReader(reason);
        },
      }, { highWaterMark: 0 });
      return new Response(body, { status: range ? 206 : 200, headers: { ...headers,
        'Content-Length': String(end - offset + 1),
        ...(range ? { 'Content-Range': `bytes ${offset}-${end}/${metadata.size}` } : {}) } });
    },
  };
}
