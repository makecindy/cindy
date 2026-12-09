import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import fingerprints from '../animated-avatar/portraitFingerprints.json';
import { BOT_PORTRAIT_COUNT, PORTRAIT_GALLERY_COLUMNS } from '../animated-avatar/companionPortraitArt';
import {
  ANIMATED_PORTRAIT_SOURCE,
  PORTRAIT_FINGERPRINT_SAMPLE_SIZE,
  encodePortraitFingerprint,
  portraitFingerprint,
} from '../../../../shared/companionPortraitFingerprint';

const GALLERY_PATH = resolve(__dirname, '../../../../../resources/teammate-portrait-gallery.png');
const CINDY_PATH = resolve(__dirname, '../../../assets/bot-presets/cindy.png');
const PORTRAIT_INDICES = Array.from({ length: BOT_PORTRAIT_COUNT }, (_, index) => index);
const animatedEntries = fingerprints.entries.filter((entry) => entry.source === ANIMATED_PORTRAIT_SOURCE);
const animatedByIndex = new Map(animatedEntries.map((entry) => [entry.index, entry.fingerprint]));
const recomputed = new Map<number, string>();

async function fingerprintOf(image: Buffer): Promise<string> {
  const { data, info } = await sharp(image)
    .resize(PORTRAIT_FINGERPRINT_SAMPLE_SIZE, PORTRAIT_FINGERPRINT_SAMPLE_SIZE, { fit: 'fill' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return encodePortraitFingerprint(portraitFingerprint(data, info.width, info.height));
}

async function galleryCells(gallery: Buffer): Promise<Buffer[]> {
  const metadata = await sharp(gallery).metadata();
  const cellWidth = Math.floor((metadata.width ?? 0) / PORTRAIT_GALLERY_COLUMNS);
  const cellHeight = Math.floor((metadata.height ?? 0) / PORTRAIT_GALLERY_COLUMNS);
  return Promise.all(
    Array.from({ length: BOT_PORTRAIT_COUNT - 1 }, (_, cell) =>
      sharp(gallery)
        .extract({
          left: (cell % PORTRAIT_GALLERY_COLUMNS) * cellWidth,
          top: Math.floor(cell / PORTRAIT_GALLERY_COLUMNS) * cellHeight,
          width: cellWidth,
          height: cellHeight,
        })
        .png()
        .toBuffer(),
    ),
  );
}

beforeAll(async () => {
  recomputed.set(0, await fingerprintOf(readFileSync(CINDY_PATH)));
  const cells = await galleryCells(readFileSync(GALLERY_PATH));
  for (const [cell, image] of cells.entries()) recomputed.set(cell + 1, await fingerprintOf(image));
});

describe('portrait fingerprint table', () => {
  it('lists exactly one animated fingerprint for every portrait index', () => {
    expect(animatedEntries.map((entry) => entry.index).sort((left, right) => left - right)).toEqual(PORTRAIT_INDICES);
  });

  it.each(PORTRAIT_INDICES)('recomputes the animated fingerprint for portrait %i', (index) => {
    expect(animatedByIndex.get(index)).toBeDefined();
    expect(recomputed.get(index)).toBeDefined();
    expect(animatedByIndex.get(index)).toBe(recomputed.get(index));
  });
});
