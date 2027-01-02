import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { FILE_PEER_RANGE_BYTES as MB } from '@cindy/device-link';
import { parseRangeHeader } from '../../httpRange';
import { createMediaTransfer, type MediaTransferPorts } from '../mediaTransfer';
import { continuePartialDownload, finishCloudDownload, isResumableDownload } from '../partialDownloadCore';
import { createVideoRangeCache, videoCacheKey } from '../remoteVideoCacheCore';

const size = 4 * MB + 5;
const media = { size, mimeType: 'application/zip', version: 'a'.repeat(64), ossKey: '' };
const source = Buffer.alloc(size);
for (let i = 0; i < size; i++) source[i] = i % 251;
const key = videoCacheKey('owner', 'device', 'archive', media, true)!;
let root: string;
const cache = (check = () => {}) => createVideoRangeCache(root, key, size, check, vi.fn());
const staged = async (bytes: Buffer) => {
  const file = path.join(root, 'staged');
  await fs.writeFile(file, bytes);
  return file;
};
const respond = (header: string | null, requests: (string | null)[]) => {
  requests.push(header);
  const range = parseRangeHeader(header, size);
  if (range?.kind !== 'range') return new Response(source, { headers: { 'content-length': String(size) } });
  return new Response(source.subarray(range.start, range.end + 1), { status: 206,
    headers: { 'content-range': `bytes ${range.start}-${range.end}/${size}` } });
};

beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'partial-download-')); });
afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(root, { recursive: true, force: true });
});

it('keeps parts of any file for downloads while playback still reads only videos', () => {
  expect(videoCacheKey('owner', 'device', 'archive', media)).toBeUndefined();
  const video = { ...media, mimeType: 'video/mp4' };
  expect(videoCacheKey('owner', 'device', 'movie', video, true)).toBe(videoCacheKey('owner', 'device', 'movie', video));
  expect(isResumableDownload(media)).toBe(true);
  expect(isResumableDownload({ ...media, size: MB })).toBe(false);
  expect(isResumableDownload({ ...video, size: MB })).toBe(true);
  expect(isResumableDownload({ ...media, version: undefined })).toBe(false);
});

it('fetches only what is missing after a cancelled download, even in a later session', async () => {
  const received = 2 * MB + 100;
  expect(await cache().adopt(await staged(source.subarray(0, received)), received)).toBe(true);
  const requests: (string | null)[] = [];
  const progress: number[] = [];
  const done = await finishCloudDownload(cache(), media, {
    check: () => {}, open: async range => respond(range, requests), onProgress: loaded => progress.push(loaded),
  });
  expect(requests).toEqual([`bytes=${received}-${size - 1}`]);
  expect((await fs.readFile(done.path)).equals(source)).toBe(true);
  expect(progress.at(-1)).toBe(size);
  await done.dispose();
});

it('keeps nothing below one range and nothing once the account has changed', async () => {
  expect(await cache().adopt(await staged(source.subarray(0, MB - 1)), MB - 1)).toBe(false);
  await expect(cache(() => { throw new Error('FILE_PEER_CANCELLED'); }).adopt(await staged(source), size)).rejects.toThrow('FILE_PEER_CANCELLED');
  expect((await fs.readdir(root)).filter(name => name !== 'staged')).toEqual([]);
});

it('continues a dropped cloud download from the bytes it already stored', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const requests: (string | null)[] = [];
  let dropped = false;
  const pending = finishCloudDownload(cache(), media, {
    check: () => {},
    open: async range => {
      if (dropped) return respond(range, requests);
      dropped = true;
      requests.push(range);
      let sent = 0;
      return new Response(new ReadableStream({
        pull(controller) {
          if (sent === 3 * MB) controller.error(new Error('network'));
          else controller.enqueue(source.subarray(sent, sent += MB));
        },
      }), { headers: { 'content-length': String(size) } });
    },
  });
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(requests).toHaveLength(2);
  });
  vi.useRealTimers();
  const done = await pending;
  expect(requests).toEqual([null, `bytes=${3 * MB}-${size - 1}`]);
  expect((await fs.readFile(done.path)).equals(source)).toBe(true);
  await done.dispose();
});

it('leaves the direct route to a fresh download when nothing was kept, and gives up on it when it is gone', async () => {
  const open = vi.fn(async () => null);
  expect(await continuePartialDownload(cache(), media, { check: () => {}, open })).toBeNull();
  expect(open).not.toHaveBeenCalled();
  await cache().adopt(await staged(source.subarray(0, MB)), MB);
  expect(await continuePartialDownload(cache(), media, { check: () => {}, open })).toBeNull();
  expect(open).toHaveBeenCalledOnce();
});

it('stops at once when the user cancels while it continues', async () => {
  await cache().adopt(await staged(source.subarray(0, MB)), MB);
  const abort = new AbortController();
  const open = vi.fn(async () => { abort.abort(); throw new Error('network'); });
  await expect(continuePartialDownload(cache(), media, {
    signal: abort.signal, open,
    check: () => { if (abort.signal.aborted) throw new Error('FILE_PEER_CANCELLED'); },
  })).rejects.toThrow('FILE_PEER_CANCELLED');
  expect(open).toHaveBeenCalledOnce();
});

it('gives up on a cloud download whose storage never answers', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const storage = vi.fn(() => new Promise<Response>(() => {}));
  const { openMediaStream } = createMediaTransfer({
    fetch: storage,
    deviceLinkApiFetch: async () => ({ getUrl: 'https://storage.example/archive' }),
    requireAppCapability: () => {},
  } as unknown as MediaTransferPorts);
  let failure: unknown;
  void finishCloudDownload(cache(), media, {
    check: () => {}, open: range => openMediaStream('cindy/device-link/user/archive', range ?? undefined),
  }).catch(error => { failure = error; });
  for (const attempts of [1, 2, 3]) {
    await vi.waitFor(() => expect(storage).toHaveBeenCalledTimes(attempts));
    await vi.advanceTimersByTimeAsync(12_000 + attempts * 1_000);
  }
  expect(failure).toMatchObject({ code: 'OSS_DOWNLOAD_STALLED' });
});
