import { expect, it } from 'vitest';
import { windowDisplaySize } from '../displayChoices';

it.each([
  [1512, 982, 1512, 982],
  [977, 651, 977, 651],
  [601, 1373, 601, 1373],
  [3440, 1440, 2560, 1072],
  [240, 720, 320, 960],
  [3600, 360, 2560, 320],
])('matches the usable %i × %i viewport within the host limits', (w, h, width, height) => {
  expect(windowDisplaySize(w, h)).toEqual({ width, height });
});

it('ignores windows without a measurable picture', () => {
  expect(windowDisplaySize(0, 600)).toBeNull();
  expect(windowDisplaySize(600, NaN)).toBeNull();
});
