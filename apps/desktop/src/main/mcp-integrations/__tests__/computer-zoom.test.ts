import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cropZoomRegion, mapZoomPoints } from '../computer-zoom.js';

const observed = { width: 400, height: 200 };
let directory: string;
let file: string;

beforeAll(async () => {
  directory = mkdtempSync(path.join(os.tmpdir(), 'cindy-zoom-test-'));
  file = path.join(directory, 'window.png');
  const marker = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#ff0000' } }).png().toBuffer();
  await sharp({ create: { width: 800, height: 400, channels: 3, background: '#ffffff' } })
    .composite([{ input: marker, left: 200, top: 100 }])
    .png()
    .toFile(file);
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe('window zoom', () => {
  it('crops native pixels with padding and maps points back to the observed screenshot', async () => {
    const image = await cropZoomRegion(file, { x1: 100, y1: 50, x2: 120, y2: 70 }, observed);
    expect(image).toMatchObject({ width: 56, height: 56 });
    const { data, info } = await sharp(Buffer.from(image.data, 'base64')).raw().toBuffer({ resolveWithObject: true });
    const center = (28 * info.width + 28) * info.channels;
    expect(data[center]).toBeGreaterThan(200);
    expect(data[center + 1]).toBeLessThan(60);
    expect(mapZoomPoints({ x: 28, y: 28 }, image.frame)).toEqual({ x: 110, y: 60 });
    expect(mapZoomPoints({ from_x: 0, from_y: 0, to_x: 56, to_y: 56 }, image.frame))
      .toEqual({ from_x: 96, from_y: 46, to_x: 124, to_y: 74 });
  });

  it('keeps large regions inside the inline edge limit', async () => {
    const image = await cropZoomRegion(file, { x1: 0, y1: 0, x2: 400, y2: 200 }, observed);
    expect(image).toMatchObject({ width: 800, height: 400, frame: { originX: 0, originY: 0, scaleX: 0.5, scaleY: 0.5 } });
  });

  it.each([
    ['an inverted region', { x1: 20, y1: 0, x2: 10, y2: 10 }, observed, 'INVALID_ARGS'],
    ['a region outside the window', { x1: 500, y1: 0, x2: 600, y2: 10 }, observed, 'INVALID_ARGS'],
    ['a window resized after its screenshot', { x1: 0, y1: 0, x2: 10, y2: 10 }, { width: 400, height: 300 }, 'screenshot_context_missing'],
  ])('refuses %s', async (_case, region, size, code) => {
    await expect(cropZoomRegion(file, region, size)).rejects.toMatchObject({ code, outcomeUnknown: false });
  });
});
