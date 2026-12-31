import { afterEach, expect, it, vi } from 'vitest';
import { drawAnnotations, type ShapeAnnotation } from '../annotations';

afterEach(() => { vi.unstubAllGlobals(); });

const frame = { width: 40, height: 30 } as HTMLCanvasElement;
const source = { frame, ratioX: 2, ratioY: 1.5, offsetX: 10, offsetY: 20 };
const mask: ShapeAnnotation = {
  id: 'a', kind: 'blur', color: 'red', size: 0,
  from: { x: 9, y: 19 }, to: { x: 31, y: 41 },
};

function context() {
  return {
    save() {}, restore() {}, beginPath() {}, clip() {},
    getTransform: () => ({ a: 2, d: 1.5, e: -20, f: -30 }),
    drawImage: vi.fn(), rect: vi.fn(),
  };
}

it('extends all four corners before replacing the padded preview with its blur', () => {
  const ctx = context();
  const scratch = { ...context(), filter: 'none', globalCompositeOperation: 'source-over', canvas: {} };
  const getContext = vi.fn(() => scratch);
  vi.stubGlobal('document', { createElement: () => ({ getContext }) });
  drawAnnotations(ctx as unknown as CanvasRenderingContext2D, [mask], { ...source, profiledPreview: true });
  expect(getContext).toHaveBeenCalledWith('2d', { alpha: false, colorSpace: 'display-p3', colorType: 'float16' });
  for (const x of [0, 39]) for (const y of [0, 29]) {
    expect(scratch.drawImage).toHaveBeenCalledWith(frame, x, y, 1, 1,
      x === 0 ? 0 : 64, y === 0 ? 0 : 54, 24, 24);
  }
  expect(scratch.drawImage).toHaveBeenLastCalledWith(scratch.canvas, 0, 0);
  expect(scratch.filter).toBe('blur(8px)');
  expect(scratch.globalCompositeOperation).toBe('copy');
  expect(ctx.rect).toHaveBeenCalledWith(10, 20, 20, 20);
});

it('covers every touched output pixel for fractional mosaic bounds', () => {
  const ctx = context();
  const scratch = { ...context(), canvas: {} };
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => scratch }) });
  drawAnnotations(ctx as unknown as CanvasRenderingContext2D, [
    { ...mask, kind: 'mosaic', from: { x: 10.2, y: 20.4 }, to: { x: 17.9, y: 25.8 } },
  ], source);
  expect(ctx.drawImage).toHaveBeenCalledWith(scratch.canvas, 0, 0, 1, 1, 10, 20, 8, 6);
});
