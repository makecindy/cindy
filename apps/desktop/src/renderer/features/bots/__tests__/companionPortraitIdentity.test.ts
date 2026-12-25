// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { resolve } from 'node:path';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const GALLERY_PATH = resolve(__dirname, '../../../../../resources/teammate-portrait-gallery.png');
const PORTRAIT_INDEX = 5;
const PORTRAIT_CELL = PORTRAIT_INDEX - 1;
const PORTRAIT_GRID_COLUMNS = 5;
const STORED_SIZE = 256;

function jsonFingerprintTable(): PortraitFingerprintTable {
  return fingerprintTable as unknown as PortraitFingerprintTable;
}

const h = vi.hoisted(() => ({
  sources: new Map<string, Buffer>(),
  failures: new Map<string, number>(),
  reads: [] as string[],
  getImageDataCalls: 0,
  decodeFailures: 0,
  decodeCalls: 0,
  canvasFailures: 0,
  sampleFailures: 0,
  failAtRead: new Map<string, number>(),
}));

vi.mock('@/lib/annotationBurnIn', () => ({
  loadImageSourceBase64: async (source: string) => {
    h.reads.push(source);
    const readNumber = h.reads.filter((read) => read === source).length;
    if (h.failAtRead.get(source) === readNumber) {
      h.failAtRead.delete(source);
      throw new Error('host image read failed');
    }
    const remaining = h.failures.get(source) ?? 0;
    if (remaining > 0) {
      h.failures.set(source, remaining - 1);
      throw new Error('host image read failed');
    }
    const buffer = h.sources.get(source);
    if (!buffer) throw new Error('unknown source');
    return { base64: buffer.toString('base64'), mimeType: 'image/png' };
  },
}));

import {
  COMPANION_PORTRAIT_IDENTITY_CACHE_LIMIT,
  companionPortraitIdentityCacheStatsForTests,
  identifyCompanionPortrait,
  identifyLegacyPortraitSignature,
  resetCompanionPortraitIdentityForTests,
  setCompanionPortraitFingerprintTableLoaderForTests,
  useCompanionPortraitIndex,
} from '../animated-avatar/companionPortraitIdentity';
import {
  PORTRAIT_FINGERPRINT_TABLE_VERSION,
  encodePortraitFingerprint,
  matchPortraitFingerprint,
  portraitFingerprintSample,
  portraitPixelSignature,
  type PortraitFingerprintSample,
  type PortraitFingerprintTable,
} from '../../../../shared/companionPortraitFingerprint';
import fingerprintTable from '../animated-avatar/portraitFingerprints.json';

class CanvasContext {
  pixels: Uint8ClampedArray = new Uint8ClampedArray(0);

  drawImage(bitmap: { data: Uint8ClampedArray }): void {
    this.pixels = bitmap.data;
  }

  getImageData(): { data: Uint8ClampedArray } {
    h.getImageDataCalls += 1;
    if (h.sampleFailures > 0) {
      h.sampleFailures -= 1;
      throw new Error('sample failed');
    }
    return { data: this.pixels };
  }
}

class Canvas {
  readonly context = new CanvasContext();
  readonly width: number;
  readonly height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }

  getContext(): CanvasContext | null {
    if (h.canvasFailures > 0) {
      h.canvasFailures -= 1;
      return null;
    }
    return this.context;
  }
}

function managedUrl(seed: number): string {
  return `cindy-media://blobs/${seed.toString(16).padStart(64, '0')}.png`;
}

function readsOf(url: string): number {
  return h.reads.filter((read) => read === url).length;
}

async function galleryCell(): Promise<Buffer> {
  const gallery = readFileSync(GALLERY_PATH);
  const metadata = await sharp(gallery).metadata();
  const cellWidth = Math.floor((metadata.width ?? 0) / PORTRAIT_GRID_COLUMNS);
  const cellHeight = Math.floor((metadata.height ?? 0) / PORTRAIT_GRID_COLUMNS);
  return sharp(gallery)
    .extract({
      left: (PORTRAIT_CELL % PORTRAIT_GRID_COLUMNS) * cellWidth,
      top: Math.floor(PORTRAIT_CELL / PORTRAIT_GRID_COLUMNS) * cellHeight,
      width: cellWidth,
      height: cellHeight,
    })
    .png()
    .toBuffer();
}

async function storedPortrait(): Promise<Buffer> {
  return sharp(await galleryCell())
    .resize(STORED_SIZE, STORED_SIZE, { fit: 'fill', kernel: 'lanczos3' })
    .png()
    .toBuffer();
}

async function badgedPortrait(size: number, left: number, top: number): Promise<Buffer> {
  return sharp(await storedPortrait())
    .composite([
      {
        input: { create: { width: size, height: size, channels: 4, background: { r: 255, g: 0, b: 255, alpha: 1 } } },
        left,
        top,
      },
    ])
    .png()
    .toBuffer();
}

async function croppedPortrait(by: number): Promise<Buffer> {
  return sharp(await storedPortrait())
    .extract({ left: by, top: by, width: STORED_SIZE - by, height: STORED_SIZE - by })
    .resize(STORED_SIZE, STORED_SIZE, { fit: 'fill', kernel: 'lanczos3' })
    .png()
    .toBuffer();
}

async function smallImage(size: number): Promise<Buffer> {
  return sharp({
    create: { width: size, height: size, channels: 4, background: { r: 12, g: 200, b: 90, alpha: 1 } },
  })
    .png()
    .toBuffer();
}

beforeEach(async () => {
  resetCompanionPortraitIdentityForTests();
  h.sources.clear();
  h.failures.clear();
  h.reads.length = 0;
  h.getImageDataCalls = 0;
  h.decodeFailures = 0;
  h.decodeCalls = 0;
  h.canvasFailures = 0;
  h.sampleFailures = 0;
  h.failAtRead.clear();
  vi.stubGlobal('createImageBitmap', async (blob: Blob, options?: { resizeWidth?: number; resizeHeight?: number }) => {
    h.decodeCalls += 1;
    if (h.decodeFailures > 0) {
      h.decodeFailures -= 1;
      throw new Error('image decode failed');
    }
    const bytes = Buffer.from(await blob.arrayBuffer());
    const width = options?.resizeWidth ?? 0;
    const height = options?.resizeHeight ?? 0;
    const pipeline = width > 0 && height > 0 ? sharp(bytes).resize(width, height, { fit: 'fill' }) : sharp(bytes);
    const { data, info } = await pipeline
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return { data: new Uint8ClampedArray(data), width: info.width, height: info.height, close: () => undefined };
  });
  vi.stubGlobal('OffscreenCanvas', Canvas);
  vi.stubGlobal('crypto', webcrypto);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('companion portrait identity', () => {
  it('recognises the stored shape of a built-in portrait', async () => {
    const url = managedUrl(1);
    h.sources.set(url, await storedPortrait());
    await expect(identifyCompanionPortrait(url)).resolves.toMatchObject({ index: PORTRAIT_INDEX, source: 'animated' });
    expect(readsOf(url)).toBe(1);
  });

  it('rejects a portrait carrying a large badge over the replay corner', async () => {
    const url = managedUrl(2);
    h.sources.set(url, await badgedPortrait(56, 144, 144));
    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    expect(readsOf(url)).toBe(1);
  });

  it('rejects a portrait carrying a small badge or a cropped copy', async () => {
    const small = managedUrl(3);
    h.sources.set(small, await badgedPortrait(16, 120, 120));
    await expect(identifyCompanionPortrait(small)).resolves.toBeNull();
    const cropped = managedUrl(4);
    h.sources.set(cropped, await croppedPortrait(16));
    await expect(identifyCompanionPortrait(cropped)).resolves.toBeNull();
  });

  it('never hands a badged portrait to the animated layer', async () => {
    const pristine = managedUrl(5);
    h.sources.set(pristine, await storedPortrait());
    const badged = managedUrl(6);
    h.sources.set(badged, await badgedPortrait(56, 144, 144));
    const clean = renderHook(() => useCompanionPortraitIndex('', pristine));
    await act(async () => {
      await identifyCompanionPortrait(pristine);
    });
    await waitFor(() => expect(clean.result.current).toBe(PORTRAIT_INDEX));
    const altered = renderHook(() => useCompanionPortraitIndex('', badged));
    await act(async () => {
      await identifyCompanionPortrait(badged);
    });
    expect(companionPortraitIdentityCacheStatsForTests()).toEqual({ pending: 0, settled: 2 });
    expect(altered.result.current).toBeNull();
  });

  it('retries a portrait whose artwork could not be read the first time', async () => {
    const url = managedUrl(7);
    h.sources.set(url, await storedPortrait());
    h.failures.set(url, 1);
    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    expect(companionPortraitIdentityCacheStatsForTests()).toEqual({ pending: 0, settled: 0 });
    await expect(identifyCompanionPortrait(url)).resolves.toMatchObject({ index: PORTRAIT_INDEX });
    expect(readsOf(url)).toBe(2);
  });

  it('retries a transient image decode failure after a remount', async () => {
    const url = managedUrl(12);
    h.sources.set(url, await storedPortrait());
    h.decodeFailures = 1;

    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    expect(companionPortraitIdentityCacheStatsForTests()).toEqual({ pending: 0, settled: 0 });
    expect(readsOf(url)).toBe(1);
    expect(h.decodeCalls).toBe(1);

    await expect(identifyCompanionPortrait(url)).resolves.toMatchObject({ index: PORTRAIT_INDEX });
    expect(readsOf(url)).toBe(2);
    expect(h.decodeCalls).toBe(2);
  });

  it('recovers a valid portrait after two transient decode failures', async () => {
    const url = managedUrl(18);
    h.sources.set(url, await storedPortrait());
    h.decodeFailures = 2;

    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    await expect(identifyCompanionPortrait(url)).resolves.toMatchObject({ index: PORTRAIT_INDEX });
    expect(h.decodeCalls).toBe(3);
    expect(readsOf(url)).toBe(3);
  });

  it.each(['canvas', 'sample'] as const)('retries a transient %s failure after a remount', async (failure) => {
    const url = managedUrl(failure === 'canvas' ? 14 : 15);
    h.sources.set(url, await storedPortrait());
    if (failure === 'canvas') h.canvasFailures = 2;
    else h.sampleFailures = 2;

    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    expect(companionPortraitIdentityCacheStatsForTests()).toEqual({ pending: 0, settled: 0 });
    expect(readsOf(url)).toBe(1);

    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    expect(companionPortraitIdentityCacheStatsForTests()).toEqual({ pending: 0, settled: 0 });
    expect(readsOf(url)).toBe(2);

    await expect(identifyCompanionPortrait(url)).resolves.toMatchObject({ index: PORTRAIT_INDEX });
    expect(readsOf(url)).toBe(3);
  });

  it('temporarily suppresses repeated decode failures for unchanged corrupt bytes', async () => {
    const url = managedUrl(13);
    h.sources.set(url, Buffer.from('corrupt-image-bytes'));

    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    expect(companionPortraitIdentityCacheStatsForTests()).toEqual({ pending: 0, settled: 0 });
    expect(readsOf(url)).toBe(1);
    expect(h.decodeCalls).toBe(1);

    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    expect(companionPortraitIdentityCacheStatsForTests()).toEqual({ pending: 0, settled: 0 });
    expect(readsOf(url)).toBe(2);
    expect(h.decodeCalls).toBe(2);

    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    expect(readsOf(url)).toBe(3);
    expect(h.decodeCalls).toBe(2);

    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 30_000);
    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    expect(readsOf(url)).toBe(4);
    expect(h.decodeCalls).toBe(3);
  });

  it('does not carry a corrupt negative result over to a different artwork key', async () => {
    const corrupt = managedUrl(16);
    const valid = managedUrl(17);
    h.sources.set(corrupt, Buffer.from('corrupt-image-bytes'));
    h.sources.set(valid, await storedPortrait());

    await expect(identifyCompanionPortrait(corrupt)).resolves.toBeNull();
    await expect(identifyCompanionPortrait(corrupt)).resolves.toBeNull();
    expect(companionPortraitIdentityCacheStatsForTests()).toEqual({ pending: 0, settled: 0 });

    await expect(identifyCompanionPortrait(valid)).resolves.toMatchObject({ index: PORTRAIT_INDEX });
    expect(readsOf(valid)).toBe(1);
  });

  it('drops short-lived suppression when the artwork bytes change', async () => {
    const url = managedUrl(19);
    h.sources.set(url, Buffer.from('corrupt-image-bytes'));

    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    h.sources.set(url, await storedPortrait());

    await expect(identifyCompanionPortrait(url)).resolves.toMatchObject({ index: PORTRAIT_INDEX });
    expect(h.decodeCalls).toBe(3);
  });

  it('reuses the replacement blob when the second shared read would fail', async () => {
    const url = managedUrl(20);
    h.sources.set(url, Buffer.from('corrupt-image-bytes'));

    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    h.sources.set(url, await storedPortrait());
    h.failAtRead.set(url, 4);

    await expect(identifyCompanionPortrait(url)).resolves.toMatchObject({ index: PORTRAIT_INDEX });
    expect(readsOf(url)).toBe(3);
    expect(h.decodeCalls).toBe(3);
  });

  it('bounds decode failure records while rotating through many corrupt avatars', async () => {
    const rotation = 80;
    const shared = Buffer.from('corrupt-image-bytes');
    for (let seed = 60; seed < 60 + rotation; seed += 1) {
      const url = managedUrl(seed);
      h.sources.set(url, shared);
      await identifyCompanionPortrait(url);
      await identifyCompanionPortrait(url);
    }

    const first = managedUrl(60);
    await identifyCompanionPortrait(first);
    expect(readsOf(first)).toBe(3);
    expect(h.decodeCalls).toBeGreaterThan(rotation * 2);
  });

  it('does not load the fingerprint table before an artwork has to be matched', async () => {
    const load = vi.fn(async () => jsonFingerprintTable());
    setCompanionPortraitFingerprintTableLoaderForTests(load);
    await expect(identifyCompanionPortrait(new URL('/assets/portrait.png', window.location.href).href)).resolves.toBeNull();
    expect(load).not.toHaveBeenCalled();
    const unreadable = managedUrl(9);
    h.sources.set(unreadable, await smallImage(16));
    h.failures.set(unreadable, 1);
    await expect(identifyCompanionPortrait(unreadable)).resolves.toBeNull();
    expect(load).not.toHaveBeenCalled();
    const readable = managedUrl(10);
    h.sources.set(readable, await storedPortrait());
    await expect(identifyCompanionPortrait(readable)).resolves.toMatchObject({ index: PORTRAIT_INDEX });
    expect(load).toHaveBeenCalledTimes(1);
    await identifyCompanionPortrait(readable);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('retries a portrait when the fingerprint table itself failed to load', async () => {
    const load = vi.fn(async () => {
      if (load.mock.calls.length === 1) throw new Error('chunk load failed');
      return jsonFingerprintTable();
    });
    setCompanionPortraitFingerprintTableLoaderForTests(load);
    const url = managedUrl(11);
    h.sources.set(url, await storedPortrait());
    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    expect(companionPortraitIdentityCacheStatsForTests()).toEqual({ pending: 0, settled: 0 });
    await expect(identifyCompanionPortrait(url)).resolves.toMatchObject({ index: PORTRAIT_INDEX });
    expect(load).toHaveBeenCalledTimes(2);
    expect(readsOf(url)).toBe(2);
    expect(companionPortraitIdentityCacheStatsForTests()).toEqual({ pending: 0, settled: 1 });
  });

  it('shares one host read between concurrent identifications', async () => {
    const url = managedUrl(8);
    h.sources.set(url, await storedPortrait());
    const [first, second] = await Promise.all([identifyCompanionPortrait(url), identifyCompanionPortrait(url)]);
    expect(first).toMatchObject({ index: PORTRAIT_INDEX });
    expect(second).toBe(first);
    expect(readsOf(url)).toBe(1);
    expect(companionPortraitIdentityCacheStatsForTests().pending).toBe(0);
  });

  it('keeps the settled cache bounded while rotating through many avatars', async () => {
    const rotation = 200;
    const shared = await smallImage(16);
    for (let seed = 0; seed < rotation; seed++) {
      const url = managedUrl(seed);
      h.sources.set(url, shared);
      await identifyCompanionPortrait(url);
    }
    const stats = companionPortraitIdentityCacheStatsForTests();
    expect(stats.pending).toBe(0);
    expect(stats.settled).toBeLessThanOrEqual(COMPANION_PORTRAIT_IDENTITY_CACHE_LIMIT);
    expect(stats.settled).toBe(COMPANION_PORTRAIT_IDENTITY_CACHE_LIMIT);
    expect(readsOf(managedUrl(0))).toBe(1);
    await identifyCompanionPortrait(managedUrl(0));
    expect(readsOf(managedUrl(0))).toBe(2);
    expect(readsOf(managedUrl(rotation - 1))).toBe(1);
  }, 60_000);
});

describe('write-safe legacy portrait signature', () => {
  async function signatureOf(image: Buffer): Promise<string> {
    const { data, info } = await sharp(image).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const signature = await portraitPixelSignature(info.width, info.height, data);
    if (!signature) throw new Error('signature unavailable');
    return signature;
  }

  async function displaySample(image: Buffer): Promise<PortraitFingerprintSample> {
    const { data, info } = await sharp(image)
      .resize(64, 64, { fit: 'fill' })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return portraitFingerprintSample(data, info.width, info.height);
  }

  function signedTable(signature: string | null, sample: PortraitFingerprintSample): PortraitFingerprintTable {
    return {
      version: PORTRAIT_FINGERPRINT_TABLE_VERSION,
      entries: [
        {
          index: PORTRAIT_INDEX,
          source: 'gallery-26',
          fingerprint: encodePortraitFingerprint(sample.coarse),
          detail: encodePortraitFingerprint(sample.detail),
          ...(signature ? { signatures: [{ signature, origin: 'picker' }] } : {}),
        },
      ],
    };
  }

  async function register(image: Buffer, seed: number): Promise<string> {
    const url = managedUrl(seed);
    h.sources.set(url, image);
    return url;
  }

  async function matchingWebpFrames() {
    const first = await sharp(await storedPortrait()).ensureAlpha().raw().toBuffer();
    const animated = await sharp(Buffer.concat([first, Buffer.alloc(first.length, 255)]), {
      raw: { width: STORED_SIZE, height: STORED_SIZE * 2, pageHeight: STORED_SIZE, channels: 4 },
    }).webp({ lossless: true, loop: 0, delay: [100, 100] }).toBuffer();
    const still = await sharp(animated).webp({ lossless: true }).toBuffer();
    const signature = await signatureOf(still);
    expect(await signatureOf(animated)).toBe(signature);
    setCompanionPortraitFingerprintTableLoaderForTests(async () => signedTable(signature, await displaySample(still)));
    return { animated, still };
  }

  async function matchingGifFrames() {
    const first = await sharp(await storedPortrait()).ensureAlpha().raw().toBuffer();
    const animated = await sharp(Buffer.concat([first, Buffer.alloc(first.length, 255)]), {
      raw: { width: STORED_SIZE, height: STORED_SIZE * 2, pageHeight: STORED_SIZE, channels: 4 },
    }).gif({ loop: 0, delay: [100, 100] }).toBuffer();
    const still = await sharp(animated).png().toBuffer();
    const signature = await signatureOf(still);
    setCompanionPortraitFingerprintTableLoaderForTests(async () => signedTable(signature, await displaySample(still)));
    return { animated, still };
  }

  it.each(['managed', 'blob'])('keeps a %s GIF animation when its first frame matches a preset', async (source) => {
    const { animated } = await matchingGifFrames();
    const pages = (await sharp(animated, { animated: true }).metadata()).pages;
    expect(pages).toBe(2);
    const close = vi.fn();
    vi.stubGlobal('ImageDecoder', class {
      tracks = { ready: Promise.resolve(), selectedTrack: { frameCount: pages } };
      close = close;
    });
    const fetchBlob = vi.fn(async () => new Response(new Uint8Array(animated)));
    vi.stubGlobal('fetch', fetchBlob);
    const url = source === 'managed' ? await register(animated, 51) : 'blob:gif-portrait';
    const results = await Promise.all([identifyCompanionPortrait(url), identifyLegacyPortraitSignature(url)]);
    expect(results).toEqual([null, null]);
    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    expect(source === 'managed' ? readsOf(url) : fetchBlob.mock.calls.length).toBe(1);
    expect(close).toHaveBeenCalledOnce();
    expect(h.getImageDataCalls).toBe(0);
    expect(h.decodeCalls).toBe(0);
  });

  it('still recognises a single-frame GIF portrait as a static image', async () => {
    const still = await sharp({ create: { width: STORED_SIZE, height: STORED_SIZE, channels: 4, background: { r: 100, g: 120, b: 140, alpha: 1 } } }).gif().toBuffer();
    const close = vi.fn();
    vi.stubGlobal('ImageDecoder', class {
      tracks = { ready: Promise.resolve(), selectedTrack: { frameCount: 1 } };
      close = close;
    });
    setCompanionPortraitFingerprintTableLoaderForTests(async () => signedTable(await signatureOf(await sharp(still).png().toBuffer()), await displaySample(await sharp(still).png().toBuffer())));
    const url = await register(still, 52);
    await expect(identifyCompanionPortrait(url)).resolves.toMatchObject({ index: PORTRAIT_INDEX });
    expect(close).toHaveBeenCalledOnce();
    expect(h.getImageDataCalls).toBeGreaterThan(0);
  });

  it.each(['managed', 'blob'])('keeps a %s animation when its first frame matches a preset', async (source) => {
    const { animated } = await matchingWebpFrames();
    const frameCount = (await sharp(animated, { animated: true }).metadata()).pages;
    expect(frameCount).toBe(2);
    const close = vi.fn();
    vi.stubGlobal('ImageDecoder', class {
      tracks = { ready: Promise.resolve(), selectedTrack: { frameCount } };
      close = close;
    });
    const fetchBlob = vi.fn(async () => new Response(new Uint8Array(animated)));
    vi.stubGlobal('fetch', fetchBlob);
    const url = source === 'managed' ? await register(animated, 48) : 'blob:portrait';
    const results = await Promise.all([identifyCompanionPortrait(url), identifyLegacyPortraitSignature(url)]);
    expect(results).toEqual([null, null]);
    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    expect(source === 'managed' ? readsOf(url) : fetchBlob.mock.calls.length).toBe(1);
    expect(close).toHaveBeenCalledOnce();
    expect(h.getImageDataCalls).toBe(0);
  });

  it('keeps both recognition paths for a single WebP frame', async () => {
    const { still } = await matchingWebpFrames();
    const frameCount = (await sharp(still, { animated: true }).metadata()).pages ?? 1;
    expect(frameCount).toBe(1);
    vi.stubGlobal('ImageDecoder', class {
      tracks = { ready: Promise.resolve(), selectedTrack: { frameCount } };
      close = vi.fn();
    });
    const url = await register(still, 49);
    await expect(identifyCompanionPortrait(url)).resolves.toMatchObject({ index: PORTRAIT_INDEX });
    await expect(identifyLegacyPortraitSignature(url)).resolves.toEqual({ index: PORTRAIT_INDEX, source: 'gallery-26' });
  });

  it('leaves a WebP portrait untouched when frame count is unavailable', async () => {
    const { animated } = await matchingWebpFrames();
    vi.stubGlobal('ImageDecoder', undefined);
    const url = await register(animated, 50);
    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    await expect(identifyLegacyPortraitSignature(url)).resolves.toBeNull();
  });

  async function unmatchedSignedPortrait() {
    const pristine = await storedPortrait();
    const signature = await signatureOf(pristine);
    const other = await displaySample(await smallImage(64));
    return { pristine, table: signedTable(signature, other) };
  }

  it('still verifies a static portrait after its display match settled to null', async () => {
    const { pristine, table } = await unmatchedSignedPortrait();
    setCompanionPortraitFingerprintTableLoaderForTests(async () => table);
    const url = await register(pristine, 70);
    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    expect(companionPortraitIdentityCacheStatsForTests()).toEqual({ pending: 0, settled: 1 });
    await expect(identifyLegacyPortraitSignature(url)).resolves.toEqual({ index: PORTRAIT_INDEX, source: 'gallery-26' });
  });

  it('verifies a static portrait requested the moment the display match settles', async () => {
    const { pristine, table } = await unmatchedSignedPortrait();
    const url = await register(pristine, 71);
    let legacy: ReturnType<typeof identifyLegacyPortraitSignature> | undefined;
    const poll = (left: number): void => {
      if (companionPortraitIdentityCacheStatsForTests().settled === 1) legacy = identifyLegacyPortraitSignature(url);
      else if (left > 0) queueMicrotask(() => poll(left - 1));
    };
    setCompanionPortraitFingerprintTableLoaderForTests(async () => {
      if (!legacy) queueMicrotask(() => poll(500));
      return table;
    });
    await expect(identifyCompanionPortrait(url)).resolves.toBeNull();
    expect(legacy).toBeDefined();
    await expect(legacy).resolves.toEqual({ index: PORTRAIT_INDEX, source: 'gallery-26' });
  });

  it('recognises exactly the stored export bytes the old picker produced', async () => {
    const pristine = await storedPortrait();
    const url = await register(pristine, 20);
    await expect(identifyCompanionPortrait(url)).resolves.toMatchObject({ index: PORTRAIT_INDEX, source: 'animated' });
    setCompanionPortraitFingerprintTableLoaderForTests(async () => signedTable(await signatureOf(pristine), await displaySample(pristine)));
    await expect(identifyLegacyPortraitSignature(url)).resolves.toEqual({ index: PORTRAIT_INDEX, source: 'gallery-26' });
  });

  it('refuses any locally modified export', async () => {
    const pristine = await storedPortrait();
    const sample = await displaySample(pristine);
    setCompanionPortraitFingerprintTableLoaderForTests(async () => signedTable(await signatureOf(pristine), sample));
    const editedPixel = await sharp(pristine)
      .composite([{ input: { create: { width: 1, height: 1, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } } }, left: 144, top: 144 }])
      .png()
      .toBuffer();
    const square = await sharp(pristine)
      .composite([{ input: { create: { width: 32, height: 32, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } }, left: 96, top: 96 }])
      .png()
      .toBuffer();
    const recoloured = await sharp(pristine).modulate({ brightness: 1.07 }).png().toBuffer();
    const recropped = await sharp(pristine)
      .extract({ left: 12, top: 12, width: STORED_SIZE - 12, height: STORED_SIZE - 12 })
      .resize(STORED_SIZE, STORED_SIZE)
      .png()
      .toBuffer();
    const recompressed = await sharp(pristine).jpeg({ quality: 92 }).toBuffer();
    expect(matchPortraitFingerprint(await displaySample(editedPixel), signedTable(await signatureOf(pristine), sample))).not.toBeNull();
    for (const [seed, image] of [editedPixel, square, recoloured, recropped, recompressed].entries()) {
      const url = await register(image, 30 + seed);
      await expect(identifyLegacyPortraitSignature(url)).resolves.toBeNull();
    }
  });

  it('shares one host read between the display match and the migration check', async () => {
    const pristine = await storedPortrait();
    const load = vi.fn(async () => signedTable(await signatureOf(pristine), await displaySample(pristine)));
    setCompanionPortraitFingerprintTableLoaderForTests(load);
    const url = await register(pristine, 50);
    const [display, migration] = await Promise.all([
      identifyCompanionPortrait(url),
      identifyLegacyPortraitSignature(url),
    ]);
    expect(readsOf(url)).toBe(1);
    expect(display).toMatchObject({ index: PORTRAIT_INDEX, source: 'gallery-26' });
    expect(migration).toEqual({ index: PORTRAIT_INDEX, source: 'gallery-26' });
    expect(load).toHaveBeenCalled();
  });

  it('skips pixel copying and signature work for artwork that is not a 256 export', async () => {
    const large = await sharp({
      create: { width: 4096, height: 4096, channels: 4, background: { r: 30, g: 60, b: 90, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const load = vi.fn(async () => signedTable('0'.repeat(32), await displaySample(await storedPortrait())));
    setCompanionPortraitFingerprintTableLoaderForTests(load);
    const url = await register(large, 51);
    await expect(identifyLegacyPortraitSignature(url)).resolves.toBeNull();
    expect(h.getImageDataCalls).toBe(0);
    expect(load).not.toHaveBeenCalled();
  });

  it('refuses artwork the table does not sign', async () => {
    const pristine = await storedPortrait();
    setCompanionPortraitFingerprintTableLoaderForTests(async () => signedTable(null, await displaySample(pristine)));
    const url = await register(pristine, 40);
    await expect(identifyLegacyPortraitSignature(url)).resolves.toBeNull();
  });

  it('stays quiet when the artwork cannot be read and skips the table load', async () => {
    const load = vi.fn(async () => signedTable('0'.repeat(32), await displaySample(await storedPortrait())));
    setCompanionPortraitFingerprintTableLoaderForTests(load);
    const url = await register(await storedPortrait(), 41);
    h.failures.set(url, 1);
    await expect(identifyLegacyPortraitSignature(url)).resolves.toBeNull();
    expect(load).not.toHaveBeenCalled();
    await expect(identifyLegacyPortraitSignature(url)).resolves.toBeNull();
    expect(load).toHaveBeenCalledTimes(1);
  });
});
