import { createRecapLandscape, noise, recapInk } from '@/assets/recapLandscape';
import { RECAP_PAGE_MS, type YearRecap, type RecapScene } from './yearRecap';

const clamp = (n: number) => Math.min(1, Math.max(0, n));
const smooth = (n: number) => clamp(n) ** 2 * (3 - 2 * clamp(n));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

export function createRecapMovie(canvas: HTMLCanvasElement, data: YearRecap, narrow: boolean) {
  const w = narrow ? 320 : 480;
  const h = narrow ? 400 : 300;
  const c = canvas.getContext('2d')!;
  canvas.width = w * 3;
  canvas.height = h * 3;
  c.scale(3, 3);
  c.imageSmoothingEnabled = false;
  const paint = createRecapLandscape(w, h);
  const left = narrow ? 22 : 32;
  const startIndex = data.days.findIndex(d => d.day === data.streak.start);
  const offset = (new Date(data.year + '-01-01').getUTCDay() + 6) % 7;
  const stars = data.days.map(({ ordinal, tokens, day }, i) => ({
    x: (i % 22 + noise(ordinal + 12)) / 22 * (w - 18) + 9,
    y: 4 + noise(ordinal + 68) * (narrow ? 217 : 137),
    calendarX: (narrow ? 27 : 249) + Math.floor((ordinal + offset) / 7) * (narrow ? 5 : 3.9),
    calendarY: (narrow ? 161 : 62) + ((ordinal + offset) % 7) * 6,
    peak: data.peak.day === day,
    streak: day >= data.streak.start && day <= data.streak.end,
    size: Math.sqrt(tokens / data.peak.tokens),
  }));
  function sparkle(x: number, y: number, size: number, ink: string) {
    c.fillStyle = ink;
    c.fillRect(x - size, y, size * 2 + 1, 1);
    c.fillRect(x, y - size, 1, size * 2 + 1);
    if (size >= 3) c.fillRect(x - 1, y - 1, 3, 3);
  }
  function label(content: string, x: number, y: number, size: number, width: number, weight: number, ink: string) {
    const font = 'system-ui, sans-serif';
    c.font = weight + ' ' + size + 'px ' + font;
    const ratio = Math.min(1, width / c.measureText(content).width);
    c.font = weight + ' ' + (ratio * size) + 'px ' + font;
    c.fillStyle = ink;
    c.fillText(content, x, y);
  }
  return (scene: RecapScene, page: number, ms: number) => {
    const t = (page * RECAP_PAGE_MS + ms) / 1000;
    paint(c, t);
    const progress = ms / RECAP_PAGE_MS;
    const phase = page + progress;
    const pose = (index: number) => smooth((phase - index) * 4) * (1 - smooth((phase - index - .94) * 4));
    const calendar = pose(1);
    const band = pose(2);
    const arc = pose(3);
    const fly = (t * .21 + .09) % 1;
    if (calendar < .2 && fly < .7) {
      for (let j = 0; j < 52; j++) {
        c.globalAlpha = (1 - j / 52) * Math.sin(fly / .7 * Math.PI);
        c.fillStyle = recapInk.light;
        c.fillRect(Math.round(w * (.94 - fly * .58) + j), Math.round(8 + fly * 114 - j * .4), 2, 1);
      }
    }
    for (const [i, star] of stars.entries()) {
      const u = (i - startIndex + .5) / data.streak.length;
      const stride = star.streak ? band : 0;
      const peak = star.peak ? arc : 0;
      const base = narrow ? 184 : 89;
      const sx = mix(star.x, star.calendarX, calendar);
      const sy = mix(star.y + Math.cos(t + i), star.calendarY, calendar);
      const x = Math.round(mix(mix(sx, (narrow ? 29 : 250) + u * (narrow ? 260 : 190), stride), w * .74, peak));
      const y = Math.round(mix(mix(sy, base + 10 * Math.sin(u * 6) - u * 30, stride), base - 13, peak));
      const reveal = smooth((t - i / stars.length * 1.7) * 2);
      const dim = (x < (narrow ? 288 : 245) && y > 12 && y < (narrow ? 155 : 163)) ? .18 : 1;
      const brightness = Math.max(.27 + .16 * Math.sin(t * 2.5 + i) + star.size * .5, calendar * (.45 + .55 * star.size));
      c.globalAlpha = reveal * Math.max(dim * brightness * (1 - .75 * Math.max(band, arc)), stride, peak);
      const size = Math.round(mix(star.size * 2, star.size * .8, calendar) + stride * (data.streak.length > 60 ? 0 : 1) + peak * (5 + Math.sin(t * 5)));
      if (peak > .7) {
        c.fillStyle = recapInk.sun;
        c.globalAlpha = (peak - .7) * .45;
        c.beginPath();
        c.arc(x, y, 14 + Math.sin(t * 4) * 3, 0, 2 * Math.PI);
        c.fill();
        c.globalAlpha = 1;
      }
      sparkle(x, y, size, star.peak || stride > .2 ? recapInk.sun : recapInk.frost);
    }
    c.globalAlpha = 1;
    sparkle(left + 4, 24, 4, recapInk.sun);
    sparkle(left + 10, 19, 1, recapInk.sun);
    label('Cindy', left + 16, 28, 12, 46, 700, recapInk.light);
    if (page) label(String(data.year), left + 58, 28, 10, 42, 500, recapInk.frost);
    const enter = page === 0 ? 1 : smooth(ms / 520);
    c.globalAlpha = enter * (scene.stats ? 1 : 1 - smooth((progress - .91) / .09));
    c.save();
    c.translate(0, (1 - enter) * 7);
    const max = narrow ? w - 2 * left : 220;
    label(scene.title, left, 58, 13, max, 550, recapInk.frost);
    if (scene.stats) {
      label(scene.value, left, 90, 29, narrow ? max : 275, 750, recapInk.light);
      label(scene.note, left, 107, 10, max, 500, recapInk.frost);
      const span = narrow ? 94 : 98;
      scene.stats.forEach(([name, value], i) => {
        label(value, left + i * span, 133, 17, span - 8, 720, recapInk.sun);
        label(name, left + i * span, 147, 10, span - 8, 500, recapInk.light);
      });
    } else {
      const count = page === 1 ? stars.length : page === 2 ? data.streak.length : 0;
      const value = count && progress < .36 ? String(Math.max(1, Math.round(count * smooth(progress / .36)))) : scene.value;
      label(value, left - 1, 108, 48, max, 750, recapInk.light);
      label(scene.note, left, 131, 11.5, max, 500, recapInk.sun);
    }
    c.restore();
    c.globalAlpha = 1;
  };
}
