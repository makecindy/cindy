import { createCipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { TencentIlinkTransport, type WechatMediaRef } from '@cindy/wechat-ilink';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sleep = vi.hoisted(() => vi.fn());
vi.mock('node:timers/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: sleep,
}));

import { createWechatMediaStaging } from '../mediaStagingCore';

const content = Buffer.from('synthetic report');
const key = randomBytes(16);
const cipher = createCipheriv('aes-128-ecb', key, null);
const encrypted = Buffer.concat([cipher.update(content), cipher.final()]);
const file = (name = 'report.txt', extra: Partial<WechatMediaRef> = {}): WechatMediaRef => ({
  kind: 'file', fileName: name, encryptedQuery: 'synthetic', aesKeyHex: key.toString('hex'), ...extra,
});
const ok = () => new Response(encrypted);
const status = (code: number) => () => new Response(null, { status: code });
const offline = () => { throw new TypeError('fetch failed'); };
const dropped = () => new Response(new ReadableStream({
  start(controller) { controller.enqueue(encrypted.subarray(0, 8)); },
  pull(controller) { controller.error(new TypeError('terminated')); },
}));
const noResponse = (init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
  init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
});
const stalledBody = (init?: RequestInit) => new Response(new ReadableStream({
  start(controller) {
    controller.enqueue(encrypted.subarray(0, 8));
    init!.signal!.addEventListener('abort', () => controller.error(init!.signal!.reason), { once: true });
  },
}));

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-wechat-retry-'));
  sleep.mockReset().mockImplementation(async (_ms, _value, options) => options?.signal?.throwIfAborted());
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await fs.rm(root, { recursive: true, force: true });
});

function stage(replies: Array<(init?: RequestInit) => Response | Promise<Response>>, options: {
  media?: WechatMediaRef[]; signal?: AbortSignal; assertCurrent?: () => void;
} = {}) {
  const fetch = vi.fn(async (_input: string | URL, init?: RequestInit) =>
    replies[Math.min(fetch.mock.calls.length, replies.length) - 1]!(init));
  const { stageWechatTaskMedia } = createWechatMediaStaging({
    ownerPath: (...parts) => path.join(root, ...parts),
    blobStore: { resolveSafe: vi.fn() },
    ingestMedia: vi.fn(),
  });
  const result = stageWechatTaskMedia({
    bindingEpoch: 'binding', taskId: 'task', sessionId: 'session', now: 1,
    media: options.media ?? [file()],
    signal: options.signal ?? new AbortController().signal,
    assertCurrent: options.assertCurrent,
    transport: new TencentIlinkTransport({
      baseUrl: 'https://ilinkai.weixin.qq.com', token: 'synthetic', botAgent: 'Cindy/test', fetch,
    }),
  });
  return { fetch, result };
}
const written = async () => (await fs.readdir(root, { recursive: true, withFileTypes: true }))
  .filter(entry => entry.isFile());

describe('inbound WeChat attachment downloads', () => {
  it.each([
    ['a network error', offline],
    ['a connection dropped midway', dropped],
    ['HTTP 408', status(408)],
    ['HTTP 429', status(429)],
    ['HTTP 503', status(503)],
  ])('delivers the attachment once after %s', async (_name, failure) => {
    const { fetch, result } = stage([failure, ok]);
    const staged = await result;
    expect(staged.unsupportedMedia).toEqual([]);
    expect(staged.attachments).toHaveLength(1);
    expect(await fs.readFile(staged.attachments[0]!.absPath)).toEqual(content);
    expect(await written()).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('stops after three attempts and leaves no file behind', async () => {
    const { fetch, result } = stage([offline]);
    expect((await result).unsupportedMedia).toEqual(['file:download-failed']);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 1_500]);
    expect(await written()).toEqual([]);
  });

  it.each([
    ['HTTP 401', status(401), {}],
    ['HTTP 403', status(403), {}],
    ['HTTP 404', status(404), {}],
    ['an oversized file', () => new Response(null, { headers: { 'content-length': '99999999' } }), {}],
    ['a checksum mismatch', ok, { md5Hex: '0'.repeat(32) }],
  ])('does not retry %s', async (_name, reply, extra) => {
    const { fetch, result } = stage([reply], { media: [file('report.txt', extra)] });
    expect((await result).unsupportedMedia).toEqual(['file:download-failed']);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('shares one time limit for retries across the attachments of a message', async () => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
      ms === 10_000 ? limit.signal : new AbortController().signal,
    );
    const { fetch, result } = stage([
      offline,
      () => { limit.abort(new DOMException('limit', 'TimeoutError')); return offline(); },
      offline,
      ok,
    ], { media: [file('a.txt'), file('b.txt'), file('c.txt')] });
    const staged = await result;
    expect(timeout.mock.calls.filter(([ms]) => ms === 10_000)).toEqual([[10_000]]);
    expect(staged.unsupportedMedia).toEqual(['file:download-failed', 'file:download-failed']);
    expect(staged.attachments.map(item => item.originalName)).toEqual(['c.txt']);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('ends a retry that hangs when the time limit is reached', async () => {
    const limit = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
      ms === 10_000 ? limit.signal : new AbortController().signal,
    );
    const { fetch, result } = stage([offline, init => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
      limit.abort(new DOMException('limit', 'TimeoutError'));
    })]);
    expect((await result).unsupportedMedia).toEqual(['file:download-failed']);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['never responds', noResponse],
    ['stalls midway', stalledBody],
  ])('times out after 60 seconds when a download %s and still saves the next attachment', async (_name, hang) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
      return controller.signal;
    });
    const connection = new AbortController();
    const { fetch, result } = stage([hang, hang, ok], {
      media: [file('hung.txt'), file('ok.txt')],
      signal: connection.signal,
    });
    try {
      await vi.advanceTimersByTimeAsync(59_999);
      expect(fetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetch).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetch).toHaveBeenCalledTimes(3);
      const staged = await result;
      expect(staged.unsupportedMedia).toEqual(['file:download-failed']);
      expect(staged.attachments.map(item => item.originalName)).toEqual(['ok.txt']);
      expect(await fs.readFile(staged.attachments[0]!.absPath)).toEqual(content);
      expect(await written()).toHaveLength(1);
    } finally {
      connection.abort();
      await result.catch(() => undefined);
    }
  });

  it('exits at once and removes files already saved when the connection stops during the wait', async () => {
    const connection = new AbortController();
    sleep.mockImplementation((_ms, _value, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      connection.abort();
    }));
    const { fetch, result } = stage([ok, offline, ok], {
      media: [file('a.txt'), file('b.txt')], signal: connection.signal,
    });
    await expect(result).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await written()).toEqual([]);
  });

  it('does not download again after the account changes during the wait', async () => {
    let current = true;
    sleep.mockImplementation(async () => { current = false; });
    const { fetch, result } = stage([offline, ok], {
      assertCurrent: () => { if (!current) throw new Error('account changed'); },
    });
    await expect(result).rejects.toThrow('account changed');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
