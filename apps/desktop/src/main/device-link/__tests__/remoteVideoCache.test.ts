import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FILE_PEER_RANGE_BYTES, sharedTaskHostPeer } from '@cindy/device-link';
import { parseRangeHeader } from '../../httpRange';
import { cachedVideoResponse } from '../cachedVideoResponseCore';
import { createVideoRangeCache, videoCacheKey } from '../remoteVideoCacheCore';
import { stageVideoFile } from '../remoteVideoCache';

const size = FILE_PEER_RANGE_BYTES * 2 + 123;
const media = { size, mimeType: 'video/mp4', version: 'a'.repeat(64), ossKey: '' };
const key = videoCacheKey('owner', 'device', 'movie', media)!;
let root: string;
const cache = (check = () => {}) => createVideoRangeCache(root, key, size, check, vi.fn());
const source = Buffer.alloc(size);
for (let i = 0; i < size; i++) source[i] = i % 251;

beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'video-ranges-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

it('separates owners, devices, urls, versions and relay objects and skips shared or unidentified videos', () => {
  const relay = { ...media, version: undefined, ossKey: 'object-id' };
  expect(new Set([key, videoCacheKey('other', 'device', 'movie', media),
    videoCacheKey('owner', 'second', 'movie', media), videoCacheKey('owner', 'device', 'other', media),
    videoCacheKey('owner', 'device', 'movie', { ...media, version: 'b'.repeat(64) }),
    videoCacheKey('owner', 'device', 'movie', relay),
    videoCacheKey('owner', 'device', 'movie', { ...relay, ossKey: 'other' })]).size).toBe(7);
  expect(videoCacheKey('owner', sharedTaskHostPeer('s', 'device'), 'movie', media)).toBeUndefined();
  expect(videoCacheKey('owner', 'device', 'movie', { ...media, version: undefined })).toBeUndefined();
  expect(videoCacheKey('owner', 'device', 'movie', { ...media, mimeType: 'audio/mp4' })).toBeUndefined();
});

it('reads a file saved by another card in bounded chunks and keeps presentation variants separate', async () => {
  const url = 'xdt-file://open?path=%2Fwork%2Ffilm+1.mp4';
  const identity = videoCacheKey('owner', 'device', url, media)!;
  for (const alias of ['xdt-file:///work/film%201.mp4', 'xdt-file://local/?path=%2Fwork%2Ffilm%201.mp4&maxBytes=9000000'])
    expect(videoCacheKey('owner', 'device', alias, media)).toBe(identity);
  for (const extra of ['&sessionId=x', '&thumbnail=1', '&path=other', '\\0videoCompat=mobile'])
    expect(videoCacheKey('owner', 'device', url + extra, media)).not.toBe(identity);
  const file = path.join(root, 'complete');
  await fs.writeFile(file, source);
  const existing = createVideoRangeCache(root, identity, size, () => {}, vi.fn(),
    { get: async () => file, put: vi.fn() });
  expect((await existing.next(0, size - 1)).bytes?.length).toBe(FILE_PEER_RANGE_BYTES);
  const fetch = vi.fn(async () => null);
  expect((await existing.read(9, size - 1, fetch))?.equals(source.subarray(9))).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
  await fs.truncate(file, 1);
  expect(await existing.read(0, 3, fetch)).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('fills only gaps after a seek, including missing or truncated blocks', async () => {
  const first = cache();
  await first.store(11, source.subarray(11, 28));
  await first.store(56, source.subarray(56, 98));
  const fetch = vi.fn(async (start: number, end: number) => source.subarray(start, end + 1));
  const replay = cache();
  expect(await replay.read(0, 99, fetch)).toEqual(source.subarray(0, 100));
  expect(fetch.mock.calls).toEqual([[0, 10], [28, 55], [98, 99]]);
  await fs.truncate(path.join(root, 'video-' + key + '-11-27.bin'), 1);
  await fs.rm(path.join(root, 'video-' + key + '-56-97.bin'));
  fetch.mockClear();
  expect(await replay.read(0, 99, fetch)).toEqual(source.subarray(0, 100));
  expect(fetch.mock.calls).toEqual([[11, 27], [56, 97]]);
});

it('does not serve or publish data after the owning scope is revoked', async () => {
  let valid = true;
  const current = cache(() => { if (!valid) throw new Error('revoked'); });
  await current.store(0, source.subarray(0, 16));
  await expect(current.read(16, 31, async () => {
    valid = false;
    return source.subarray(16, 32);
  })).rejects.toThrow('revoked');
  await expect(current.next(0, 15)).rejects.toThrow('revoked');
  expect(await cache().next(16, 31)).toEqual({ end: 31 });
});

it('continues streaming without disk access', async () => {
  const blocked = path.join(root, 'blocked');
  await fs.writeFile(blocked, '');
  const disk = createVideoRangeCache(blocked, key, size, () => {}, vi.fn());
  expect(await disk.read(1, 30, async () => source.subarray(1, 31))).toEqual(source.subarray(1, 31));
});

function relay() {
  return vi.fn(async (header: string | null) => {
    const range = parseRangeHeader(header, size);
    if (range?.kind === 'unsatisfiable') return new Response(null, { status: 416 });
    const start = range?.start ?? 0;
    const end = range?.end ?? size - 1;
    const headers = new Headers({ 'content-length': String(end - start + 1) });
    if (range) headers.set('content-range', 'bytes ' + start + '-' + end + '/' + size);
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = start; i <= end; i += 71234) controller.enqueue(source.subarray(i, Math.min(end + 1, i + 71234)));
        controller.close();
      },
    }), { status: range ? 206 : 200, headers });
  });
}

it('replays a relay video after reopening and reads arbitrary byte ranges without opening another stream', async () => {
  const open = relay();
  for (const range of [null, 'bytes=0-', 'bytes=910001-1710000', 'bytes=-555']) {
    const response = await cachedVideoResponse(cache(), size, media.mimeType, range, undefined, open);
    const expected = await relay()(range);
    expect(response.status).toBe(expected.status);
    expect(response.headers.get('content-range')).toBe(expected.headers.get('content-range'));
    expect(Buffer.from(await response.arrayBuffer()).equals(Buffer.from(await expected.arrayBuffer()))).toBe(true);
  }
  expect(open).toHaveBeenCalledTimes(1);
});

it('downloads only missing relay intervals and never stores a wrong Content-Range', async () => {
  const open = relay();
  const first = cache();
  await first.store(75, source.subarray(75, 102));
  const response = await cachedVideoResponse(cache(), size, media.mimeType, 'bytes=35-140', undefined, open);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(source.subarray(35, 141));
  expect(open.mock.calls).toEqual([['bytes=35-74'], ['bytes=102-140']]);
  const mismatch = await cachedVideoResponse(cache(), size, media.mimeType, 'bytes=200-249', undefined,
    () => open('bytes=199-248'));
  await mismatch.arrayBuffer();
  expect(await cache().next(200, 249)).toEqual({ end: 249 });
});

it.each(['before the first byte', 'after some bytes'])('stops staging a relay video that stalls %s and cleans up', async when => {
  const cancel = vi.fn();
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (when === 'after some bytes' && !sent) { sent = true; controller.enqueue(source.subarray(0, 10)); return; }
      return new Promise(() => {});
    },
    cancel,
  });
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'stage-stall-'));
  const tmpdir = vi.spyOn(os, 'tmpdir').mockReturnValue(temp);
  await expect(stageVideoFile(cache(), media, new Response(body, { status: 200 }), () => {}, undefined,
    { startMs: 20, stallMs: 20 })).rejects.toThrow('VIDEO_STAGE_STALLED').finally(() => tmpdir.mockRestore());
  expect(cancel).toHaveBeenCalled();
  tmpdir.mockRestore();
  expect(await fs.readdir(temp)).toEqual([]);
  await fs.rm(temp, { recursive: true, force: true });
});
