import { columns, rankTimes } from '../components/settings/usage/recapGestures';
import { drawCompetition, drawRanking, drawRun } from './recapCharts';
import type { RecapTheme } from '../components/settings/usage/recapThemes';
import { MODEL_ROWS, timelinePosition, type Story } from '../components/settings/usage/recapStory';
import type { YearRecap, RecapScene } from '../components/settings/usage/yearRecap';
import { formatRecapTokens } from '../components/settings/usage/yearRecap';

const nightColors = [
  '#ffac71',
  '#7adce5',
  '#ff85af',
  '#bca2ff',
  '#cfe576',
  '#b0bcca',
  '#ffdf64',
  '#6bacff',
  '#ff6767',
  '#44e0ae',
  '#f799ed',
  '#e2c292',
];
const palettes = {
  story: ['#191631', '#fff5df', '#dbcde9', '#58476e', '#ffac71'],
  train: ['#fff0d5', '#54253a', '#763b48', '#d6b4a4', '#ae2340'],
  mountains: ['#182639', '#fff4de', '#c5dfdc', '#546b79', '#ffda98'],
  orbit: ['#06152a', '#eeffff', '#b6e7f2', '#2b5366', '#81ffe6'],
  vinyl: ['#ffcada', '#240f32', '#51223c', '#cd869f', '#941543'],
  prism: ['#f3efff', '#261b51', '#514477', '#c8bfe4', '#5934bc'],
  pulse: ['#04071c', '#f7ffff', '#addefa', '#274467', '#51faff'],
  lanterns: ['#100e21', '#fff4dc', '#eacfb1', '#765050', '#ffc860'],
} satisfies Record<RecapTheme, string[]>;
const dayColors = ['#a91e41', '#115484', '#006555', '#662b94', '#6e4b0b', '#40425c', '#9b1465', '#164095'];
const seriesColor = (i: number, light = false) =>
  (light ? dayColors : nightColors)[i] ?? 'hsl(' + ((i * 137.5) % 360) + (light ? ' 70% 30%)' : ' 76% 77%)');
export function storyScarf(data: YearRecap, scene: RecapScene, ms: number) {
  if (scene.chapter?.kind === 'timeline' && data.story) {
    const { timeline, dayTimes } = data.story;
    const leaders = timeline[Math.round(timelinePosition(dayTimes, ms))].leaders;
    if (leaders.length === 1) return seriesColor(leaders[0]);
  }
  return '#ff3249';
}
const ease = (x: number) => 1 - (1 - Math.max(0, Math.min(1, x))) ** 3;
const day = (s: string) => s.slice(5).replace('-', '.');
const tau = 2 * Math.PI;

export function buildStoryChart(periods: Story['timeline'], w: number) {
  const margin = w > 400 ? 44 : 22;
  const left = margin + 34;
  const span = w - margin * 2 - 39;
  const x = (i: number) => left + (span * i) / Math.max(1, periods.length - 1);
  const y = (n: number) => 334 - 78 * n;
  const series = [...new Set(periods.flatMap((period) => period.top.map((v) => v.model)))].map((id) => {
    const path = new Path2D();
    periods.forEach((period, i) => {
      if (!period.tokens) return;
      const height = y(period.shares[id]),
        prev = periods[i - 1];
      if (!prev?.tokens || (!prev.shares[id] && !period.shares[id])) {
        path.moveTo(x(i), height);
        if (period.shares[id]) path.lineTo(x(i) + 0.01, height);
      } else path.lineTo(x(i), height);
    });
    return { id, path };
  });
  return { left, span, x, y, series };
}

export function drawStory(
  c: CanvasRenderingContext2D,
  data: YearRecap,
  scene: RecapScene,
  page: number,
  ms: number,
  source: string,
  w: number,
  logo: HTMLImageElement,
  theme: RecapTheme,
  chart: ReturnType<typeof buildStoryChart> | undefined,
) {
  const story = data.story;
  if (!story || !scene.chapter) return;
  const { models, engines, periods, combo, connections, computers } = story;
  const chapter = scene.chapter;
  const lang = chapter?.language ?? 'en';
  const kind = chapter?.kind ?? 'intro';
  const wide = w > 400;
  const canvasWidth = wide ? 800 : w;
  const [ink, paper, muted, line, accent] = palettes[theme];
  const light = theme === 'train' || theme === 'vinyl' || theme === 'prism';
  const colors = light ? dayColors : nightColors;
  const trackColor = (i: number) => seriesColor(i, light);
  const serif = theme === 'lanterns' || theme === 'mountains' || theme === 'prism';
  const margin = wide ? 44 : 22;
  const width = w - 2 * margin;
  const right = w - margin;
  const money = (v: number) => formatRecapTokens(v, lang);
  const ratio = new Intl.NumberFormat(lang, { style: 'percent', maximumFractionDigits: 1 });
  const pct = (n: number) => (n > 0 && n < 0.0005 ? '<' + ratio.format(0.001) : ratio.format(n));
  const type = (
    s: string,
    x: number,
    y: number,
    size: number,
    bold = 630,
    color = paper,
    max = width,
    align: CanvasTextAlign = 'left',
  ) => {
    c.fillStyle = color;
    c.textAlign = align;
    const font = serif && size >= 20 ? 'Georgia,"Songti SC",serif' : 'Inter,system-ui,sans-serif';
    const italic = (theme === 'pulse' || theme === 'prism') && size >= 24 ? 'italic ' : '';
    c.font = italic + bold + ' ' + size + 'px ' + font;
    c.fillText(s, x, y, max);
  };
  const rect = (x: number, y: number, b: number, h: number, tint: string | CanvasGradient, r = 0) => {
    c.fillStyle = tint;
    c.beginPath();
    c.roundRect(x, y, b, h, r);
    c.fill();
  };
  const dot = (x: number, y: number, r: number, tint: string) => {
    c.fillStyle = tint;
    c.beginPath();
    c.arc(x, y, r, 0, tau);
    c.fill();
  };
  const brush = { w, c, theme, type, ink, line, muted, accent, paper, trackColor, dot, rect, pct, money };
  c.save();
  const timeline = story.timeline;
  const position = chapter?.kind === 'timeline' ? timelinePosition(story.dayTimes, ms) : 0;
  const station = Math.round(position);
  const selected = timeline[station];
  const hero = ['intro', 'end', 'pair'].includes(kind);
  const veil = wide
    ? c.createLinearGradient(0, 0, w + 80, 0)
    : c.createLinearGradient(0, 0, 0, hero ? 285 : 386);
  veil.addColorStop(0, ink);
  veil.addColorStop(0.68, ink + (hero ? 'd8' : 'fc'));
  veil.addColorStop(0.88, ink + (hero ? '89' : 'ef'));
  veil.addColorStop(1, ink + '00');
  rect(0, 0, canvasWidth, 500, veil);
  const words = chapter.words;
  if (logo.naturalWidth) c.drawImage(logo, margin, 17, 62, 21);
  type(words.report + '   /   ' + data.year, right, 33, 12, 620, muted, width - 78, 'right');

  const scroll = kind === 'models' ? rankTimes(theme, story.modelRoll.times) : undefined;
  const offset = scroll ? timelinePosition(scroll, ms) : 0;
  const railProgress = scroll
    ? offset / (scroll.length - 1)
    : kind === 'timeline'
      ? position / Math.max(1, timeline.length - 1)
      : ease(ms / 1850);
  if (theme === 'pulse' || theme === 'vinyl') {
    const steps = theme === 'pulse' ? 36 : 22;
    c.save();
    c.translate(margin, 46);
    c.transform(1, 0, theme === 'pulse' ? -0.4 : 0, 1, 0, 0);
    for (let i = 0; i < steps; i++) {
      const dx = width / steps;
      const h = theme === 'pulse' ? 7 : 3;
      rect(i * dx, 0, dx - 2, h, i / steps < railProgress ? accent : line);
      if (theme === 'vinyl') rect(i * dx + dx / 2, 3, dx / 2, 3, i / steps < railProgress ? line : accent);
    }
    c.restore();
  } else {
    rect(margin, 49, width, 1.5, line);
    rect(margin, 49, width * railProgress, 1.5, accent);
    if (theme === 'story' || theme === 'train' || theme === 'orbit')
      for (let i = 0; i <= 6; i++)
        dot(margin + (width * i) / 6, 49.75, 2.4, i / 6 <= railProgress ? accent : line);
    dot(margin + width * railProgress, 49.75, 4.3, paper);
    dot(margin + width * railProgress, 49.75, 2.1, accent);
  }
  const entrance = kind === 'timeline' || page === 0 ? 1 : ease(ms / 430);
  c.save();
  c.globalAlpha = entrance;
  c.translate(0, 12 * (1 - entrance));
  if (kind === 'intro') {
    type(scene.title, margin, 95, 23, 740);
    type(scene.value, margin - 3, 179, 88, 850, paper, width);
    type(scene.note, margin, 214, 18, 680, paper, width * 0.68);
    type(
      new Intl.NumberFormat(lang, { style: 'unit', unit: 'day', unitDisplay: 'long' }).format(
        data.days.length,
      ),
      right,
      214,
      18,
      700,
      accent,
      width * 0.3,
      'right',
    );
  } else if (kind === 'models' || kind === 'engines') {
    const isModel = kind === 'models';
    const list = isModel ? models : engines;
    const total = list.reduce((n, m) => n + m.tokens, 0);
    type(scene.title + '  (' + list.length + ')', margin, 91, 25, 790, paper, width * 0.7);
    type(words.share, right, 90, 14, 600, muted, width * 0.28, 'right');
    const rows =
      !isModel && list.length > 6
        ? [...list.slice(0, 5), { name: words.rest, tokens: list.slice(5).reduce((a, v) => a + v.tokens, 0) }]
        : list;
    const visible = Math.min(MODEL_ROWS, rows.length);
    if (theme !== 'story')
      drawRanking(brush, rows, total, story, isModel, visible, offset * columns(theme), ms);
    else {
      const compact = visible > 6;
      const step = Math.min(58, 244 / visible);
      const first = Math.floor(offset);
      const top = 103;
      const bottom = top + visible * step;
      c.save();
      c.beginPath();
      c.rect(margin, top, width, bottom - top);
      c.clip();
      for (let i = first; i < Math.min(rows.length, first + visible + 1); i++) {
        const { name, tokens } = rows[i];
        const y = top + (compact ? 18 : 23) + (i - offset) * step;
        const fill = trackColor(i);
        const share = tokens / total;
        const progress = ease((ms - 70 * Math.min(i, visible - 1)) / 900);
        c.save();
        if (scroll) c.globalAlpha *= Math.min(1, Math.max(0, (y - top) / 15), Math.max(0, (bottom - y) / 12));
        if (isModel) type(String(i + 1).padStart(2, '0'), margin, y, 13, 760, fill, 22);
        else dot(margin + 7, y - 5, 5, fill);
        type(name, margin + 26, y, compact ? 16 : 17, 715, paper, width * 0.44);
        type(money(tokens), right - width * 0.195, y, 13, 550, muted, width * 0.265, 'right');
        type(pct(share), right, y, compact ? 16 : 17, 760, fill, width * 0.18, 'right');
        const barY = y + (compact ? 7 : 9);
        const height = compact ? 2 : 5;
        rect(margin, barY, width, height, line, 3);
        rect(margin, barY, Math.max(1, width * share * progress), height, fill, 3);
        c.restore();
      }
      c.restore();
    }
  } else if (kind === 'timeline' && chart) {
    const { left, span, x, y, series } = chart;
    const start = Math.floor(position);
    const a = timeline[start],
      b = timeline[Math.ceil(position)];
    const mix = position - start;
    const shareAt = (id: number) =>
      a.tokens && b.tokens ? a.shares[id] + (b.shares[id] - a.shares[id]) * mix : selected.shares[id];
    const highlight = (id: number) =>
      (a.top.some((v) => v.model === id) ? 1 - mix : 0) + (b.top.some((v) => v.model === id) ? mix : 0);
    const date = day(selected.from) + (selected.from === selected.to ? '' : ' — ' + day(selected.to));
    type(scene.title, margin, 84, 20, 760, paper, width * 0.52);
    type(date, right, 84, 18, 680, accent, width * 0.47, 'right');

    if (theme !== 'story') {
      drawCompetition(brush, story, position, shareAt, words.changes, words.share);
    } else {
      selected.top.forEach(({ model, rank, tokens, tied }, j) => {
        const color = trackColor(model);
        const y = 120 + j * 39;
        const share = selected.shares[model];
        const prev = timeline[station - 1];
        const old = prev?.top.find((v) => v.model === model);
        const delta = old ? old.rank - rank : prev?.tokens ? 1 : 0;
        const changing = a.top[j]?.model !== b.top[j]?.model;
        c.save();
        if (changing) c.globalAlpha = 0.62 + 0.38 * Math.abs(2 * mix - 1);
        rect(margin, y - 18, 25, 22, color, 5);
        type((tied ? '=' : '0') + rank, margin + 12.5, y - 2, 13, 820, ink, 22, 'center');
        if (delta) {
          c.save();
          c.translate(margin + 34, y - 6);
          c.scale(1, Math.sign(delta));
          c.beginPath();
          c.moveTo(-4, 2);
          c.lineTo(0, -3);
          c.lineTo(4, 2);
          c.fillStyle = color;
          c.fill();
          c.restore();
        }
        type(models[model].name, margin + 44, y, wide ? 22 : 18, 735, paper, width * 0.425);
        type(money(tokens), right - width * 0.208, y, 13, 560, muted, width * 0.22, 'right');
        type(pct(share), right, y, 19, 790, color, width * 0.193, 'right');
        c.restore();
        rect(margin + 35, y + 8, width - 35, 3, line, 2);
        rect(margin + 35, y + 8, Math.max(1, (width - 35) * shareAt(model)), 3, color, 2);
      });
      type(words.share, margin, 239, 13, 600, muted, width * 0.46);
      type(words.changes + '   ' + selected.changes, right, 239, 13, 600, muted, width * 0.52, 'right');
      for (const share of [0, 0.5, 1]) {
        rect(left, y(share), span, 1, line);
        type(100 * share + '%', left - 7, y(share) + 4, 11, 560, muted, 31, 'right');
      }
      const cursor = x(position);
      rect(cursor - 0.5, 251, 1, 89, paper);
      const played = new Path2D();
      played.rect(left - 2, 249, cursor - left + 2, 92);
      const tracks = series
        .map(({ id, path }) => ({ id, path, weight: highlight(id) }))
        .sort((a, b) => a.weight - b.weight);
      for (const { id, path, weight } of tracks) {
        const color = trackColor(id);
        c.save();
        c.lineCap = 'round';
        c.lineJoin = 'round';
        c.lineWidth = 1.1 + weight * 1.3;
        c.strokeStyle = color;
        c.globalAlpha = 0.08 + weight * 0.24;
        c.stroke(path);
        c.clip(played);
        c.globalAlpha = 0.16 + weight * 0.84;
        c.stroke(path);
        c.restore();
      }
      for (const { id, weight } of tracks) {
        if (!weight || !selected.tokens) continue;
        c.save();
        c.globalAlpha = weight;
        dot(cursor, y(shareAt(id)), 4.6, ink);
        dot(cursor, y(shareAt(id)), 3.4, trackColor(id));
        c.restore();
      }
      for (const i of [0, timeline.length - 1]) {
        type(day(timeline[i].to), x(i), 353, 12, 620, paper, 70, i === 0 ? 'left' : 'right');
      }
    }
    if (!selected.tokens) {
      const side = theme === 'vinyl' || theme === 'orbit';
      const low = theme === 'prism' || theme === 'mountains';
      const y = low ? 302 : 183;
      const x = side ? margin + width * 0.53 : margin + 10;
      const size = right - x - 10;
      rect(x, y - 26, size, 40, ink, 8);
      type(words.empty, x + size / 2, y, 17, 650, muted, size - 14, 'center');
    }
  } else if (kind === 'lead') {
    const { length, index, model } = story.longest;
    const chain = periods.slice(index - length + 1, index + 1);
    const tint = trackColor(model);
    type(scene.title, margin, 93, 20, 700, paper, width * 0.52);
    type(scene.note, right, 93, 24, 770, tint, width * 0.46, 'right');
    type(scene.value, margin, 144, 40, 830);
    const dx = width / length;
    if (theme !== 'story')
      drawRun(
        brush,
        chain.map((p) => p.shares[model]),
        tint,
        ms,
      );
    else
      chain.forEach((period, i) => {
        const v = period.shares[model];
        const height = 129 * v * ease((ms - (1350 * i) / length) / 720);
        const x = margin + dx * i;
        rect(x, 311 - height, dx * 0.83, height, tint, Math.min(5, dx * 0.12));
        if (dx >= 35 && height > 15)
          type(pct(v), x + dx * 0.415, 304 - height, 12, 700, paper, dx * 0.94, 'center');
      });
    rect(margin, 316, width, 1, line);
    type(day(chain[0].from), margin, 341, 15, 650);
    type(day(chain[length - 1].to), right, 341, 15, 650, paper, 78, 'right');
    type(words.share, w / 2, 341, 13, 550, muted, 135, 'center');
  } else if (kind === 'pair') {
    type(scene.title, margin, 89, 20, 730);
    type(combo.model, margin, 139, 38, 825, paper, width);
    type('×  ' + combo.engine, margin, 178, 28, 750, accent);
    type(money(combo.tokens), margin, 219, 18, 710, paper, width * 0.5);
    type(
      words.share + '   ' + pct(combo.tokens / data.total),
      right,
      219,
      16,
      680,
      paper,
      width * 0.48,
      'right',
    );
  } else if (kind === 'setup') {
    type(scene.title, margin, 93, 27, 790);
    if (computers) {
      type(String(computers), margin, 186, 82, 840, accent, width * 0.3);
      type(words.computers, margin + width * 0.32, 150, 18, 650, paper, width * 0.66);
      const n = Math.min(12, computers),
        dx = Math.min(21, (width * 0.64) / n);
      for (let i = 0; i < n; i++) {
        const x = margin + width * 0.32 + dx * i;
        rect(x, 163, dx - 3, 12, i < Math.ceil(n * ease(ms / 970)) ? accent : line, 2);
        rect(x + dx * 0.2, 177, dx * 0.45, 2, paper);
      }
    }
    if (connections?.providers) {
      rect(margin, 207, width, 1, line);
      type(words.connected, margin, 235, 15, 580, muted);
      const items: [[string, number], [string, number]] = [
        [words.providers, connections.providers],
        [words.accounts, connections.accounts],
      ];
      items.forEach(([label, count], i) => {
        if (!count) return;
        const x = margin + i * width * 0.53;
        type(String(count), x, 301, 58, 790, colors[i + 1], width * 0.42);
        type(label, x, 333, 17, 600, paper, width * 0.46);
      });
    }
  } else {
    type(scene.title, margin, 85, 20, 740);
    type(scene.value, margin - 1, 138, 46, 850, paper, width);
    scene.stats?.forEach(([label, value], i) => {
      const x = margin + width * [0, 0.29, 0.66][i];
      type(value, x, 177, 20, 770, paper, width * 0.285);
      type(label, x, 198, 12, 580, muted, width * 0.285);
    });
    type(combo.model + '  ×  ' + combo.engine, margin, 228, 18, 720, paper, width);
  }
  c.restore();
  rect(0, 463, canvasWidth, 37, ink);
  type(source, margin, 485, 11.4, 550, muted, width - 36);
  type(String(page + 1).padStart(2, '0'), right, 485, 13, 700, accent, 30, 'right');
  c.restore();
}
