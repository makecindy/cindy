import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockAgent } from 'undici';
import { TELEGRAM_DOWNLOAD_CHUNK_BYTES as chunk } from '@cindy/slack-hook-protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTelegramDownload } from '../telegramDownloadCore';

const wait = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:timers/promises')>(), setTimeout: wait,
}));

let dir: string;
let proxy: MockAgent;
beforeEach(async () => {
  wait.mockClear();
  proxy = new MockAgent();
  proxy.disableNetConnect();
  dir = await mkdtemp(join(tmpdir(), 'cindy-file-parts-'));
});
afterEach(async () => {
  await proxy.close();
  await rm(dir, { recursive: true, force: true });
});

function setup(bytes: Buffer) {
  const target = join(dir, 'out.bin');
  const ref = { id: randomUUID(), size: bytes.length };
  const digest = createHash('sha256').update(bytes).digest('hex');
  const auth = vi.fn(async () => randomUUID());
  const read = createTelegramDownload('wss://hook.test/ws', auth, () => true, async () => proxy, true);
  const route = (offset: number) => proxy.get('https://hook.test').intercept({
    path: '/telegram/task-file', method: 'POST', body: JSON.stringify({ requestId: 'task', id: ref.id, offset }),
  });
  const reply = (offset: number, data: Buffer, extra: Record<string, string> = {}) =>
    route(offset).reply(200, data, { headers: {
      'content-length': String(Math.min(chunk, bytes.length - offset)), 'x-cindy-size': String(bytes.length),
      'x-cindy-offset': String(offset), 'x-cindy-sha256': digest, ...extra,
    } });
  const run = (signal?: AbortSignal) => read('task', ref, target, signal);
  return { target, route, reply, run, auth };
}

it('polls preparation and overwrites only an interrupted part, preserving the hash of completed parts', async () => {
  const bytes = Buffer.alloc(chunk + 7, 118);
  bytes.write('trailer', chunk);
  const f = setup(bytes);
  f.route(0).reply(202, '', { headers: { 'content-length': '0', 'retry-after': '2' } });
  f.reply(0, bytes.subarray(0, chunk));
  f.reply(chunk, Buffer.from('junk'));
  f.route(chunk).replyWithError(Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' }));
  f.reply(chunk, bytes.subarray(chunk));
  await f.run();
  proxy.assertNoPendingInterceptors();
  expect(f.auth).toHaveBeenCalledTimes(5);
  expect(wait.mock.calls.map(call => call.at(0))).toEqual([2000, 500, 1000]);
  expect((await readFile(f.target)).equals(bytes)).toBe(true);
  expect(await readdir(dir)).toEqual(['out.bin']);
});

it.each([
  ['x-cindy-offset', '1'],
  ['x-cindy-size', '8'],
  ['x-cindy-sha256', 'invalid'],
  ['content-length', '4'],
])('rejects incorrect %s without retrying', async (header, value) => {
  const bytes = Buffer.from('abc');
  const f = setup(bytes);
  f.reply(0, bytes, { [header]: value });
  await expect(f.run()).rejects.toThrow('REJECTED');
  expect(wait).not.toHaveBeenCalled();
  expect(await readdir(dir)).toEqual([]);
});

it('rejects a different file identity on the final part and never publishes partial output', async () => {
  const bytes = Buffer.alloc(chunk + 1, 88);
  const f = setup(bytes);
  f.reply(0, bytes.subarray(0, chunk));
  f.reply(chunk, bytes.subarray(chunk), { 'x-cindy-sha256': 'a'.repeat(64) });
  await expect(f.run()).rejects.toThrow('REJECTED');
  expect(await readdir(dir)).toEqual([]);
});

it('checks the completed digest even if the server sent consistent metadata', async () => {
  const f = setup(Buffer.from('abc'));
  f.reply(0, Buffer.from('xyz'));
  await expect(f.run()).rejects.toThrow('INCOMPLETE');
  expect(await readdir(dir)).toEqual([]);
});

it('bounds retries on temporary failures and stops immediately on revoked access', async () => {
  const f = setup(Buffer.from('abc'));
  f.route(0).reply(504, '').times(4);
  await expect(f.run()).rejects.toThrow('UNAVAILABLE');
  expect(wait).toHaveBeenCalledTimes(3);
  f.route(0).reply(401, '');
  await expect(f.run()).rejects.toThrow('REJECTED');
  expect(wait).toHaveBeenCalledTimes(3);
  expect(await readdir(dir)).toEqual([]);
});

it('stops before the next poll on cancellation', async () => {
  const cancel = new AbortController();
  const f = setup(Buffer.from('abc'));
  f.route(0).reply(202, '', { headers: { 'content-length': '0' } });
  wait.mockImplementationOnce(async () => { cancel.abort(); });
  await expect(f.run(cancel.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(f.auth).toHaveBeenCalledTimes(1);
  expect(await readdir(dir)).toEqual([]);
});
