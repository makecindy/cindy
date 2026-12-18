import { cursorPosition } from '../components/settings/usage/recapStory';
import type { YearRecap, RecapScene } from '../components/settings/usage/yearRecap';
import { formatRecapTokens } from '../components/settings/usage/yearRecap';

const ink = '#101326',
  paper = '#fbf9f2',
  muted = '#585a67',
  line = '#d7d6cf';
const colors = ['#ed4035', '#3452ee', '#008b71', '#9531b0', '#dd7100', '#374b69'];
const light = [
  '#ff705e',
  '#869fff',
  '#4dddbf',
  '#df91ff',
  '#ffbd52',
  '#8c9fba',
  '#f881b4',
  '#5dd8ff',
  '#86ee72',
  '#e2c292',
  '#87e2d3',
  '#f3a87f',
];
const trackColor = (i: number) => light[i] ?? 'hsl(' + ((i * 137.5) % 360) + ' 76% 68%)';
const ease = (x: number) => 1 - (1 - Math.max(0, Math.min(1, x))) ** 3;
const day = (s: string) => s.slice(5).replace('-', '.');
const tau = 2 * Math.PI;

export function drawStory(
  c: CanvasRenderingContext2D,
  data: YearRecap,
  scene: RecapScene,
  page: number,
  ms: number,
  source: string,
  w: number,
  logo: HTMLImageElement,
  thumbnail: boolean,
) {
  const story = data.story;
  if (!story) return;
  const { models, engines, periods, tracks, combo, connections, computers } = story;
  const chapter = scene.chapter;
  const lang = chapter?.language ?? 'en';
  const kind = chapter?.kind ?? 'intro';
  const dark = kind === 'timeline' || kind === 'pair';
  const fg = dark ? paper : ink,
    secondary = dark ? '#b7bed8' : muted;
  const palette = dark ? light : colors;
  const wide = w > 400;
  const p = ms / 4000;
  const time = page * 4 + ms / 1000;
  const margin = wide ? 44 : 24;
  const width = w - 2 * margin;
  const money = (v: number) => formatRecapTokens(v, lang);
  const ratio = new Intl.NumberFormat(lang, { style: 'percent', maximumFractionDigits: 1 });
  const pct = (n: number) => (n > 0 && n < 0.0005 ? '<' + ratio.format(0.001) : ratio.format(n));
  const type = (
    s: string,
    x: number,
    y: number,
    size: number,
    bold = 630,
    color = fg,
    max = width,
    align: CanvasTextAlign = 'left',
  ) => {
    c.fillStyle = color;
    c.textAlign = align;
    c.font = bold + ' ' + size + 'px Inter,system-ui,sans-serif';
    c.fillText(s, x, y, max);
  };
  const rect = (x: number, y: number, b: number, h: number, tint: string, r = 0) => {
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
  const arc = (
    x: number,
    y: number,
    r: number,
    from: number,
    to: number,
    thickness: number,
    color: string,
  ) => {
    if (from >= to) return;
    c.beginPath();
    c.strokeStyle = color;
    c.lineWidth = thickness;
    c.arc(x, y, r, from - Math.PI / 2, to - Math.PI / 2);
    c.stroke();
  };
  function weave(y: number, magnitude: number) {
    const bands = tracks.length > 1 ? tracks : [0, 0, 0];
    for (let k = 0; k < bands.length; k++) {
      for (let j = 0; j < 13; j++) {
        c.beginPath();
        for (let i = 0; i <= 120; i++) {
          const a = i / 120;
          const q = a * (periods.length - 1);
          const at = Math.floor(q);
          const prev = periods[at].shares[bands[k]],
            next = periods[Math.ceil(q)].shares[bands[k]];
          const v = prev + (next - prev) * (q - at);
          const offset =
            Math.sin(a * 6.6 + time * 0.85 + k * 1.44 + j * 0.045) * (0.38 + 0.48 * v) +
            0.13 * Math.cos(a * 12 - time + k);
          c.lineTo(a * w, y + (offset + (j - 6) * 0.033) * magnitude);
        }
        c.strokeStyle = colors[k];
        c.lineWidth = 1.45;
        c.stroke();
      }
    }
  }
  c.save();
  rect(0, 0, w, 500, dark ? ink : paper);
  if (thumbnail) {
    weave(320, 102);
    c.restore();
    return;
  }
  if (!chapter) {
    c.restore();
    return;
  }
  const words = chapter.words;
  if (logo.naturalWidth) c.drawImage(logo, margin, 22, 62, 21);
  type(words.report + '   /   ' + data.year, w - margin, 38, 12, 620, secondary, width - 78, 'right');
  rect(margin, 57, width, 1, dark ? '#373c54' : line);
  const entrance = kind === 'timeline' ? 1 : ease(ms / 470);
  c.save();
  c.globalAlpha = entrance;
  c.translate(0, 12 * (1 - entrance));
  if (kind === 'intro') {
    type(scene.title, margin, 104, 23, 740);
    type(scene.value, margin - 4, 198, 94, 850, ink, width);
    weave(306, 89);
    type(scene.note, margin, 431, 22, 680);
    type(
      new Intl.NumberFormat(lang, { style: 'unit', unit: 'day', unitDisplay: 'long' }).format(
        data.days.length,
      ),
      w - margin,
      431,
      15,
      650,
      colors[0],
      width * 0.47,
      'right',
    );
  } else if (kind === 'models') {
    type(scene.title + '  (' + models.length + ')', margin, 105, 29, 800, ink, width);
    type(words.share, margin, 131, 13, 550, secondary);
    const rows =
      models.length > 6
        ? [
            ...models.slice(0, 5),
            { name: words.rest, tokens: models.slice(5).reduce((a, v) => a + v.tokens, 0) },
          ]
        : models;
    const step = Math.min(77, 301 / rows.length);
    rows.forEach(({ name, tokens }, i) => {
      const y = 164 + i * step,
        fill = palette[i],
        share = tokens / data.total;
      const progress = ease((ms - 95 * i) / 970);
      type(String(i + 1).padStart(2, '0'), margin, y, 12, 760, fill);
      type(name, margin + 26, y, 17, 715, fg, width * 0.45);
      type(money(tokens), w - margin - width * 0.2, y, 13, 550, secondary, width * 0.24, 'right');
      type(pct(share), w - margin, y, 17, 760, fg, width * 0.18, 'right');
      rect(margin, y + 10, width, 8, '#e7e5e1', 4);
      rect(margin, y + 10, Math.max(1, width * share * progress), 8, fill, 4);
    });
  } else if (kind === 'timeline') {
    const location = cursorPosition(periods.length, chapter, ms);
    const index = Math.floor(location + 0.00001);
    const selected = periods[index],
      leaders = selected.leaders;
    const leader = leaders[0];
    const focus = leader === undefined ? fg : trackColor(leader);
    const date = day(selected.from) + (selected.from === selected.to ? '' : ' — ' + day(selected.to));
    type(scene.title, margin, 94, 21, 720, fg, width * 0.54);
    type(date, w - margin, 94, 17, 640, light[2], width * 0.45, 'right');
    const title =
      leaders.length > 1
        ? words.tie + ' · ' + leaders.map((i) => models[i].name).join(' / ')
        : leaders.length
          ? models[leader].name
          : words.empty;
    type(title, margin, 142, 32, 830, focus, width * 0.72);
    if (leaders.length)
      type(pct(selected.shares[leader]), w - margin, 142, 26, 780, focus, width * 0.26, 'right');
    type(
      leaders.length ? money(Math.round(selected.tokens * selected.shares[leader])) : '—',
      margin,
      167,
      14,
      560,
      secondary,
      width * 0.53,
    );
    type(words.changes + '  ' + selected.changes, w - margin, 167, 13, 600, secondary, width * 0.46, 'right');
    const left = margin + 35,
      span = width - 40;
    const x = (i: number) => left + (span * i) / (periods.length - 1);
    const y = (n: number) => 351 - 149 * n;
    for (const share of [0, 0.25, 0.5, 0.75, 1]) {
      rect(left, y(share), span, 1, '#363849');
      type(100 * share + '%', left - 7, y(share) + 4, 10.5, 550, secondary, 31, 'right');
    }
    const visible = selected.top;
    const series = [...new Set(periods.flatMap((period) => period.top))].sort(
      (a, b) => Number(visible.includes(a)) - Number(visible.includes(b)),
    );
    series.forEach((id) => {
      const color = trackColor(id);
      const j = visible.indexOf(id);
      function path() {
        c.beginPath();
        periods.forEach((period, i) => {
          if (!period.tokens) return;
          const height = y(period.shares[id]),
            prev = periods[i - 1];
          if (!prev?.tokens || (!prev.shares[id] && !period.shares[id])) {
            c.moveTo(x(i), height);
            if (period.shares[id]) c.lineTo(x(i) + 0.2, height);
            return;
          }
          const mid = x(i - 0.5);
          c.bezierCurveTo(mid, y(prev.shares[id]), mid, height, x(i), height);
        });
        c.lineCap = 'round';
        c.strokeStyle = color;
        c.lineWidth = j < 0 ? 1.35 : id === leader ? 3.1 : 2.1;
        c.stroke();
      }
      c.save();
      c.globalAlpha = j < 0 ? 0.12 : 0.26;
      path();
      c.restore();
      c.save();
      c.beginPath();
      c.rect(left - 2, 191, x(location) - left + 4, 171);
      c.clip();
      c.globalAlpha = j < 0 ? 0.42 : 1;
      path();
      c.restore();
      if (j < 0) return;
      if (selected.tokens) {
        dot(x(index), y(selected.shares[id]), 4.5, ink);
        dot(x(index), y(selected.shares[id]), 3.2, color);
      }
      const lx = margin + ((j % 2) * width) / 2,
        ly = 406 + Math.floor(j / 2) * 27;
      dot(lx + 4, ly - 4, 4, color);
      type(models[id].name, lx + 14, ly, 13, 620, fg, width * 0.33);
      type(
        selected.tokens ? pct(selected.shares[id]) : '–',
        lx + width * 0.48,
        ly,
        12,
        660,
        color,
        width * 0.115,
        'right',
      );
    });
    rect(x(index) - 0.5, 192, 1, 165, '#fffc');
    for (const i of [0, Math.floor((periods.length - 1) / 2), periods.length - 1].filter(
      (i, j, a) => a.indexOf(i) === j,
    )) {
      type(
        day(i === periods.length - 1 ? periods[i].to : periods[i].from),
        x(i),
        374,
        12,
        570,
        secondary,
        78,
        i === 0 ? 'left' : i === periods.length - 1 ? 'right' : 'center',
      );
    }
  } else if (kind === 'lead') {
    const { length, index, model } = story.longest;
    const chain = periods.slice(index - length + 1, index + 1);
    const tint = colors[model % colors.length];
    type(scene.title, margin, 104, 22, 700);
    type(scene.value, margin, 157, 39, 840, tint);
    type(scene.note, margin, 207, 31, 710, fg);
    const dx = width / length;
    chain.forEach((period, i) => {
      const v = period.shares[model];
      const height = 159 * v * ease((ms - (1350 * i) / length) / 720);
      const x = margin + dx * i;
      rect(x, 397 - height, dx * 0.83, height, tint, Math.min(5, dx * 0.12));
      if (dx >= 35 && height > 21)
        type(pct(v), x + dx * 0.415, 389 - height, 12, 700, ink, dx * 0.95, 'center');
    });
    rect(margin, 405, width, 1, line);
    type(day(chain[0].from), margin, 431, 15, 650);
    type(day(chain[length - 1].to), w - margin, 431, 15, 650, ink, 78, 'right');
    type(words.share, w / 2, 431, 13, 550, muted, 135, 'center');
  } else if (kind === 'engines') {
    type(scene.title, margin, 105, 27, 800);
    const total = engines.reduce((n, m) => n + m.tokens, 0);
    const cx = wide ? 208 : w / 2,
      cy = wide ? 273 : 219,
      r = wide ? 107 : 77;
    let start = 0;
    const shown =
      engines.length > 5
        ? [
            ...engines.slice(0, 4),
            { name: words.rest, tokens: engines.slice(4).reduce((s, v) => s + v.tokens, 0) },
          ]
        : engines;
    arc(cx, cy, r, 0, tau, wide ? 34 : 24, '#e9e6de');
    shown.forEach(({ name, tokens }, i) => {
      const fraction = tokens / total;
      const to = start + fraction * tau;
      arc(
        cx,
        cy,
        r,
        start,
        Math.min(to - Math.min(0.025, fraction), tau * ease(ms / 1500)),
        wide ? 34 : 24,
        palette[i],
      );
      start = to;
      const x = wide ? 390 : margin,
        y = (wide ? 194 : 341) + i * (wide ? 42 : 23);
      dot(x + 5, y - 5, 4.5, palette[i]);
      type(name, x + 18, y, 15, 700, fg, 150);
      type(money(tokens), w - margin - 74, y, 13, 520, muted, 100, 'right');
      type(pct(fraction), w - margin, y, 15, 740, fg, 65, 'right');
    });
    type(engines[0].name, cx, cy - 4, 16, 690, ink, r * 1.46, 'center');
    type(pct(engines[0].tokens / total), cx, cy + 23, 24, 820, colors[0], r * 1.46, 'center');
  } else if (kind === 'pair') {
    type(scene.title, margin, 105, 25, 800);
    const mid = w / 2;
    for (let k = 0; k < 2; k++) {
      const cx = mid + (k ? 1 : -1) * (wide ? 85 : 60) * ease(ms / 1200);
      for (let i = 0; i < 11; i++) {
        const start = time * (k ? 1 : -1) + i * 0.14;
        arc(cx, 252, 72 + i * 2.65, start, start + tau * 0.86, 1.35, light[k]);
      }
    }
    rect(margin, 207, width, 92, ink, 8);
    type(combo.model, mid, 244, 31, 825, fg, width, 'center');
    type('×  ' + combo.engine, mid, 280, 26, 740, light[2], width, 'center');
    type(money(combo.tokens), mid, 396, 25, 740, fg, width, 'center');
    type(words.share + '  ' + pct(combo.tokens / data.total), mid, 425, 16, 620, secondary, width, 'center');
  } else if (kind === 'setup') {
    type(scene.title, margin, 105, 28, 790);
    if (computers) {
      type(String(computers), margin, 219, 86, 840, colors[0], width * 0.32);
      type(words.computers, margin + width * 0.34, 191, 18, 650, fg, width * 0.64);
      const n = Math.min(12, computers),
        dx = Math.min(21, (width * 0.61) / n);
      for (let i = 0; i < n; i++) {
        const x = margin + width * 0.34 + dx * i;
        rect(x, 204, dx - 3, 12, i < Math.ceil(n * ease(ms / 970)) ? ink : line, 2);
        rect(x + dx * 0.2, 218, dx * 0.45, 2, ink);
      }
    }
    if (connections?.providers) {
      rect(margin, 260, width, 1, line);
      type(words.connected, margin, 294, 15, 560, muted);
      const items: [[string, number], [string, number]] = [
        [words.providers, connections.providers],
        [words.accounts, connections.accounts],
      ];
      items.forEach(([label, count], i) => {
        if (!count) return;
        const x = margin + i * width * 0.53;
        type(String(count), x, 377, 66, 790, colors[i + 1], width * 0.42);
        type(label, x, 411, 17, 600, ink, width * 0.46);
      });
    }
  } else {
    type(scene.title, margin, 103, 23, 740);
    type(scene.value, margin - 1, 168, 48, 850, ink, width);
    weave(251, 59);
    scene.stats?.forEach(([label, value], i) => {
      const x = margin + width * [0, 0.3, 0.66][i];
      type(value, x, 343, 20, 770, ink, width * 0.295);
      type(label, x, 365, 12, 580, muted, width * 0.29);
    });
    rect(margin, 386, width, 1, line);
    type(combo.model, margin, 422, 19, 710, colors[0], width * 0.52);
    type('× ' + combo.engine, w - margin, 422, 18, 720, colors[1], width * 0.42, 'right');
  }
  c.restore();
  rect(margin, 458, width, 1, dark ? '#363849' : line);
  type(source, margin, 482, 11.4, 550, secondary, width - 36);
  type('0' + (page + 1), w - margin, 482, 13, 700, secondary, 30, 'right');
  c.restore();
}
