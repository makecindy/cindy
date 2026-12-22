import { drawStamp, drawVisits } from './recapVisits';
import { chartSpace } from './recapPalette';
import { drawHarness } from './recapHarness';
import { drawDuet, drawDesk } from './recapDetails';
import { drawCover, drawPoster } from './recapCovers';
import { drawLetter } from './recapLetterArt';
import { columns, rankTimes, widePlotOffset } from '../components/settings/usage/recapGestures';
import { drawCompetition, drawHeadliners, drawRanking, drawRun } from './recapCharts';
import type { RecapTheme } from '../components/settings/usage/recapThemes';
import { MODEL_ROWS, timelinePosition, type Story } from '../components/settings/usage/recapStory';
import type { YearRecap, RecapScene } from '../components/settings/usage/yearRecap';
import { formatRecapTokens, recapNumbers } from '../components/settings/usage/yearRecap';

const palettes = {
  story: ['#f8f3e9', '#131316', '#55494a', '#d9ccc0', '#c51f29'],
  train: ['#fff0d5', '#54253a', '#763b48', '#d6b4a4', '#ae2340'],
  mountains: ['#182639', '#fff4de', '#c5dfdc', '#546b79', '#ffda98'],
  orbit: ['#06152a', '#eeffff', '#b6e7f2', '#2b5366', '#81ffe6'],
  vinyl: ['#ffcada', '#240f32', '#51223c', '#cd869f', '#941543'],
  prism: ['#f3efff', '#261b51', '#514477', '#c8bfe4', '#5934bc'],
  pulse: ['#04071c', '#f7ffff', '#addefa', '#274467', '#51faff'],
  lanterns: ['#100e21', '#fff4dc', '#eacfb1', '#765050', '#ffc860'],
} satisfies Record<RecapTheme, string[]>;
const pigments = {
  story: ['#c5222d', '#1a5696', '#087557', '#6a45af', '#874313', '#284269', '#ad2769', '#197597'],
  orbit: ['#86fbea', '#ffb782', '#aab7ff', '#f398c2', '#f5e28e', '#7acbff', '#e0adfc', '#9dd1af'],
  mountains: ['#ffd390', '#72dfcc', '#ff8c84', '#c5b7fb', '#87cfff', '#e49ac9', '#b9de83', '#d2bdab'],
  train: ['#a32435', '#275b78', '#046048', '#6c366b', '#805126', '#34589a', '#a12b5e', '#663824'],
  vinyl: ['#af104b', '#422595', '#056052', '#7a3328', '#9032a4', '#215588', '#3a466a', '#4d5c03'],
  pulse: ['#5efaff', '#ff5489', '#deff68', '#b5a2ff', '#ffbb63', '#6b9eff', '#ff9de5', '#6bffb8'],
  prism: ['#6741cc', '#006d73', '#b52063', '#1455a5', '#9035a9', '#8e4420', '#435292', '#115948'],
  lanterns: ['#ffd173', '#ff8678', '#a8d7d3', '#ffb893', '#c39fde', '#c5db79', '#f987bc', '#91baf2'],
} satisfies Record<RecapTheme, string[]>;
function seriesColor(theme: RecapTheme, i: number) {
  const light = theme === 'story' || theme === 'train' || theme === 'vinyl' || theme === 'prism';
  return pigments[theme][i] ?? 'hsl(' + ((i * 137.5) % 360) + (light ? ' 66% 30%)' : ' 78% 76%)');
}
export function storyScarf(data: YearRecap, scene: RecapScene, ms: number) {
  if (scene.chapter?.kind === 'timeline' && data.story) {
    const { timeline, dayTimes } = scene.chapter.visits ?? data.story;
    const leaders = timeline[Math.round(timelinePosition(dayTimes, ms))].leaders;
    if (leaders.length === 1) return seriesColor('story', leaders[0]);
  }
  return '#e5362d';
}
const ease = (x: number) => 1 - (1 - Math.max(0, Math.min(1, x))) ** 3;
const day = (s: string) => s.slice(5).replace('-', '.');
const tau = 2 * Math.PI;

export function buildStoryChart({ timeline: periods, timelineMax }: Story, w: number) {
  const margin = w > 400 ? 44 : 22;
  const left = margin + 34;
  const span = w - margin * 2 - 39;
  const x = (i: number) => left + (span * i) / Math.max(1, periods.length - 1);
  const y = (tokens: number) => 334 - (78 * tokens) / timelineMax;
  const series = [...new Set(periods.flatMap((period) => period.top.map((v) => v.model)))].map((id) => {
    const path = new Path2D();
    periods.forEach((period, i) => {
      if (!period.tokens) return;
      const height = y(period.modelTokens[id]),
        prev = periods[i - 1];
      if (!prev?.tokens || (!prev.modelTokens[id] && !period.modelTokens[id])) {
        path.moveTo(x(i), height);
        if (period.modelTokens[id]) path.lineTo(x(i) + 0.01, height);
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
  if (!scene.chapter) return;
  const chapter = scene.chapter;
  const lang = chapter?.language ?? 'en';
  const kind = chapter?.kind ?? 'intro';
  const wide = w > 400;
  const canvasWidth = wide ? 800 : w;
  const [ink, paper, muted, line, accent] = palettes[theme];
  const trackColor = (i: number) => seriesColor(theme, i);
  const serif = theme === 'lanterns' || theme === 'mountains' || theme === 'prism';
  const margin = wide ? 44 : 22;
  const width = w - 2 * margin;
  const right = w - margin;
  const money = (v: number) => formatRecapTokens(v, lang);
  const { percent: ratio, compact } = recapNumbers(lang);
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
  const brush = {
    w,
    c,
    theme,
    type,
    ink,
    line,
    muted,
    accent,
    paper,
    trackColor,
    dot,
    rect,
    pct,
    money,
  };
  c.save();
  const series = chapter.visits ?? story;
  const timeline = series?.timeline ?? [];
  const position = kind === 'timeline' && series ? timelinePosition(series.dayTimes, ms) : 0;
  const station = Math.round(position);
  const selected = timeline[station];
  const space = chartSpace(chapter, ms);
  const veil = wide
    ? c.createLinearGradient(0, 0, w + 80, 0)
    : c.createLinearGradient(0, 0, 0, 285 + space * 101);
  veil.addColorStop(0, ink);
  if (wide) {
    veil.addColorStop(0.54, ink + 'f9');
    veil.addColorStop(0.74, ink + 'e9');
    veil.addColorStop(0.87, ink + '80');
  } else {
    veil.addColorStop(0.68, ink + Math.round(216 + space * 36).toString(16));
    veil.addColorStop(0.88, ink + Math.round(137 + space * 102).toString(16));
  }
  veil.addColorStop(1, ink + '00');
  if (theme !== 'story') rect(0, 0, canvasWidth, 500, veil);
  const words = chapter.words;
  if (logo.naturalWidth) c.drawImage(logo, margin, 17, 62, 21);
  type(
    kind === 'intro' ? words.report : words.report + '   /   ' + data.year,
    right,
    33,
    12,
    620,
    muted,
    width - 78,
    'right',
  );

  const scroll = kind === 'models' && story ? rankTimes(theme, story.modelRoll.times) : undefined;
  const offset = scroll ? timelinePosition(scroll, ms) : 0;
  const railProgress = scroll
    ? offset / (scroll.length - 1)
    : kind === 'timeline'
      ? position / Math.max(1, timeline.length - 1)
      : ease(ms / 1850);
  if (space > 0) {
    c.save();
    c.globalAlpha = space;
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
    c.restore();
  }
  const entrance = kind === 'timeline' || page === 0 ? 1 : ease(ms / 380);
  const shift = 1 - entrance;
  c.save();
  c.globalAlpha = entrance;
  c.translate(
    (theme === 'pulse' ? -25 : theme === 'train' ? 23 : 0) * shift,
    (wide ? 95 + (widePlotOffset - 95) * space : 0) +
      (theme === 'pulse' || theme === 'train' ? 0 : 17 * shift),
  );
  if (theme === 'vinyl' && shift) {
    c.translate(w / 2, 180);
    c.rotate(shift * -0.045);
    c.translate(-w / 2, -180);
  }
  if ((kind === 'models' || kind === 'setup') && ms < 460) {
    c.beginPath();
    c.rect(0, 0, w, 66 + Math.round(304 * space));
    c.clip();
  }
  if (kind === 'intro') {
    drawCover(brush, scene, data, ms);
  } else if (chapter.visits) {
    drawVisits(brush, scene.title, timeline, position, story, ms);
  } else if (kind === 'models' && story?.models.length === 1) {
    drawStamp(brush, scene.title, story, data.first, ms);
  } else if (story && (kind === 'models' || kind === 'engines')) {
    const { models, engines } = story;
    const isModel = kind === 'models';
    const list = isModel ? models : engines;
    const total = list.reduce((n, m) => n + m.tokens, 0);
    type(scene.title + '  ·  ' + list.length, margin, 88, 23, 775, paper, width * 0.69);
    type(words.share, right, 87, 14, 600, muted, width * 0.28, 'right');
    const rows =
      !isModel && list.length > 6
        ? [...list.slice(0, 5), { name: words.rest, tokens: list.slice(5).reduce((a, v) => a + v.tokens, 0) }]
        : list;
    const visible = Math.min(MODEL_ROWS, rows.length);
    if (!isModel) drawHarness(brush, rows, total, ms);
    else if (rows.length <= 3) drawHeadliners(brush, rows, total, ms);
    else if (theme !== 'story') drawRanking(brush, rows, total, story, visible, offset * columns(theme), ms);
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
        type(String(i + 1).padStart(2, '0'), margin, y, 13, 760, fill, 22);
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
  } else if (kind === 'timeline' && story && chart) {
    const { models, timelineMax } = story;
    const { left, span, x, y, series } = chart;
    const start = Math.floor(position);
    const a = timeline[start],
      b = timeline[Math.ceil(position)];
    const mix = position - start;
    const tokensAt = (id: number) =>
      a.tokens && b.tokens
        ? a.modelTokens[id] + (b.modelTokens[id] - a.modelTokens[id]) * mix
        : selected.modelTokens[id];
    const highlight = (id: number) =>
      (a.top.some((v) => v.model === id) ? 1 - mix : 0) + (b.top.some((v) => v.model === id) ? mix : 0);
    const date = day(selected.from) + (selected.from === selected.to ? '' : ' — ' + day(selected.to));
    type(scene.title, margin, 84, 20, 760, paper, width * 0.52);
    type(date, right, 84, 18, 680, accent, width * 0.47, 'right');

    if (theme !== 'story') {
      drawCompetition(brush, story, position, tokensAt, words.changes, words.share);
    } else {
      selected.top.forEach(({ model, rank, tokens, tied }, j) => {
        const color = trackColor(model);
        const y = 120 + j * 39;
        const share = tokens / selected.tokens;
        const prev = timeline[station - 1];
        const old = prev?.top.find((v) => v.model === model);
        const delta = old ? old.rank - rank : prev?.tokens ? 1 : 0;
        const changing = a.top[j]?.model !== b.top[j]?.model;
        c.save();
        if (changing) {
          c.globalAlpha = 0.68 + 0.32 * Math.abs(2 * mix - 1);
          c.translate(0, (mix < 0.5 ? -1 : 1) * 4 * (1 - Math.abs(2 * mix - 1)));
        }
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
        type(models[model].name, margin + 44, y, wide ? 22 : 18, 735, paper, width * 0.4);
        type(pct(share), right - width * 0.31, y, 13, 560, muted, width * 0.135, 'right');
        type(money(tokens), right, y, 17, 790, color, width * 0.275, 'right');
        c.restore();
        rect(margin + 35, y + 8, width - 35, 3, line, 2);
        rect(margin + 35, y + 8, Math.max(1, ((width - 35) * tokensAt(model)) / timelineMax), 3, color, 2);
      });
      type(words.tokenUsage, margin, 239, 13, 600, muted, width * 0.46);
      type(words.changes + '   ' + selected.changes, right, 239, 13, 600, muted, width * 0.52, 'right');
      for (const tokens of [0, timelineMax / 2, timelineMax]) {
        rect(left, y(tokens), span, 1, line);
        type(compact.format(tokens), left - 7, y(tokens) + 4, 11, 560, muted, 38, 'right');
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
        dot(cursor, y(tokensAt(id)), 4.6, ink);
        dot(cursor, y(tokensAt(id)), 3.4, trackColor(id));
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
  } else if (kind === 'lead' && story) {
    const { periods } = story;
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
        chain.map((p) => p.modelTokens[model] / p.tokens),
        tint,
        ms,
      );
    else
      chain.forEach((period, i) => {
        const v = period.modelTokens[model] / period.tokens;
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
  } else if (kind === 'pair' && story) {
    const { combo } = story;
    drawDuet(brush, scene.title, words.share, combo, data.total, ms);
  } else if (kind === 'setup' && data.desk) {
    drawDesk(brush, scene.title, words, data.desk, ms);
  } else if (kind === 'letter' && scene.letter) {
    drawLetter(brush, scene.letter, ms);
  } else {
    const combo = story?.combo;
    drawPoster(brush, scene, combo ? combo.model + '  ×  ' + combo.engine : '', ms);
  }
  c.restore();
  rect(0, 463, canvasWidth, 37, ink);
  type(source, margin, 485, 12, 550, muted, canvasWidth - margin * 2 - 29);
  type(String(page + 1).padStart(2, '0'), canvasWidth - margin, 485, 13, 700, accent, 30, 'right');
  c.restore();
}
