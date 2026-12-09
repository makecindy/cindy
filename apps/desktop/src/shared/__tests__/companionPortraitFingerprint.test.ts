import { describe, expect, it } from 'vitest';
import {
  PORTRAIT_FINGERPRINT_BYTES,
  decodePortraitFingerprint,
  encodePortraitFingerprint,
  matchPortraitFingerprint,
  portraitDistance,
  portraitFingerprint,
  type PortraitFingerprintTable,
} from '../companionPortraitFingerprint';

const SIZE = 16;

function solid(rgb: readonly [number, number, number], alpha = 255): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(SIZE * SIZE * 4);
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

function entry(index: number, source: string, pixels: Uint8ClampedArray) {
  return { index, source, fingerprint: encodePortraitFingerprint(portraitFingerprint(pixels, SIZE, SIZE)) };
}

describe('companion portrait fingerprint', () => {
  it('averages each grid cell into one RGB triple', () => {
    const fingerprint = portraitFingerprint(solid([10, 20, 30]), SIZE, SIZE);
    expect(fingerprint).toHaveLength(PORTRAIT_FINGERPRINT_BYTES);
    expect([...fingerprint.slice(0, 3)]).toEqual([10, 20, 30]);
    expect(new Set(fingerprint).size).toBe(3);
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

  it('matches the nearest portrait and reports which art set it came from', () => {
    const table: PortraitFingerprintTable = {
      version: 1,
      entries: [
        entry(3, 'animated', split([20, 20, 20], [240, 160, 40])),
        entry(3, 'gallery-26', split([30, 30, 30], [230, 150, 50])),
        entry(5, 'animated', split([200, 60, 220], [40, 200, 180])),
      ],
    };
    const recompressed = portraitFingerprint(split([32, 31, 30], [229, 151, 49]), SIZE, SIZE);
    expect(matchPortraitFingerprint(recompressed, table)).toMatchObject({ index: 3, source: 'gallery-26' });
  });

  it('refuses distant or ambiguous matches', () => {
    const table: PortraitFingerprintTable = {
      version: 1,
      entries: [entry(1, 'animated', solid([100, 100, 100])), entry(2, 'animated', solid([104, 104, 104]))],
    };
    expect(matchPortraitFingerprint(portraitFingerprint(solid([102, 102, 102]), SIZE, SIZE), table)).toBeNull();
    expect(matchPortraitFingerprint(portraitFingerprint(solid([250, 0, 0]), SIZE, SIZE), table)).toBeNull();
  });
});
