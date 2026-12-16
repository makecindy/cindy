import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { createFilePreviewQueue } from '@/session/filePreviewQueue';
import { loadFileThumbnail, __testing } from '@/session/fileThumbnails';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';

const disk = vi.hoisted(() => new Map<string, number>());
vi.mock('expo-file-system', () => ({
  Directory: class { create() {} },
  File: class {
    uri: string;
    constructor(_dir: unknown, name: string) { this.uri = 'file:///' + name; }
    get exists() { return disk.has(this.uri); }
    write(data: Uint8Array) { disk.set(this.uri, data[0]!); }
  },
  Paths: { cache: {} },
}));
vi.mock('@/session/fileBrowserActions', () => ({
  base64ToUint8Array: (text: string) => Buffer.from(text, 'base64'),
}));

it('drops only abandoned queued reads and lets another caller use a shared read', async () => {
  const queue = createFilePreviewQueue(1);
  let finish!: (value: string) => void;
  const first = queue.load('a', undefined, () => new Promise(resolve => { finish = resolve; }));
  await Promise.resolve();
  const page = new AbortController();
  const stale = vi.fn(async () => 'stale');
  const shared = vi.fn(async () => 'shared');
  const b = queue.load('b', page.signal, stale);
  const c = queue.load('c', page.signal, shared);
  const other = queue.load('c', undefined, stale);
  page.abort();
  finish('done');
  expect(await Promise.all([first, b, c, other])).toEqual(['done', null, 'shared', 'shared']);
  expect(stale).not.toHaveBeenCalled();
  expect(shared).toHaveBeenCalledTimes(1);
  expect(queue.inflight.size).toBe(0);
  expect(await queue.load('b', undefined, async () => 'fresh')).toBe('fresh');
});

it('serves a disk thumbnail while all three remote slots are busy', async () => {
  disk.clear();
  __testing.cache.clear();
  const release = Promise.withResolvers<void>();
  const thumbnail = vi.fn().mockResolvedValueOnce({ ok: true, mimeType: 'image/webp', dataBase64: 'AQ==' })
    .mockImplementation(() => release.promise.then(() => ({ ok: false })));
  const maker = { fileBrowser: { cacheScope: 'scope', thumbnail } } as unknown as MobileMakerTransport;
  const read = (path: string) => loadFileThumbnail(maker, '/repo', path, 1);
  const saved = await read('local.png');
  expect(disk.get(saved!)).toBe(1);
  __testing.cache.clear();
  thumbnail.mockClear();
  const pending = ['a', 'b', 'c', 'queued'].map(read);
  await setImmediate();
  const hit = read('local.png');
  const result = await Promise.race([hit, setImmediate()]);
  const started = thumbnail.mock.calls.length;
  release.resolve();
  await Promise.all([...pending, hit]);
  expect(started).toBe(3);
  expect(result).toBe(saved);
  expect(thumbnail).toHaveBeenCalledTimes(4);
});

it.each(['pending', 'memory', 'disk'])('keeps thumbnail sources separate for %s hits', async mode => {
  disk.clear();
  __testing.cache.clear();
  function source(scope: string, marker: number) {
    const thumbnail = vi.fn(async () => ({
      ok: true, mimeType: 'image/webp', dataBase64: Buffer.from([marker]).toString('base64'),
    }));
    const maker = { fileBrowser: { cacheScope: scope, thumbnail } } as unknown as MobileMakerTransport;
    return { thumbnail, read: () => loadFileThumbnail(maker, '/work', 'shared.png', 123) };
  }
  const a = source('alpha', 1);
  const b = source('beta', 2);
  const first = a.read();
  if (mode !== 'pending') await first;
  if (mode === 'disk') __testing.cache.clear();
  const [left, right] = await Promise.all([first, b.read()]);
  expect(disk.get(left!)).toBe(1);
  expect(disk.get(right!)).toBe(2);
  expect(await a.read()).toBe(left);
  expect(a.thumbnail).toHaveBeenCalledTimes(1);
  expect(b.thumbnail).toHaveBeenCalledTimes(1);
});
