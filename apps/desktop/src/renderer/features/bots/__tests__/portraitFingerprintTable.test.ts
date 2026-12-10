import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import fingerprints from '../animated-avatar/portraitFingerprints.json';
import { BOT_PORTRAIT_COUNT, PORTRAIT_GALLERY_COLUMNS } from '../animated-avatar/companionPortraitArt';
import {
  ANIMATED_PORTRAIT_SOURCE,
  PORTRAIT_DETAIL_BYTES,
  PORTRAIT_FINGERPRINT_BYTES,
  PORTRAIT_FINGERPRINT_SAMPLE_SIZE,
  PORTRAIT_FINGERPRINT_TABLE_VERSION,
  PORTRAIT_SIGNATURE_CHARS,
  decodePortraitFingerprint,
  encodePortraitFingerprint,
  portraitDetailFingerprint,
  portraitFingerprint,
} from '../../../../shared/companionPortraitFingerprint';

const GALLERY_PATH = resolve(__dirname, '../../../../../resources/teammate-portrait-gallery.png');
const CINDY_PATH = resolve(__dirname, '../../../assets/bot-presets/cindy.png');
const LEGACY_GALLERY_26 = 'gallery-26';
const LEGACY_GALLERY_17 = 'gallery-17';
const PORTRAIT_INDICES = Array.from({ length: BOT_PORTRAIT_COUNT }, (_, index) => index);
const animatedEntries = fingerprints.entries.filter((entry) => entry.source === ANIMATED_PORTRAIT_SOURCE);
const animatedByIndex = new Map(animatedEntries.map((entry) => [entry.index, entry]));
const legacyEntries = (source: string) => fingerprints.entries.filter((entry) => entry.source === source);
const recomputed = new Map<number, { coarse: string; detail: string }>();

async function sampleOf(image: Buffer): Promise<{ coarse: string; detail: string }> {
  const { data, info } = await sharp(image)
    .resize(PORTRAIT_FINGERPRINT_SAMPLE_SIZE, PORTRAIT_FINGERPRINT_SAMPLE_SIZE, { fit: 'fill' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    coarse: encodePortraitFingerprint(portraitFingerprint(data, info.width, info.height)),
    detail: encodePortraitFingerprint(portraitDetailFingerprint(data, info.width, info.height)),
  };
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
  recomputed.set(0, await sampleOf(readFileSync(CINDY_PATH)));
  const cells = await galleryCells(readFileSync(GALLERY_PATH));
  for (const [cell, image] of cells.entries()) recomputed.set(cell + 1, await sampleOf(image));
});

describe('portrait fingerprint table', () => {
  it('lists exactly one animated fingerprint for every portrait index', () => {
    expect(animatedEntries.map((entry) => entry.index).sort((left, right) => left - right)).toEqual(PORTRAIT_INDICES);
  });

  it.each(PORTRAIT_INDICES)('recomputes the animated fingerprint for portrait %i', (index) => {
    expect(animatedByIndex.get(index)).toBeDefined();
    expect(recomputed.get(index)).toBeDefined();
    expect(animatedByIndex.get(index)?.fingerprint).toBe(recomputed.get(index)?.coarse);
    expect(animatedByIndex.get(index)?.detail).toBe(recomputed.get(index)?.detail);
  });

  it('ships a full detail grid on every entry of the current table version', () => {
    expect(fingerprints.version).toBe(PORTRAIT_FINGERPRINT_TABLE_VERSION);
    for (const entry of fingerprints.entries) {
      expect(decodePortraitFingerprint(entry.fingerprint)).toHaveLength(PORTRAIT_FINGERPRINT_BYTES);
      expect(decodePortraitFingerprint(entry.detail)).toHaveLength(PORTRAIT_DETAIL_BYTES);
    }
  });

  it('pins the gallery-26 entries to one legacy portrait per current index', () => {
    const entries = legacyEntries(LEGACY_GALLERY_26);
    expect(entries).toHaveLength(BOT_PORTRAIT_COUNT);
    expect(entries.map((entry) => entry.index).sort((left, right) => left - right)).toEqual(PORTRAIT_INDICES);
    expect(new Set(entries.map((entry) => entry.fingerprint)).size).toBe(BOT_PORTRAIT_COUNT);
  });

  it('pins every gallery-17 entry to a distinct current portrait', () => {
    const entries = legacyEntries(LEGACY_GALLERY_17);
    expect(entries).toHaveLength(17);
    const indices = entries.map((entry) => entry.index);
    expect(new Set(indices).size).toBe(entries.length);
    for (const index of indices) expect(animatedByIndex.has(index)).toBe(true);
    expect(new Set(entries.map((entry) => entry.fingerprint)).size).toBe(entries.length);
  });

  it('pins the table to the animated, gallery-26 and gallery-17 art sets only', () => {
    const totals = fingerprints.entries.reduce<Record<string, number>>((counts, entry) => {
      counts[entry.source] = (counts[entry.source] ?? 0) + 1;
      return counts;
    }, {});
    expect(totals).toEqual({ animated: BOT_PORTRAIT_COUNT, [LEGACY_GALLERY_26]: BOT_PORTRAIT_COUNT, [LEGACY_GALLERY_17]: 17 });
    expect(fingerprints.entries).toHaveLength(BOT_PORTRAIT_COUNT * 2 + 17);
  });

  it('signs only the legacy entries and keeps every signature unique', () => {
    const signed = fingerprints.entries.filter((entry) => entry.signatures);
    expect(signed.every((entry) => entry.source !== ANIMATED_PORTRAIT_SOURCE)).toBe(true);
    const signatures = signed.flatMap((entry) => entry.signatures ?? []);
    expect(signatures).toHaveLength(83);
    for (const signature of signatures) expect(signature).toMatch(new RegExp(`^[0-9a-f]{${PORTRAIT_SIGNATURE_CHARS}}$`));
    expect(new Set(signatures).size).toBe(signatures.length);
  });

  it('pins the export variants each legacy art set must match exactly', () => {
    const gallery26 = legacyEntries(LEGACY_GALLERY_26);
    expect(gallery26.every((entry) => (entry.signatures ?? []).length >= 1)).toBe(true);
    expect(gallery26.filter((entry) => (entry.signatures ?? []).length === 1)).toHaveLength(1);
    const gallery17 = legacyEntries(LEGACY_GALLERY_17);
    expect(gallery17.filter((entry) => entry.signatures === undefined).map((entry) => entry.index)).toEqual([0]);
    expect(gallery17.filter((entry) => (entry.signatures ?? []).length === 2)).toHaveLength(16);
  });

  it('pins the generated signatures so a drifting export path fails here', () => {
    expect(legacyEntries(LEGACY_GALLERY_26)[0].signatures).toEqual(['0add7fce5ad9850b5795194f1735cb1a']);
    expect(legacyEntries(LEGACY_GALLERY_26)[1].signatures).toEqual([
      '61179674c3e3dbc6b6c12f1a7ecdacad',
      '6201b854f3d9ea435f7f7a9836b22ac5',
    ]);
    const gallery17Signed = legacyEntries(LEGACY_GALLERY_17).find((entry) => entry.index === 1);
    expect(gallery17Signed?.signatures).toEqual(['88bd5b217bad92d2d6c860e587440726', '3a07cf838bc2e5afde12df6d823085eb']);
  });
});
