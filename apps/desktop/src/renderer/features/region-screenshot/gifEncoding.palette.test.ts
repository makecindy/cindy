import { expect, it, vi } from 'vitest';
import { applyPalette, GIFEncoder, quantize } from 'gifenc';
import { GifEncoding } from './gifEncoding';

const { palette } = vi.hoisted(() => ({ palette: [[7, 0, 0], [1, 0, 0], [18, 0, 0]] }));
vi.mock('gifenc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('gifenc')>();
  return { ...actual, quantize: vi.fn(() => palette), applyPalette: vi.fn(actual.applyPalette) };
});

it('preserves gifenc ties and resets first-color choices when a reused color bucket is reordered', () => {
  const first = new Uint8ClampedArray([4, 0, 0, 255, 7, 0, 0, 255, 18, 0, 0, 255]);
  const moved = new Uint8ClampedArray([7, 0, 0, 255, 4, 0, 0, 255, 18, 0, 0, 255]);
  const alpha = moved.slice();
  alpha[3] = 80;
  expect([...applyPalette(first, palette, 'rgb444')]).toEqual([1, 1, 2]);
  expect([...applyPalette(moved, palette, 'rgb444')]).toEqual([0, 0, 2]);

  const initialPaletteCalls = vi.mocked(applyPalette).mock.calls.length;
  const actual = new GifEncoding(3, 1);
  actual.add(first, 0);
  actual.add(first.slice(), 40);
  actual.add(moved, 80);
  actual.pause(160);
  actual.add(alpha, 200);
  if (new Uint8Array(new Uint32Array([1]).buffer)[0] === 1) {
    expect(vi.mocked(applyPalette).mock.calls).toHaveLength(initialPaletteCalls);
  }

  const expected = GIFEncoder();
  for (const [pixels, delay] of [[first, 80], [moved, 80], [alpha, 110]] as const) {
    expected.writeFrame(applyPalette(pixels, palette, 'rgb444'), 3, 1, { palette, delay, repeat: 0 });
  }
  expected.finish();
  expect(actual.finish(310)).toEqual(expected.bytes());
});

it('preserves legacy byte-view handling for nonzero-offset RGBA data', () => {
  const all = new Uint8ClampedArray([7, 0, 0, 255, 4, 0, 0, 255, 18, 0, 0, 255]);
  const view = all.subarray(4);
  const actual = new GifEncoding(2, 1);
  actual.add(view, 0);

  const expected = GIFEncoder();
  expected.writeFrame(applyPalette(view, palette, 'rgb444'), 2, 1, { palette, delay: 40, repeat: 0 });
  expected.finish();
  expect(actual.finish(40)).toEqual(expected.bytes());
});

it('keeps gifenc on the original mapping path for larger palettes', () => {
  const widePalette = Array.from({ length: 65 }, (_, red) => [red, 0, 0]);
  vi.mocked(quantize).mockReturnValueOnce(widePalette);
  const frame = new Uint8ClampedArray([7, 0, 0, 255, 18, 0, 0, 255]);
  const previousCalls = vi.mocked(applyPalette).mock.calls.length;
  const actual = new GifEncoding(2, 1);
  actual.add(frame, 0);
  expect(vi.mocked(applyPalette).mock.calls).toHaveLength(previousCalls + 1);
  expect(vi.mocked(applyPalette).mock.lastCall).toEqual([frame, widePalette, 'rgb444']);
  const expected = GIFEncoder();
  expected.writeFrame(applyPalette(frame, widePalette, 'rgb444'), 2, 1, { palette: widePalette, delay: 80, repeat: 0 });
  expected.finish();
  expect(actual.finish(80)).toEqual(expected.bytes());
});
