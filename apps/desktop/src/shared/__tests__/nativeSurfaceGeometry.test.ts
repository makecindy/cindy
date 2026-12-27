import { describe, expect, it } from 'vitest';

import { intersectNativeSurfaceRects, readNativeSurfaceRect, toNativeSurfaceBounds } from '../nativeSurfaceGeometry';

describe('native surface geometry', () => {
  const rect = { x: 4.25, y: 8.75, width: 12.5, height: 9.5 };
  const content = { x: 200, y: 300, width: 100, height: 80, scaleFactor: 2 };

  it('preserves CSS fractions and applies host zoom once with inward rounding', () => {
    expect(readNativeSurfaceRect(rect)).toEqual(rect);
    expect(toNativeSurfaceBounds(rect, 1.5, content)).toEqual({ x: 7, y: 14, width: 18, height: 13 });
    expect(toNativeSurfaceBounds(rect, 1, content)).toEqual({ x: 5, y: 9, width: 11, height: 9 });
  });

  it('clips to the content size without adding the screen origin or multiplying by DPI', () => {
    expect(toNativeSurfaceBounds({ x: -1, y: 30, width: 55, height: 50 }, 2, content))
      .toEqual({ x: 0, y: 60, width: 100, height: 20 });
  });

  it('intersects clipping rectangles before rounding and hides empty intersections', () => {
    expect(intersectNativeSurfaceRects(rect, { x: 6.5, y: 7, width: 3, height: 4 }))
      .toEqual({ x: 6.5, y: 8.75, width: 3, height: 2.25 });
    expect(intersectNativeSurfaceRects(rect, { x: 16.75, y: 9, width: 10, height: 2 })).toBeNull();
    expect(toNativeSurfaceBounds({ ...rect, width: 0 }, 1, content)).toBeNull();
    expect(toNativeSurfaceBounds({ ...rect, width: 0.1 }, 1, content)).toBeNull();
    expect(toNativeSurfaceBounds({ ...rect, x: 101 }, 1, content)).toBeNull();
  });

  it.each([
    { x: NaN }, { y: Infinity }, { width: -0.1 }, { height: -1 },
    { x: 32_769 }, { y: -32_769 }, { width: 16_385 }, { height: Infinity },
  ])('rejects invalid or excessive input %o', patch => {
    expect(readNativeSurfaceRect({ ...rect, ...patch })).toBeNull();
    expect(toNativeSurfaceBounds({ ...rect, ...patch }, 1, content)).toBeNull();
  });

  it.each([0, -1, NaN, Infinity])('rejects invalid host zoom %s', zoom => {
    expect(toNativeSurfaceBounds(rect, zoom, content)).toBeNull();
  });
});
