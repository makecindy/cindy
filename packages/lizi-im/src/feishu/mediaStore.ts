import { finished } from 'node:stream';

export class AttachmentOversizeError extends Error {
  constructor(
    readonly maxBytes: number,
    readonly actualBytes: number,
    readonly exact: boolean,
  ) {
    super(`attachment exceeds ${maxBytes} bytes`);
    this.name = 'AttachmentOversizeError';
  }
}

export class AttachmentTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`attachment download timed out after ${timeoutMs}ms`);
    this.name = 'AttachmentTimeoutError';
  }
}

export interface StreamToBufferOptions {
  maxBytes?: number;
  timeoutMs?: number;
}

const noop = () => {};

function attachNoopErrorListener(stream: NodeJS.ReadableStream): void {
  if (typeof stream.on === 'function') {
    stream.on('error', noop);
  }
}

export function isReadableStream(value: unknown): value is NodeJS.ReadableStream {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.pipe === 'function' &&
    typeof candidate.on === 'function'
  );
}

export function destroyStreamSafely(
  stream: NodeJS.ReadableStream | null | undefined,
): void {
  if (!stream) return;
  attachNoopErrorListener(stream);
  if (typeof stream.pause === 'function') {
    stream.pause();
  }
  const destroyable = stream as NodeJS.ReadableStream & { destroy?: () => void };
  if (typeof destroyable.destroy === 'function') {
    destroyable.destroy();
  }
}

export function contentLengthFromHeaders(
  headers: Record<string, unknown> | undefined,
): number | undefined {
  if (!headers) return undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== 'content-length') continue;
    const first = Array.isArray(v) ? v[0] : v;
    if (typeof first === 'number') {
      return Number.isSafeInteger(first) && first >= 0 ? first : undefined;
    }
    if (typeof first === 'string') {
      const trimmed = first.trim();
      if (!/^\d+$/.test(trimmed)) return undefined;
      const parsed = Number(trimmed);
      return Number.isSafeInteger(parsed) ? parsed : undefined;
    }
    return undefined;
  }
  return undefined;
}

export async function streamToBuffer(
  stream: NodeJS.ReadableStream,
  options: StreamToBufferOptions = {},
): Promise<Buffer> {
  const { maxBytes, timeoutMs } = options;
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    destroyStreamSafely(stream);
    throw new AttachmentTimeoutError(timeoutMs);
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unwatchFinished: (() => void) | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      attachNoopErrorListener(stream);
      stream.removeListener('data', onData);
      unwatchFinished?.();
      unwatchFinished = undefined;
    };

    const fail = (err: unknown, shouldDestroy: boolean) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      if (shouldDestroy) {
        destroyStreamSafely(stream);
      }
      reject(err);
    };

    const onData = (chunk: unknown) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : typeof chunk === 'string'
          ? Buffer.from(chunk)
          : chunk instanceof Uint8Array
            ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : Buffer.from(String(chunk));
      totalBytes += buf.byteLength;
      if (maxBytes !== undefined && totalBytes > maxBytes) {
        fail(new AttachmentOversizeError(maxBytes, totalBytes, false), true);
        return;
      }
      chunks.push(buf);
    };

    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        fail(new AttachmentTimeoutError(timeoutMs), true);
      }, timeoutMs);
      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        (timer as { unref: () => void }).unref();
      }
    }

    unwatchFinished = finished(stream, { writable: false }, (err) => {
      if (settled) return;
      if (err) {
        fail(err, false);
        return;
      }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, totalBytes));
    });

    if (!settled) {
      stream.on('data', onData);
    }
  });
}

export function mimeFromHeaders(
  headers: Record<string, unknown> | undefined,
): string {
  if (!headers) return 'application/octet-stream';
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'content-type') {
      const raw = Array.isArray(v) ? String(v[0]) : String(v);
      return raw.split(';')[0]!.trim() || 'application/octet-stream';
    }
  }
  return 'application/octet-stream';
}
