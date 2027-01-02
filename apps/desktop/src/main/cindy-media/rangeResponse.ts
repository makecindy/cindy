import { parseRangeHeader } from '../httpRange.js';
import type { FileHandle } from 'node:fs/promises';
import { addAbortSignal, Readable } from 'node:stream';

export function mediaResponseBody(bytes: Buffer): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
}

export function buildRangedMediaResponse(params: {
  buffer: Buffer;
  mimeType: string;
  rangeHeader: string | null;
  cacheControl: string;
}): Response {
  const { buffer, mimeType, rangeHeader, cacheControl } = params;
  const totalSize = buffer.byteLength;
  const range = parseRangeHeader(rangeHeader, totalSize);

  if (range && range.kind === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: {
        'Content-Type': mimeType,
        'Content-Range': `bytes */${totalSize}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': cacheControl,
      },
    });
  }

  if (range && range.kind === 'range') {
    const slice = buffer.subarray(range.start, range.end + 1);
    return new Response(mediaResponseBody(slice), {
      status: 206,
      headers: {
        'Content-Type': mimeType,
        'Content-Length': String(slice.byteLength),
        'Content-Range': `bytes ${range.start}-${range.end}/${totalSize}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': cacheControl,
      },
    });
  }

  return new Response(mediaResponseBody(buffer), {
    status: 200,
    headers: {
      'Content-Type': mimeType,
      'Content-Length': String(totalSize),
      'Accept-Ranges': 'bytes',
      'Cache-Control': cacheControl,
    },
  });
}

export async function buildRangedFileResponse(params: {
  file: FileHandle;
  totalSize: number;
  mimeType: string;
  rangeHeader: string | null;
  cacheControl: string;
  signal: AbortSignal;
  headOnly?: boolean;
  etag?: string;
}): Promise<Response> {
  const { file, totalSize, mimeType, rangeHeader, cacheControl, signal, headOnly, etag } = params;
  try {
    const range = headOnly ? null : parseRangeHeader(rangeHeader, totalSize);
    const headers: Record<string, string> = {
      'Content-Type': mimeType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': cacheControl,
      ...(etag ? { ETag: etag } : {}),
    };
    if (range?.kind === 'unsatisfiable') {
      await file.close();
      return new Response(null, {
        status: 416,
        headers: { ...headers, 'Content-Range': `bytes */${totalSize}` },
      });
    }
    const start = range?.kind === 'range' ? range.start : 0;
    const end = range?.kind === 'range' ? range.end : totalSize - 1;
    headers['Content-Length'] = String(end - start + 1);
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${totalSize}`;
    if (headOnly || totalSize === 0) {
      await file.close();
      return new Response(null, { status: 200, headers });
    }
    const stream = file.createReadStream({ start, end, highWaterMark: 64 * 1024 });
    const body = Readable.toWeb(stream, {
      strategy: { highWaterMark: 64 * 1024, size: (chunk: Uint8Array) => chunk.byteLength },
    });
    addAbortSignal(signal, stream);
    return new Response(body as ReadableStream<Uint8Array>, {
      status: range ? 206 : 200,
      headers,
    });
  } catch (error) {
    await file.close();
    throw error;
  }
}
