import type { StoryPage } from '../components/settings/usage/recapStory';
export const light = {
  sky: [248, 243, 231],
  horizon: [255, 209, 168],
  mist: [248, 166, 132],
  sun: [249, 42, 45],
  sunBase: [255, 145, 77],
  type: [27, 26, 34],
  sub: [73, 62, 64],
  accent: [209, 29, 46],
  glow: [255, 220, 164],
  distant: [207, 125, 107],
  front: [40, 35, 49],
};
export const dark = {
  sky: [11, 18, 45],
  horizon: [73, 91, 151],
  mist: [244, 154, 137],
  sun: [255, 247, 211],
  sunBase: [255, 193, 137],
  type: [255, 246, 222],
  sub: [226, 221, 230],
  accent: [255, 141, 115],
  glow: [255, 167, 139],
  distant: [138, 113, 154],
  front: [21, 25, 54],
};
export const ink = {
  night: '#0e1020',
  black: '#0a0a13',
  rim: '#7a4150',
  fur: '#1d1c30',
  scarf: '#fb1432',
  edge: '#ff6b59',
  shade: '#b51032',
  gold: '#ffe7ac',
  paper: '#fff4d9',
};
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
export function color(a: number[], b: number[], t: number, alpha = 1) {
  return 'rgba(' + a.map((x, i) => Math.round(mix(x, b[i], t))).join(',') + ',' + alpha + ')';
}
export function ease(v: number) {
  const t = Math.min(1, Math.max(0, v));
  return t * t * (3 - 2 * t);
}
export function nightAt(t: number) {
  return ease((t - 3.2) / 1.6) * (1 - ease((t - 15.2) / 1.6));
}
export function palette(t: number) {
  const night = nightAt(t);
  return (key: keyof typeof light, alpha = 1) => {
    const foreground = key === 'type' || key === 'sub' || key === 'accent';
    if (foreground) return color(light[key], dark[key], night > 0.46 ? 1 : 0, alpha);
    if (key === 'sky' || key === 'horizon') {
      const dusk = key === 'sky' ? [157, 78, 105] : [248, 128, 104];
      return night < 0.5
        ? color(light[key], dusk, night * 2, alpha)
        : color(dusk, dark[key], night * 2 - 1, alpha);
    }
    return color(light[key], dark[key], night, alpha);
  };
}

export function chartSpace(chapter: StoryPage | undefined, ms: number) {
  if (!chapter) return 0;
  const space = (kind: StoryPage['kind']) =>
    ['intro', 'pair', 'end', 'letter'].includes(kind) ? 0 : 1;
  const target = space(chapter.kind);
  if (ms >= 460 || !chapter.previousKind) return target;
  const from = space(chapter.previousKind);
  return from + (target - from) * ease(ms / 460);
}
