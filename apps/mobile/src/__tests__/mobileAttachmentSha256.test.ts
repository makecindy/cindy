import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const nativeMock = vi.hoisted(() => ({
  sha256File: undefined as undefined | ReturnType<typeof vi.fn>,
  beginSha256File: undefined as undefined | ReturnType<typeof vi.fn>,
  sha256FileCancellable: undefined as undefined | ReturnType<typeof vi.fn>,
  cancelSha256File: undefined as undefined | ReturnType<typeof vi.fn>,
  expoFileBytes: new Uint8Array([97, 98, 99]),
  expoFileClosed: vi.fn(),
}));

vi.mock('../../modules/cindy-agent-net/src', () => ({
  agentNetNative: {
    get sha256File() { return nativeMock.sha256File; },
    get beginSha256File() { return nativeMock.beginSha256File; },
    get sha256FileCancellable() { return nativeMock.sha256FileCancellable; },
    get cancelSha256File() { return nativeMock.cancelSha256File; },
  },
}));

vi.mock('expo-file-system', () => ({
  File: class {
    open() {
      let currentOffset = 0;
      return {
        get offset() { return currentOffset; },
        set offset(next: number | null) { currentOffset = next ?? 0; },
        async readBytes(length: number) {
          const slice = nativeMock.expoFileBytes.subarray(currentOffset, currentOffset + length);
          currentOffset += slice.byteLength;
          return slice;
        },
        close: nativeMock.expoFileClosed,
      };
    }
  },
}));

import { i18n } from '@/i18n';
import {
  HASH_CHUNK_BYTES,
  sha256MobileAttachmentBody,
  sha256MobileAttachmentFile,
} from '@/session/mobileAttachmentSha256';

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

afterEach(() => {
  nativeMock.sha256File = undefined;
  nativeMock.beginSha256File = undefined;
  nativeMock.sha256FileCancellable = undefined;
  nativeMock.cancelSha256File = undefined;
  nativeMock.expoFileBytes = new Uint8Array([97, 98, 99]);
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

  it('uses native sha256File for file:// URIs when available and checks size and abort', async () => {
    const sha256File = vi.fn(async () => ({ sha256: ABC_SHA256, bytesRead: 3 }));
    nativeMock.sha256File = sha256File;

    await expect(sha256MobileAttachmentFile('file:///attachment.bin', 3)).resolves.toBe(ABC_SHA256);
    expect(sha256File).toHaveBeenCalledExactlyOnceWith('file:///attachment.bin', 3);

    sha256File.mockResolvedValueOnce({ sha256: ABC_SHA256, bytesRead: 2 });
    await expect(sha256MobileAttachmentFile('file:///attachment.bin', 3)).rejects.toThrow(/文件读取不完整/);

    const controller = new AbortController();
    sha256File.mockImplementationOnce(async () => {
      controller.abort();
      return { sha256: ABC_SHA256, bytesRead: 3 };
    });
    await expect(
      sha256MobileAttachmentFile('file:///attachment.bin', 3, { signal: controller.signal }),
    ).rejects.toThrow();
  });

  it('falls back to JS reader when native sha256File is absent or custom reader is provided', async () => {
    const sha256File = vi.fn(async () => ({ sha256: ABC_SHA256, bytesRead: 3 }));
    nativeMock.sha256File = sha256File;

    const readChunk = vi.fn(async () => Buffer.from('abc').toString('base64'));
    await expect(
      sha256MobileAttachmentFile('file:///attachment.bin', 3, { readChunk }),
    ).resolves.toBe(ABC_SHA256);
    expect(sha256File).not.toHaveBeenCalled();

    nativeMock.sha256File = undefined;
    const close = vi.fn();
    await expect(
      sha256MobileAttachmentFile('file:///attachment.bin', 3, {
        openFile: () => ({
          offset: 0,
          readBytes: async () => new Uint8Array([97, 98, 99]),
          close,
        }),
      }),
    ).resolves.toBe(ABC_SHA256);
    expect(close).toHaveBeenCalledOnce();
  });

  it('supports >2 GiB files natively and falls back to JS chunk hashing on AGENT_NET_INVALID_FILE_SIZE', async () => {
    const overTwoGib = 2 * 1024 * 1024 * 1024 + 4096;
    const sha256File = vi.fn(async () => ({ sha256: ABC_SHA256, bytesRead: overTwoGib }));
    nativeMock.sha256File = sha256File;

    await expect(sha256MobileAttachmentFile('file:///large.mov', overTwoGib)).resolves.toBe(ABC_SHA256);
    expect(sha256File).toHaveBeenCalledExactlyOnceWith('file:///large.mov', overTwoGib);

    nativeMock.expoFileClosed.mockClear();
    sha256File.mockRejectedValueOnce(Object.assign(new Error('AGENT_NET_INVALID_FILE_SIZE'), { code: 'AGENT_NET_INVALID_FILE_SIZE' }));
    await expect(sha256MobileAttachmentFile('file:///fallback.bin', 3)).resolves.toBe(ABC_SHA256);
    expect(nativeMock.expoFileClosed).toHaveBeenCalledOnce();
  });

  it('cancels before queued AsyncFunction execution without opening the file, and cancels mid-read with zero state leaks', async () => {
    const hashTasks = new Map<string, { started: boolean; cancelled: boolean }>();
    let tokenSeq = 0;
    const queuedAsyncBodies: Array<() => void> = [];
    const openNativeFile = vi.fn();
    let chunksRead = 0;
    let releaseReadChunk: (() => void) | undefined;

    nativeMock.beginSha256File = vi.fn(() => {
      const id = `native-task-${++tokenSeq}`;
      hashTasks.set(id, { started: false, cancelled: false });
      return id;
    });
    nativeMock.cancelSha256File = vi.fn((taskId: string) => {
      const task = hashTasks.get(taskId);
      hashTasks.delete(taskId);
      if (task) task.cancelled = true;
    });
    nativeMock.sha256FileCancellable = vi.fn((taskId: string, _uri: string, expectedSize: number) => new Promise((resolve, reject) => {
      queuedAsyncBodies.push(() => {
        const task = hashTasks.get(taskId);
        if (!task || task.started || task.cancelled) {
          if (task) hashTasks.delete(taskId);
          reject(Object.assign(new Error('AGENT_NET_HASH_CANCELLED'), { code: 'AGENT_NET_HASH_CANCELLED' }));
          return;
        }
        task.started = true;
        openNativeFile(taskId);
        void (async () => {
          try {
            const totalChunks = Math.ceil(expectedSize / (256 * 1024));
            for (let i = 0; i < totalChunks; i += 1) {
              if (task.cancelled) {
                reject(Object.assign(new Error('AGENT_NET_HASH_CANCELLED'), { code: 'AGENT_NET_HASH_CANCELLED' }));
                return;
              }
              chunksRead += 1;
              await new Promise<void>((r) => { releaseReadChunk = r; });
            }
            if (task.cancelled) {
              reject(Object.assign(new Error('AGENT_NET_HASH_CANCELLED'), { code: 'AGENT_NET_HASH_CANCELLED' }));
              return;
            }
            resolve({ sha256: ABC_SHA256, bytesRead: expectedSize });
          } finally {
            if (hashTasks.get(taskId) === task) hashTasks.delete(taskId);
          }
        })();
      });
    }));

    const preStartAbort = new AbortController();
    const preStartPromise = sha256MobileAttachmentFile('file:///huge-prestart.mov', 512 * 1024 * 1024, {
      signal: preStartAbort.signal,
    });
    await vi.waitFor(() => expect(queuedAsyncBodies).toHaveLength(1));
    preStartAbort.abort();
    expect(hashTasks.size).toBe(0);
    queuedAsyncBodies.shift()!();
    await expect(preStartPromise).rejects.toThrow(/取消|cancel/i);
    expect(openNativeFile).not.toHaveBeenCalled();
    expect(chunksRead).toBe(0);
    expect(hashTasks.size).toBe(0);

    const midReadAbort = new AbortController();
    const midReadPromise = sha256MobileAttachmentFile('file:///huge-midread.mov', 512 * 1024 * 1024, {
      signal: midReadAbort.signal,
    });
    await vi.waitFor(() => expect(queuedAsyncBodies).toHaveLength(1));
    queuedAsyncBodies.shift()!();
    await vi.waitFor(() => expect(chunksRead).toBe(1));
    expect(openNativeFile).toHaveBeenCalledOnce();
    midReadAbort.abort();
    releaseReadChunk?.();
    await expect(midReadPromise).rejects.toThrow(/取消|cancel/i);
    expect(chunksRead).toBe(1);
    expect(hashTasks.size).toBe(0);
  });

  it('falls back to cancellable JS chunk hashing for large files when native build lacks sha256FileCancellable', async () => {
    const sha256File = vi.fn(async () => ({ sha256: ABC_SHA256, bytesRead: 20 * 1024 * 1024 }));
    nativeMock.sha256File = sha256File;
    nativeMock.expoFileBytes = new Uint8Array(1024 * 1024);
    const controller = new AbortController();
    nativeMock.expoFileClosed.mockClear();

    const pending = sha256MobileAttachmentFile('file:///large-legacy-native.bin', 20 * 1024 * 1024, {
      signal: controller.signal,
    });
    controller.abort();

    await expect(pending).rejects.toThrow(/取消|cancel/i);
    expect(sha256File).not.toHaveBeenCalled();
  });
});
