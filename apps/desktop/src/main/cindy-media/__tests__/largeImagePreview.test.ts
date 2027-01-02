import sharp from 'sharp';
import { assert, expect, it, vi } from 'vitest';
import {
  composerImagePreviewUrl, isLargeImage, LARGE_IMAGE_MAX_PIXELS, parseComposerImagePreview,
} from '../../../shared/composerImagePreview';
import { createLargeImagePreviews, type LargeImageRenderer } from '../largeImagePreview';
import { renderLargeImage, type LargeImageResult } from '../largeImageProcess';

const url = 'cindy-media://blobs/' + 'a'.repeat(64) + '.jpg';
const bytes = Buffer.from('image');
const pixels = 12884 * 23635;
const success = { thumb: Buffer.from('t'), hover: Buffer.from('h'), fit: Buffer.from('f') };
const fresh = () => false;
const plenty = () => 16 * 1024 ** 3;

it.each([
  [2500, 4800, false],
  [4096, 4095, false],
  [4096, 4096, true],
  [4096, 4097, true],
  [4000, 7500, true],
  [8192, 4096, true],
] as const)('selects the large preview for %ix%i at or above 16,777,216 pixels', (width, height, expected) => {
  expect(isLargeImage({ width, height })).toBe(expected);
});

it('validates local URLs and tile bounds', () => {
  const kind = { level: 0, x: 12, y: 15, columns: 4, rows: 3 };
  expect(parseComposerImagePreview(composerImagePreviewUrl(url, kind))).toEqual({ source: url, kind });
  for (const value of ['detail-0-0-0-5-1', 'detail-13-0-0-2-2', 'detail-0--1-0-1-1', 'fit&more=1', 'fit#x']) {
    expect(parseComposerImagePreview(url + '?composer-preview=' + value)).toBeNull();
  }
  expect(parseComposerImagePreview(url.replace('blobs', 'other') + '?composer-preview=fit')).toBeNull();
});

it('shares one request across scales and only cancels when all observers leave', async () => {
  const gate = Promise.withResolvers<LargeImageResult>();
  const render = vi.fn<LargeImageRenderer>(() => gate.promise);
  const previews = createLargeImagePreviews(render, plenty);
  const a = new AbortController();
  const b = new AbortController();
  const one = previews.request(url, 'thumb', bytes, pixels, () => a.signal.aborted, a.signal);
  const two = previews.request(url, 'fit', bytes, pixels, () => b.signal.aborted, b.signal);
  await Promise.resolve();
  a.abort();
  expect(render).toHaveBeenCalledTimes(1);
  expect(render.mock.calls[0][1].aborted).toBe(false);
  gate.resolve(success);
  await one;
  expect(await two).toEqual(success.fit);
  expect(previews.get(url, '1')).toEqual(success.hover);
});

it('schedules only one large decode at a time, skips cancelled entries and frees a running slot', async () => {
  const render = vi.fn<LargeImageRenderer>((_, signal) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve(null));
  }));
  const previews = createLargeImagePreviews(render, plenty);
  const a = new AbortController();
  const b = new AbortController();
  const one = previews.request('a', '1', bytes, pixels, fresh, a.signal);
  const two = previews.request('b', '1', bytes, pixels, fresh, b.signal);
  await Promise.resolve();
  expect(render).toHaveBeenCalledTimes(1);
  b.abort();
  a.abort();
  await Promise.all([one, two]);
  expect(render.mock.calls[0][1].aborted).toBe(true);
  expect(render).toHaveBeenCalledTimes(1);
  render.mockResolvedValueOnce(success);
  expect(await previews.request('a', 'fit', bytes, pixels, fresh, new AbortController().signal)).toEqual(success.fit);
});

it('bounds memory and backs off failed decodes without keeping a stale profile result', async () => {
  const render = vi.fn<LargeImageRenderer>().mockRejectedValueOnce(new Error('failed')).mockResolvedValue(success);
  const signal = new AbortController().signal;
  const low = createLargeImagePreviews(render, () => 512 * 1024 ** 2);
  expect(await low.request(url, '1', bytes, pixels, fresh, signal)).toBeFalsy();
  const previews = createLargeImagePreviews(render, plenty);
  expect(await previews.request(url, '1', bytes, LARGE_IMAGE_MAX_PIXELS + 1, fresh, signal)).toBeFalsy();
  expect(render).not.toHaveBeenCalled();
  expect(await previews.request(url, '1', bytes, pixels, fresh, signal)).toBeFalsy();
  expect(await previews.request(url, 'fit', bytes, pixels, fresh, signal)).toBeFalsy();
  expect(render).toHaveBeenCalledTimes(1);
  expect(await previews.request('other', 'fit', bytes, pixels, () => true, signal)).toBeFalsy();
  expect(previews.get('other', 'fit')).toBeUndefined();
});

it('preserves transparent pixels and rejects animation in the isolated renderer', async () => {
  const bytes = await sharp({ create: { width: 640, height: 320, channels: 4, background: '#aa550080' } })
    .png().toBuffer();
  const result = await renderLargeImage({ bytes, memoryLimit: 1024 ** 3 });
  assert(result !== 'original');
  for (const image of [result.thumb, result.hover, result.fit]) {
    const { data, info } = await sharp(image).raw().toBuffer({ resolveWithObject: true });
    expect(info.channels).toBe(4);
    expect(data[3]).toBe(128);
  }
  const animated = await sharp(Buffer.concat([Buffer.alloc(768), Buffer.alloc(768, 255)]), {
    raw: { width: 16, height: 32, pageHeight: 16, channels: 3 },
  }).webp({ delay: [100, 100] }).toBuffer();
  await expect(renderLargeImage({ bytes: animated, memoryLimit: 1024 ** 3 })).rejects.toThrow('Unsupported large image');
});

it('decodes once into three bounded previews and crops rotated edge tiles in source coordinates', async () => {
  const input = await sharp({ create: { width: 2400, height: 1200, channels: 3, background: '#987654' } })
    .jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const request = { bytes: input, memoryLimit: 1024 ** 3 };
  const result = await renderLargeImage(request);
  assert(result !== 'original');
  for (const [image, height] of [[result.thumb, 256], [result.hover, 1024], [result.fit, 2048]] as const) {
    expect(await sharp(image).metadata()).toMatchObject({ format: 'webp', width: height / 2, height });
  }
  const detail = { level: 0, x: 2, y: 4, columns: 1, rows: 1 };
  const edge = await renderLargeImage({ ...request, detail });
  assert(edge !== 'original');
  expect(await sharp(edge.fit).metadata()).toMatchObject({ width: 176, height: 352 });
  await expect(renderLargeImage({ ...request, detail: { ...detail, x: 3 } })).rejects.toThrow('Empty image region');
});

it('reserves system memory and retries the same JPEG tile immediately when the budget recovers', async () => {
  const mib = 1024 ** 2;
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc2]);
  const detail = { level: 0, x: 11, y: 22, columns: 3, rows: 2 };
  const render = vi.fn<LargeImageRenderer>().mockResolvedValueOnce('insufficient-memory').mockResolvedValue(success);
  let available = 767 * mib;
  const previews = createLargeImagePreviews(render, () => available);
  const request = () => previews.request('tile', detail, jpeg, pixels, fresh, new AbortController().signal);
  expect(await request()).toBeFalsy();
  expect(render).not.toHaveBeenCalled();
  available = 2048 * mib;
  expect(await request()).toBeFalsy();
  expect(render.mock.calls[0][0].memoryLimit).toBe((2048 - 512) * mib);
  available = 3422 * mib;
  expect(await request()).toEqual(success.fit);
  expect(render.mock.calls[1][0]).toEqual({ bytes: jpeg, detail, memoryLimit: (3422 - 512) * mib });
  expect(await request()).toEqual(success.fit);
  expect(render).toHaveBeenCalledTimes(2);
});

it('keeps the original full-decode guard for other formats and caps an abundant JPEG budget', async () => {
  const mib = 1024 ** 2;
  let available = 1024 * mib;
  const render = vi.fn<LargeImageRenderer>().mockResolvedValue(success);
  const previews = createLargeImagePreviews(render, () => available);
  const signal = new AbortController().signal;
  expect(await previews.request('png', 'fit', bytes, pixels, fresh, signal)).toBeFalsy();
  expect(render).not.toHaveBeenCalled();
  available = plenty();
  const jpeg = Buffer.from([0xff, 0xd8]);
  expect(await previews.request('jpg', 'thumb', jpeg, pixels, fresh, signal)).toEqual(success.thumb);
  expect(render.mock.calls[0][0].memoryLimit).toBe(256 * mib + 8 * pixels);
  expect(await previews.request('png', 'fit', bytes, pixels, fresh, signal)).toEqual(success.fit);
});

it('releases queued byte reservations immediately without freeing an active decode prematurely', async () => {
  const gate = Promise.withResolvers<LargeImageResult>();
  const render = vi.fn<LargeImageRenderer>().mockReturnValueOnce(gate.promise).mockResolvedValue(success);
  const previews = createLargeImagePreviews(render, plenty);
  const input = Buffer.alloc(17 * 1024 ** 2);
  const controllers = Array.from({ length: 8 }, () => new AbortController());
  const request = (index: number) => previews.request(String(index), 'fit', input, pixels, fresh, controllers[index].signal);
  const first = request(0);
  const queued = controllers.slice(1, 7).map((_, index) => request(index + 1));
  await Promise.resolve();
  expect(request(7)).toBeNull();
  for (const controller of controllers.slice(1, 7)) controller.abort();
  const replacement = request(7);
  expect(replacement).not.toBeNull();
  expect(await Promise.all(queued)).toEqual(Array(6).fill(undefined));
  controllers[0].abort();
  expect(render.mock.calls[0][1].aborted).toBe(true);
  expect(render).toHaveBeenCalledTimes(1);
  gate.resolve(success);
  expect(await first).toBeUndefined();
  expect(await replacement).toEqual(success.fit);
  expect(render).toHaveBeenCalledTimes(2);
  expect(previews.get('0', 'fit')).toBeUndefined();
});

it('keeps independent subscriptions even when two requests share a stale predicate', async () => {
  const gate = Promise.withResolvers<LargeImageResult>();
  const render = vi.fn<LargeImageRenderer>(() => gate.promise);
  const previews = createLargeImagePreviews(render, plenty);
  const a = new AbortController();
  const b = new AbortController();
  const first = previews.request(url, 'thumb', bytes, pixels, fresh, a.signal);
  const second = previews.request(url, 'fit', bytes, pixels, fresh, b.signal);
  await Promise.resolve();
  a.abort();
  expect(render.mock.calls[0][1].aborted).toBe(false);
  gate.resolve(success);
  expect(await first).toBeUndefined();
  expect(await second).toEqual(success.fit);
});

it('never returns passthrough bytes for a detail tile or below the full decode budget', async () => {
  const render = vi.fn<LargeImageRenderer>().mockResolvedValue('original');
  const jpeg = Buffer.from([0xff, 0xd8]);
  const signal = new AbortController().signal;
  const low = createLargeImagePreviews(render, () => 900 * 1024 ** 2);
  expect(await low.request('low', 'fit', jpeg, pixels, fresh, signal)).toBeUndefined();
  const previews = createLargeImagePreviews(render, plenty);
  const tile = { x: 0, y: 0, columns: 1, rows: 1, level: 0 };
  expect(await previews.request('tile', tile, jpeg, pixels, fresh, signal)).toBeUndefined();
  expect(await previews.request('hdr', 'fit', jpeg, pixels, fresh, signal)).toEqual({ original: jpeg });
  expect(previews.get('hdr', 'fit')).toBeUndefined();
});
