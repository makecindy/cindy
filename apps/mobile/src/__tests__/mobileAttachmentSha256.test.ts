import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  HASH_CHUNK_BYTES,
  sha256MobileAttachmentBody,
  sha256MobileAttachmentFile,
} from '@/session/mobileAttachmentSha256';

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

const ABC_SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

describe('mobile attachment SHA-256', () => {
  it('matches a known vector for Blob uploads', async () => {
    await expect(sha256MobileAttachmentBody(new Blob(['abc']), 3)).resolves.toBe(ABC_SHA256);
  });

  it('reads files in bounded chunks and hashes the exact bytes', async () => {
    const bytes = Buffer.alloc(1024 * 1024 + 17, 0x5a);
    const readChunk = vi.fn(async (_uri: string, position: number, length: number) =>
      bytes.subarray(position, position + length).toString('base64'),
    );

    const digest = await sha256MobileAttachmentFile('file:///attachment.bin', bytes.length, {
      readChunk,
    });

    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(readChunk).toHaveBeenCalledTimes(5);
    expect(readChunk.mock.calls.map((call) => call.slice(1))).toEqual([
      [0, 256 * 1024],
      [256 * 1024, 256 * 1024],
      [512 * 1024, 256 * 1024],
      [768 * 1024, 256 * 1024],
      [1024 * 1024, 17],
    ]);
  });

  it('rejects truncated chunks before upload', async () => {
    const readChunk = vi.fn(async () => Buffer.from('ab').toString('base64'));
    await expect(
      sha256MobileAttachmentFile('file:///attachment.bin', 3, { readChunk }),
    ).rejects.toThrow(/文件读取不完整/);
  });

  it('streams multi-chunk files directly through openFile.readBytes and closes the handle', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const bytes = new Uint8Array(1024 * 1024 + 17);
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = i & 0xff;
      const expected = await sha256MobileAttachmentBody(bytes, bytes.length);
      expect(expected).toBe(createHash('sha256').update(bytes).digest('hex'));
      const offsets: number[] = [];
      const lengths: number[] = [];
      const close = vi.fn();
      const openFile = vi.fn(() => {
        let currentOffset: number | null = 0;
        return {
          get offset() { return currentOffset; },
          set offset(value: number | null) { currentOffset = value; },
          async readBytes(length: number) {
            const start = currentOffset ?? 0;
            offsets.push(start);
            lengths.push(length);
            currentOffset = start + length;
            return bytes.subarray(start, start + length);
          },
          close,
        };
      });

      const pending = sha256MobileAttachmentFile('file:///video.mp4', bytes.length, { openFile });
      await setImmediate();
      const offsetsBeforeTimers = [...offsets];
      const timersBeforeRun = vi.getTimerCount();
      await vi.runAllTimersAsync();
      const digest = await pending;
      expect(digest).toBe(expected);
      expect(openFile).toHaveBeenCalledExactlyOnceWith('file:///video.mp4');
      expect(Math.max(...lengths)).toBeLessThanOrEqual(256 * 1024);
      expect(offsets).toEqual([0, 256 * 1024, 512 * 1024, 768 * 1024, 1024 * 1024]);
      expect(offsetsBeforeTimers).toEqual([0]);
      expect(timersBeforeRun).toBe(1);
      expect(close).toHaveBeenCalledOnce();
      expect(HASH_CHUNK_BYTES).toBe(256 * 1024);
    } finally {
      vi.useRealTimers();
    }
  });

  it('observes an abort signalled while it yields between slices', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const bytes = new Uint8Array(1024 * 1024 + 10);
      const controller = new AbortController();
      const offsets: number[] = [];
      const close = vi.fn();
      const pending = sha256MobileAttachmentFile('file:///video.mp4', bytes.length, {
        signal: controller.signal,
        openFile: () => {
          let currentOffset: number | null = 0;
          return {
            get offset() { return currentOffset; },
            set offset(value: number | null) { currentOffset = value; },
            async readBytes(length: number) {
              const start = currentOffset ?? 0;
              offsets.push(start);
              currentOffset = start + length;
              return bytes.subarray(start, start + length);
            },
            close,
          };
        },
      });
      const settled = pending.then(() => 'resolved', (error: Error) => error.message);
      await setImmediate();
      const offsetsBeforeAbort = [...offsets];
      controller.abort();
      await vi.runAllTimersAsync();
      const outcome = await settled;
      expect(offsetsBeforeAbort).toEqual([0]);
      expect(offsets).toEqual([0]);
      expect(outcome).toBe(i18n.t('composer.upload.cancelled'));
      expect(close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('observes an abort signalled while it yields after the last slice', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const bytes = new Uint8Array(17);
      const controller = new AbortController();
      const close = vi.fn();
      const pending = sha256MobileAttachmentFile('file:///video.mp4', bytes.length, {
        signal: controller.signal,
        openFile: () => ({ offset: 0, readBytes: async () => bytes, close }),
      });
      const settled = pending.then(() => 'resolved', (error: Error) => error.message);
      await setImmediate();
      controller.abort();
      await vi.runAllTimersAsync();
      const outcome = await settled;
      expect(outcome).toBe(i18n.t('composer.upload.cancelled'));
      expect(close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the direct file handle on truncated read or abort', async () => {
    const closeTruncated = vi.fn();
    await expect(
      sha256MobileAttachmentFile('file:///video.mp4', 10, {
        openFile: () => ({
          offset: 0,
          readBytes: async () => new Uint8Array(4),
          close: closeTruncated,
        }),
      }),
    ).rejects.toThrow(/文件读取不完整/);
    expect(closeTruncated).toHaveBeenCalledOnce();

    const controller = new AbortController();
    const closeAborted = vi.fn();
    await expect(
      sha256MobileAttachmentFile('file:///video.mp4', 1024 * 1024 + 10, {
        signal: controller.signal,
        openFile: () => ({
          offset: 0,
          readBytes: async (length) => {
            controller.abort();
            return new Uint8Array(length);
          },
          close: closeAborted,
        }),
      }),
    ).rejects.toThrow();
    expect(closeAborted).toHaveBeenCalledOnce();
  });

  it.each(['YQ=A', 'YWJj!', 'abc'])('rejects malformed base64 chunk %s in the fallback reader', async (bad) => {
    await expect(
      sha256MobileAttachmentFile('content://attachment.bin', 3, {
        readChunk: async () => bad,
      }),
    ).rejects.toThrow();
  });
});
