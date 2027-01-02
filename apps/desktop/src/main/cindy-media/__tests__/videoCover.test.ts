import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

const createThumbnailFromPath = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/never-used-here' },
  nativeImage: { createThumbnailFromPath },
}));

const { createVideoCoverLoader, videoCoverResponse } = await import('../videoCover');
const { loadVideoCover } = await import('../videoCover.desktop');

const platform = process.platform;
let dir: string;
let file: string;
const picture = (alpha: number) => ({
  isEmpty: () => false, toBitmap: () => Buffer.from([0, 0, 0, alpha]), toJPEG: () => Buffer.from('jpeg'),
});
const touch = (seconds: number) => fs.utimesSync(file, seconds, seconds);

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-cover-'));
  file = path.join(dir, 'clip.mp4');
  fs.writeFileSync(file, 'clip');
});
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });
afterEach(() => { Object.defineProperty(process, 'platform', { value: platform }); });

it('renders each version of a video once, even when it has no picture', async () => {
  touch(1);
  const render = vi.fn(async () => Buffer.from('one') as Buffer | null);
  const load = createVideoCoverLoader(render);
  expect(await Promise.all([load(file), load(file)])).toEqual([Buffer.from('one'), Buffer.from('one')]);
  expect(render).toHaveBeenCalledTimes(1);
  touch(2);
  render.mockResolvedValue(null);
  expect([await load(file), await load(file)]).toEqual([null, null]);
  expect(render).toHaveBeenCalledTimes(2);
});

it('tries again after a failure', async () => {
  const render = vi.fn(async () => Buffer.from('later')).mockRejectedValueOnce(new Error('busy'));
  const load = createVideoCoverLoader(render);
  await expect(load(file)).rejects.toThrow('busy');
  expect(await load(file)).toEqual(Buffer.from('later'));
});

it('answers with the picture, or without content so the card keeps its icon', async () => {
  const cover = await videoCoverResponse(async () => Buffer.from('jpeg'));
  expect([cover.status, cover.headers.get('content-type'), await cover.text()]).toEqual([200, 'image/jpeg', 'jpeg']);
  expect((await videoCoverResponse(async () => null)).status).toBe(422);
  expect((await videoCoverResponse(async () => { throw new Error('gone'); })).status).toBe(422);
});

it('does not take the file type icon macOS returns for unreadable videos as a cover', async () => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  touch(10);
  createThumbnailFromPath.mockResolvedValue(picture(0));
  expect(await loadVideoCover(file)).toBeNull();
  touch(11);
  createThumbnailFromPath.mockResolvedValue(picture(255));
  expect(await loadVideoCover(file)).toEqual(Buffer.from('jpeg'));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  touch(12);
  createThumbnailFromPath.mockResolvedValue(picture(0));
  expect(await loadVideoCover(file)).toEqual(Buffer.from('jpeg'));
});
