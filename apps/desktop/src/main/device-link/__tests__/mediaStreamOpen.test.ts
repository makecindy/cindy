import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { createMediaTransfer, type MediaTransferPorts } from '../mediaTransfer';

const KEY = 'cindy/device-link/user/clip.mp4';
const never = () => new Promise<never>(() => {});
const openerWith = (ports: Partial<Record<keyof MediaTransferPorts, unknown>>) => createMediaTransfer({
  deviceLinkApiFetch: async () => ({ getUrl: 'https://storage.example/clip' }),
  requireAppCapability: () => {},
  ...ports,
} as unknown as MediaTransferPorts).openMediaStream;
const watch = (opening: Promise<Response>) => {
  const outcome: { status?: number; error?: unknown } = {};
  void opening.then(({ status }) => { outcome.status = status; }, (error) => { outcome.error = error; });
  return outcome;
};
const stalled = { error: expect.objectContaining({ code: 'OSS_DOWNLOAD_STALLED' }) };

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
afterEach(() => vi.useRealTimers());

describe('openMediaStream against a local server', () => {
  let server: Server;
  let base: string;
  let answer: (path: string, response: ServerResponse) => void;
  let requested: (path: string) => void;
  const reached = (path: string) => new Promise<void>((resolve) => {
    requested = (seen) => { if (seen === path) resolve(); };
  });
  const serve = (path: string, response: ServerResponse) => {
    if (path === '/link') response.end(JSON.stringify({ getUrl: `${base}/media` }));
    else response.end('video');
  };
  let openStream: ReturnType<typeof openerWith>;
  const open = () => openStream(KEY, 'bytes=0-');

  beforeEach(async () => {
    requested = () => {};
    openStream = openerWith({
      fetch: (url: string, init: RequestInit) => fetch(url, init),
      deviceLinkApiFetch: async () => (await fetch(`${base}/link`)).json(),
      connectionsPerHost: 1,
    });
    server = createServer((request, response) => {
      requested(request.url!);
      answer(request.url!, response);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it.each([
    ['the link', '/link', 8_000],
    ['the response headers', '/media', 12_000],
  ])('ends when %s never arrive, however often, and opens normally afterwards', async (_case, silent, waitMs) => {
    answer = (path, response) => { if (path !== silent) serve(path, response); };
    for (const _attempt of [1, 2]) {
      const arrived = reached(silent);
      const outcome = watch(open());
      await arrived;
      await vi.advanceTimersByTimeAsync(waitMs - 1);
      expect(outcome).toEqual({});
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toEqual(stalled);
    }

    answer = serve;
    expect(await (await open()).text()).toBe('video');
  });

  it('keeps an opened stream usable however long the player stays paused', async () => {
    let media!: ServerResponse;
    answer = (path, response) => {
      if (path !== '/media') return serve(path, response);
      media = response;
      response.write('first');
    };
    const reader = (await open()).body!.getReader();
    expect(Buffer.from((await reader.read()).value!).toString()).toBe('first');
    await vi.advanceTimersByTimeAsync(3_600_000);
    media.end('second');
    expect(Buffer.from((await reader.read()).value!).toString()).toBe('second');
    expect((await reader.read()).done).toBe(true);
  });
});

it.each([
  ['the link', { deviceLinkApiFetch: never, fetch: never }],
  ['the response headers', { fetch: never }],
])('stops waiting for %s as soon as the caller cancels', async (_case, ports) => {
  const caller = new AbortController();
  const outcome = watch(openerWith(ports)(KEY, undefined, caller.signal));
  await vi.advanceTimersByTimeAsync(1_000);
  const reason = new Error('closed');
  caller.abort(reason);
  await vi.advanceTimersByTimeAsync(0);
  expect(outcome).toEqual({ error: reason });
  expect(vi.getTimerCount()).toBe(0);
});

describe('openMediaStream while other streams hold every connection', () => {
  const paused = () => new Response(new ReadableStream({ start: (c) => c.enqueue(Uint8Array.of(1)) }));
  const hold = async (connectionsPerHost?: number) => {
    const storage = vi.fn(async (_url: string, _init: RequestInit): Promise<Response> => paused());
    const open = openerWith({ fetch: storage, connectionsPerHost });
    const held = await Promise.all(Array.from({ length: 6 }, () => open(KEY)));
    let respond!: (response: Response) => void;
    storage.mockImplementationOnce(() => new Promise((resolve) => { respond = resolve; }));
    const outcome = watch(open(KEY));
    await vi.advanceTimersByTimeAsync(0);
    return { held, outcome, respond: (response: Response) => respond(response) };
  };

  it('does not count waiting for a connection, and starts timing once one is free', async () => {
    const { held, outcome } = await hold(6);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(outcome).toEqual({});
    await held[2]!.body!.cancel();
    await vi.advanceTimersByTimeAsync(11_999);
    expect(outcome).toEqual({});
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toEqual(stalled);
  });

  it('never times a stream that already opened when a connection is freed later', async () => {
    const { held, outcome, respond } = await hold(6);
    respond(paused());
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toEqual({ status: 200 });
    await held[0]!.body!.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times every request where the transport has no connection limit', async () => {
    const { outcome } = await hold();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(outcome).toEqual(stalled);
  });
});
