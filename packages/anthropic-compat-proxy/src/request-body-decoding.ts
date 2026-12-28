import { isUtf8 } from 'node:buffer';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';

export const REPLAY_SOURCE_SPOOL_THRESHOLD_BYTES = 8 * 1024 * 1024;
const MAX_ENCODED_REQUEST_BYTES = 128 * 1024 * 1024;
const MAX_WINDOW_LOG = 23;
const BODY_BOUND_HEADERS = ['content-digest', 'content-md5', 'digest', 'signature', 'signature-input', 'x-amz-content-sha256'];

export type ZstdRequestSkipReason = 'encoded-unsupported' | 'encoded-too-large' | 'encoded-invalid';

let decodingSlotTaken = false;

export function tryAcquireDecodingSlot(): (() => void) | null {
  if (decodingSlotTaken) return null;
  decodingSlotTaken = true;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    decodingSlotTaken = false;
  };
}

export function isZstdEncoded(headers: Record<string, string>): boolean {
  return headers['content-encoding']?.trim().toLowerCase() === 'zstd';
}

export function isZstdFrame(body: Buffer): boolean {
  if (body.length < 4) return false;
  const magic = body.readUInt32LE(0);
  return magic === 0xFD2FB528 || (magic & 0xFFFFFFF0) === 0x184D2A50;
}

export function encodedRequestLimit(maxBodyBytes: number): number {
  return Math.min(MAX_ENCODED_REQUEST_BYTES, maxBodyBytes * 4);
}

interface DecodeZstdJsonOptions {
  headers: Record<string, string>;
  bytes: number;
  maxBodyBytes: number;
  onInvalidJson?: (body: Buffer, parseable: boolean) => Promise<void>;
  signal: AbortSignal;
}

function zstdJsonLimit(options: DecodeZstdJsonOptions): number | ZstdRequestSkipReason {
  const { headers, bytes } = options;
  if (typeof zlib.createZstdDecompress !== 'function'
    || headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json'
    || BODY_BOUND_HEADERS.some(name => headers[name] !== undefined)
    || headers.authorization?.startsWith('AWS4-')) return 'encoded-unsupported';
  const limit = encodedRequestLimit(options.maxBodyBytes);
  if (bytes > limit) return 'encoded-too-large';
  return limit;
}

async function decodeZstdJsonStream(
  input: Readable,
  options: DecodeZstdJsonOptions,
  limit: number,
): Promise<{ body: Buffer; parsed: Record<string, unknown> } | ZstdRequestSkipReason> {
  const { signal } = options;
  const decoder = zlib.createZstdDecompress({
    params: { [zlib.constants.ZSTD_d_windowLogMax]: MAX_WINDOW_LOG },
  });
  let storage: Buffer | undefined;
  let length = 0;
  let exceeded = false;
  try {
    await pipeline(input, decoder, async output => {
      for await (const chunk of output as AsyncIterable<Buffer>) {
        length += chunk.length;
        if (length > limit) {
          exceeded = true;
          throw new RangeError('encoded request exceeds the decoding limit');
        }
        storage ??= Buffer.alloc(limit);
        chunk.copy(storage, length - chunk.length);
      }
    }, { signal });
  } catch {
    signal.throwIfAborted();
    return exceeded ? 'encoded-too-large' : 'encoded-invalid';
  }
  if (!storage || decoder.bytesWritten !== options.bytes) return 'encoded-invalid';
  const body = storage.subarray(0, length);
  if (!isUtf8(body)) return 'encoded-invalid';
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString('utf8')); }
  catch {
    await options.onInvalidJson?.(body, false);
    return 'encoded-invalid';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    await options.onInvalidJson?.(body, true);
    return 'encoded-invalid';
  }
  return { body: length <= REPLAY_SOURCE_SPOOL_THRESHOLD_BYTES ? Buffer.from(body) : body, parsed: parsed as Record<string, unknown> };
}

export async function decodeZstdJsonRequest(options: DecodeZstdJsonOptions & { filePath: string }) {
  const limit = zstdJsonLimit(options);
  if (typeof limit === 'string') return limit;
  return decodeZstdJsonStream(createReadStream(options.filePath), options, limit);
}

export async function decodeZstdJsonBuffer(options: {
  headers: Record<string, string>;
  body: Buffer;
  maxBodyBytes: number;
  signal: AbortSignal;
}) {
  const decodeOptions: DecodeZstdJsonOptions = {
    headers: options.headers, bytes: options.body.length, maxBodyBytes: options.maxBodyBytes, signal: options.signal,
  };
  const limit = zstdJsonLimit(decodeOptions);
  if (typeof limit === 'string') return limit;
  return decodeZstdJsonStream(Readable.from([options.body]), decodeOptions, limit);
}
