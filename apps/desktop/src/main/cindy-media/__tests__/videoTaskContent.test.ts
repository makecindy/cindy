import fs from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { fetchVideoTaskContent, isVideoTaskContentRef } from '../videoTaskContent.js';

const fetch = vi.hoisted(() => vi.fn());
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ outboundFetch: fetch }));

const reserve = 256n * 1024n * 1024n;
const connection = { baseUrl: 'https://relay.example/v1', headers: { authorization: 'Bearer test-key' }, revision: 'original', assertCurrent: vi.fn() };

describe('private video task download disk budget', () => {
  let directories: MockInstance<typeof fs.mkdtemp>;
  beforeEach(() => {
    fetch.mockReset();
    directories = vi.spyOn(fs, 'mkdtemp');
    vi.spyOn(fs, 'statfs').mockResolvedValue({ bavail: reserve + 16n, bsize: 1n } as never);
  });
  afterEach(async () => {
    for (const result of directories.mock.results) {
      if (result.type === 'return') await fs.rm(await result.value, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  it.each(['/../../admin/{taskId}', '/%2e%2e/%2E%2E/admin/{taskId}', '/../v10/{taskId}', '/%2e%2e%2f%2e%2e%2fadmin/{taskId}'])(
    'rejects an escaping content path before fetching: %s', async contentPath => {
      fetch.mockResolvedValue(new Response(new Uint8Array(8), { headers: { 'content-type': 'video/mp4' } }));
      await expect(fetchVideoTaskContent(connection, 'paid-task', undefined, contentPath))
        .rejects.toMatchObject({ code: 'MEDIA_RESULT_INVALID' });
      expect(fetch).not.toHaveBeenCalled();
      expect(directories).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, '1'])('counts actual streamed bytes with content-length=%s and cancels, cleans up, and does not retry overflow', async contentLength => {
    const cancel = vi.fn();
    const chunks = [new Uint8Array(4), new Uint8Array(5)];
    fetch.mockResolvedValue(new Response(new ReadableStream({
      pull(controller) {
        if (chunks.length) controller.enqueue(chunks.shift()!);
        else controller.close();
      },
      cancel,
    }, { highWaterMark: 0 }), { headers: contentLength ? { 'content-length': contentLength } : {} }));
    await expect(fetchVideoTaskContent(connection, 'paid-task')).rejects.toMatchObject({ code: 'MEDIA_DOWNLOAD_UNAVAILABLE' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(chunks).toHaveLength(0);
    await expect(fs.stat(await directories.mock.results[0]!.value)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rechecks available disk space before writing when another writer consumes the reserve', async () => {
    vi.mocked(fs.statfs).mockResolvedValueOnce({ bavail: reserve + 16n, bsize: 1n } as never)
      .mockResolvedValue({ bavail: reserve + 1n, bsize: 1n } as never);
    fetch.mockResolvedValue(new Response(new Uint8Array(2)));
    await expect(fetchVideoTaskContent(connection, 'paid-task')).rejects.toMatchObject({ code: 'MEDIA_DOWNLOAD_UNAVAILABLE' });
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(fs.stat(await directories.mock.results[0]!.value)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('fails without retry when disk capacity cannot be determined', async () => {
    vi.mocked(fs.statfs).mockRejectedValue(new Error('statfs unavailable'));
    fetch.mockResolvedValue(new Response(new Uint8Array(2)));
    await expect(fetchVideoTaskContent(connection, 'paid-task')).rejects.toMatchObject({ code: 'MEDIA_DOWNLOAD_UNAVAILABLE' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('observes a final settlement before reporting expired or unavailable media content', async () => {
    const observeBilling = vi.fn(async () => undefined);
    fetch.mockResolvedValue(new Response(null, { status: 410, headers: {
      'X-Xindong-Billing-Mode': 'final',
      'X-Xindong-Settlement-Ref': 'ref',
      'X-Xindong-Settlement-State': 'complete',
      'X-Xindong-Currency': 'CNY',
      'X-Xindong-Charged-Amount': '0',
      'X-Xindong-Settlement-Id': 'id',
      'X-Xindong-Settlement-Outcome': 'timeout',
    } }));
    await expect(fetchVideoTaskContent(connection, 'paid-task', undefined, undefined, { observeBilling }))
      .rejects.toMatchObject({ code: 'MEDIA_DOWNLOAD_UNAVAILABLE' });
    expect(observeBilling).toHaveBeenCalledExactlyOnceWith({
      mode: 'final', settlement: { ref: 'ref', state: 'complete', currency: 'CNY', chargedAmount: '0',
        settlementId: 'id', outcome: 'timeout' },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(directories).not.toHaveBeenCalled();
  });

  it.each([undefined, '/renders/{taskId}/output'])('allows a complete stream at %s within the budget and disposes the private file', async contentPath => {
    const content = new Uint8Array(8).fill(7);
    fetch.mockResolvedValue(new Response(content, { headers: { 'content-type': 'video/mp4' } }));
    const result = await fetchVideoTaskContent(connection, 'paid-task', undefined, contentPath);
    const relative = contentPath?.replace('{taskId}', 'paid-task') ?? '/videos/paid-task/content';
    expect(fetch.mock.calls[0]![0]).toBe(`https://relay.example/v1${relative}`);
    expect(isVideoTaskContentRef(relative, 'paid-task', connection.baseUrl, contentPath)).toBe(true);
    expect(isVideoTaskContentRef(`https://other.example/v1${relative}`, 'paid-task', connection.baseUrl, contentPath)).toBe(false);
    expect(await fs.readFile(result.filePath)).toEqual(Buffer.from(content));
    expect(result.headerMime).toBe('video/mp4');
    await result.dispose();
    await expect(fs.stat(result.filePath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  describe('inactivity timeout', () => {
    const tempDir = '/nonexistent/cindy-media-video-task';
    const closeFile = vi.fn(async () => undefined);
    let written: number[];
    let responses: Response[];
    let signals: AbortSignal[];
    let chunks: number;
    let onDrained: (stream: ReadableStreamDefaultController<Uint8Array>) => void | Promise<void>;
    const stall = () => new Promise<void>(() => {});

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      written = [];
      responses = [];
      signals = [];
      chunks = 8;
      onDrained = stream => stream.close();
      closeFile.mockClear();
      directories.mockResolvedValue(tempDir);
      vi.spyOn(fs, 'rm').mockResolvedValue();
      vi.spyOn(fs, 'open').mockResolvedValue({
        writeFile: async (chunk: Uint8Array) => { written.push(...chunk); }, close: closeFile,
      } as never);
      fetch.mockImplementation(async (_url: string, init: RequestInit) => {
        const signal = init.signal!;
        let sent = 0;
        const response = new Response(new ReadableStream<Uint8Array>({
          start(stream) { signal.addEventListener('abort', () => stream.error(signal.reason), { once: true }); },
          async pull(stream) {
            if (sent >= chunks) return onDrained(stream);
            await new Promise(resolve => setTimeout(resolve, 20_000));
            sent += 1;
            stream.enqueue(new Uint8Array([sent]));
          },
        }, { highWaterMark: 0 }));
        signals.push(signal);
        responses.push(response);
        return response;
      });
    });
    afterEach(() => { vi.useRealTimers(); });

    async function settle(signal?: AbortSignal) {
      const startedAt = Date.now();
      let settled = false;
      const outcome = fetchVideoTaskContent(connection, 'paid-task', signal).then(
        result => ({ result, error: undefined }), (error: unknown) => ({ result: undefined, error }),
      ).finally(() => { settled = true; });
      while (!settled && Date.now() - startedAt < 600_000) await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).toBe(true);
      return { ...(await outcome), elapsedMs: Date.now() - startedAt };
    }

    function expectReleased(attempts: number) {
      expect(fetch).toHaveBeenCalledTimes(attempts);
      expect(vi.getTimerCount()).toBe(0);
      expect(responses.map(response => response.body!.locked)).toEqual(Array(attempts).fill(false));
      expect(closeFile).toHaveBeenCalledTimes(attempts);
    }

    it('completes a transfer longer than 120 seconds while chunks keep arriving', async () => {
      const { result, error, elapsedMs } = await settle();
      expect(error).toBeUndefined();
      expect(result?.filePath).toContain('result');
      expect(elapsedMs).toBeGreaterThanOrEqual(160_000);
      expect(written).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(signals[0]!.aborted).toBe(false);
      expect(fs.rm).not.toHaveBeenCalled();
      expectReleased(1);
    });

    it('aborts 30 seconds after the last chunk without restarting a long transfer', async () => {
      onDrained = stall;
      const { error, elapsedMs } = await settle();
      expect(error).toMatchObject({ code: 'MEDIA_DOWNLOAD_FAILED' });
      expect(elapsedMs).toBeGreaterThanOrEqual(190_000);
      expect(elapsedMs).toBeLessThanOrEqual(195_000);
      expect(written).toHaveLength(8);
      expect(signals[0]!.aborted).toBe(true);
      expect(fs.rm).toHaveBeenCalledExactlyOnceWith(tempDir, { recursive: true, force: true });
      expectReleased(1);
    });

    it('bounds every attempt when the body never delivers its first chunk', async () => {
      chunks = 0;
      onDrained = stall;
      const { error, elapsedMs } = await settle();
      expect(error).toMatchObject({ code: 'MEDIA_DOWNLOAD_FAILED' });
      expect(elapsedMs).toBeGreaterThanOrEqual(90_000);
      expect(elapsedMs).toBeLessThanOrEqual(95_000);
      expect(signals.every(signal => signal.aborted)).toBe(true);
      expectReleased(3);
    });

    it('bounds every attempt when response headers never arrive', async () => {
      fetch.mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
      }));
      const { error, elapsedMs } = await settle();
      expect(error).toMatchObject({ code: 'MEDIA_DOWNLOAD_FAILED' });
      expect(elapsedMs).toBeGreaterThanOrEqual(90_000);
      expect(elapsedMs).toBeLessThanOrEqual(95_000);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
      expect(directories).not.toHaveBeenCalled();
    });

    it('aborts a steadily trickling transfer at the total budget without restarting it', async () => {
      vi.mocked(fs.statfs).mockResolvedValue({ bavail: reserve + 1_000n, bsize: 1n } as never);
      chunks = 40;
      const { error, elapsedMs } = await settle();
      expect(error).toMatchObject({ code: 'MEDIA_DOWNLOAD_FAILED' });
      expect(elapsedMs).toBeGreaterThanOrEqual(540_000);
      expect(elapsedMs).toBeLessThanOrEqual(545_000);
      expect(written.length).toBeGreaterThanOrEqual(26);
      expect(signals[0]!.aborted).toBe(true);
      expect(fs.rm).toHaveBeenCalledExactlyOnceWith(tempDir, { recursive: true, force: true });
      expectReleased(1);
    });

    it('spends one total budget across a failed attempt and its retry', async () => {
      vi.mocked(fs.statfs).mockResolvedValue({ bavail: reserve + 1_000n, bsize: 1n } as never);
      chunks = 40;
      const serve = fetch.getMockImplementation()!;
      fetch.mockImplementationOnce(async (url: string, init: RequestInit) => {
        const dropped = new AbortController();
        setTimeout(() => dropped.abort(new Error('connection reset')), 90_000);
        return serve(url, { ...init, signal: AbortSignal.any([init.signal!, dropped.signal]) });
      });
      const { error, elapsedMs } = await settle();
      expect(error).toMatchObject({ code: 'MEDIA_DOWNLOAD_FAILED' });
      expect(elapsedMs).toBeGreaterThanOrEqual(540_000);
      expect(elapsedMs).toBeLessThanOrEqual(545_000);
      expect(fs.rm).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(20_000);
      expectReleased(2);
    });

    it('still enforces the size budget after 120 seconds without retrying', async () => {
      chunks = 9;
      const { error } = await settle();
      expect(error).toMatchObject({ code: 'MEDIA_DOWNLOAD_UNAVAILABLE' });
      expect(written).toHaveLength(8);
      expect(fs.rm).toHaveBeenCalledExactlyOnceWith(tempDir, { recursive: true, force: true });
      expectReleased(1);
    });

    it('still honors external cancellation after 120 seconds without retrying', async () => {
      const cancellation = new AbortController();
      const reason = new Error('cancelled by user');
      onDrained = () => { cancellation.abort(reason); return stall(); };
      const { error, elapsedMs } = await settle(cancellation.signal);
      expect(error).toBe(reason);
      expect(elapsedMs).toBeGreaterThanOrEqual(160_000);
      expect(elapsedMs).toBeLessThanOrEqual(165_000);
      expect(written).toHaveLength(8);
      expect(fs.rm).toHaveBeenCalledExactlyOnceWith(tempDir, { recursive: true, force: true });
      expectReleased(1);
    });
  });
});
