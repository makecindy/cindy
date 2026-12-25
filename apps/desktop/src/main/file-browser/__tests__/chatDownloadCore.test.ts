import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, type Readable } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { cleanupStagingDirCore, downloadSshDirectoryCore } from '../chatDownloadCore';

describe('downloadSshDirectoryCore', () => {
  it('converges mid-stream cancellation, calls kill once, and removes abort listener', async () => {
    const abort = new AbortController();
    const kill = vi.fn();
    const stream = new PassThrough();
    const progress = vi.fn();
    const chunkSeen = Promise.withResolvers<void>();
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => {
      uncaught.push(err);
    };
    process.on('uncaughtException', onUncaught);

    try {
      const run = downloadSshDirectoryCore(
        '/tmp/root',
        {
          openTar: async () => ({
            stream,
            done: new Promise<number | null>(() => undefined),
            stderr: () => '',
            kill,
          }),
          extractArchive: async (input: Readable, _dest: string, opts?: { signal?: AbortSignal }) => {
            await new Promise<void>((_resolve, reject) => {
              const onAbort = () => reject(new Error('ABORTED_EXTRACT'));
              opts?.signal?.addEventListener('abort', onAbort, { once: true });
              input.on('data', () => {
                chunkSeen.resolve();
              });
              input.once('error', (err) => {
                opts?.signal?.removeEventListener('abort', onAbort);
                reject(err);
              });
            });
            return 0;
          },
          onProgress: progress,
        },
        abort.signal,
      );

      stream.write(Buffer.from('chunk-1'));
      await chunkSeen.promise;
      abort.abort();

      await expect(run).rejects.toThrow('DOWNLOAD_CANCELLED');
      expect(kill).toHaveBeenCalledTimes(1);
      expect(stream.destroyed).toBe(true);
      expect(progress).toHaveBeenCalledWith(7, 0, 'download');
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  it('aborts cleanly while waiting for tar.done after extraction finishes', async () => {
    const abort = new AbortController();
    const kill = vi.fn();
    const stream = new PassThrough();
    const extractDone = Promise.withResolvers<void>();

    const run = downloadSshDirectoryCore(
      '/tmp/root',
      {
        openTar: async () => ({
          stream,
          done: new Promise<number | null>(() => undefined),
          stderr: () => '',
          kill,
        }),
        extractArchive: async (input: Readable) => {
          for await (const _chunk of input) {
          }
          extractDone.resolve();
          return 0;
        },
        onProgress: vi.fn(),
      },
      abort.signal,
    );

    stream.end(Buffer.from('done-bytes'));
    await extractDone.promise;
    await new Promise((resolve) => setImmediate(resolve));
    abort.abort();

    await expect(run).rejects.toThrow('DOWNLOAD_CANCELLED');
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('surfaces the real SSH disconnect error instead of premature close and calls kill once', async () => {
    const kill = vi.fn();
    const stream = new PassThrough();
    const disconnectError = new Error('SSH_CONNECTION_LOST');
    const chunkSeen = Promise.withResolvers<void>();

    const run = downloadSshDirectoryCore('/tmp/root', {
      openTar: async () => ({
        stream,
        done: Promise.resolve(null),
        stderr: () => 'lost connection',
        kill,
      }),
      extractArchive: async (input: Readable) => {
        await new Promise<void>((_resolve, reject) => {
          input.on('data', () => {
            chunkSeen.resolve();
          });
          input.once('error', () => {
            reject(Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }));
          });
          input.once('close', () => {
            reject(Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }));
          });
        });
        return 0;
      },
      onProgress: vi.fn(),
    });

    stream.write(Buffer.from('partial'));
    await chunkSeen.promise;
    stream.destroy(disconnectError);

    await expect(run).rejects.toThrow('SSH_CONNECTION_LOST');
    expect(kill).toHaveBeenCalledTimes(1);
    expect(stream.destroyed).toBe(true);
  });

  it('prefers non-premature extract error over pipeline premature close', async () => {
    const kill = vi.fn();
    const stream = new PassThrough();

    const run = downloadSshDirectoryCore('/tmp/root', {
      openTar: async () => ({
        stream,
        done: Promise.resolve(0),
        stderr: () => '',
        kill,
      }),
      extractArchive: async (input: Readable) => {
        await new Promise<void>((resolve) => {
          input.once('data', () => resolve());
        });
        throw new Error('CORRUPT_TAR_HEADER');
      },
      onProgress: vi.fn(),
    });

    stream.write(Buffer.from('bad-tar'));

    await expect(run).rejects.toThrow('CORRUPT_TAR_HEADER');
    expect(kill).toHaveBeenCalledTimes(1);
  });
});

describe('cleanupStagingDirCore', () => {
  it('passes retry options to rm and logs a warning without throwing when removal fails', async () => {
    const warn = vi.fn();
    const rm = vi.fn().mockRejectedValueOnce(Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' }));

    await expect(
      cleanupStagingDirCore(path.join('/tmp', '.cindy-download-abc'), {
        rm,
        logger: { warn },
      }),
    ).resolves.toBeUndefined();

    expect(rm).toHaveBeenCalledWith(path.join('/tmp', '.cindy-download-abc'), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
    expect(warn).toHaveBeenCalledWith('failed to remove chat download staging directory', {
      staging: '.cindy-download-abc',
      code: 'EBUSY',
      message: 'EBUSY: locked',
    });
  });

  it('removes a real staging directory using default fsp.rm when no custom rm is provided', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), '.cindy-download-core-'));
    await fsp.writeFile(path.join(dir, 'part.bin'), 'abc');

    await cleanupStagingDirCore(dir);

    await expect(fsp.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
