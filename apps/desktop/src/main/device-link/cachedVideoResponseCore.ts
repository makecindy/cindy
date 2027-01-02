import { FILE_PEER_RANGE_BYTES } from '@cindy/device-link';
import { parseRangeHeader } from '../httpRange';
import type { VideoRangeCache } from './remoteVideoCacheCore';

type OpenVideo = (range: string | null) => Promise<Response>;

export async function cachedVideoResponse(
  cache: VideoRangeCache, size: number, mimeType: string, header: string | null,
  signal: AbortSignal | undefined, open: OpenVideo,
): Promise<Response> {
  const range = parseRangeHeader(header, size);
  if (range?.kind === 'unsatisfiable' || (header && !range)) return open(header);
  let offset = range?.start ?? 0;
  const end = range?.end ?? size - 1;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let networkEnd = -1;
  let chunks: Uint8Array[] = [];
  let pending = 0;
  let cancelled = false;
  const check = () => {
    cache.check();
    signal?.throwIfAborted();
    if (cancelled) throw new Error('FILE_PEER_CANCELLED');
  };
  const begin = async (last: number, request: string | null) => {
    const response = await open(request);
    if (signal?.aborted || cancelled) {
      await response.body?.cancel().catch(() => {});
      check();
    }
    const valid = request === null
      ? response.status === 200 && Number(response.headers.get('content-length')) === size
      : response.status === 206 && response.headers.get('content-range') === 'bytes ' + offset + '-' + last + '/' + size;
    if (!valid || !response.body) return response;
    reader = response.body.getReader();
    networkEnd = last;
  };
  const first = await cache.next(offset, end);
  check();
  if (!first.bytes && first.end === end) {
    const original = await begin(end, header);
    if (original) return original;
  }
  let local = first.bytes;
  const headers = new Headers({ 'Content-Type': mimeType, 'Accept-Ranges': 'bytes',
    'Content-Length': String(end - offset + 1), 'Cache-Control': 'no-store' });
  if (range) headers.set('Content-Range', 'bytes ' + offset + '-' + end + '/' + size);
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        check();
        if (!reader && !local) {
          const hit = await cache.next(offset, end);
          check();
          local = hit.bytes;
          if (!local) {
            const failed = await begin(hit.end, 'bytes=' + offset + '-' + hit.end);
            if (failed) {
              await failed.body?.cancel().catch(() => {});
              throw new Error('VIDEO_RANGE_MISMATCH');
            }
          }
        }
        if (local) {
          offset += local.byteLength;
          controller.enqueue(local);
          local = undefined;
        } else if (reader) {
          const { done, value } = await reader.read();
          check();
          if (done || value.byteLength > networkEnd - offset + 1) throw new Error('VIDEO_RANGE_MISMATCH');
          for (let pos = 0; pos < value.byteLength;) {
            const length = Math.min(FILE_PEER_RANGE_BYTES - pending, value.byteLength - pos);
            chunks.push(value.slice(pos, pos + length));
            pending += length;
            offset += length;
            pos += length;
            if (pending === FILE_PEER_RANGE_BYTES || offset > networkEnd) {
              await cache.store(offset - pending, Buffer.concat(chunks, pending));
              check();
              chunks = [];
              pending = 0;
            }
          }
          controller.enqueue(value);
          if (offset > networkEnd) {
            await reader.cancel().catch(() => {});
            reader = undefined;
          }
        }
        if (offset > end) controller.close();
      } catch (err) {
        await reader?.cancel(err).catch(() => {});
        controller.error(err);
      }
    },
    async cancel(reason) {
      cancelled = true;
      await reader?.cancel(reason).catch(() => {});
    },
  }, { highWaterMark: 0 });
  return new Response(body, { status: range ? 206 : 200, headers });
}
