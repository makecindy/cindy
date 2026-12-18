import { describe, expect, it } from 'vitest';
import {
  arcStart,
  columns,
  platterY,
  plotBounds,
  rankTimes,
  startScrub,
  stopX,
  stops,
  sweep,
  trainPosition,
} from '../recapGestures';
import { recapThemes } from '../recapThemes';
const history = Array.from({ length: 121 }, (_, i) => ({
  to: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10),
  changes: i < 20 ? 0 : i < 93 ? 1 : 2,
}));
describe.each([400, 496])('direct manipulation at %i', (w) => {
  const { margin, width, center, radius } = plotBounds(w);
  const point = (x: number, y = 202) => ({ x, y });
  it('allows absolute date selection and relative fine panning', () => {
    const a = point(w / 2);
    const scrub = (theme: 'story' | 'mountains' | 'pulse' | 'prism') =>
      startScrub(theme, history, 121, w, 60, a)!;
    expect(scrub('story')(point(margin + 34))).toBe(0);
    expect(scrub('story')(point(w - margin - 5))).toBe(120);
    expect(scrub('prism')(point(margin + width / 4))).toBe(30);
    expect(scrub('mountains')(point(margin))).toBe(81);
    expect(scrub('pulse')(point(w / 2, 118))).toBe(120);
    expect(scrub('pulse')(point(w / 2, 500))).toBe(0);
  });
  it('maps an orbit to a year while vinyl scratches across the angle boundary in either direction', () => {
    const dial = (angle: number) =>
      point(center + radius * Math.cos(angle), platterY + radius * Math.sin(angle));
    const orbit = startScrub('orbit', history, 121, w, 0, dial(arcStart))!;
    for (const i of [0, 60, 120]) expect(orbit(dial(arcStart + (i * sweep) / 120))).toBe(i);
    const spin = startScrub('vinyl', history, 121, w, 60, dial(Math.PI * 0.75))!;
    expect(spin(dial(-Math.PI * 0.75))).toBe(75);
    expect(spin(dial(Math.PI * 0.75))).toBe(60);
    expect(startScrub('vinyl', history, 121, w, 60, point(center, platterY))).toBeUndefined();
  });
  it('snaps only to changes and endpoints or the first available day of the month', () => {
    expect(stops(history, 'train')).toEqual([0, 20, 93, 120]);
    expect(stops(history, 'lanterns')).toEqual([0, 31, 59, 90, 120]);
    expect(trainPosition(stops(history, 'train'), 10)).toBe(0.5);
    for (const theme of ['train', 'lanterns'] as const) {
      const dates = stops(history, theme);
      const hit = startScrub(theme, history, 121, w, 60, point(w / 2, 300))!;
      dates.forEach((i, j) => expect(hit(point(stopX(j, dates.length, w), 302))).toBe(i));
      expect(startScrub(theme, history, 121, w, 60, point(w / 2))).toBeUndefined();
    }
    expect(startScrub('lanterns', history.slice(0, 5), 5, w, 3, point(w / 2, 300))!(point(0))).toBe(0);
  });
  it('ignores artwork outside the active plot', () => {
    for (const theme of recapThemes)
      expect(startScrub(theme, history, 121, w, 45, point(600, 390))).toBeUndefined();
  });
});
it('lands the last odd ranking on a whole row and exposes every model on both layouts', () => {
  for (const theme of recapThemes) {
    for (const n of [9, 10, 57, 58]) {
      const times = Array.from({ length: n - 7 }, (_, i) => i * 130);
      const anchors = rankTimes(theme, times)!;
      expect(anchors.at(-1)).toBe(times.at(-1));
      const last = (anchors.length - 1) * columns(theme);
      expect(n - last).toBeGreaterThanOrEqual(7);
      expect(n - last).toBeLessThanOrEqual(8);
      const move = startScrub(theme, undefined, anchors.length, 400, 0, { x: 200, y: 350 })!;
      expect(move({ x: 200, y: 106 })).toBe(Math.min(8 / columns(theme), anchors.length - 1));
    }
  }
});

it('lands on the chosen date stamp, including the outermost days in either orientation', () => {
  for (const w of [400, 496])
    for (const theme of recapThemes) {
      const { margin, width } = plotBounds(w);
      const hit = startScrub(theme, history, 7, w, 0, { x: w / 2, y: 304 }, true)!;
      for (let i = 0; i < 7; i++) expect(hit({ x: margin + (width * (i + 0.5)) / 7, y: 304 })).toBe(i);
      expect(hit({ x: -10, y: 320 })).toBe(0);
      expect(hit({ x: w + 20, y: 320 })).toBe(6);
    }
});
