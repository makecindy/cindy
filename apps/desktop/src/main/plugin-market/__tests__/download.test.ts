import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES } from '@cindy/plugin-protocol';

const fetchMock = vi.hoisted(() => vi.fn());
const host = vi.hoisted(() => ({ packaged: false, endpoint: 'http://127.0.0.1:43340' }));
vi.mock('electron', () => ({ app: { get isPackaged() { return host.packaged; } } }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => host.endpoint }));
vi.mock('../../downloader/http', () => ({ requestResponse: fetchMock }));
// Exercise the real retry controller and attempt limits without waiting for network backoff.
vi.mock('../../downloader/retry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../downloader/retry')>();
  const withRetry: typeof actual.withRetry = (operation, options) =>
    actual.withRetry(operation, { ...options, config: { ...options.config, baseDelayMs: 0 } });
  return { ...actual, withRetry };
});

import { downloadVerifiedPlugin } from '../download';
import * as downloader from '../../downloader/index';
import { Scheduler } from '../../downloader/scheduler';

const realSetTimeout = globalThis.setTimeout;
const realEnqueue = Scheduler.prototype.enqueue;
const controllers: AbortController[] = [];
const transfers: Promise<unknown>[] = [];
const retryDelays: number[] = [];
/** Advance backoff only after the real downloader has finished the attempt's I/O. */
async function settle(result: Promise<unknown>): Promise<void> {
  let done = false;
  void result.then(
    () => (done = true),
    () => (done = true),
  );
  while (!done) {
    await vi.waitFor(() => expect(done || retryDelays.length > 0).toBe(true), { interval: 1 });
    if (!done) await vi.advanceTimersByTimeAsync(retryDelays.shift()!);
  }
  await result;
}

const files: string[] = [];
beforeEach(() => {
  host.packaged = false; host.endpoint = 'http://127.0.0.1:43340';
  // Keep the real scheduler, transport and disk writes; own cancellation at the test boundary.
  vi.spyOn(Scheduler.prototype, 'enqueue').mockImplementation(function (this: Scheduler, options) {
    const controller = new AbortController(); controllers.push(controller);
    const pending = realEnqueue.call(this, { ...options, signal: controller.signal, onRetry: event => {
      retryDelays.push(event.delayMs); options.onRetry?.(event);
    } });
    transfers.push(pending);
    void pending.catch(() => undefined);
    return pending;
  });
});

afterEach(async () => {
  try {
    for (const controller of controllers.splice(0)) controller.abort();
    await Promise.allSettled(transfers.splice(0));
    expect(downloader.getActive()).toEqual([]);
  } finally {
    retryDelays.length = 0;
    vi.restoreAllMocks();
    fetchMock.mockReset();
    vi.useRealTimers();
    for (const file of files.splice(0)) fs.rmSync(file, { force: true, recursive: true });
  }
});
function target(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-plugin-download-'));
  files.push(dir);
  return path.join(dir, 'package.cindy');
}

function expected(bytes: Buffer) {
  return {
    sizeBytes: bytes.byteLength,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  };
}

describe('downloadVerifiedPlugin', () => {
  // #15098 (unit): a pending hotfix used to occupy the only slot even for local market packages.
  it('verifies local market packages in order while a background download is waiting for headers', async ({ signal }) => {
    const bytes = Buffer.from('local fixture');
    let releaseBackground!: (response: Response) => void;
    const headers = new Promise<Response>(resolve => { releaseBackground = resolve; });
    const backgroundStarted = new Promise<void>(resolve => {
      fetchMock.mockImplementationOnce(() => {
        resolve();
        return headers;
      });
    });
    const finishBackground = () => releaseBackground(new Response(bytes));
    signal.addEventListener('abort', finishBackground, { once: true });
    fetchMock.mockResolvedValueOnce(new Response(bytes));
    const background = downloader.download({
      url: 'https://downloads.example.test/hotfix',
      targetPath: target(),
      sha256: expected(bytes).sha256,
    });
    const firstFile = target();
    const secondFile = target();
    const localUrl = 'http://127.0.0.1:43340/dev-local/object';
    fetchMock.mockImplementationOnce(() => {
      // A second market request can start only after the first verified package is published.
      expect(fs.readFileSync(firstFile)).toEqual(bytes);
      return new Response(bytes);
    });
    try {
      await backgroundStarted;
      const packages = await Promise.allSettled([
        downloadVerifiedPlugin(localUrl + '?key=first', expected(bytes), firstFile),
        downloadVerifiedPlugin(localUrl + '?key=second', expected(bytes), secondFile),
      ]);
      signal.throwIfAborted();
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(packages.map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(fs.readFileSync(secondFile)).toEqual(bytes);
    } finally {
      signal.removeEventListener('abort', finishBackground);
      finishBackground();
      await background;
    }
  });
  it.each(['packaged', 'remote', 'other-port', 'other-path'] as const)('rejects %s HTTP before making a request', async boundary => {
    host.packaged = boundary === 'packaged';
    const url = boundary === 'remote' ? 'http://remote.example/dev-local/object' : boundary === 'other-port'
      ? 'http://127.0.0.1:43341/dev-local/object' : boundary === 'other-path' ? 'http://127.0.0.1:43340/private' : 'http://127.0.0.1:43340/dev-local/object';
    await expect(downloadVerifiedPlugin(url, expected(Buffer.from('fixture')), target())).rejects.toMatchObject({ code: 'GHOST_DOWNLOAD_FAILED' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('never follows a redirect from an allowed local object', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:43341/dev-local/object' } }));
    await expect(downloadVerifiedPlugin('http://127.0.0.1:43340/dev-local/object', expected(Buffer.from('fixture')), target())).rejects.toMatchObject({ code: 'GHOST_DOWNLOAD_FAILED' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  // #11825: exercise the production download entry with progress beyond the old total deadline.
  it('finishes a large archive after 120 seconds of continuous progress', async () => {
    vi.useFakeTimers();
    const chunk = Buffer.alloc(8 * 1024 * 1024, 7);
    const bytes = Buffer.concat([chunk, chunk, chunk, chunk]);
    let pulls = 0;
    fetchMock.mockResolvedValue(new Response(new ReadableStream({
      pull(controller) {
        pulls++;
        return new Promise<void>(resolve => setTimeout(() => {
          controller.enqueue(chunk);
          if (pulls === 4) controller.close();
          resolve();
        }, 40_000));
      },
    }, { highWaterMark: 0 })));
    const file = target();
    const result = downloadVerifiedPlugin('https://downloads.example.test/a', expected(bytes), file);
    for (let i = 1; i <= 4; i++) {
      await vi.waitFor(() => expect(pulls).toBe(i));
      await vi.advanceTimersByTimeAsync(40_000);
    }
    await result;
    expect(expected(fs.readFileSync(file))).toEqual(expected(bytes));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('accepts a package above the former 8 MiB market limit', async () => {
    const bytes = Buffer.alloc(9 * 1024 * 1024, 7);
    fetchMock.mockResolvedValue(new Response(bytes));
    const file = target();
    await downloadVerifiedPlugin('https://downloads.example.test/a', expected(bytes), file);
    // 不对数百万个字节逐项执行断言，仍核验完整大小和 SHA-256。
    expect(expected(fs.readFileSync(file))).toEqual(expected(bytes));
  });

  it('rejects over 128 MiB before starting a download', async () => {
    await expect(
      downloadVerifiedPlugin(
        'https://downloads.example.test/a',
        {
          sizeBytes: PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES + 1,
          sha256: '0'.repeat(64),
        },
        target(),
      ),
    ).rejects.toMatchObject({ code: 'GHOST_FILE_INVALID' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // #10002 Windows CI: a finite fake-time loop could finish before real I/O,
  // then await a retry forever and strand the shared queue. Unit, real download entry;
  // the old tests never held disk work past their timer driver's finite loop.
  it('finishes retrying when disk work outlasts the fake-time driver loop', async () => {
    vi.useFakeTimers();
    const mkdir = fs.promises.mkdir;
    vi.spyOn(fs.promises, 'mkdir').mockImplementationOnce(async (...args) => {
      // real-wait: inject a 50ms disk delay beyond the old driver's ~10ms I/O budget.
      await new Promise(resolve => realSetTimeout(resolve, 50));
      return mkdir(...args);
    });
    const bytes = Buffer.from('delayed disk fixture');
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(bytes));
    const file = target();
    let completed = false;
    const result = downloadVerifiedPlugin('https://downloads.example.test/a', expected(bytes), file);
    void settle(result).then(() => { completed = true; }, () => undefined);
    await vi.waitFor(() => expect(completed).toBe(true), { interval: 1 });
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  // Retry decision 2026-11-17: market packages get up to 3 tries instead of failing on one blip.
  it('allows the exact archive limit to reach the download boundary and retries a busy server', async () => {
    fetchMock.mockImplementation(async () => new Response(null, { status: 503 }));
    await expect(
      downloadVerifiedPlugin(
        'https://downloads.example.test/a',
        {
          sizeBytes: PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES,
          sha256: '0'.repeat(64),
        },
        target(),
      ),
    ).rejects.toMatchObject({ code: 'GHOST_DOWNLOAD_FAILED' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('recovers when a retry succeeds', async () => {
    const bytes = Buffer.from('fixture');
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(bytes));
    const file = target();
    await downloadVerifiedPlugin('https://downloads.example.test/a', expected(bytes), file);
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
  });

  it.each([0, -1, NaN, 1.5])('rejects invalid release size %s', async (sizeBytes) => {
    await expect(
      downloadVerifiedPlugin(
        'https://downloads.example.test/a',
        {
          sizeBytes,
          sha256: '0'.repeat(64),
        },
        target(),
      ),
    ).rejects.toMatchObject({ code: 'GHOST_FILE_INVALID' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not overwrite or remove an existing target', async () => {
    const bytes = Buffer.from('new');
    const file = target();
    fs.writeFileSync(file, 'existing');
    fetchMock.mockResolvedValue(new Response(bytes));
    await expect(
      downloadVerifiedPlugin('https://downloads.example.test/a', expected(bytes), file),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(fs.readFileSync(file, 'utf8')).toBe('existing');
  });

  it('removes a truncated download', async () => {
    const file = target();
    fetchMock.mockResolvedValue(new Response(Buffer.from('short')));
    await expect(
      downloadVerifiedPlugin(
        'https://downloads.example.test/a',
        expected(Buffer.from('longer')),
        file,
      ),
    ).rejects.toMatchObject({ code: 'GHOST_FILE_INVALID' });
    expect(fs.existsSync(file)).toBe(false);
  });

  it('sanitizes native network errors including signed URLs', async () => {
    fetchMock.mockRejectedValue(new Error('net::ERR_FAILED https://private.test/?secret=signed'));
    const file = target();
    await expect(
      downloadVerifiedPlugin('https://downloads.example.test/a', expected(Buffer.from('a')), file),
    ).rejects.toMatchObject({
      code: 'GHOST_DOWNLOAD_FAILED',
      message: expect.not.stringContaining('signed'),
    });
    expect(fs.existsSync(file)).toBe(false);
  });

  it('times out while waiting for headers', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    );
    const file = target();
    const result = expect(
      downloadVerifiedPlugin('https://downloads.example.test/a', expected(Buffer.from('a')), file),
    ).rejects.toMatchObject({ code: 'GHOST_DOWNLOAD_TIMEOUT' });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    // Each try waits 60s for headers; retries stop at the 120s total budget.
    await vi.advanceTimersByTimeAsync(125_000);
    await result;
    expect(fs.existsSync(file)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('removes a partial download when the response stalls', async () => {
    vi.useFakeTimers();
    let pulls = 0;
    fetchMock.mockImplementation((_url, { signal }) =>
      Promise.resolve(
        new Response(
          new ReadableStream(
            {
              start(controller) {
                signal.addEventListener('abort', () => controller.error(new Error('aborted')), {
                  once: true,
                });
              },
              pull(controller) {
                if (++pulls === 1) controller.enqueue(Buffer.from('a'));
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      ),
    );
    const file = target();
    const result = expect(
      downloadVerifiedPlugin('https://downloads.example.test/a', expected(Buffer.from('ab')), file),
    ).rejects.toMatchObject({ code: 'GHOST_DOWNLOAD_TIMEOUT' });
    await vi.waitFor(() => expect(pulls).toBe(2));
    await vi.advanceTimersByTimeAsync(125_000);
    await result;
    expect(fs.existsSync(file)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('continues beyond 60 seconds while receiving chunks and hashes them in order', async () => {
    vi.useFakeTimers();
    let pulls = 0;
    fetchMock.mockImplementation((_url, { signal }) =>
      Promise.resolve(
        new Response(
          new ReadableStream(
            {
              start(controller) {
                signal.addEventListener('abort', () => controller.error(new Error('aborted')), {
                  once: true,
                });
              },
              pull(controller) {
                const chunk = ++pulls;
                return new Promise<void>((resolve) =>
                  setTimeout(() => {
                    controller.enqueue(Buffer.from(String(chunk)));
                    if (chunk === 3) controller.close();
                    resolve();
                  }, 30_000),
                );
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      ),
    );
    const file = target();
    const result = downloadVerifiedPlugin(
      'https://downloads.example.test/a',
      expected(Buffer.from('123')),
      file,
    );
    for (let i = 1; i <= 3; i++) {
      await vi.waitFor(() => expect(pulls).toBe(i));
      await vi.advanceTimersByTimeAsync(30_000);
    }
    await result;
    expect(fs.readFileSync(file, 'utf8')).toBe('123');
    expect(vi.getTimerCount()).toBe(0);
  });
  it('aborts at 120 seconds even when download progress keeps resetting the idle timer', async () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    let abortedAt = 0;
    let pulls = 0;
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    fetchMock.mockImplementation((_url, { signal }) =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>(
            {
              start(controller) {
                streamController = controller;
                signal.addEventListener(
                  'abort',
                  () => {
                    abortedAt = Date.now();
                    controller.error(new Error('aborted'));
                  },
                  { once: true },
                );
              },
              pull() {
                pulls++;
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      ),
    );
    const file = target();
    const result = expect(
      downloadVerifiedPlugin(
        'https://downloads.example.test/a',
        expected(Buffer.from('1234')),
        file,
      ),
    ).rejects.toMatchObject({ code: 'GHOST_DOWNLOAD_TIMEOUT' });
    for (let i = 1; i <= 3; i++) {
      await vi.waitFor(() => expect(pulls).toBe(i));
      await vi.advanceTimersByTimeAsync(30_000);
      streamController.enqueue(Buffer.from(String(i)));
    }
    await vi.waitFor(() => expect(pulls).toBe(4));
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
    expect(abortedAt - startedAt).toBe(120_000);
    expect(fs.existsSync(file)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('writes only bytes matching the release size and SHA-256', async () => {
    const bytes = Buffer.from('verified plugin bytes');
    fetchMock.mockResolvedValue(
      new Response(bytes, {
        status: 200,
        headers: { 'content-length': String(bytes.byteLength) },
      }),
    );
    const file = target();

    await downloadVerifiedPlugin('https://downloads.example.test/a', expected(bytes), file);

    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://downloads.example.test/a',
      expect.objectContaining({
        redirect: 'error',
        cache: 'no-store',
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('rejects a SHA mismatch without writing the target', async () => {
    const bytes = Buffer.from('tampered');
    fetchMock.mockResolvedValue(new Response(bytes, { status: 200 }));
    const file = target();

    await expect(
      downloadVerifiedPlugin(
        'https://downloads.example.test/a',
        {
          ...expected(bytes),
          sha256: '0'.repeat(64),
        },
        file,
      ),
    ).rejects.toThrow('SHA-256');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('stops when the stream exceeds the declared release size', async () => {
    const bytes = Buffer.from('larger-than-declared');
    fetchMock.mockResolvedValue(new Response(bytes, { status: 200 }));

    await expect(
      downloadVerifiedPlugin(
        'https://downloads.example.test/a',
        { sizeBytes: 3, sha256: '0'.repeat(64) },
        target(),
      ),
    ).rejects.toThrow('超过');
  });

  it('cancels the response body when Content-Length mismatches the release', async () => {
    const bytes = Buffer.from('mismatched length');
    const response = new Response(bytes, {
      status: 200,
      headers: { 'content-length': String(bytes.byteLength + 1) },
    });
    const cancel = vi.spyOn(response.body!, 'cancel');
    fetchMock.mockResolvedValue(response);

    await expect(
      downloadVerifiedPlugin('https://downloads.example.test/a', expected(bytes), target()),
    ).rejects.toThrow('Content-Length');
    expect(cancel).toHaveBeenCalledOnce();
  });
});
