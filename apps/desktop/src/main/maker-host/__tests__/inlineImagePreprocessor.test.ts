import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { controlRequestSize } from '@cindy/anthropic-compat-proxy';
import { compressImageBuffer } from '@cindy/maker-core/image-compressor';
import { ImageResizer } from '../../../../../../packages/maker-core/src/agents/shared/image-resizer.js';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { createInlineImagePreprocessor } from '../inlineImagePreprocessor.js';

// Unit: PR 2's public proxy callback. Existing resizer tests do not cover the
// learned MIME denial, runtime switch, abort, or cached callback behavior.
describe('inline image preprocessor', () => {
  const source = () => sharp({ create: { width: 128, height: 128, channels: 3, background: 'white' } }).png({ compressionLevel: 0 }).toBuffer();
  it('caches stable output and honors learned WebP denial on the same input', async () => {
    const bytes = await source();
    const input = { bytes, mimeType: 'image/png', route: { providerId: 'openai', modelId: 'gpt-6-astra' }, signal: new AbortController().signal };
    const processor = createInlineImagePreprocessor();
    const first = await processor.prepare(input);
    expect(first?.mimeType).toBe('image/webp');
    expect(await processor.prepare(input)).toBe(first);
    const denied = await processor.prepare({ ...input, route: { ...input.route, deniedMimeTypes: ['image/webp'] } });
    expect(denied?.mimeType).toBe('image/png');
    expect(await processor.prepare({ ...input, bytes: first!.bytes, mimeType: first!.mimeType })).toBeNull();
  });
  it('runtime disable and cancellation bypass cached results', async () => {
    let enabled = true;
    const processor = createInlineImagePreprocessor(() => enabled);
    const controller = new AbortController();
    const input = { bytes: await source(), mimeType: 'image/png', route: {}, signal: controller.signal };
    expect(await processor.prepare(input)).not.toBeNull();
    enabled = false;
    expect(await processor.prepare(input)).toBeNull();
    enabled = true;
    controller.abort();
    expect(await processor.prepare(input)).toBeNull();
  });
  it('tighten only returns a candidate meeting the exact byte limit', async () => {
    const processor = createInlineImagePreprocessor();
    const input = { bytes: await source(), mimeType: 'image/png', route: {}, signal: new AbortController().signal };
    const result = await processor.tighten!({ ...input, maxBytes: 1500 });
    expect(result).not.toBeNull();
    expect(result!.bytes.length).toBeLessThanOrEqual(1500);
    expect(await processor.tighten!({ ...input, maxBytes: 1 })).toBeNull();
  });
});

// PR 2 performance contract: abort must not release a still-running encoder slot.
it('caps encoding at two jobs even when a running caller aborts', async () => {
  const releases: Array<() => void> = [];
  const encode = vi.fn(async request => {
    await new Promise<void>(resolve => releases.push(resolve));
    return { bytes: request.bytes, mimeType: request.mimeType, width: 1, height: 1, changed: false, cacheKey: 'test' };
  });
  const processor = createInlineImagePreprocessor(() => true, encode);
  const controllers = Array.from({ length: 3 }, () => new AbortController());
  const jobs = controllers.map((controller, i) => processor.prepare({ bytes: Buffer.from([i]), mimeType: 'image/png', route: {}, signal: controller.signal }));
  await vi.waitFor(() => expect(encode).toHaveBeenCalledTimes(2));
  controllers[0].abort();
  expect(await jobs[0]).toBeNull();
  expect(encode).toHaveBeenCalledTimes(2);
  releases[0]();
  await vi.waitFor(() => expect(encode).toHaveBeenCalledTimes(3));
  releases[1]();
  releases[2]();
  await Promise.all(jobs);
});

// Unit: preview encoding can stall without a caller abort. An oversized JPEG
// signature and a deferred encoder expose the timeout and late cache behavior.
it('falls back within five seconds and shares the still-running preview', async () => {
  const bytes = Buffer.alloc(300_001);
  bytes.set([0xff, 0xd8, 0xff]);
  const preview = { bytes: bytes.subarray(0, 3), mimeType: 'image/jpeg', width: 1, height: 1, changed: true, cacheKey: 'test' };
  let finish!: () => void;
  const encode = vi.fn(async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return preview;
  });
  const processor = createInlineImagePreprocessor(() => true, encode);
  const input = { bytes, mimeType: 'image/jpeg', route: {}, signal: new AbortController().signal };
  vi.useFakeTimers();
  try {
    const first = processor.prepare(input);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await first).toBeNull();

    const second = processor.prepare(input);
    expect(encode).toHaveBeenCalledOnce();
    finish();
    expect(await second).toBe(preview);
    expect(await processor.prepare(input)).toBe(preview);
  } finally {
    vi.useRealTimers();
  }
});

// Unit regression: resizer and proxy used separate provenance registries, causing
// two lossy JPEG encodes. Real resizer output must bypass the proxy encoder.
it('does not encode a JPEG again after the user-attachment resizer', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'image-resizer-proxy-'));
  try {
    const sourcePath = path.join(root, 'source.jpg');
    const source = await sharp(randomBytes(600 * 400 * 3), { raw: { width: 600, height: 400, channels: 3 } })
      .jpeg({ quality: 100, chromaSubsampling: '4:4:4' }).toBuffer();
    expect(source.length).toBeGreaterThan(500_000);
    await fs.writeFile(sourcePath, source);
    const resizer = new ImageResizer({ cacheDir: path.join(root, 'cache') });
    const resizedPath = await resizer.process(sourcePath);
    expect(resizedPath).not.toBe(sourcePath);
    const bytes = await fs.readFile(resizedPath);
    expect((await sharp(bytes).metadata()).format).toBe('jpeg');
    const encode = vi.fn(compressImageBuffer);
    const processor = createInlineImagePreprocessor(() => true, encode);
    expect(await processor.prepare({ bytes, mimeType: 'image/jpeg', route: { providerId: 'openai', modelId: 'gpt-6-astra' }, signal: new AbortController().signal })).toBeNull();
    expect(encode).not.toHaveBeenCalled();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('reads the XDT disable override on every call without clearing other settings', async () => {
  const original = process.env.XDT_IMAGE_COMPRESSION_DISABLE;
  const encode = vi.fn(compressImageBuffer);
  const processor = createInlineImagePreprocessor(undefined, encode);
  const input = { bytes: Buffer.from('invalid-image'), mimeType: 'image/png', route: {}, signal: new AbortController().signal };
  try {
    process.env.XDT_IMAGE_COMPRESSION_DISABLE = '1';
    expect(await processor.prepare(input)).toBeNull();
    expect(encode).not.toHaveBeenCalled();
    delete process.env.XDT_IMAGE_COMPRESSION_DISABLE;
    await processor.prepare(input);
    expect(encode).toHaveBeenCalledOnce();
  } finally {
    if (original === undefined) delete process.env.XDT_IMAGE_COMPRESSION_DISABLE;
    else process.env.XDT_IMAGE_COMPRESSION_DISABLE = original;
  }
});

it('bypasses encoding while disabled and reuses the result after reenabling', async () => {
  let enabled = true;
  const encode = vi.fn(compressImageBuffer);
  const processor = createInlineImagePreprocessor(() => enabled, encode);
  const bytes = await sharp({ create: { width: 150, height: 80, channels: 3, background: '#135724' } }).png({ compressionLevel: 0 }).toBuffer();
  const input = { bytes, mimeType: 'image/png', route: { providerId: 'openai', modelId: 'gpt-6-astra' }, signal: new AbortController().signal };
  const first = await processor.prepare(input);
  expect(first?.changed).toBe(true);
  expect(encode).toHaveBeenCalledOnce();
  enabled = false;
  expect(await processor.prepare(input)).toBeNull();
  expect(encode).toHaveBeenCalledOnce();
  enabled = true;
  expect(await processor.prepare(input)).toBe(first);
  expect(encode).toHaveBeenCalledOnce();
});

// Unit: user decision to keep JPEG byte-for-byte in prepare. Existing provenance
// coverage only checked resizer outputs, not untouched q95/q85 or EXIF sources.
it.each([{ quality: 95 }, { quality: 85 }, { quality: 95, orientation: 6 }])(
  'preserves JPEG $quality / $orientation before encoding, but still tightens originals',
  async ({ quality, orientation }) => {
    const bytes = await sharp({ create: { width: 128, height: 96, channels: 3, background: '#517293' } })
      .withMetadata({ orientation }).jpeg({ quality, chromaSubsampling: '4:4:4' }).toBuffer();
    const encode = vi.fn(compressImageBuffer);
    const processor = createInlineImagePreprocessor(() => true, encode);
    const input = { bytes, mimeType: 'image/jpeg', route: { providerId: 'openai' }, signal: new AbortController().signal };
    const result = await processor.prepare(input);
    expect(result).toBeNull();
    expect(result?.bytes ?? bytes).toEqual(bytes);
    expect(encode).not.toHaveBeenCalled();
    const maxBytes = Math.floor(bytes.length * 0.7);
    const tight = await processor.tighten!({ ...input, maxBytes });
    expect(tight?.mimeType).toBe('image/jpeg');
    expect(tight!.bytes.length).toBeLessThanOrEqual(maxBytes);
    expect(encode.mock.calls[0][0].bytes).toEqual(bytes);
    if (orientation === 6) {
      const meta = await sharp(tight!.bytes).metadata();
      expect([meta.width, meta.height]).toEqual([96, 128]);
      expect(meta.orientation).toBeUndefined();
    }
  },
);

// Unit regression: repeat turns with the same inline base64 PNG must hit the
// raw-base64 index without invoking sharp or decoding base64 again, while still
// honoring deniedMimeTypes and runtime disable switches.
it('hits the raw-base64 cache on repeat controlRequestSize calls without re-encoding or bypassing denial/disable', async () => {
  let enabled = true;
  const encode = vi.fn(compressImageBuffer);
  const processor = createInlineImagePreprocessor(() => enabled, encode);
  const prepareSpy = vi.spyOn(processor, 'prepare');
  const png = await sharp({ create: { width: 128, height: 96, channels: 3, background: '#2468ac' } })
    .png({ compressionLevel: 0 }).toBuffer();
  const raw = Buffer.from(JSON.stringify({
    messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } },
    ] }],
  }));
  const route = { providerId: 'openai', modelId: 'gpt-6-astra' };
  const preserve = async () => '/tmp/unused.png';

  const first = await controlRequestSize(raw, 'anthropic', { allowRemoval: false, preprocessor: processor, route }, preserve);
  expect(first).not.toBeNull();
  expect(encode).toHaveBeenCalledTimes(1);

  // Second call hits base64Cache directly; Buffer.from(..., 'base64') is skipped.
  const bufferFromSpy = vi.spyOn(Buffer, 'from');
  const second = await controlRequestSize(raw, 'anthropic', { allowRemoval: false, preprocessor: processor, route }, preserve);
  const base64DecodeCalls = bufferFromSpy.mock.calls.filter((args: readonly unknown[]) => args[1] === 'base64');
  bufferFromSpy.mockRestore();
  expect(base64DecodeCalls).toHaveLength(0);
  expect(second!.body.equals(first!.body)).toBe(true);
  expect(encode).toHaveBeenCalledTimes(1);
  expect(prepareSpy).toHaveBeenCalledTimes(2);

  // Runtime disable bypasses the base64 cache immediately.
  enabled = false;
  expect(await controlRequestSize(raw, 'anthropic', { allowRemoval: false, preprocessor: processor, route }, preserve)).toBeNull();
  enabled = true;

  // Learned WebP denial misses the WebP-allowed entry and encodes PNG instead.
  const denied = await controlRequestSize(raw, 'anthropic', {
    allowRemoval: false,
    preprocessor: processor,
    route: { ...route, deniedMimeTypes: ['image/webp'] },
  }, preserve);
  expect(denied?.body.toString()).toContain('"media_type":"image/png"');
  expect(encode).toHaveBeenCalledTimes(2);
});

// Unit regression: base64Cache must not retain or serve PreparedImage entries
// after the primary 64 MiB byte budget (raw bytes + 4/3 base64 copy) evicts them,
// nor alias outputs whose combined raw + base64 footprint exceeds 64 MiB.
it('cascades primary 64 MiB cache evictions to base64Cache without retaining evicted buffers', async () => {
  const mkBody = (bytes: Buffer) => Buffer.from(JSON.stringify({
    messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bytes.toString('base64') } },
    ] }],
  }));
  const pngA = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#112233' } }).png().toBuffer();
  const pngB = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#445566' } }).png().toBuffer();
  const pngTooLarge = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#778899' } }).png().toBuffer();

  let seq = 0;
  const encode = vi.fn(async ({ bytes }: Parameters<typeof compressImageBuffer>[0]) => {
    seq++;
    // 15 MiB raw -> 15 + 20 = 35 MiB budgeted (2 entries = 70 MiB > 64 MiB cap).
    // 28 MiB raw -> 28 + 37.3 = 65.3 MiB budgeted (single entry > 64 MiB cap).
    const size = bytes.equals(pngTooLarge) ? 28 * 1024 * 1024 : 15 * 1024 * 1024;
    return {
      bytes: Buffer.alloc(size, seq),
      mimeType: 'image/webp' as const,
      width: 8,
      height: 8,
      changed: true,
      cacheKey: `evict-${seq}`,
    };
  });
  const processor = createInlineImagePreprocessor(() => true, encode);
  const route = { providerId: 'openai', modelId: 'gpt-6-astra' };
  const preserve = async () => '/tmp/unused-evict.png';

  // Populate A (15 MiB raw / 35 MiB budgeted), then verify repeat hits base64Cache without re-encoding.
  await controlRequestSize(mkBody(pngA), 'anthropic', { allowRemoval: false, preprocessor: processor, route }, preserve);
  await controlRequestSize(mkBody(pngA), 'anthropic', { allowRemoval: false, preprocessor: processor, route }, preserve);
  expect(encode).toHaveBeenCalledTimes(1);

  // Inserting B (15 MiB raw / 35 MiB budgeted) exceeds the 64 MiB cap and must evict A from both caches.
  await controlRequestSize(mkBody(pngB), 'anthropic', { allowRemoval: false, preprocessor: processor, route }, preserve);
  expect(encode).toHaveBeenCalledTimes(2);

  // Re-submitting A must miss base64Cache and re-invoke encode.
  await controlRequestSize(mkBody(pngA), 'anthropic', { allowRemoval: false, preprocessor: processor, route }, preserve);
  expect(encode).toHaveBeenCalledTimes(3);

  // Outputs whose raw + 4/3 base64 copy exceed 64 MiB are not cached in primary or base64Cache.
  await controlRequestSize(mkBody(pngTooLarge), 'anthropic', { allowRemoval: false, preprocessor: processor, route }, preserve);
  await controlRequestSize(mkBody(pngTooLarge), 'anthropic', { allowRemoval: false, preprocessor: processor, route }, preserve);
  expect(encode).toHaveBeenCalledTimes(5);
});
