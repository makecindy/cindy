import { Buffer } from 'node:buffer';

import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';

import { createAnthropicImageCodec, desktopAnthropicImageCodec } from '../anthropic-image-codec.js';

const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('desktopAnthropicImageCodec', () => {
  it('passes through a small valid PNG without changing its bytes or media type', async () => {
    await expect(desktopAnthropicImageCodec.normalize({
      data: TINY_PNG,
      mediaType: 'image/png',
      maxEdge: 2000,
      qualities: [80],
      hardCap: 2 * 1024 * 1024,
    })).resolves.toEqual({ data: TINY_PNG, mediaType: 'image/png' });
  });

  it('uses the decoded image format instead of an untrusted declared media type', async () => {
    const jpeg = await sharp({
      create: {
        width: 2,
        height: 2,
        channels: 3,
        background: '#336699',
      },
    }).jpeg().toBuffer();
    const data = jpeg.toString('base64');

    await expect(desktopAnthropicImageCodec.normalize({
      data,
      mediaType: 'image/png',
      maxEdge: 2000,
      qualities: [80],
      hardCap: 2 * 1024 * 1024,
    })).resolves.toEqual({ data, mediaType: 'image/jpeg' });
  });

  it('rejects malformed base64 before decoding', async () => {
    await expect(desktopAnthropicImageCodec.normalize({
      data: 'not*base64',
      mediaType: 'image/png',
      maxEdge: 2000,
      qualities: [80],
      hardCap: 2 * 1024 * 1024,
    })).resolves.toBeNull();
  });

  it('resizes an oversized image and re-encodes it as JPEG', async () => {
    const input = await sharp({
      create: {
        width: 3000,
        height: 2000,
        channels: 3,
        background: '#336699',
      },
    }).png().toBuffer();
    const output = await desktopAnthropicImageCodec.normalize({
      data: input.toString('base64'),
      mediaType: 'image/png',
      maxEdge: 1024,
      qualities: [70, 50],
      hardCap: 512 * 1024,
    });
    expect(output?.mediaType).toBe('image/jpeg');
    const metadata = await sharp(Buffer.from(output!.data, 'base64')).metadata();
    expect(Math.max(metadata.width ?? 0, metadata.height ?? 0)).toBeLessThanOrEqual(1024);
  });

  it('rejects image inputs above the decoded pixel safety limit', async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="10001" height="10001"><rect width="100%" height="100%"/></svg>';
    await expect(desktopAnthropicImageCodec.normalize({
      data: Buffer.from(svg).toString('base64'),
      mediaType: 'image/svg+xml',
      maxEdge: 2000,
      qualities: [80],
      hardCap: 2 * 1024 * 1024,
    })).resolves.toBeNull();
  });
});

it('converts WebP only when the caller restricts allowed formats', async () => {
  const bytes = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#336699' } }).webp().toBuffer();
  const input = { data: bytes.toString('base64'), mediaType: 'image/webp', maxEdge: 1568, qualities: [80], hardCap: 1024 * 1024 };
  expect((await desktopAnthropicImageCodec.normalize(input))?.mediaType).toBe('image/webp');
  const output = await desktopAnthropicImageCodec.normalize({ ...input, allowedMediaTypes: ['image/png', 'image/jpeg'] });
  expect(output?.mediaType).toBe('image/jpeg');
  expect((await sharp(Buffer.from(output!.data, 'base64')).metadata()).format).toBe('jpeg');
});

describe('createAnthropicImageCodec caching', () => {
  it('reuses cached passthrough and resized outputs across repeated turns and coalesces concurrent calls', async () => {
    const sharpSpy = vi.fn((...args: Parameters<typeof sharp>) => sharp(...args));
    const codec = createAnthropicImageCodec({ sharpFactory: () => sharpSpy as unknown as typeof sharp });

    const oversized = (await sharp({
      create: { width: 2400, height: 1600, channels: 3, background: '#336699' },
    }).png().toBuffer()).toString('base64');
    const resizedInput = {
      data: oversized,
      mediaType: 'image/png',
      maxEdge: 1024,
      qualities: [70, 50],
      hardCap: 512 * 1024,
    };

    const [a, b, c] = await Promise.all([
      codec.normalize(resizedInput),
      codec.normalize(resizedInput),
      codec.normalize(resizedInput),
    ]);
    expect(a).toEqual(b);
    expect(b).toEqual(c);
    expect(a?.mediaType).toBe('image/jpeg');
    expect(sharpSpy).toHaveBeenCalledTimes(1);

    const repeat = await codec.normalize(resizedInput);
    expect(repeat).toEqual(a);
    expect(sharpSpy).toHaveBeenCalledTimes(1);

    const passthroughInput = {
      data: TINY_PNG,
      mediaType: 'image/png',
      maxEdge: 2000,
      qualities: [80],
      hardCap: 2 * 1024 * 1024,
    };
    const p1 = await codec.normalize(passthroughInput);
    const p2 = await codec.normalize(passthroughInput);
    expect(p1).toEqual({ data: TINY_PNG, mediaType: 'image/png' });
    expect(p2).toEqual(p1);
    expect(sharpSpy).toHaveBeenCalledTimes(2);
  });

  it('isolates cache keys by normalization options and evicts least-recently-used entries', async () => {
    const sharpSpy = vi.fn((...args: Parameters<typeof sharp>) => sharp(...args));
    const codec = createAnthropicImageCodec({
      sharpFactory: () => sharpSpy as unknown as typeof sharp,
      maxCacheEntries: 2,
    });

    const imgA = (await sharp({ create: { width: 16, height: 16, channels: 3, background: '#111111' } }).webp().toBuffer()).toString('base64');
    const imgB = (await sharp({ create: { width: 16, height: 16, channels: 3, background: '#222222' } }).png().toBuffer()).toString('base64');
    const baseOpts = { mediaType: 'image/webp', maxEdge: 1024, qualities: [80], hardCap: 1024 * 1024 };

    expect((await codec.normalize({ data: imgA, ...baseOpts }))?.mediaType).toBe('image/webp');
    expect(
      (await codec.normalize({ data: imgA, ...baseOpts, allowedMediaTypes: ['image/jpeg'] }))?.mediaType,
    ).toBe('image/jpeg');
    expect(sharpSpy).toHaveBeenCalledTimes(2);

    await codec.normalize({ data: imgA, ...baseOpts });
    expect(sharpSpy).toHaveBeenCalledTimes(2);

    await codec.normalize({ data: imgB, ...baseOpts, mediaType: 'image/png' });
    expect(sharpSpy).toHaveBeenCalledTimes(3);

    await codec.normalize({ data: imgA, ...baseOpts });
    expect(sharpSpy).toHaveBeenCalledTimes(3);

    await codec.normalize({ data: imgA, ...baseOpts, allowedMediaTypes: ['image/jpeg'] });
    expect(sharpSpy).toHaveBeenCalledTimes(4);
  });

  it('does not persist negative cache entries on transient sharp runtime errors', async () => {
    let attempts = 0;
    const sharpSpy = vi.fn((...args: Parameters<typeof sharp>) => {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error('Cannot allocate memory'), { code: 'ENOMEM' });
      }
      return sharp(...args);
    });
    const codec = createAnthropicImageCodec({ sharpFactory: () => sharpSpy as unknown as typeof sharp });
    const input = {
      data: TINY_PNG,
      mediaType: 'image/png',
      maxEdge: 2000,
      qualities: [80],
      hardCap: 2 * 1024 * 1024,
    };

    await expect(codec.normalize(input)).resolves.toBeNull();
    expect(sharpSpy).toHaveBeenCalledTimes(1);

    await expect(codec.normalize(input)).resolves.toEqual({ data: TINY_PNG, mediaType: 'image/png' });
    expect(sharpSpy).toHaveBeenCalledTimes(2);

    await expect(codec.normalize(input)).resolves.toEqual({ data: TINY_PNG, mediaType: 'image/png' });
    expect(sharpSpy).toHaveBeenCalledTimes(2);
  });

  it('does not collide allowedMediaTypes undefined with literal wildcard arrays', async () => {
    const sharpSpy = vi.fn((...args: Parameters<typeof sharp>) => sharp(...args));
    const codec = createAnthropicImageCodec({ sharpFactory: () => sharpSpy as unknown as typeof sharp });
    const base = {
      data: TINY_PNG,
      mediaType: 'image/png',
      maxEdge: 2000,
      qualities: [80],
      hardCap: 2 * 1024 * 1024,
    };

    await expect(codec.normalize(base)).resolves.toEqual({ data: TINY_PNG, mediaType: 'image/png' });
    await expect(codec.normalize({ ...base, allowedMediaTypes: ['*'] })).resolves.toBeNull();
    expect(sharpSpy).toHaveBeenCalledTimes(2);
  });

  it('enforces maxCacheBytes eviction, skips oversized single entries, and clears cached and inflight state', async () => {
    const sharpSpy = vi.fn((...args: Parameters<typeof sharp>) => sharp(...args));
    const makeOversized = async (background: string) =>
      (await sharp({ create: { width: 32, height: 32, channels: 3, background } }).png().toBuffer()).toString('base64');

    const imgA = await makeOversized('#112233');
    const imgB = await makeOversized('#445566');
    const imgC = await makeOversized('#778899');
    const probeCodec = createAnthropicImageCodec({ sharpFactory: () => sharpSpy as unknown as typeof sharp });
    const sample = await probeCodec.normalize({
      data: imgA,
      mediaType: 'image/png',
      maxEdge: 16,
      qualities: [80],
      hardCap: 1024 * 1024,
    });
    const encodedSize = sample!.data.length;
    sharpSpy.mockClear();

    const codec = createAnthropicImageCodec({
      sharpFactory: () => sharpSpy as unknown as typeof sharp,
      maxCacheBytes: encodedSize * 2 + 10,
      maxCacheEntries: 10,
    });
    const opts = { mediaType: 'image/png', maxEdge: 16, qualities: [80], hardCap: 1024 * 1024 };

    await codec.normalize({ data: imgA, ...opts });
    await codec.normalize({ data: imgB, ...opts });
    expect(sharpSpy).toHaveBeenCalledTimes(2);

    await codec.normalize({ data: imgA, ...opts });
    expect(sharpSpy).toHaveBeenCalledTimes(2);

    await codec.normalize({ data: imgC, ...opts });
    expect(sharpSpy).toHaveBeenCalledTimes(3);

    await codec.normalize({ data: imgA, ...opts });
    await codec.normalize({ data: imgC, ...opts });
    expect(sharpSpy).toHaveBeenCalledTimes(3);

    await codec.normalize({ data: imgB, ...opts });
    expect(sharpSpy).toHaveBeenCalledTimes(4);

    const tinyBudgetCodec = createAnthropicImageCodec({
      sharpFactory: () => sharpSpy as unknown as typeof sharp,
      maxCacheBytes: encodedSize - 1,
    });
    const uncachedFirst = await tinyBudgetCodec.normalize({ data: imgA, ...opts });
    const uncachedSecond = await tinyBudgetCodec.normalize({ data: imgA, ...opts });
    expect(uncachedFirst?.mediaType).toBe('image/jpeg');
    expect(uncachedSecond).toEqual(uncachedFirst);
    expect(sharpSpy).toHaveBeenCalledTimes(6);

    codec.clear();
    await codec.normalize({ data: imgB, ...opts });
    expect(sharpSpy).toHaveBeenCalledTimes(7);

    let releaseMetadata: (() => void) | undefined;
    let shouldPauseFirst = true;
    const delayedSharp = vi.fn((...args: Parameters<typeof sharp>) => {
      const instance = sharp(...args);
      if (shouldPauseFirst) {
        shouldPauseFirst = false;
        const originalMetadata = instance.metadata.bind(instance);
        instance.metadata = (async () => {
          await new Promise<void>((resolve) => { releaseMetadata = resolve; });
          return originalMetadata();
        }) as typeof instance.metadata;
      }
      return instance;
    });
    const inflightCodec = createAnthropicImageCodec({
      sharpFactory: () => delayedSharp as unknown as typeof sharp,
    });
    const pending = inflightCodec.normalize({ data: imgA, ...opts });
    await vi.waitFor(() => expect(releaseMetadata).toBeDefined());
    inflightCodec.clear();
    releaseMetadata!();
    await expect(pending).resolves.toMatchObject({ mediaType: 'image/jpeg' });
    expect(delayedSharp).toHaveBeenCalledTimes(1);

    await inflightCodec.normalize({ data: imgA, ...opts });
    expect(delayedSharp).toHaveBeenCalledTimes(2);
  });
});
