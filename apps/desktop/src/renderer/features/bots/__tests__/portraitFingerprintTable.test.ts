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
const LEGACY_ANIMATED_V1 = 'animated-v1';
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

  it('pins the table to the animated, gallery-26, gallery-17 and animated-v1 art sets only', () => {
    const totals = fingerprints.entries.reduce<Record<string, number>>((counts, entry) => {
      counts[entry.source] = (counts[entry.source] ?? 0) + 1;
      return counts;
    }, {});
    expect(totals).toEqual({
      animated: BOT_PORTRAIT_COUNT,
      [LEGACY_GALLERY_26]: BOT_PORTRAIT_COUNT,
      [LEGACY_GALLERY_17]: 17,
      [LEGACY_ANIMATED_V1]: 2,
    });
    expect(fingerprints.entries).toHaveLength(BOT_PORTRAIT_COUNT * 2 + 17 + 2);
  });

  it('signs every legacy entry from the historical picker export', () => {
    const signatures = fingerprints.entries.flatMap((entry) => (entry.signatures ?? []).map((signed) => ({ entry, ...signed })));
    expect(signatures.every((signed) => signed.entry.source !== ANIMATED_PORTRAIT_SOURCE)).toBe(true);
    for (const entry of fingerprints.entries) {
      if (entry.source === ANIMATED_PORTRAIT_SOURCE) continue;
      expect(entry.signatures?.some((signed) => signed.origin === 'picker')).toBe(true);
    }
    expect(signatures.filter((signed) => signed.entry.source === LEGACY_GALLERY_26 && signed.origin === 'picker')).toHaveLength(26);
    expect(signatures.filter((signed) => signed.entry.source === LEGACY_GALLERY_26 && signed.origin === 'host-default')).toHaveLength(25);
    expect(signatures.filter((signed) => signed.entry.source === LEGACY_GALLERY_17 && signed.origin === 'picker')).toHaveLength(17);
    expect(signatures.filter((signed) => signed.entry.source === LEGACY_GALLERY_17 && signed.origin === 'host-default')).toHaveLength(16);
    expect(signatures.filter((signed) => signed.entry.source === LEGACY_ANIMATED_V1 && signed.origin === 'picker')).toHaveLength(2);
    expect(signatures.filter((signed) => signed.entry.source === LEGACY_ANIMATED_V1 && signed.origin === 'host-default')).toHaveLength(1);
    for (const signed of signatures) expect(signed.signature).toMatch(new RegExp(`^[0-9a-f]{${PORTRAIT_SIGNATURE_CHARS}}$`));
  });

  it('shares the Cindy picker signature between the two art sets and keeps the rest unique', () => {
    const signatures = fingerprints.entries.flatMap((entry) =>
      (entry.signatures ?? []).map((signed) => ({ index: entry.index, source: entry.source, signature: signed.signature })),
    );
    expect(signatures).toHaveLength(87);
    const cindy = signatures.filter((signed) => signed.signature === '0add7fce5ad9850b5795194f1735cb1a');
    expect(cindy.map((signed) => `${signed.source}#${signed.index}`).sort()).toEqual(['gallery-17#0', 'gallery-26#0']);
    const rest = signatures.filter((signed) => signed.signature !== '0add7fce5ad9850b5795194f1735cb1a');
    expect(new Set(rest.map((signed) => signed.signature)).size).toBe(rest.length);
  });

  it('pins the reproduced historical export signatures so a drifting path fails here', () => {
    const gallery26 = legacyEntries(LEGACY_GALLERY_26);
    expect(gallery26[0].signatures).toEqual([{ signature: '0add7fce5ad9850b5795194f1735cb1a', origin: 'picker' }]);
    expect(gallery26[1].signatures).toEqual([
      { signature: '18fdce56e4eb5eac4cafa501f8f07af9', origin: 'picker' },
      { signature: '6201b854f3d9ea435f7f7a9836b22ac5', origin: 'host-default' },
    ]);
    expect(gallery26[25].signatures).toEqual([
      { signature: '2b7741a5aa83f7068beb82c75f9e0150', origin: 'picker' },
      { signature: '52526d3431d6ab191e31fee97931e6c8', origin: 'host-default' },
    ]);
    const gallery17 = legacyEntries(LEGACY_GALLERY_17);
    expect(gallery17[0].signatures).toEqual([{ signature: '0add7fce5ad9850b5795194f1735cb1a', origin: 'picker' }]);
    expect(gallery17[1].signatures).toEqual([
      { signature: '190c638ff5168dc15f4746c874cc1dd4', origin: 'picker' },
      { signature: '3a07cf838bc2e5afde12df6d823085eb', origin: 'host-default' },
    ]);
    expect(gallery17[16].signatures).toEqual([
      { signature: '895470fe0c45429a636412572852aba0', origin: 'picker' },
      { signature: '5b742754dc767fd981fa9ffb20d18c5e', origin: 'host-default' },
    ]);
    const animatedV1 = legacyEntries(LEGACY_ANIMATED_V1);
    expect(animatedV1.map((entry) => entry.index)).toEqual([0, 3]);
    expect(animatedV1[0].signatures).toEqual([{ signature: 'adc6a51e1b26df261f2f8036026f5850', origin: 'picker' }]);
    expect(animatedV1[1].signatures).toEqual([
      { signature: '3efcd884f5297639930e5ac614a943e9', origin: 'picker' },
      { signature: '3b2b4fdd2b5c9bff664c285ed0bf41ad', origin: 'host-default' },
    ]);
  });

  it('keeps the double cut cell export out of the writable signatures', () => {
    const signatures = fingerprints.entries.flatMap((entry) => (entry.signatures ?? []).map((signed) => signed.signature));
    expect(signatures).not.toContain('61179674c3e3dbc6b6c12f1a7ecdacad');
    expect(signatures).not.toContain('88bd5b217bad92d2d6c860e587440726');
  });
});
