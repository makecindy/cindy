import { describe, expect, it } from 'vitest';
import {
  PORTRAIT_DETAIL_BYTES,
  PORTRAIT_FINGERPRINT_BYTES,
  PORTRAIT_MATCH_MAX_DISTANCE,
  PORTRAIT_SIGNATURE_CHARS,
  PORTRAIT_SIGNATURE_MAX_PIXELS,
  decodePortraitFingerprint,
  encodePortraitFingerprint,
  findByPortraitSignature,
  matchPortraitFingerprint,
  portraitDetailFingerprint,
  portraitDistance,
  portraitFingerprint,
  portraitFingerprintSample,
  portraitMaxCellDeviation,
  portraitPixelSignature,
  type PortraitFingerprintSample,
  type PortraitFingerprintTable,
} from '../companionPortraitFingerprint';

const SIZE = 64;
const ART_SIZE = 256;
const BADGE = [255, 0, 255] as const;

function solid(rgb: readonly [number, number, number], alpha = 255, size = SIZE): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(size * size * 4);
  for (let offset = 0; offset < pixels.length; offset += 4) pixels.set([...rgb, alpha], offset);
  return pixels;
}

function split(left: readonly [number, number, number], right: readonly [number, number, number]): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) pixels.set([...(x < SIZE / 2 ? left : right), 255], (y * SIZE + x) * 4);
  }
  return pixels;
}

function artwork(): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(ART_SIZE * ART_SIZE * 4);
  for (let y = 0; y < ART_SIZE; y++) {
    for (let x = 0; x < ART_SIZE; x++) {
      const tile = (Math.floor(x / 32) + Math.floor(y / 32)) % 2 === 0;
      const offset = (y * ART_SIZE + x) * 4;
      pixels[offset] = tile ? 40 + x / 4 : 210 - y / 4;
      pixels[offset + 1] = tile ? 120 + y / 6 : 60 + x / 5;
      pixels[offset + 2] = tile ? 200 - x / 8 : 140 + y / 7;
      pixels[offset + 3] = 255;
    }
  }
  return pixels;
}

function withBadge(pixels: Uint8ClampedArray, size: number, left: number, top: number): Uint8ClampedArray {
  const copy = new Uint8ClampedArray(pixels);
  for (let y = top; y < top + size; y++) {
    for (let x = left; x < left + size; x++) copy.set([...BADGE, 255], (y * ART_SIZE + x) * 4);
  }
  return copy;
}

function shifted(pixels: Uint8ClampedArray, by: number): Uint8ClampedArray {
  const copy = new Uint8ClampedArray(pixels.length);
  for (let y = 0; y < ART_SIZE - by; y++) {
    for (let x = 0; x < ART_SIZE - by; x++) {
      copy.set(pixels.subarray(((y + by) * ART_SIZE + x + by) * 4, ((y + by) * ART_SIZE + x + by) * 4 + 4), (y * ART_SIZE + x) * 4);
    }
  }
  return copy;
}

function entry(index: number, source: string, sample: PortraitFingerprintSample) {
  return {
    index,
    source,
    fingerprint: encodePortraitFingerprint(sample.coarse),
    detail: encodePortraitFingerprint(sample.detail),
  };
}

describe('companion portrait fingerprint', () => {
  it('averages each grid cell into one RGB triple', () => {
    const fingerprint = portraitFingerprint(solid([10, 20, 30]), SIZE, SIZE);
    expect(fingerprint).toHaveLength(PORTRAIT_FINGERPRINT_BYTES);
    expect([...fingerprint.slice(0, 3)]).toEqual([10, 20, 30]);
    expect(new Set(fingerprint).size).toBe(3);
  });

  it('averages the detail grid into finer cells of the same image', () => {
    const detail = portraitDetailFingerprint(solid([10, 20, 30]), SIZE, SIZE);
    expect(detail).toHaveLength(PORTRAIT_DETAIL_BYTES);
    expect(new Set(detail).size).toBe(3);
    expect(portraitFingerprintSample(solid([10, 20, 30]), SIZE, SIZE).detail).toEqual(detail);
  });

  it('composites transparent pixels over a neutral backdrop', () => {
    expect([...portraitFingerprint(solid([255, 255, 255], 0), SIZE, SIZE).slice(0, 3)]).toEqual([128, 128, 128]);
  });

  it('rejects samples smaller than the grid', () => {
    expect(() => portraitFingerprint(new Uint8ClampedArray(16), 2, 2)).toThrow('Portrait sample too small');
  });

  it('round-trips through base64', () => {
    const fingerprint = portraitFingerprint(split([200, 40, 40], [20, 60, 220]), SIZE, SIZE);
    expect(decodePortraitFingerprint(encodePortraitFingerprint(fingerprint))).toEqual(fingerprint);
  });

  it('measures mean absolute channel distance', () => {
    const dark = portraitFingerprint(solid([0, 0, 0]), SIZE, SIZE);
    const light = portraitFingerprint(solid([30, 30, 30]), SIZE, SIZE);
    expect(portraitDistance(dark, light)).toBe(30);
  });

  it('measures the largest deviation any single detail cell carries', () => {
    const base = portraitDetailFingerprint(solid([0, 0, 0]), SIZE, SIZE);
    const bumped = portraitDetailFingerprint(solid([0, 0, 0]), SIZE, SIZE);
    bumped[33] = 12;
    expect(portraitMaxCellDeviation(base, bumped)).toBe(12);
    expect(() => portraitMaxCellDeviation(base, new Uint8Array(3))).toThrow('Fingerprint size mismatch');
  });

  it('matches the nearest portrait and reports which art set it came from', () => {
    const table: PortraitFingerprintTable = {
      version: 1,
      entries: [
        entry(3, 'animated', portraitFingerprintSample(split([20, 20, 20], [240, 160, 40]), SIZE, SIZE)),
        entry(3, 'gallery-26', portraitFingerprintSample(split([30, 30, 30], [230, 150, 50]), SIZE, SIZE)),
        entry(5, 'animated', portraitFingerprintSample(split([200, 60, 220], [40, 200, 180]), SIZE, SIZE)),
      ],
    };
    const recompressed = portraitFingerprintSample(split([32, 31, 30], [229, 151, 49]), SIZE, SIZE);
    expect(matchPortraitFingerprint(recompressed, table)).toMatchObject({ index: 3, source: 'gallery-26' });
  });

  it('refuses distant or ambiguous matches', () => {
    const table: PortraitFingerprintTable = {
      version: 1,
      entries: [
        entry(1, 'animated', portraitFingerprintSample(solid([100, 100, 100]), SIZE, SIZE)),
        entry(2, 'animated', portraitFingerprintSample(solid([104, 104, 104]), SIZE, SIZE)),
      ],
    };
    expect(matchPortraitFingerprint(portraitFingerprintSample(solid([102, 102, 102]), SIZE, SIZE), table)).toBeNull();
    expect(matchPortraitFingerprint(portraitFingerprintSample(solid([250, 0, 0]), SIZE, SIZE), table)).toBeNull();
  });

  it('rejects artwork carrying a badge that the coarse grid still accepts', () => {
    const pristine = artwork();
    const table: PortraitFingerprintTable = {
      version: 1,
      entries: [entry(7, 'gallery-26', portraitFingerprintSample(pristine, ART_SIZE, ART_SIZE))],
    };
    const badged = portraitFingerprintSample(withBadge(pristine, 56, 144, 144), ART_SIZE, ART_SIZE);
    expect(portraitDistance(badged.coarse, portraitFingerprintSample(pristine, ART_SIZE, ART_SIZE).coarse))
      .toBeLessThanOrEqual(PORTRAIT_MATCH_MAX_DISTANCE);
    expect(matchPortraitFingerprint(badged, table)).toBeNull();
  });

  it('rejects artwork carrying a small badge or an offset crop', () => {
    const pristine = artwork();
    const table: PortraitFingerprintTable = {
      version: 1,
      entries: [entry(7, 'gallery-26', portraitFingerprintSample(pristine, ART_SIZE, ART_SIZE))],
    };
    expect(matchPortraitFingerprint(portraitFingerprintSample(pristine, ART_SIZE, ART_SIZE), table)).toMatchObject({
      index: 7,
      source: 'gallery-26',
    });
    expect(matchPortraitFingerprint(portraitFingerprintSample(withBadge(pristine, 16, 120, 120), ART_SIZE, ART_SIZE), table)).toBeNull();
    expect(matchPortraitFingerprint(portraitFingerprintSample(shifted(pristine, 16), ART_SIZE, ART_SIZE), table)).toBeNull();
  });
});

describe('portrait pixel signature', () => {
  it('hashes the decoded pixels together with the dimensions', async () => {
    const pixels = artwork();
    const signature = await portraitPixelSignature(ART_SIZE, ART_SIZE, pixels);
    expect(signature).toMatch(new RegExp(`^[0-9a-f]{${PORTRAIT_SIGNATURE_CHARS}}$`));
    expect(await portraitPixelSignature(ART_SIZE, ART_SIZE, pixels)).toBe(signature);
    expect(await portraitPixelSignature(ART_SIZE - 1, ART_SIZE, pixels)).not.toBe(signature);
    expect(await portraitPixelSignature(ART_SIZE, ART_SIZE - 1, pixels)).not.toBe(signature);
    expect(await portraitPixelSignature(64, 1024, pixels)).not.toBe(await portraitPixelSignature(1024, 64, pixels));
  });

  it('changes when a single pixel changes', async () => {
    const pixels = artwork();
    const signature = await portraitPixelSignature(ART_SIZE, ART_SIZE, pixels);
    const edited = new Uint8ClampedArray(pixels);
    edited[(144 * ART_SIZE + 144) * 4] ^= 1;
    expect(await portraitPixelSignature(ART_SIZE, ART_SIZE, edited)).not.toBe(signature);
  });

  it('refuses samples it cannot hash exactly', async () => {
    const pixels = artwork();
    expect(await portraitPixelSignature(0, 0, pixels)).toBeNull();
    expect(await portraitPixelSignature(1.5, ART_SIZE, pixels)).toBeNull();
    expect(await portraitPixelSignature(ART_SIZE, ART_SIZE, pixels.subarray(0, 16))).toBeNull();
  });

  it('refuses images larger than the 256 square signature cap', async () => {
    const wide = new Uint8ClampedArray((ART_SIZE + 1) * ART_SIZE * 4);
    expect(await portraitPixelSignature(ART_SIZE + 1, ART_SIZE, wide)).toBeNull();
    const doubled = new Uint8ClampedArray(ART_SIZE * 2 * ART_SIZE * 2 * 4);
    expect(await portraitPixelSignature(ART_SIZE * 2, ART_SIZE * 2, doubled)).toBeNull();
  });

  it('allows exactly the maximum portrait pixels and refuses one pixel more', async () => {
    const atCap = new Uint8ClampedArray(PORTRAIT_SIGNATURE_MAX_PIXELS * 4);
    expect(await portraitPixelSignature(PORTRAIT_SIGNATURE_MAX_PIXELS, 1, atCap))
      .toMatch(new RegExp(`^[0-9a-f]{${PORTRAIT_SIGNATURE_CHARS}}$`));
    const overCap = new Uint8ClampedArray((PORTRAIT_SIGNATURE_MAX_PIXELS + 1) * 4);
    expect(await portraitPixelSignature(PORTRAIT_SIGNATURE_MAX_PIXELS + 1, 1, overCap)).toBeNull();
  });

  it('keeps the 256 square signature stable so the pinned table cannot drift', async () => {
    expect(await portraitPixelSignature(ART_SIZE, ART_SIZE, artwork())).toBe('d91ccdf9016e61acbb7f731674eb62fa');
  });

  it('looks a signature up in the table', () => {
    const table: PortraitFingerprintTable = {
      version: 3,
      entries: [
        { ...entry(1, 'animated', portraitFingerprintSample(solid([1, 2, 3]), SIZE, SIZE)) },
        {
          ...entry(4, 'gallery-26', portraitFingerprintSample(solid([4, 5, 6]), SIZE, SIZE)),
          signatures: [{ signature: 'aaaa', origin: 'picker' }],
        },
      ],
    };
    expect(findByPortraitSignature(table, 'aaaa')).toMatchObject({ index: 4, source: 'gallery-26' });
    expect(findByPortraitSignature(table, 'bbbb')).toBeNull();
  });
});
