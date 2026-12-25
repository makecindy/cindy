import { fileURLToPath } from 'node:url';
import { createCanvas, GlobalFonts, loadImage } from '@napi-rs/canvas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  handleWindowsBadgeRenderMessage,
  renderWindowsBadgePng,
} from '../windowsBadgeRenderProcess';

function hasRenderableDigits(): boolean {
  const probe = createCanvas(24, 24);
  const ctx = probe.getContext('2d');
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, 24, 24);
  ctx.fillStyle = '#fff';
  ctx.font = 'bold 16px "Segoe UI", sans-serif';
  ctx.fillText('3', 2, 18);
  const { data } = ctx.getImageData(0, 0, 24, 24);
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] > 200 && data[i + 1] > 200 && data[i + 2] > 200) return true;
  }
  return false;
}

describe('Windows numeric taskbar badge renderer process', () => {
  let fixtureFont: ReturnType<typeof GlobalFonts.registerFromPath> = null;
  beforeAll(() => {
    fixtureFont = GlobalFonts.registerFromPath(
      fileURLToPath(
        new URL('../../../native/menubar/BarlowCondensed-SemiBold.ttf', import.meta.url),
      ),
      'Segoe UI',
    );
    expect(fixtureFont).not.toBeNull();
  });
  afterAll(() => {
    if (fixtureFont) GlobalFonts.remove(fixtureFont);
  });

  it.each([1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 8])(
    'renders exact physical dimensions at %s scale for the native Shell bridge',
    (scale) => {
      const png = renderWindowsBadgePng('1', scale);
      expect(png.readUInt32BE(16)).toBe(Math.round(16 * scale));
      expect(png.readUInt32BE(20)).toBe(Math.round(16 * scale));
    },
  );

  it('answers a render request with one PNG per requested scale in order', () => {
    const response = handleWindowsBadgeRenderMessage({
      kind: 'render',
      id: 'job-1',
      label: '7',
      scaleFactors: [2, 1, 1.75],
    });
    expect(response).toMatchObject({ kind: 'result', id: 'job-1', ok: true });
    const pngs = response?.ok ? response.pngs : [];
    expect(pngs.map((png) => Buffer.from(png).readUInt32BE(16))).toEqual([32, 16, 28]);
    for (const png of pngs) expect(Buffer.from(png).subarray(1, 4).toString()).toBe('PNG');
  });

  it.each([
    null,
    { kind: 'render', id: '', label: '1', scaleFactors: [1] },
    { kind: 'render', id: 'x', label: '0', scaleFactors: [1] },
    { kind: 'render', id: 'x', label: '100', scaleFactors: [1] },
    { kind: 'render', id: 'x', label: '<svg>', scaleFactors: [1] },
    { kind: 'render', id: 'x', label: '1', scaleFactors: [] },
    { kind: 'render', id: 'x', label: '1', scaleFactors: [0.5] },
    { kind: 'render', id: 'x', label: '1', scaleFactors: [9] },
    { kind: 'render', id: 'x', label: '1', scaleFactors: [1, 1, 1, 1, 1, 1, 1, 1, 1] },
    { kind: 'render', id: 'x', label: '1', scaleFactors: [Number.NaN] },
  ])('ignores malformed request %#', (request) => {
    expect(handleWindowsBadgeRenderMessage(request)).toBeNull();
  });

  it('renders different labels and the capped 99+ label distinctly', () => {
    expect(renderWindowsBadgePng('1', 2).equals(renderWindowsBadgePng('2', 2))).toBe(false);
    expect(renderWindowsBadgePng('99', 2).equals(renderWindowsBadgePng('99+', 2))).toBe(false);
  });

  it('contains red fill, white digits and transparent corners in the actual PNG', async () => {
    const canvas = createCanvas(32, 32);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(await loadImage(renderWindowsBadgePng('3', 2)), 0, 0);
    const { data } = ctx.getImageData(0, 0, 32, 32);
    expect(data[3]).toBe(0);
    let redPixels = 0;
    let whitePixels = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] === 217 && data[i + 1] === 31 && data[i + 2] === 55 && data[i + 3] === 255)
        redPixels++;
      if (data[i] === 255 && data[i + 1] === 255 && data[i + 2] === 255 && data[i + 3] === 255)
        whitePixels++;
    }
    expect(redPixels).toBeGreaterThan(100);
    if (hasRenderableDigits()) {
      expect(whitePixels).toBeGreaterThan(10);
    } else {
      expect(whitePixels).toBe(0);
    }
  });
});
