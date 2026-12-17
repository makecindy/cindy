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
});
