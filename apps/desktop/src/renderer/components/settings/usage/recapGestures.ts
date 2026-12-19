import { MODEL_ROWS, type Story } from './recapStory';
import type { RecapTheme } from './recapThemes';

type History = Pick<Story['timeline'][number], 'to' | 'changes'>[];
export function columns(theme: RecapTheme) {
  return ['lanterns', 'train', 'vinyl', 'pulse'].includes(theme) ? 2 : 1;
}
export function rankTimes(theme: RecapTheme, times?: number[]) {
  if (!times || columns(theme) === 1) return times;
  return times.filter((_, i) => i % 2 === 0 || i === times.length - 1);
}
export const widePlotOffset = 38;
export const turn = 2 * Math.PI;
export const arcStart = Math.PI * 0.65;
export const sweep = Math.PI * 1.7;
export const horizon = 42;
export const platterY = 211;
export function plotBounds(w: number) {
  const margin = w > 400 ? 44 : 22;
  const width = w - 2 * margin;
  return { margin, width, center: margin + width * 0.25, radius: width * 0.237 };
}
export function stops(history: History, theme: 'train' | 'lanterns') {
  const list: number[] = [];
  history.forEach(({ to, changes }, i) => {
    if (
      !i ||
      (theme === 'train'
        ? changes !== history[i - 1].changes
        : to.slice(0, 7) !== history[i - 1].to.slice(0, 7))
    )
      list.push(i);
  });
  if (theme === 'train' && history.length > 1 && list.at(-1) !== history.length - 1)
    list.push(history.length - 1);
  return list;
}
export function stopX(i: number, n: number, w: number) {
  const { margin, width } = plotBounds(w);
  return margin + 13 + (width - 26) * (n > 1 ? i / (n - 1) : 0.5);
}
export function trainPosition(list: number[], pos: number) {
  const j = list.findIndex((v) => v >= pos);
  if (j <= 0) return j === 0 ? 0 : list.length - 1;
  return j - 1 + (pos - list[j - 1]) / (list[j] - list[j - 1]);
}
type Point = { x: number; y: number };
export function startScrub(
  theme: RecapTheme,
  history: History | undefined,
  count: number,
  w: number,
  initial: number,
  anchor: Point,
  visits = false,
) {
  const { margin, width, center, radius } = plotBounds(w);
  const end = count - 1;
  if (end <= 0 || anchor.x < margin - 14 || anchor.x > w - margin + 14 || anchor.y < 44 || anchor.y > 365)
    return;
  const clamp = (i: number) => Math.round(Math.min(end, Math.max(0, i)));
  if (visits) return (p: Point) => clamp(((p.x - margin) * count) / width - 0.5);
  const angle = (p: Point) => Math.atan2(p.y - platterY, p.x - center);
  if (!history) {
    if (anchor.y < 100) return;
    return (p: Point) => clamp(initial + ((anchor.y - p.y) * MODEL_ROWS) / (columns(theme) * 244));
  }
  switch (theme) {
    case 'orbit':
    case 'vinyl': {
      const dist = (p: Point) => Math.hypot(p.y - platterY, p.x - center);
      if (dist(anchor) > radius + 12 || dist(anchor) < 10) return;
      let prev = angle(anchor),
        value = initial;
      return (p: Point) => {
        if (dist(p) < 10) return clamp(value);
        const next = angle(p);
        if (theme === 'orbit') {
          const a = (next - arcStart + turn) % turn;
          value = a > (sweep + turn) / 2 ? 0 : (end * a) / sweep;
        } else {
          const delta = next - prev;
          value = Math.max(
            0,
            Math.min(end, value + (Math.atan2(Math.sin(delta), Math.cos(delta)) * Math.min(end, 60)) / turn),
          );
        }
        prev = next;
        return clamp(value);
      };
    }
    case 'train':
    case 'lanterns': {
      const list = stops(history, theme);
      const first = stopX(0, list.length, w);
      const range = stopX(list.length - 1, list.length, w) - first;
      if (anchor.y < (theme === 'train' ? 265 : 278)) return;
      return (p: Point) =>
        list[
          range
            ? Math.max(0, Math.min(list.length - 1, Math.round(((p.x - first) / range) * (list.length - 1))))
            : 0
        ];
    }
    case 'pulse':
      return (p: Point) => clamp(((313 - p.y) * end) / 195);
    case 'mountains':
      return (p: Point) => clamp(initial + ((anchor.x - p.x) * Math.min(end, horizon)) / width);
    case 'story':
      return (p: Point) => clamp(((p.x - margin - 34) * end) / (width - 39));
    case 'prism':
      return (p: Point) => clamp(((p.x - margin) * end) / width);
  }
}
