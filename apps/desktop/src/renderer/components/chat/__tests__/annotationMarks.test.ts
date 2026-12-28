// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import type { AnnotationMark } from '@cindy/maker-shared/image-annotation-marks';
import {
  annotationPaint,
  annotationRegionsFor,
  cropBox,
  cropRegion,
  hitMark,
  layoutText,
} from '../annotationMarks';

const SIZE = { width: 2000, height: 1000 };
const rect: AnnotationMark = { kind: 'rect', points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.6 }] };
const step = (value: number, x: number, y: number): AnnotationMark => ({
  kind: 'step',
  step: value,
  points: [{ x, y }],
});

describe('regions described to the model', () => {
  it('names the number and label that sit on the shape they mark', () => {
    const [region, ...rest] = annotationRegionsFor([rect, step(3, 0.4, 0.4)], SIZE, null);
    expect(rest).toEqual([]);
    expect(region!.labels).toEqual(['3']);
    expect(region!.x1).toBeCloseTo(0.5, 2);
  });

  it('keeps separately numbered spots apart', () => {
    const labels = annotationRegionsFor(
      [step(1, 0.1, 0.1), step(2, 0.12, 0.1), step(3, 0.8, 0.8)],
      SIZE,
      null,
    ).map((region) => region.labels);
    expect(labels).toEqual(expect.arrayContaining([['1'], ['2'], ['3']]));
  });

  it('uses the coordinates of the cropped image and leaves out what was cropped away', () => {
    const crop = { x: 600, y: 200, width: 800, height: 600 };
    const regions = annotationRegionsFor([rect, step(9, 0.05, 0.05)], SIZE, crop);
    expect(regions).toHaveLength(1);
    expect(regions[0]!.x0).toBeCloseTo((800 - 600) / 800, 2);
    expect(regions[0]!.y1).toBeCloseTo((600 - 200) / 600, 2);
    expect(cropRegion(crop, SIZE)).toEqual({ x0: 0.3, y0: 0.2, x1: 0.7, y1: 0.8 });
  });
});

describe('cropBox', () => {
  const crop = (x0: number, y0: number, x1: number, y1: number): AnnotationMark => ({
    kind: 'crop',
    points: [{ x: x0, y: y0 }, { x: x1, y: y1 }],
  });

  it('applies whole pixels only when there is something to show and something to cut', () => {
    expect(cropBox([rect, crop(0.3, 0.2, 0.7, 0.8)], SIZE)).toEqual({
      x: 600,
      y: 200,
      width: 800,
      height: 600,
    });
    expect(cropBox([rect], SIZE)).toBeNull();
    expect(cropBox([crop(0.3, 0.2, 0.7, 0.8)], SIZE)).toBeNull();
    expect(cropBox([rect, crop(0, 0, 1, 1)], SIZE)).toBeNull();
    expect(cropBox([rect, crop(0.5, 0.5, 0.5, 0.5)], { width: 1001, height: 1001 })).toBeNull();
    expect(cropBox([rect, crop(0.5, 0.5, 0.5, 0.5)], { width: 1, height: 1 })).toBeNull();
    expect(cropBox([rect, crop(-0.5, 0.2, 0, 0.8)], SIZE)).toBeNull();
  });
});

describe('text labels', () => {
  const label = (text: string, x = 0.1): AnnotationMark => ({
    kind: 'text',
    text,
    points: [{ x, y: 0.1 }],
  });

  it('wraps at the image edge without losing or reordering characters', () => {
    const text = '这一段说明会一直写到图片右侧边缘然后自动换行，不会被裁掉，也不会丢字。'.repeat(4);
    const { lines, box } = layoutText(label(text, 0.6), SIZE);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join('')).toBe(text);
    expect(box.x + box.width).toBeLessThanOrEqual(SIZE.width);
    expect(lines.slice(1).some((line) => /^[，。]/.test(line))).toBe(false);
  });

  it('breaks western text between words and keeps manual line breaks', () => {
    const { lines } = layoutText(label(`first\n${'export button '.repeat(20).trim()}`, 0.7), SIZE);
    expect(lines[0]).toBe('first');
    expect(lines.length).toBeGreaterThan(2);
    for (const line of lines.slice(1)) expect(line).toMatch(/^(export|button)( (export|button))*$/);
  });
});

describe('hitMark', () => {
  it('grabs an outline by its edge and a filled shape anywhere', () => {
    const middle = { x: 900, y: 500 };
    const edge = { x: 800, y: 500 };
    expect(hitMark(rect, SIZE, edge, 7, true)).toBe(true);
    expect(hitMark(rect, SIZE, middle, 7, true)).toBe(false);
    expect(hitMark({ ...rect, filled: true }, SIZE, middle, 7, true)).toBe(true);
    expect(hitMark({ ...rect, filled: true }, SIZE, middle, 7, false)).toBe(false);
  });
});

describe('annotationPaint', () => {
  it('fills lightly so that the image underneath stays readable', () => {
    const filled = annotationPaint({ ...rect, filled: true }, SIZE).ink[0];
    expect(filled).toMatchObject({ type: 'path', fill: '#FF3B30' });
    expect(filled!.type === 'path' && filled!.fillOpacity).toBeLessThan(0.3);
  });

  it('gives light inks a dark outline', () => {
    const outline = (ink: AnnotationMark['ink']) =>
      (annotationPaint({ ...rect, ink }, SIZE).outline[0] as { stroke?: string }).stroke;
    expect(outline('white')).not.toBe(outline('red'));
    expect(outline('yellow')).toBe(outline('white'));
  });
});
