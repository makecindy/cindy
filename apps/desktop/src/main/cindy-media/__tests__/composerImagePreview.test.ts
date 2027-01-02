import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { resolveUserImageTileGeometry } from '@cindy/maker-shared/user-image-strip';
import sharp, { type Sharp } from 'sharp';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { composerImagePreviewUrl } from '../../../shared/composerImagePreview';
import { markMediaReload } from '../../../shared/mediaReload';
import * as thumbnails from '../../device-link/chatThumbnail';
import { readIccCicp, readPngHdrChunks } from '../../hdrAvatarToSdr';
import * as store from '../blobStore.desktop';
import { registerCindyMediaProtocolHandler } from '../cindyMediaProtocol';
import { renderLargeImage } from '../largeImageProcess';
import { createComposerPreviewRenderer } from '../composerPreviewClient';

const h = vi.hoisted(() => ({ dir: '', handle: vi.fn(), touch: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => h.dir }, protocol: { handle: h.handle } }));
vi.mock('../ledger', () => ({ touchBlob: h.touch }));

let handler: (request: Request) => Promise<Response>;

beforeEach(() => {
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'composer-preview-'));
  vi.clearAllMocks();
  registerCindyMediaProtocolHandler((input, options) => thumbnails.renderChatThumbnailSharp(input, options));
  handler = h.handle.mock.calls[0][1];
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(h.dir, { recursive: true, force: true });
});

async function fixture(width = 1920, height = width / 2) {
  const buffer = await sharp({
    create: { width, height, channels: 4, background: { r: 240, g: 80, b: 40, alpha: 0.5 } },
  }).png().toBuffer();
  const { url, hash } = await store.writeBlob({ buffer, mimeType: 'image/png' });
  return { buffer, url, hash, preview: composerImagePreviewUrl(url) };
}

function hdrFixture(name: string) {
  return fs.readFileSync(new URL(`../../__tests__/fixtures/hdr-avatar/${name}`, import.meta.url));
}

it.each([
  [4096, 4096],
  [4000, 7500],
  [12884, 23635],
])('keeps the original on its own route when a %ix%i preview fails', async (width, height) => {
  const { buffer } = await fixture(12, 8);
  vi.spyOn(os, 'freemem').mockReturnValue(16 * 1024 ** 3);
  const huge = Buffer.from(buffer);
  huge.writeUInt32BE(width, 16);
  huge.writeUInt32BE(height, 20);
  const { url } = await store.writeBlob({ buffer: huge, mimeType: 'image/png' });
  const large = vi.fn(async () => null);
  const ordinary = vi.fn(async () => null);
  registerCindyMediaProtocolHandler(ordinary, large);
  const serve = h.handle.mock.calls.at(-1)![1] as typeof handler;
  for (const kind of ['1', 'fit', 'thumb'] as const) {
    const response = await serve(new Request(composerImagePreviewUrl(url, kind)));
    expect(response.status).toBe(503);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.text()).toBe('');
  }
  expect(ordinary).not.toHaveBeenCalled();
  expect(large).toHaveBeenCalledTimes(1);
  expect(Buffer.from(await (await serve(new Request(url))).arrayBuffer())).toEqual(huge);
});

it('keeps reload marks out of preview parsing and the detail cache key', async () => {
  vi.spyOn(os, 'freemem').mockReturnValue(16 * 1024 ** 3);
  const { url } = await fixture(4096, 4096);
  const large = vi.fn(async () => ({
    fit: Buffer.from('fit'), hover: Buffer.from('hover'), thumb: Buffer.from('thumb'),
  }));
  registerCindyMediaProtocolHandler(undefined, large);
  const serve = h.handle.mock.calls.at(-1)![1] as typeof handler;
  const preview = composerImagePreviewUrl(url, 'thumb');
  expect(await (await serve(new Request(markMediaReload(preview)))).text()).toBe('thumb');
  const detail = { level: 0, x: 1, y: 2, columns: 2, rows: 1 };
  const tile = composerImagePreviewUrl(url, detail);
  for (const address of [markMediaReload(tile), markMediaReload(tile), tile]) {
    const response = await serve(new Request(address));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.text()).toBe('fit');
  }
  expect(large).toHaveBeenCalledTimes(2);
  expect(large).toHaveBeenLastCalledWith(expect.objectContaining({ detail }), expect.anything());
  expect((await serve(new Request(tile + '#other'))).status).toBe(403);
});

function largePng(kind: 'animated' | 'hdr') {
  function uint(value: number) {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32BE(value);
    return buffer;
  }
  function chunk(type: string, ...parts: Buffer[]) {
    const payload = Buffer.concat([Buffer.from(type), ...parts]);
    return Buffer.concat([uint(payload.length - 4), payload, uint(crc32(payload))]);
  }
  const size = uint(4096);
  const first = deflateSync(Buffer.alloc((512 + 1) * 4096));
  const frame = (sequence: number, edge: Buffer) =>
    chunk('fcTL', uint(sequence), edge, edge, uint(0), uint(0), Buffer.from([0, 1, 0, 10, 0, 0]));
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', size, size, Buffer.from([1, 0, 0, 0, 0])),
    ...kind === 'animated' ? [
      chunk('acTL', uint(2), uint(0)), frame(0, size), chunk('IDAT', first),
      frame(1, uint(1)), chunk('fdAT', uint(2), deflateSync(Buffer.from([0, 128]))),
    ] : [chunk('cICP', Buffer.from([9, 16, 0, 1])), chunk('IDAT', first)],
    chunk('IEND'),
  ]);
}

async function expectOriginalPreviews(buffer: Buffer, mimeType: string) {
  vi.spyOn(os, 'freemem').mockReturnValue(16 * 1024 ** 3);
  const { url } = await store.writeBlob({ buffer, mimeType });
  const ordinary = vi.fn(async () => null);
  registerCindyMediaProtocolHandler(ordinary, renderLargeImage);
  const serve = h.handle.mock.calls.at(-1)![1] as typeof handler;
  for (const kind of ['thumb', '1', 'fit'] as const) {
    const response = await serve(new Request(composerImagePreviewUrl(url, kind)));
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe(mimeType);
    expect(Buffer.from(await response.arrayBuffer()).equals(buffer)).toBe(true);
  }
  expect(ordinary).not.toHaveBeenCalled();
  const detail = composerImagePreviewUrl(url, { level: 0, x: 0, y: 0, columns: 1, rows: 1 });
  expect((await serve(new Request(detail))).status).toBe(503);
}

it.each(['animated', 'hdr'] as const)('preserves %s PNG bytes at the large image threshold', async kind => {
  const buffer = largePng(kind);
  await expectOriginalPreviews(buffer, 'image/png');
  const low = vi.spyOn(os, 'freemem').mockReturnValue(800 * 1024 ** 2);
  registerCindyMediaProtocolHandler(undefined, renderLargeImage);
  const serve = h.handle.mock.calls.at(-1)![1] as typeof handler;
  const { url } = await store.writeBlob({ buffer, mimeType: 'image/png' });
  const fit = composerImagePreviewUrl(url, 'fit');
  expect((await serve(new Request(fit))).status).toBe(503);
  low.mockReturnValue(1024 ** 3);
  expect((await serve(new Request(fit))).status).toBe(200);
});

it('keeps a two-frame WebP on a large canvas animated at every preview size', async () => {
  const raw = Buffer.concat([Buffer.alloc(768), Buffer.alloc(768, 255)]);
  const buffer = await sharp(raw, { raw: { width: 16, height: 32, pageHeight: 16, channels: 3 } })
    .webp({ delay: [100, 100] }).toBuffer();
  expect(buffer.toString('ascii', 12, 16)).toBe('VP8X');
  buffer.writeUIntLE(4095, 24, 3);
  buffer.writeUIntLE(4095, 27, 3);
  expect(await sharp(buffer).metadata()).toMatchObject({ width: 4096, height: 4096, pages: 2 });
  await expectOriginalPreviews(buffer, 'image/webp');
});

it('keeps the HDR ICC signal when a JPEG reaches the large image threshold', async () => {
  const input = await sharp(hdrFixture('pq-bt2100.jpg')).resize(4096, 4096, { fit: 'fill' })
    .keepIccProfile().jpeg().toBuffer();
  expect(readIccCicp((await sharp(input).metadata()).icc)?.transfer).toBe(16);
  await expectOriginalPreviews(input, 'image/jpeg');
});

it('preserves exact small image bytes and avoids both renderers for a small fit request', async () => {
  const { url, buffer } = await fixture(128, 80);
  const large = vi.fn(async () => null);
  const ordinary = vi.fn(async () => null);
  registerCindyMediaProtocolHandler(ordinary, large);
  const serve = h.handle.mock.calls.at(-1)![1] as typeof handler;
  for (const kind of ['1', 'fit', 'thumb'] as const) {
    const response = await serve(new Request(composerImagePreviewUrl(url, kind)));
    expect(Buffer.from(await response.arrayBuffer())).toEqual(buffer);
  }
  expect(large).not.toHaveBeenCalled();
  expect(ordinary).not.toHaveBeenCalled();
});

it('serves a bounded transparent composer preview and keeps the original bytes and identity', async () => {
  const { url, hash, preview, buffer } = await fixture();
  expect(store.parseBlobUrl(preview)).toBeNull();
  const response = await handler(new Request(preview));
  expect(response.status).toBe(200);
  expect(response.headers.get('Content-Type')).toBe('image/webp');
  expect(await sharp(Buffer.from(await response.arrayBuffer())).metadata()).toMatchObject({
    width: 1024, height: 512, hasAlpha: true,
  });
  expect(h.touch).toHaveBeenCalledWith(hash);
  const original = await handler(new Request(url));
  expect(original.headers.get('Content-Type')).toBe('image/png');
  expect(Buffer.from(await original.arrayBuffer()).equals(buffer)).toBe(true);
  expect((await handler(new Request(preview + '&extra=1'))).status).toBe(403);
});

it.each([
  [1600, 900, 1024, 576],
  [1920, 1080, 1024, 576],
  [1440, 900, 1024, 640],
  [1000, 420, 1000, 420],
  [900, 1600, 576, 1024],
])('keeps enough pixels for a %ix%i inline image at double display scale', async (width, height, expectedWidth, expectedHeight) => {
  const { preview } = await fixture(width, height);
  const response = await handler(new Request(preview));
  expect(await sharp(Buffer.from(await response.arrayBuffer())).metadata()).toMatchObject({
    width: expectedWidth, height: expectedHeight,
  });
});

it.each([16, 18])('serves original PNG bytes for a cICP-only HDR transfer %i', async (transfer) => {
  const { buffer } = await fixture(2048, 2048);
  const chunk = Buffer.alloc(16);
  chunk.writeUInt32BE(4, 0);
  chunk.write('cICP', 4);
  chunk.set([9, transfer, 0, 1], 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 12)), 12);
  const hdr = Buffer.concat([buffer.subarray(0, 33), chunk, buffer.subarray(33)]);
  const { url } = await store.writeBlob({ buffer: hdr, mimeType: 'image/png' });
  const response = await handler(new Request(composerImagePreviewUrl(url)));
  expect(response.headers.get('Content-Type')).toBe('image/png');
  expect(Buffer.from(await response.arrayBuffer())).toEqual(hdr);
});

it.each([
  ['pq-bt2100.png', 'png', 'image/png', 16],
  ['hlg-bt2100.png', 'png', 'image/png', 18],
  ['pq-bt2100.jpg', 'jpeg', 'image/jpeg', 16],
  ['pq-bt2100.png', 'webp', 'image/webp', 16],
] as const)('serves %s encoded as %s with only an HDR ICC signal without resizing', async (name, format, mimeType, transfer) => {
  const hdr = await sharp(hdrFixture(name)).resize(1600).keepIccProfile().toFormat(format).toBuffer();
  const metadata = await sharp(hdr).metadata();
  expect(metadata.width).toBe(1600);
  expect(readIccCicp(metadata.icc)?.transfer).toBe(transfer);
  if (format === 'png') expect(readPngHdrChunks(hdr).cicp).toBeNull();

  const { url } = await store.writeBlob({ buffer: hdr, mimeType });
  const response = await handler(new Request(composerImagePreviewUrl(url)));
  expect(response.status).toBe(200);
  expect(response.headers.get('Content-Type')).toBe(mimeType);
  expect(Buffer.from(await response.arrayBuffer()).equals(hdr)).toBe(true);
});

it('still resizes an SDR PNG with a Display P3 ICC profile', async () => {
  const buffer = await sharp(hdrFixture('sdr-display-p3.png')).resize(1600).keepIccProfile().png().toBuffer();
  expect((await sharp(buffer).metadata()).icc).toBeDefined();
  const { url } = await store.writeBlob({ buffer, mimeType: 'image/png' });
  const response = await handler(new Request(composerImagePreviewUrl(url)));
  expect(response.headers.get('Content-Type')).toBe('image/webp');
  expect(await sharp(Buffer.from(await response.arrayBuffer())).metadata()).toMatchObject({
    width: 1024, height: 512,
  });
});

it.each([
  [2000, 500, 176],
  [2400, 400, 132],
  [1080, 8000, 176],
])('preserves the attachment crop and resolution for a %ix%i preview at height %i', async (width, height, tileHeight) => {
  const { preview } = await fixture(width, height);
  const response = await handler(new Request(preview));
  expect(response.headers.get('Content-Type')).toBe('image/webp');
  const size = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
  const tile = resolveUserImageTileGeometry({ width, height }, tileHeight);
  expect(resolveUserImageTileGeometry(size, tileHeight)).toEqual(tile);
  expect(size.width).toBeGreaterThanOrEqual(tile.width * 2);
  expect(size.height).toBeGreaterThanOrEqual(tile.height * 2);
  expect(size.width * size.height).toBeLessThan(width * height);
});

it('serves an SVG original without scripts or network access', async () => {
  const buffer = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const { url } = await store.writeBlob({ buffer, mimeType: 'image/svg+xml', vector: true });
  for (const request of [new Request(url), new Request(url, { headers: { range: 'bytes=0-3' } })]) {
    const policy = (await handler(request)).headers.get('Content-Security-Policy');
    expect(policy).toMatch(/^sandbox; default-src 'none';/);
    expect(policy).not.toMatch(/script-src|https?:|allow-/);
  }
  expect((await handler(new Request((await fixture()).url))).headers.has('Content-Security-Policy')).toBe(false);
});

it('leaves small images alone and keeps images viewable when resizing fails', async () => {
  const render = vi.spyOn(thumbnails, 'renderChatThumbnailSharp').mockRejectedValue(new Error('decode'));
  for (const width of [96, 960, 1920]) {
    const { preview, buffer } = await fixture(width);
    const response = await handler(new Request(preview));
    expect(Buffer.from(await response.arrayBuffer()).equals(buffer)).toBe(true);
    expect(render).toHaveBeenCalledTimes(width === 1920 ? 1 : 0);
  }
});

function bundledPreviewRenderer() {
  const entry = path.join(h.dir, 'composerPreviewWorker.js');
  const paths = createRequire(import.meta.url).resolve.paths('sharp');
  buildSync({
    entryPoints: [fileURLToPath(new URL('../composerPreviewWorker.ts', import.meta.url))],
    outfile: entry, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
    external: ['sharp'], banner: { js: `module.paths.unshift(...${JSON.stringify(paths)})` },
  });
  return createComposerPreviewRenderer(entry);
}

it('transfers full buffers to the bundled worker and routes concurrent results to the right request', async () => {
  const render = bundledPreviewRenderer();
  const { buffer } = await fixture();
  const inputs = [Uint8Array.from(buffer), Uint8Array.from(buffer)];
  const results = inputs.map((bytes, index) =>
    render(Buffer.from(bytes.buffer), { maxEdge: index ? 128 : 448, mimeType: 'image/png' }));
  expect(inputs.map(input => input.byteLength)).toEqual([0, 0]);
  const [first, second] = await Promise.all(results);
  expect(await sharp(first!).metadata()).toMatchObject({ width: 448, height: 224, hasAlpha: true });
  expect(await sharp(second!).metadata()).toMatchObject({ width: 128, height: 64, hasAlpha: true });
});

it('serves original JPEG bytes when the preview worker detects an ISO gain map', async () => {
  const image = sharp(hdrFixture('iso-gainmap.jpg')) as Sharp & { withGainMap(): Sharp };
  const hdr = await image.withGainMap().resize(1600).jpeg().toBuffer();
  const metadata = await sharp(hdr).metadata();
  expect(metadata.width).toBe(1600);
  expect(metadata.gainMap).toBeDefined();
  expect(readIccCicp(metadata.icc)).toBeNull();

  registerCindyMediaProtocolHandler(bundledPreviewRenderer());
  const handle = h.handle.mock.calls.at(-1)![1] as typeof handler;
  const { url } = await store.writeBlob({ buffer: hdr, mimeType: 'image/jpeg' });
  const response = await handle(new Request(composerImagePreviewUrl(url)));
  expect(response.status).toBe(200);
  expect(response.headers.get('Content-Type')).toBe('image/jpeg');
  expect(Buffer.from(await response.arrayBuffer()).equals(hdr)).toBe(true);
});

it('reopens the original if a worker exits after taking ownership of the input', async () => {
  const entry = path.join(h.dir, 'exiting-worker.cjs');
  fs.writeFileSync(entry, 'process.exit(1)');
  registerCindyMediaProtocolHandler(createComposerPreviewRenderer(entry));
  const handle = h.handle.mock.calls.at(-1)![1] as typeof handler;
  const { preview, buffer } = await fixture();
  const response = await handle(new Request(preview));
  expect(response.status).toBe(200);
  expect(Buffer.from(await response.arrayBuffer()).equals(buffer)).toBe(true);
});

it('reuses a completed thumbnail without serving a removed source', async () => {
  const { preview } = await fixture();
  const render = vi.spyOn(thumbnails, 'renderChatThumbnailSharp');
  const read = vi.spyOn(store, 'readFile');
  for (let i = 0; i < 2; i++) {
    const response = await handler(new Request(preview));
    expect(response.headers.get('Content-Type')).toBe('image/webp');
  }
  expect(render).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
  vi.spyOn(store, 'openBlobFile').mockRejectedValueOnce(Object.assign(new Error(), { code: 'ENOENT' }));
  expect((await handler(new Request(preview))).status).toBe(404);
});

it('preserves animated WebP frames and leaves GIF and non-blob URLs untouched', async () => {
  const frameBytes = 640 * 64 * 3;
  const pixels = Buffer.concat([Buffer.alloc(frameBytes), Buffer.alloc(frameBytes, 255)]);
  const buffer = await sharp(pixels, {
    raw: { width: 640, height: 128, pageHeight: 64, channels: 3 },
  }).webp({ delay: [100, 100] }).toBuffer();
  expect((await sharp(buffer).metadata()).pages).toBe(2);
  const { url } = await store.writeBlob({ buffer, mimeType: 'image/webp' });
  const response = await handler(new Request(composerImagePreviewUrl(url)));
  expect(Buffer.from(await response.arrayBuffer()).equals(buffer)).toBe(true);
  for (const source of [url.replace('.webp', '.gif'), 'data:image/png;base64,abc', url + '?other=1']) {
    expect(composerImagePreviewUrl(source)).toBe(source);
  }
});

it('drops the preview if the active profile changes during rendering', async () => {
  const { preview } = await fixture();
  vi.spyOn(thumbnails, 'renderChatThumbnailSharp').mockImplementationOnce(async () => {
    vi.spyOn(store, 'getBlobsRoot').mockReturnValue(path.join(h.dir, 'other-profile'));
    return Buffer.from('preview');
  });
  const response = await handler(new Request(preview));
  expect(response.status).toBe(403);
  expect(await response.text()).toBe('');
  expect(h.touch).not.toHaveBeenCalled();
});

it('releases both slots without decoding images cancelled during their file reads', async () => {
  const { preview, buffer } = await fixture();
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof store.readFile>>>();
  const read = vi.spyOn(store, 'readFile').mockReturnValueOnce(pending.promise).mockReturnValueOnce(pending.promise);
  const render = vi.spyOn(thumbnails, 'renderChatThumbnailSharp');
  const controller = new AbortController();
  const cancelled = [1, 2].map(() => handler(new Request(preview, { signal: controller.signal })));
  const active = handler(new Request(preview));
  expect(read).toHaveBeenCalledTimes(2);
  controller.abort();
  pending.resolve({ buffer, mimeType: 'image/png' });
  const results = await Promise.all([...cancelled, active]);
  expect(results.map(response => response.status)).toEqual([403, 403, 200]);
  expect(read).toHaveBeenCalledTimes(3);
  expect(render).toHaveBeenCalledTimes(1);
  expect(h.touch).toHaveBeenCalledTimes(1);
});

it('bounds simultaneous decodes and drops a cancelled preview before reading it', async () => {
  const { preview } = await fixture();
  const gate = Promise.withResolvers<Buffer | null>();
  const render = vi.spyOn(thumbnails, 'renderChatThumbnailSharp').mockReturnValue(gate.promise);
  const read = vi.spyOn(store, 'readFile');
  const first = handler(new Request(preview));
  const second = handler(new Request(preview));
  const controller = new AbortController();
  const queued = handler(new Request(preview, { signal: controller.signal }));
  expect(read).toHaveBeenCalledTimes(2);
  controller.abort();
  gate.resolve(null);
  const responses = await Promise.all([first, second, queued]);
  expect(responses.map(response => response.status)).toEqual([200, 200, 403]);
  expect(render).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenCalledTimes(2);
});
