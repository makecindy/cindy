import { mkdtemp, open, readFile, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createVideoPreviewCache } from '../mobileVideoPreview.js';
import { readFileVersion } from '../fileVersion.js';

function movie(size = 5 * 1024 * 1024, seconds = 15, v1 = false) {
  const data = Buffer.alloc(size);
  data.writeUInt32BE(16, 0);
  data.write('ftyp', 4);
  data.writeUInt32BE(64, 16);
  data.write('moov', 20);
  data.writeUInt32BE(56, 24);
  data.write('mvhd', 28);
  data[32] = v1 ? 1 : 0;
  data.writeUInt32BE(1000, v1 ? 52 : 44);
  if (v1) data.writeBigUInt64BE(BigInt(seconds * 1000), 56);
  else data.writeUInt32BE(seconds * 1000, 48);
  return data;
}

let dir: string, file: FileHandle, path: string;
const start = { mediaStart: 'video', playbackPreview: 'mobile' };
async function source(scope = 'a') {
  const st = await file.stat();
  const { version } = await readFileVersion(file, path, st);
  return { path, file, size: st.size, version, scope };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'preview-test-'));
  path = join(dir, 'source.mp4');
  await writeFile(path, movie());
  file = await open(path, 'r');
});

afterEach(async () => {
  vi.useRealTimers();
  await file.close();
  await rm(dir, { recursive: true, force: true });
});

it('shares an in-progress conversion only for the same owner, rendition and source', async () => {
  const data = movie(200_000, 15, true);
  const encoder = vi.fn(async (input: string, output: string) => {
    expect((await readFile(input)).equals(movie())).toBe(true);
    await writeFile(output, data);
  });
  const preview = createVideoPreviewCache(encoder);
  const src = await source();
  const first = preview(start, src);
  const second = preview(start, src);
  expect(await preview(start, { ...src, scope: 'b' })).toBeUndefined();
  const result = await first;
  expect(result?.bytes.equals(data)).toBe(true);
  expect(result?.version).toMatch(/^[0-9a-f]{64}$/);
  expect(result?.version).not.toBe(src.version);
  expect(await second).toBe(result);
  const range = { playbackRange: {}, playbackPreview: 'mobile' };
  expect(await preview(range, src)).toBe(result);
  expect(await preview(range, { ...src, scope: 'b' })).toBeUndefined();
  expect(await preview({ ...range, playbackPreview: 'compact' }, src)).toBeUndefined();
  expect(encoder).toHaveBeenCalledOnce();
  await expect(readFile(encoder.mock.calls[0]![0])).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await readFile(path)).equals(movie())).toBe(true);
});

it('does not re-encode on a range miss or after expiry', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const encoder = vi.fn(async (_input: string, output: string) => writeFile(output, movie(200_000)));
  const preview = createVideoPreviewCache(encoder);
  const src = await source();
  expect(await preview(start, src)).toBeDefined();
  vi.advanceTimersByTime(600_001);
  expect(await preview({ playbackRange: {}, playbackPreview: 'mobile' }, src)).toBeUndefined();
  expect(encoder).toHaveBeenCalledOnce();
});

it('skips unsupported, malformed, long, low-rate and small inputs', async () => {
  const encoder = vi.fn();
  const preview = createVideoPreviewCache(encoder);
  expect(await createVideoPreviewCache(undefined)(start, await source())).toBeUndefined();
  expect(await preview({ ...start, playbackPreview: 'other' }, await source())).toBeUndefined();
  for (const bytes of [Buffer.alloc(5 << 20), movie(5 << 20, 0), movie(5 << 20, 151), movie(5 << 20, 90), movie(2048)]) {
    await writeFile(path, bytes);
    expect(await preview(start, await source())).toBeUndefined();
  }
  expect(encoder).not.toHaveBeenCalled();
});

it('falls back on encoder failure or bad output and rejects source changes', async () => {
  const src = await source();
  const failed = createVideoPreviewCache(async () => { throw new Error('unavailable'); });
  expect(await failed(start, src)).toBeUndefined();
  for (const bytes of [movie(180_000, 12), movie(4 << 20), Buffer.alloc(4096)]) {
    const preview = createVideoPreviewCache(async (_, out) => writeFile(out, bytes));
    expect(await preview(start, src)).toBeUndefined();
  }
  const changed = createVideoPreviewCache(async (_, out) => {
    await writeFile(out, movie(200_000));
    await writeFile(path, movie(6 << 20));
  });
  await expect(changed(start, src)).rejects.toThrow('FILE_PEER_CHANGED');
});

it('preserves four active streams, refreshes the lease and makes room after the playback window', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const preview = createVideoPreviewCache(async (_, out) => writeFile(out, movie(200_000)));
  for (const scope of ['a', 'b', 'c', 'd']) expect(await preview(start, await source(scope))).toBeDefined();
  expect(await preview(start, await source('e'))).toBeUndefined();
  vi.advanceTimersByTime(500_000);
  const range = { playbackRange: {}, playbackPreview: 'mobile' };
  const first = await preview(range, await source('a'));
  expect(first).toBeDefined();
  expect(await preview(start, await source('e'))).toBeDefined();
  expect(await preview(range, await source('b'))).toBeUndefined();
  vi.advanceTimersByTime(100_001);
  expect(await preview(range, await source('a'))).toBe(first);
});
