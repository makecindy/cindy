import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';

const h = vi.hoisted(() => ({ dir: '' }));

vi.mock('electron', () => ({
  app: {
    getPath: () => h.dir,
  },
}));

import {
  AWAY_GUARD_IMAGE_MAX_FILE_BYTES,
  importAwayGuardCustomImage,
  readAwayGuardCustomImageDataUrl,
  removeAwayGuardCustomImage,
  resolveAwayGuardCover,
} from '../awayGuardImage';
import { privacyScreenHtml } from '../remote-desktop/privacyScreenHtml';
import { AWAY_GUARD_CUSTOM_IMAGE_FILE } from '../../shared/awayGuard';

describe('away guard custom cover image', () => {
  beforeEach(() => {
    h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-away-guard-image-'));
  });

  afterEach(() => {
    fs.rmSync(h.dir, { recursive: true, force: true });
  });

  const storedPath = () => path.join(h.dir, 'away-guard', AWAY_GUARD_CUSTOM_IMAGE_FILE);

  it('normalizes a picked image into a bounded WebP cover that survives without the source file', async () => {
    const source = path.join(h.dir, 'source.png');
    await sharp({ create: { width: 64, height: 32, channels: 3, background: { r: 20, g: 40, b: 80 } } })
      .png()
      .toFile(source);

    await importAwayGuardCustomImage(source);
    fs.rmSync(source);

    expect(fs.statSync(storedPath()).size).toBeGreaterThan(0);
    const dataUrl = await readAwayGuardCustomImageDataUrl(AWAY_GUARD_CUSTOM_IMAGE_FILE);
    expect(dataUrl).toMatch(/^data:image\/webp;base64,[A-Za-z0-9+/=]+$/);
    expect(await resolveAwayGuardCover({
      awayGuardAppearance: 'custom',
      awayGuardCustomImage: AWAY_GUARD_CUSTOM_IMAGE_FILE,
    })).toEqual({ appearance: 'custom', customImageDataUrl: dataUrl });
  });

  it('shrinks a detailed picture until its cover page can be loaded, and ignores a stored cover that cannot', async () => {
    const width = 1800;
    const height = 1200;
    const detailed = sharp(crypto.randomBytes(width * height * 3), { raw: { width, height, channels: 3 } });
    const source = path.join(h.dir, 'detailed.jpg');
    await detailed.clone().jpeg({ quality: 80 }).toFile(source);
    await importAwayGuardCustomImage(source);

    const dataUrl = await readAwayGuardCustomImageDataUrl(AWAY_GUARD_CUSTOM_IMAGE_FILE);
    expect(dataUrl).toMatch(/^data:image\/webp;base64,/);
    expect(encodeURIComponent(privacyScreenHtml('', '', 'custom', dataUrl)).length).toBeLessThan(2 * 1024 * 1024);
    const stored = await sharp(fs.readFileSync(storedPath())).metadata();
    expect(stored.width! / stored.height!).toBeCloseTo(width / height, 2);

    fs.writeFileSync(storedPath(), await detailed.clone().webp({ quality: 90 }).toBuffer());
    expect(await resolveAwayGuardCover({
      awayGuardAppearance: 'custom',
      awayGuardCustomImage: AWAY_GUARD_CUSTOM_IMAGE_FILE,
    })).toEqual({ appearance: 'default', customImageDataUrl: null });
  });

  it('accepts a transparent PNG cover and reports it as a usable custom image', async () => {
    const source = path.join(h.dir, 'transparent.png');
    await sharp({
      create: { width: 40, height: 24, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 0.5 } },
    })
      .png()
      .toFile(source);
    await importAwayGuardCustomImage(source);
    expect(await readAwayGuardCustomImageDataUrl(AWAY_GUARD_CUSTOM_IMAGE_FILE)).toMatch(
      /^data:image\/webp;base64,/,
    );
  });

  it('keeps a detailed transparent picture usable on the black cover page', async () => {
    const source = path.join(h.dir, 'detailed.png');
    await sharp(crypto.randomBytes(1200 * 1200 * 4), { raw: { width: 1200, height: 1200, channels: 4 } })
      .png()
      .toFile(source);
    await importAwayGuardCustomImage(source);
    const dataUrl = await readAwayGuardCustomImageDataUrl(AWAY_GUARD_CUSTOM_IMAGE_FILE);
    expect(dataUrl).toMatch(/^data:image\/webp;base64,/);
    expect(encodeURIComponent(privacyScreenHtml('', '', 'custom', dataUrl)).length).toBeLessThan(2 * 1024 * 1024);
  });

  it('rejects non-image content, oversized files, and unsafe image references', async () => {
    const invalid = path.join(h.dir, 'not-image.png');
    fs.writeFileSync(invalid, 'not an image');
    await expect(importAwayGuardCustomImage(invalid)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(fs.existsSync(storedPath())).toBe(false);

    const huge = path.join(h.dir, 'huge.png');
    fs.writeFileSync(huge, '');
    fs.truncateSync(huge, AWAY_GUARD_IMAGE_MAX_FILE_BYTES + 1);
    await expect(importAwayGuardCustomImage(huge)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

    expect(await readAwayGuardCustomImageDataUrl('../escape.webp')).toBeNull();
  });

  it('rejects a stored WebP whose header is intact but whose image data cannot be decoded', async () => {
    const source = path.join(h.dir, 'source.png');
    await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 1, g: 2, b: 3 } } })
      .png()
      .toFile(source);
    await importAwayGuardCustomImage(source);
    const original = fs.readFileSync(storedPath());
    expect(original.length).toBeGreaterThan(30);
    const damaged = Buffer.alloc(original.length, 0xff);
    original.copy(damaged, 0, 0, 30);
    fs.writeFileSync(storedPath(), damaged);
    await expect(sharp(damaged).raw().toBuffer()).rejects.toThrow();
    expect(await readAwayGuardCustomImageDataUrl(AWAY_GUARD_CUSTOM_IMAGE_FILE)).toBeNull();
    expect(await resolveAwayGuardCover({
      awayGuardAppearance: 'custom',
      awayGuardCustomImage: AWAY_GUARD_CUSTOM_IMAGE_FILE,
    })).toEqual({ appearance: 'default', customImageDataUrl: null });
  });

  it('falls back to the default appearance when the stored cover is missing or damaged, and leaves default and black intact', async () => {
    expect(await resolveAwayGuardCover({
      awayGuardAppearance: 'custom',
      awayGuardCustomImage: AWAY_GUARD_CUSTOM_IMAGE_FILE,
    })).toEqual({ appearance: 'default', customImageDataUrl: null });

    const source = path.join(h.dir, 'source.png');
    await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 1, g: 2, b: 3 } } })
      .png()
      .toFile(source);
    await importAwayGuardCustomImage(source);
    const valid = await readAwayGuardCustomImageDataUrl(AWAY_GUARD_CUSTOM_IMAGE_FILE);
    expect(await resolveAwayGuardCover({
      awayGuardAppearance: 'black',
      awayGuardCustomImage: AWAY_GUARD_CUSTOM_IMAGE_FILE,
    })).toEqual({ appearance: 'black', customImageDataUrl: valid });

    fs.writeFileSync(storedPath(), 'broken');
    expect(await readAwayGuardCustomImageDataUrl(AWAY_GUARD_CUSTOM_IMAGE_FILE)).toBeNull();
    expect(await resolveAwayGuardCover({
      awayGuardAppearance: 'custom',
      awayGuardCustomImage: AWAY_GUARD_CUSTOM_IMAGE_FILE,
    })).toEqual({ appearance: 'default', customImageDataUrl: null });

    removeAwayGuardCustomImage();
    expect(fs.existsSync(storedPath())).toBe(false);
    expect(await resolveAwayGuardCover({
      awayGuardAppearance: 'black',
      awayGuardCustomImage: null,
    })).toEqual({ appearance: 'black', customImageDataUrl: null });
  });
});
