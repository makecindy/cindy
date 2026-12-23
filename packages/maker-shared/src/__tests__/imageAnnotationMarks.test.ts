import { describe, expect, it } from 'vitest';
import {
  CROP_MIN_EDGE_PX,
  annotationMarksEqual,
  coerceAnnotationMarks,
  fitAnnotationCrop,
  persistAnnotationMarks,
  readPersistedAnnotationMarks,
  sanitizeAnnotationCrop,
  type AnnotationMark,
} from '../imageAnnotationMarks';

const pen: AnnotationMark = { points: [{ x: 0.1, y: 0.2 }, { x: 0.3, y: 0.4 }] };
const everyKind: AnnotationMark[] = [
  { ...pen, ink: 'blue', size: 2 },
  { kind: 'rect', points: pen.points, filled: true },
  { kind: 'ellipse', points: pen.points, ink: 'white' },
  { kind: 'polygon', points: [...pen.points, { x: 0.5, y: 0.1 }], size: 0 },
  { kind: 'line', points: pen.points },
  { kind: 'arrow', points: pen.points },
  { kind: 'step', step: 12, points: [{ x: 0.5, y: 0.5 }] },
  { kind: 'text', text: '第一行\nsecond', points: [{ x: 0.2, y: 0.2 }] },
  { kind: 'crop', fitted: true, points: pen.points },
];

describe('persisted annotation marks', () => {
  it('keeps plain red pen strokes in the field older clients already read', () => {
    expect(persistAnnotationMarks([pen])).toEqual({ annotationStrokes: [pen] });
    expect(persistAnnotationMarks([])).toEqual({});
    expect(persistAnnotationMarks(undefined)).toEqual({});
  });

  it('never hands new shapes to older clients as if they were freehand strokes', () => {
    for (const mark of everyKind) {
      expect(persistAnnotationMarks([pen, mark])).toEqual({ annotationMarks: [pen, mark] });
    }
  });

  it('round-trips every kind of mark through JSON', () => {
    const stored = JSON.parse(JSON.stringify(persistAnnotationMarks(everyKind)));
    const restored = readPersistedAnnotationMarks(stored);
    expect(restored).toEqual(everyKind);
    expect(annotationMarksEqual(restored!, everyKind)).toBe(true);
  });

  it('reads strokes written before shapes existed', () => {
    expect(readPersistedAnnotationMarks({ annotationStrokes: [pen] })).toEqual([pen]);
    expect(readPersistedAnnotationMarks({})).toBeNull();
  });

  it('rejects the whole list when any mark cannot be drawn faithfully', () => {
    for (const broken of [
      { kind: 'sticker', points: pen.points },
      { kind: 'rect', points: [pen.points[0]] },
      { kind: 'polygon', points: pen.points },
      { kind: 'text', text: '  ', points: pen.points },
      { kind: 'step', step: 0, points: pen.points },
      { points: [{ x: Number.NaN, y: 0 }] },
      { ...pen, ink: 'purple' },
      null,
    ]) {
      expect(coerceAnnotationMarks([pen, broken])).toBeNull();
    }
  });
});

describe('annotationMarksEqual', () => {
  it('treats spelled-out defaults and omitted defaults as the same mark', () => {
    expect(
      annotationMarksEqual([pen], [{ ...pen, kind: 'pen', ink: 'red', size: 1, filled: false }]),
    ).toBe(true);
  });

  it('notices a change to any visible property', () => {
    const rect: AnnotationMark = { kind: 'rect', points: pen.points };
    for (const changed of [
      { ...rect, kind: 'ellipse' as const },
      { ...rect, ink: 'green' as const },
      { ...rect, size: 2 as const },
      { ...rect, filled: true },
      { ...rect, points: [pen.points[0]!, { x: 0.3, y: 0.41 }] },
    ]) {
      expect(annotationMarksEqual([rect], [changed])).toBe(false);
    }
  });
});

describe('fitAnnotationCrop', () => {
  it('surrounds the marks with context', () => {
    const crop = fitAnnotationCrop([{ x: 800, y: 500, width: 400, height: 300 }], 2000, 1200)!;
    expect(crop).toEqual({ x: 680, y: 380, width: 640, height: 540 });
  });

  it('keeps small marks readable and stays inside the image', () => {
    const crop = fitAnnotationCrop([{ x: 1980, y: 0, width: 20, height: 10 }], 2000, 1200)!;
    expect(crop.width).toBeGreaterThanOrEqual(CROP_MIN_EDGE_PX);
    expect(crop.height).toBeGreaterThanOrEqual(CROP_MIN_EDGE_PX);
    expect(crop.y).toBe(0);
    expect(crop.x + crop.width).toBe(2000);
  });

  it('never exceeds an image smaller than the minimum crop', () => {
    expect(fitAnnotationCrop([{ x: 10, y: 10, width: 20, height: 20 }], 200, 120)).toEqual({
      x: 0,
      y: 0,
      width: 200,
      height: 120,
    });
  });
});

describe('sanitizeAnnotationCrop', () => {
  it('accepts a real area only', () => {
    expect(sanitizeAnnotationCrop({ x0: 0.1, y0: 0.2, x1: 0.6, y1: 0.7, labels: ['x'] })).toEqual({
      x0: 0.1,
      y0: 0.2,
      x1: 0.6,
      y1: 0.7,
    });
    for (const value of [undefined, 'bad', { x0: 0.5, y0: 0.1, x1: 0.5, y1: 0.9 }, { x0: 0 }]) {
      expect(sanitizeAnnotationCrop(value)).toBeUndefined();
    }
  });
});
