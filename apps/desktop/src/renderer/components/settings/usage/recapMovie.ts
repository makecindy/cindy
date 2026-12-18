import { buildStoryChart, drawStory } from '@/assets/recapStoryArt';
import { createEdition, editions } from '@/assets/recapEditions';
import type { RecapTheme } from './recapThemes';
import lightLogo from '@/assets/cindy-logo-light.png';
import darkLogo from '@/assets/cindy-logo-dark.png';
import { RECAP_PAGE_MS, type YearRecap, type RecapScene } from './yearRecap';
import { ease, ink, nightAt, palette } from '@/assets/recapPalette';
import { createStage } from '@/assets/recapStage';

export async function createRecapMovie(
  canvas: HTMLCanvasElement,
  data: YearRecap,
  narrow: boolean,
  theme: RecapTheme = 'mountains',
  thumbnail = false,
) {
  const w = narrow ? 400 : 800;
  const h = 500;
  const scale = narrow ? 2.4 : 1.6;
  const c = canvas.getContext('2d')!;
  const left = narrow ? 25 : 46;
  const sans = 'Inter, system-ui, sans-serif';
  const logos = await Promise.all(
    [lightLogo, darkLogo].map(async (url) => {
      const image = new Image();
      image.src = url;
      await image.decode().catch(() => null);
      return image;
    }),
  );
  if (theme === 'story') {
    const chart = !thumbnail && data.story ? buildStoryChart(data.story.timeline, w) : undefined;
    const landscape = createEdition('train', data, w);
    const panorama = createEdition('train', data, w / 0.6);
    return {
      draw: (scene: RecapScene, page: number, ms: number, source: string) => {
        if (canvas.width !== w * scale || canvas.height !== h * scale) {
          canvas.width = w * scale;
          canvas.height = h * scale;
        }
        c.setTransform(scale, 0, 0, scale, 0, 0);
        drawStory(c, data, scene, page, ms, source, w, logos[1], landscape, panorama, thumbnail, chart);
      },
      dispose: undefined,
    };
  }
  if (theme === 'pulse' || theme === 'prism' || theme === 'lanterns') {
    const { createThreeMovie } = await import('@/assets/recap3d/stage');
    return createThreeMovie(theme, data, canvas, narrow, logos[theme === 'prism' ? 0 : 1], thumbnail);
  }
  const sky = theme === 'mountains' ? createStage(data, w, h) : createEdition(theme, data, w);
  const style = theme === 'mountains' ? null : editions[theme];
  function label(s: string, x: number, y: number, size: number, weight: number, color: string, max: number) {
    c.fillStyle = color;
    c.font = weight + ' ' + size + 'px ' + sans;
    const ratio = Math.min(1, max / Math.max(1, c.measureText(s).width));
    c.font = weight + ' ' + size * ratio + 'px ' + sans;
    c.fillText(s, x, y);
    return c.measureText(s).width;
  }
  function draw(scene: RecapScene, page: number, ms: number, source: string) {
    if (canvas.width !== w * scale || canvas.height !== h * scale) {
      canvas.width = w * scale;
      canvas.height = h * scale;
    }
    c.setTransform(scale, 0, 0, scale, 0, 0);
    const p = ms / RECAP_PAGE_MS;
    const t = ((page + p) * RECAP_PAGE_MS) / 1000;
    sky(c, t);
    const original = palette(t);
    const colors = (name: 'type' | 'sub' | 'accent') => style?.[name] ?? original(name);
    const dark = theme === 'mountains' ? nightAt(t) > 0.46 : theme !== 'vinyl';
    const logo = logos[dark ? 1 : 0];
    const logoWidth = narrow ? 68 : 86;
    if (logo.naturalWidth) c.drawImage(logo, left, narrow ? 24 : 34, logoWidth, logoWidth * 0.342);
    else label('Cindy', left, 48, 24, 750, colors('type'), 95);
    const enter = page === 0 ? 1 : ease(p / 0.14);
    const exit = scene.stats ? 0 : ease((p - 0.88) / 0.12);
    c.save();
    c.globalAlpha = enter * (1 - exit);
    const step = 1 - enter;
    c.translate(theme === 'train' ? (exit - step) * 32 : 0, theme === 'train' ? 0 : 11 * step - exit * 9);
    const box = narrow ? 348 : theme === 'mountains' ? 395 : 351;
    const titleY = narrow ? 85 : 111;
    const valueY = narrow ? 148 : 192;
    const noteY = narrow ? 180 : 224;
    label(scene.title, left, titleY, narrow ? 17 : 22, 630, colors('sub'), box);
    const parts = scene.value.match(/^([\d.,\u00A0\u202f]+)\s*(.*)$/u);
    const digits = parts?.[1] ?? scene.value;
    const suffix = parts?.[2] ?? '';
    const units = narrow ? 20 : 25;
    c.font = '640 ' + units + 'px ' + sans;
    const space = suffix ? Math.min(box * 0.36, c.measureText(suffix).width) + 10 : 0;
    const numWidth = label(digits, left - 2, valueY, narrow ? 67 : 98, 780, colors('type'), box - space);
    if (suffix) label(suffix, left + numWidth + 7, valueY - 2, units, 650, colors('accent'), space - 8);
    if (!scene.stats) {
      label(scene.note, left, noteY, narrow ? 15 : 19, 540, colors('sub'), box);
    } else {
      for (const [i, [key, value]] of scene.stats.entries()) {
        const x = left + box * [0, 0.265, 0.665][i];
        const max = box * [0.24, 0.37, 0.32][i];
        label(value, x, noteY + 9, narrow ? 19 : 23, 710, colors('type'), max);
        label(key, x, noteY + 30, narrow ? 11.5 : 14, 510, colors('sub'), max);
      }
    }
    c.restore();
    c.save();
    c.fillStyle = style?.footer ?? ink.paper;
    for (let i = 0; i < 5; i++) {
      c.globalAlpha = i === page ? 1 : 0.37;
      c.fillRect(w - left - 50 + 11 * i, 473, 7, 2);
    }
    c.globalAlpha = 0.93;
    label(source, left, 478, narrow ? 11.5 : 13, 520, style?.footer ?? ink.paper, w - left * 2 - 66);
    c.restore();
  }
  return { draw, dispose: undefined };
}
