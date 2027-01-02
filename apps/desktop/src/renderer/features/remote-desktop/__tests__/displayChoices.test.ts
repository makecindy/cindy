import { expect, it } from 'vitest';
import { formatRemoteDisplayLabel, windowDisplaySize } from '../displayChoices';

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

it('formats numbered display labels with model names and strips duplicate suffixes', () => {
  const translateZh = (
    key: 'remoteDesktop.displayNumber' | 'remoteDesktop.displayNamed',
    params: { number: number; name?: string },
  ) =>
    key === 'remoteDesktop.displayNamed'
      ? `显示屏 ${params.number} (${params.name})`
      : `显示屏 ${params.number}`;

  const twinDell = [
    { id: 'd1', name: 'DELL U2719D (1)' },
    { id: 'd2', name: 'DELL U2719D (2)' },
  ];
  expect(formatRemoteDisplayLabel(twinDell, 0, translateZh)).toBe('显示屏 1 (DELL U2719D)');
  expect(formatRemoteDisplayLabel(twinDell, 1, translateZh)).toBe('显示屏 2 (DELL U2719D)');

  const genericAndNamed = [
    { id: 'd1', name: 'Display 1' },
    { id: 'd2', name: 'Studio Display' },
    { id: 'd3', name: '' },
  ];
  expect(formatRemoteDisplayLabel(genericAndNamed, 0, translateZh)).toBe('显示屏 1');
  expect(formatRemoteDisplayLabel(genericAndNamed, 1, translateZh)).toBe('显示屏 2 (Studio Display)');
  expect(formatRemoteDisplayLabel(genericAndNamed, 2, translateZh)).toBe('显示屏 3');

  const uniqueParenthesized = [{ id: 'd1', name: 'ProArt (2024)' }];
  expect(formatRemoteDisplayLabel(uniqueParenthesized, 0, translateZh)).toBe(
    '显示屏 1 (ProArt (2024))',
  );
});
