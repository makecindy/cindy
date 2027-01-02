import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { ATTACHMENT_LIMITS, TELEGRAM_UPLOAD_CHUNK, TELEGRAM_UPLOAD_LIMIT } from '@cindy/slack-hook-protocol';

import type { TelegramDownload } from './telegramDownloadCore.js';

export interface AttachmentStream {
  length: number;
  open(): ReadableStream<Uint8Array>;
  verify(): void;
}

export function isAttachmentStream(source: unknown): source is AttachmentStream {
  return !!source && typeof source === 'object' && 'open' in source && typeof source.open === 'function' &&
    'length' in source && Number.isSafeInteger(source.length) && 'verify' in source && typeof source.verify === 'function';
}

export type AttachmentUpload<T = string | Buffer> = ((
  source: T, progress?: (percent: number) => void, check?: () => void, signal?: AbortSignal,
) => Promise<string>) & { readonly maxBytes?: number; readonly isAvailable?: () => boolean; download?: TelegramDownload };

export function createAttachmentUpload(
  transmit: (requestId: string, frame: Buffer, signal?: AbortSignal) => Promise<'ok' | 'retry' | 'failed' | { sha256: string }>,
  provider: keyof typeof ATTACHMENT_LIMITS = 'telegram',
  maxBytes: number = ATTACHMENT_LIMITS[provider],
): AttachmentUpload<string | Buffer | AttachmentStream> {
  const upload: AttachmentUpload<string | Buffer | AttachmentStream> = async (source, progress, validate, signal) => {
    const check = () => {
      signal?.throwIfAborted();
      validate?.();
    };
    check();
    const initial = typeof source === 'string' ? await stat(source, { bigint: true }) : null;
    if (initial && !initial.isFile()) throw new Error('UPLOAD_NOT_FILE');
    const file = typeof source === 'string'
      ? await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)) : null;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const input = isAttachmentStream(source) ? source : undefined;
    let pending = new Uint8Array(0) as Uint8Array;
    try {
      const info = await file?.stat({ bigint: true });
      if (info && (!info.isFile() || info.dev !== initial?.dev || info.ino !== initial.ino)) throw new Error('UPLOAD_CHANGED');
      const size = info ? Number(info.size) : source.length;
      if (!Number.isSafeInteger(size) || size < 1 || size > maxBytes) throw new Error('UPLOAD_SIZE');
      reader = input?.open().getReader();
      const id = randomUUID();
      const hash = provider === 'telegram' && size > TELEGRAM_UPLOAD_LIMIT ? createHash('sha256') : undefined;
      const deadline = hash ? Date.now() + 60 * 60_000 : Infinity;
      let reported = -1;
      for (let offset = 0; offset < size; offset += TELEGRAM_UPLOAD_CHUNK) {
        check();
        const length = Math.min(TELEGRAM_UPLOAD_CHUNK, size - offset);
        const frame = Buffer.alloc(84 + length);
        frame.write(provider === 'telegram' ? 'CTG1' : 'CIM1');
        frame.write(id, 40);
        frame.writeUInt32BE(size, 76);
        frame.writeUInt32BE(offset, 80);
        if (file) {
          const { bytesRead } = await file.read(frame, 84, length, offset);
          if (bytesRead !== length) throw new Error('UPLOAD_CHANGED');
        } else if (reader) {
          for (let filled = 0; filled < length;) {
            check();
            if (!pending.length) {
              const chunk = await reader.read();
              if (chunk.done || !chunk.value.byteLength || chunk.value.byteLength > TELEGRAM_UPLOAD_CHUNK) throw new Error('UPLOAD_CHANGED');
              pending = chunk.value;
            }
            const count = Math.min(pending.length, length - filled);
            frame.set(pending.subarray(0, count), 84 + filled);
            filled += count;
            pending = pending.subarray(count);
          }
        } else if (Buffer.isBuffer(source)) source.copy(frame, 84, offset, offset + length);
        else throw new Error('UPLOAD_NOT_FILE');
        hash?.update(frame.subarray(84));
        const expected = offset + length === size ? hash?.digest('hex') : undefined;
        for (let attempt = 0; ; attempt++) {
          check();
          if (Date.now() >= deadline) throw new Error('UPLOAD_TIMEOUT');
          const requestId = randomUUID();
          frame.write(requestId, 4);
          const result = await transmit(requestId, frame, signal);
          signal?.throwIfAborted();
          if (result === 'ok' || typeof result === 'object') {
            if (expected && (result === 'ok' || result.sha256 !== expected)) throw new Error('UPLOAD_CHECKSUM');
            break;
          }
          if (result !== 'retry' || attempt >= 2) throw new Error('UPLOAD_FAILED');
        }
        const percent = Math.floor((offset + length) * 100 / size);
        if (percent === 100 || percent >= reported + 10) {
          reported = percent;
          progress?.(percent);
        }
      }
      if (reader && (pending.length || !(await reader.read()).done)) throw new Error('UPLOAD_CHANGED');
      input?.verify();
      if (file && (await file.stat({ bigint: true })).mtimeNs !== info?.mtimeNs) throw new Error('UPLOAD_CHANGED');
      check();
      return id;
    } finally {
      await reader?.cancel().catch(() => undefined);
      await file?.close();
    }
  };
  return Object.assign(upload, { maxBytes });
}
