import logoUrl from '@/assets/cindy-logo-dark.png';
import { RECAP_PAGE_MS, type YearRecap, type RecapScene } from './yearRecap';
import { recapPalette as ink } from '@/assets/recapPalette';

function ease(t: number) {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
}

export async function createRecapMovie(canvas: HTMLCanvasElement, data: YearRecap, narrow: boolean) {
  const w = narrow ? 400 : 800;
  const h = 500;
  const logo = new Image();
  logo.src = logoUrl;
  const scale = narrow ? 2.4 : 1.6;
  const width = Math.round(w * scale);
  const height = Math.round(h * scale);
  const c = canvas.getContext('2d')!;
  const [stage] = await Promise.all([
    import('@/assets/recapStage').then((m) => m.createStage(data, width, height)).catch(() => null),
    logo.decode().catch(() => null),
  ]);
  const left = narrow ? 22 : 42;
  const cx = narrow ? 200 : 563;
  const cy = narrow ? 316 : 250;
  const box = narrow ? 356 : 316;
  const micro = 'Menlo, Consolas, monospace';
  const sans = 'Inter, system-ui, sans-serif';
  function label(
    s: string,
    x: number,
    y: number,
    size: number,
    color: string,
    max: number,
    weight = 600,
    font = sans,
  ) {
    c.font = weight + ' ' + size + 'px ' + font;
    const ratio = Math.min(1, max / Math.max(1, c.measureText(s).width));
    c.font = weight + ' ' + size * ratio + 'px ' + font;
    c.fillStyle = color;
    c.fillText(s, x, y);
  }
  function line(x: number, y: number, u: number, v: number, color: string, thickness = 1) {
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(u, v);
    c.lineWidth = thickness;
    c.strokeStyle = color;
    c.stroke();
  }
  function draw(scene: RecapScene, page: number, ms: number, source: string) {
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    c.setTransform(scale, 0, 0, scale, 0, 0);
    const p = ms / RECAP_PAGE_MS;
    const t = ((page + p) * RECAP_PAGE_MS) / 1000;
    const exit = scene.stats ? 0 : ease((p - 0.84) / 0.16);
    const enter = page === 0 ? 1 : ease(p / 0.175);
    const pulse = 1 - enter + exit;
    const sky = c.createRadialGradient(cx, cy, 0, cx, cy, 458);
    sky.addColorStop(0, ink.haze);
    sky.addColorStop(0.55, ink.back);
    sky.addColorStop(1, ink.night);
    c.fillStyle = sky;
    c.fillRect(0, 0, w, h);
    const heat = c.createRadialGradient(cx + 124, cy + 36, 0, cx + 124, cy + 36, 290);
    heat.addColorStop(0, ink.redGlow);
    heat.addColorStop(1, ink.clear);
    c.fillStyle = heat;
    c.fillRect(0, 0, w, h);
    for (let i = 0; i < 18; i++) {
      const x = (i * 53 + 17 * t) % 900;
      line(x, 0, x - 132, h, ink.grid, 0.55);
    }
    for (let i = -1; i <= 11; i++) line(0, i * 50 + (t % 50), w, i * 50 + (t % 50), ink.grid, 0.5);
    for (let i = 0; i < 4; i++) {
      const y = cy - 133 + i * 82;
      for (const side of [-1, 1]) {
        const x = cx + side * (narrow ? 162 : 194);
        line(x - 3, y, x + 3, y, ink.muted);
        line(x, y - 3, x, y + 3, ink.muted);
      }
    }
    const live = stage?.render(page, p, t);
    if (live) c.drawImage(live, 0, 0, w, h);
    else if (logo.naturalWidth) c.drawImage(logo, cx - 110, cy - 37, 220, 75);
    const shade = narrow ? c.createLinearGradient(0, 0, 0, h) : c.createLinearGradient(0, 0, w, 0);
    shade.addColorStop(0, ink.night);
    shade.addColorStop(narrow ? 0.26 : 0.33, ink.veil);
    shade.addColorStop(narrow ? 0.43 : 0.585, ink.clear);
    shade.addColorStop(0.86, ink.clear);
    shade.addColorStop(1, narrow ? ink.night : ink.edge);
    c.fillStyle = shade;
    c.fillRect(0, 0, w, h);
    if (logo.naturalWidth) c.drawImage(logo, left, narrow ? 20 : 30, narrow ? 69 : 94, narrow ? 23.5 : 32);
    label('CONSIDER IT DONE', left + (narrow ? 86 : 115), narrow ? 36 : 51, 10, ink.muted, 117, 600, micro);
    const right = w - left;
    label('0' + (page + 1) + '  /  05', right - 66, narrow ? 36 : 51, 11, ink.white, 66, 700, micro);
    line(right - 80, narrow ? 27 : 42, right - 80, narrow ? 37 : 52, ink.red, 4);
    c.save();
    c.globalAlpha = enter * (1 - exit);
    c.translate((1 - enter) * -38 + exit * 32, 0);
    const titleY = narrow ? 75 : scene.stats ? 136 : 153;
    const valueY = narrow ? 127 : scene.stats ? 211 : 263;
    const noteY = narrow ? 151 : scene.stats ? 244 : 312;
    const isPoster = !!scene.stats;
    const value = isPoster ? scene.value.replace(/ tokens$/, '') : scene.value;
    label(scene.title, left, titleY, narrow ? 16 : 22, ink.paper, box, 700);
    const fontSize = narrow ? 54 : isPoster ? 58 : 112;
    c.save();
    c.translate(left, valueY);
    c.transform(1, 0, -0.055, 1, 0, 0);
    label(value, 0, 0, fontSize, ink.white, box, 900);
    c.restore();
    if (isPoster) {
      label('TOKENS', left, noteY, 14, ink.scarlet, 76, 800, micro);
      label(scene.note, left + 78, noteY, 14, ink.paper, box - 78);
    } else {
      line(left, noteY - 6, left + 19, noteY - 6, ink.red, 3);
      label(scene.note, left + 30, noteY, narrow ? 14 : 18, ink.white, box - 32, 560);
    }
    if (scene.stats) {
      const pos = narrow ? 392 : 278;
      if (narrow) {
        c.fillStyle = ink.veil;
        c.fillRect(0, pos - 9, w, 65);
      }
      for (const [i, [key, v]] of scene.stats.entries()) {
        const x = left + box * (i === 2 ? 0.58 : i * 0.249);
        const max = box * (i === 0 ? 0.216 : i === 1 ? 0.3 : 0.42);
        label(v, x, pos + 24, 25, ink.white, max, 800);
        label(key, x, pos + 43, 11, ink.muted, max, 570);
      }
    }
    c.restore();
    if (!narrow) {
      label('PROJECT CINDY', left, 392, 11, ink.muted, 105, 600, micro);
      line(left + 108, 388, left + 127, 388, ink.red, 2);
      label('RECAP  /  ' + data.year, left + 142, 392, 11, ink.paper, 130, 700, micro);
    }
    line(left, h - 51, right, h - 51, ink.rule);
    line(left, h - 51, left + ((right - left) * (page + (isPoster ? 1 : p))) / 5, h - 51, ink.red, 2);
    label(source, left, h - 22, 12, ink.paper, w - 2 * left - 80, 560);
    for (let j = 0; j < 24; j++) {
      c.fillStyle = j > 20 ? ink.red : ink.muted;
      c.fillRect(right - 66 + j * 2.8, h - 33, j % 4 === 0 ? 2 : 1, j % 3 === 0 ? 14 : 10);
    }
    if (pulse > 0) {
      const phase = exit > 0 ? exit : 1 + enter;
      c.save();
      c.translate((w + h * 0.44) * phase - w * 0.12, 0);
      c.transform(1, 0, -0.32, 1, 0, 0);
      c.fillStyle = ink.red;
      c.fillRect(-w - h * 0.4, 0, w + h * 0.32, h);
      c.fillStyle = ink.white;
      c.fillRect(-w * 0.065, 0, w * 0.025, h);
      c.restore();
    }
  }
  return { draw, is3D: !!stage, dispose: () => stage?.dispose() };
}
