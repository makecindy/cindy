import type { Story } from '../components/settings/usage/recapStory';
import type { RecapTheme } from '../components/settings/usage/recapThemes';
import {
  columns,
  arcStart,
  sweep,
  turn,
  horizon,
  platterY,
  plotBounds,
  stops,
  stopX,
  trainPosition,
} from '../components/settings/usage/recapGestures';

export type Brush = {
  c: CanvasRenderingContext2D;
  theme: RecapTheme;
  w: number;
  ink: string;
  paper: string;
  muted: string;
  line: string;
  accent: string;
  type: (
    s: string,
    x: number,
    y: number,
    size: number,
    bold?: number,
    color?: string,
    max?: number,
    align?: CanvasTextAlign,
  ) => void;
  rect: (x: number, y: number, w: number, h: number, color: string | CanvasGradient, r?: number) => void;
  dot: (x: number, y: number, r: number, color: string) => void;
  pct: (v: number) => string;
  money: (v: number) => string;
  trackColor: (id: number) => string;
};
function pen({ c }: Brush) {
  const stroke = (path: Path2D, color: string | CanvasGradient, size = 1) => {
    c.strokeStyle = color;
    c.lineWidth = size;
    c.stroke(path);
  };
  function curve(points: number[][], color: string, size = 1) {
    const p = new Path2D();
    points.forEach(([x, y], i) => (i ? p.lineTo(x, y) : p.moveTo(x, y)));
    stroke(p, color, size);
  }
  function arc(x: number, y: number, r: number, start: number, end: number, color: string, size: number) {
    const p = new Path2D();
    p.arc(x, y, r, start, end);
    stroke(p, color, size);
  }
  return { stroke, curve, arc };
}
function lantern(b: Brush, x: number, y: number, r: number, color: string) {
  const { c, rect } = b;
  c.save();
  c.translate(x, y);
  c.scale(r / 20, r / 20);
  const glow = c.createRadialGradient(0, 0, 1, 0, 0, 43);
  glow.addColorStop(0, color);
  glow.addColorStop(1, 'transparent');
  rect(-44, -44, 88, 88, glow);
  rect(-1, 16, 2, 16, color);
  for (let i = 0; i < 3; i++) {
    c.beginPath();
    c.ellipse(0, 0, 20 - i * 6, 17, 0, 0, turn);
    if (!i) {
      c.fillStyle = color;
      c.fill();
    }
    c.strokeStyle = '#fff2bf';
    c.lineWidth = 0.85;
    c.stroke();
  }
  rect(-8, -19, 16, 3, '#ffdb95', 1);
  rect(-8, 16, 16, 3, '#ffdb95', 1);
  c.restore();
}
export function drawCompetition(
  b: Brush,
  story: Story,
  pos: number,
  tokensAt: (i: number) => number,
  changes: string,
  shareLabel: string,
) {
  const { w, c, theme, type, ink, line, muted, accent, paper, trackColor, dot, rect, pct, money } = b;
  const { margin: L, width: W, center: cx, radius: r } = plotBounds(w);
  const { stroke, arc, curve } = pen(b);
  const R = w - L,
    cy = platterY;
  const { timeline: t, models } = story;
  const selected = Math.round(pos);
  const current = t[selected];
  const from = t[Math.floor(pos)],
    to = t[Math.ceil(pos)];
  const shift = pos - selected;
  const moving = (j: number) => (from.top[j]?.model === to.top[j]?.model ? 0 : shift * 2);
  function swap(j: number, horizontal = false) {
    c.save();
    const n = moving(j);
    c.globalAlpha *= 1 - 0.29 * Math.abs(n);
    c.translate(horizontal ? -n * 6 : 0, horizontal ? 0 : -n * 5);
  }
  const end = t.length - 1,
    f = pos / end;
  const mix = pos - Math.floor(pos);
  const shareAt = (id: number) =>
    from.tokens && to.tokens
      ? (from.modelTokens[id] / from.tokens) * (1 - mix) + (to.modelTokens[id] / to.tokens) * mix
      : current.modelTokens[id] / current.tokens;
  const entries = current.top.map(({ model, tokens, rank, tied }) => ({
    id: model,
    name: models[model].name,
    amount: money(tokens),
    label: pct(tokens / current.tokens),
    v: shareAt(model),
    color: trackColor(model),
    no: (tied ? '=' : '0') + rank,
  }));
  const changeText = changes + '  ' + current.changes;
  const date = (i: number) => t[i].to.slice(5).replace('-', '.');
  const align = 'center';
  c.save();
  c.lineJoin = c.lineCap = 'round';
  if (theme === 'mountains' || theme === 'prism') {
    const hills = theme === 'mountains';
    const window = Math.min(horizon, end);
    const spacing = W / (hills ? window : end);
    const cursor = hills ? w / 2 : L + pos * spacing;
    const start = hills ? Math.max(0, Math.floor(pos - window / 2)) : 0;
    const finish = hills ? Math.min(end, Math.ceil(pos + window / 2)) : end;
    const x = (i: number) => cursor + (i - pos) * spacing;
    const y = (tokens: number) => (hills ? 234 : 170) - ((hills ? 121 : 69) * tokens) / story.timelineMax;
    c.save();
    c.beginPath();
    c.rect(L, 96, W, 145);
    c.clip();
    if (hills) {
      const sun = c.createRadialGradient(cursor, 161, 7, cursor, 161, 75);
      sun.addColorStop(0, '#ffba6666');
      sun.addColorStop(1, '#ffba6600');
      rect(cursor - 80, 80, 160, 160, sun);
      dot(cursor, 161, 29, '#ffdc9b');
      for (let i = start; i <= finish; i++) if (!(i % 7)) rect(x(i), 104, 1, 137, line);
    } else {
      for (let i = 0; i < 7; i++) rect(L + (W * i) / 6, 100, 1, 140, line);
      rect(L, 170, W, 1, line);
    }
    const ids = new Set(t.slice(start, finish + 1).flatMap((d) => d.top.map((e) => e.model)));
    const active = entries.map((e) => e.id);
    const ordered = [...Array.from(ids).filter((i) => !active.includes(i)), ...active];
    for (const id of ordered) {
      const color = trackColor(id);
      const strong = active.includes(id);
      c.save();
      c.globalAlpha = strong ? 1 : 0.18;
      const grad = c.createLinearGradient(0, 100, 0, 238);
      grad.addColorStop(0, color);
      if (!hills) grad.addColorStop(0.5, '#ffffff');
      grad.addColorStop(1, hills ? ink : color);
      const path = new Path2D();
      for (let i = start; i <= finish; i++) {
        if (!t[i].tokens) continue;
        const left = i;
        path.moveTo(x(i), y(t[i].modelTokens[id]));
        while (i < finish && t[i + 1].tokens) {
          i++;
          path.lineTo(x(i), y(t[i].modelTokens[id]));
        }
        if (i === left) path.lineTo(x(i) + 1, y(t[i].modelTokens[id]));
        if (hills) {
          path.lineTo(x(i), 240);
          path.lineTo(x(left), 240);
        } else for (let j = i; j >= left; j--) path.lineTo(x(j), 340 - y(t[j].modelTokens[id]));
        path.closePath();
      }
      c.globalAlpha *= hills ? 0.84 : 0.46;
      c.fillStyle = grad;
      c.fill(path);
      c.globalAlpha = strong ? 1 : 0.24;
      stroke(path, color, strong ? 1.7 : 1);
      c.restore();
    }
    rect(cursor - 0.75, 99, 1.5, 142, paper);
    entries.forEach(({ id, color }) => {
      const height = y(tokensAt(id));
      dot(cursor, height, 5, ink);
      dot(cursor, height, 3.5, color);
    });
    c.restore();
    type(date(start), L, 255, 12, 650, muted);
    type(changeText, w / 2, 255, 12, 600, muted, W * 0.45, align);
    type(date(finish), R, 255, 12, 650, muted, 65, 'right');
    entries.forEach(({ name, no, color, label, amount }, j) => {
      const x = L + (W * (j + 0.5)) / 3;
      const max = W / 3 - 9;
      swap(j, hills);
      if (hills) {
        type(no + '   ' + name, x, 282, 15, 730, paper, max, align);
        type(amount, x, 316, 21, 740, color, max, align);
        type(label, x, 337, 13, 620, muted, max, align);
      } else {
        const yy = 282 + j * 29;
        c.save();
        c.translate(L + 7, yy - 16);
        c.transform(1, 0, -0.35, 1, 0, 0);
        rect(0, 0, 25, 21, color);
        c.restore();
        type(no, L + 16, yy, 13, 760, ink, 18, align);
        type(name, L + 39, yy, 17, 715, paper, W * 0.41);
        type(label, R - W * 0.315, yy, 13, 560, muted, W * 0.135, 'right');
        type(amount, R, yy, 17, 800, color, W * 0.285, 'right');
      }
      c.restore();
    });
  } else if (theme === 'orbit' || theme === 'vinyl') {
    const orbit = theme === 'orbit';
    const polar = (a: number, d: number) => [cx + Math.cos(a) * d, cy + Math.sin(a) * d];
    if (orbit) {
      c.save();
      const haze = c.createRadialGradient(cx, cy, 0, cx, cy, r * 0.55);
      haze.addColorStop(0, '#f5ffff');
      haze.addColorStop(0.22, '#52ffeec9');
      haze.addColorStop(1, '#52ffe900');
      rect(cx - r, cy - r, 2 * r, 2 * r, haze);
      dot(cx, cy, 9, paper);
      for (let i = 0; i < 60; i++) {
        const a = arcStart + (sweep * i) / 59;
        curve([polar(a, r - 4), polar(a, r + (i % 5 ? 0 : 4))], i / 59 <= f ? accent : line, i % 5 ? 1 : 2);
      }
      const [x, y] = polar(arcStart + sweep * f, r - 1);
      dot(x, y, 5, paper);
      c.restore();
      entries.forEach(({ color, v }, j) => {
        const d = r * (0.8 - j * 0.201);
        arc(cx, cy, d, 0, turn, line, 1);
        arc(cx, cy, d, -Math.PI / 2, turn * v - Math.PI / 2, color, 4);
        const [x, y] = polar(turn * v - Math.PI / 2, d);
        dot(x, y, 7, ink);
        dot(x, y, 5, color);
        dot(x - 1, y - 1, 2, paper);
      });
    } else {
      dot(cx + 4, cy + 5, r, paper);
      dot(cx, cy, r, '#21152b');
      for (let i = 0; i < 19; i++) arc(cx, cy, r * (0.34 + i * 0.035), 0, turn, '#51374e', 0.8);
      c.save();
      c.translate(cx, cy);
      c.rotate((pos * turn) / Math.min(60, end));
      for (let k = 0; k < 2; k++) {
        for (let i = 0; i < 9; i++)
          arc(
            0,
            0,
            r * 0.64,
            k * Math.PI + i * 0.044,
            k * Math.PI + 0.044 + i * 0.044,
            '#ffd8e636',
            r * 0.59,
          );
      }
      dot(0, 0, r * 0.36, '#ffec59');
      c.scale(r / 84, r / 84);
      c.fillStyle = paper;
      c.fill(new Path2D('M-19 -20 L-9 -14 Q0 -17 9 -14 L19 -20 L18 -6 C34 22 -34 22 -18 -6Z'));
      for (const x of [-9, 9]) {
        dot(x, -3, 5, ink);
        dot(x + 1, -4, 2.8, paper);
      }
      dot(0, 2, 2.6, accent);
      for (let i = 0; i < 60; i++) {
        const a = (turn * i) / 60;
        const inner = 76,
          outer = i % 5 === 0 ? 82 : 79;
        curve(
          [
            [Math.cos(a) * inner, Math.sin(a) * inner],
            [Math.cos(a) * outer, Math.sin(a) * outer],
          ],
          i % 5 === 0 ? ink : line,
          1,
        );
      }
      c.restore();
      curve(
        [
          [cx + r - 5, cy - r + 2],
          [cx + r - 12, cy - 10],
          [cx + r * 0.63, cy + 12],
        ],
        ink,
        9,
      );
      curve(
        [
          [cx + r - 5, cy - r + 2],
          [cx + r - 12, cy - 10],
          [cx + r * 0.63, cy + 12],
        ],
        paper,
        4,
      );
      dot(cx + r - 5, cy - r + 2, 10, paper);
      dot(cx + r - 5, cy - r + 2, 5, ink);
      rect(cx + r * 0.63 - 8, cy + 6, 13, 14, accent, 3);
    }
    entries.forEach(({ color, v, name, label, amount, no }, j) => {
      const x = L + W * 0.535,
        y = 128 + j * 73;
      swap(j);
      if (orbit) type(no, x, y, 13, 850, color, 17);
      else type(no, x, y, 13, 850, accent, 17);
      type(name, x + 21, y, 17, 780, paper, R - x - 21);
      type(label, x, y + 27, 22, 800, color, W * 0.207);
      type(amount, R, y + 26, 13, 640, muted, W * 0.235, 'right');
      c.restore();
      if (orbit) rect(x, y + 40, R - x, 1, line);
      else
        for (let k = 0; k < 30; k++)
          rect(x + (k * (R - x)) / 30, y + 35, (R - x) / 30 - 1, 7, k / 30 < v ? color : line);
    });
    type(shareLabel, L, 345, 14, 600, muted, W * 0.45);
    type(changeText, R, 345, 14, 650, muted, W * 0.5, 'right');
  } else if (theme === 'train') {
    const list = stops(t, 'train');
    const sx = (i: number) => stopX(i, list.length, w);
    const train = sx(trainPosition(list, pos));
    rect(L, 103, W, 148, paper, 11);
    for (const x of [L, R]) dot(x, 177, 6, ink);
    entries.forEach(({ name, label, no, v, amount }, i) => {
      const yy = 135 + i * 47;
      swap(i, true);
      rect(L + 13, yy - 18, 27, 22, ink, 5);
      type(no, L + 26, yy - 2, 14, 810, paper, 22, align);
      type(name, L + 49, yy, 17, 740, ink, W * 0.41);
      type(amount, R - W * 0.24, yy, 13, 590, ink, W * 0.2, 'right');
      type(label, R - 13, yy, 19, 730, ink, W * 0.19, 'right');
      c.restore();
      rect(L + 48, yy + 8, W - 64, 3, muted);
      rect(L + 48, yy + 8, (W - 64) * v, 3, ink);
      dot(L + 48 + (W - 64) * v, yy + 9.5, 4, ink);
    });
    rect(sx(0), 299, W - 26, 5, line, 2);
    rect(sx(0), 299, train - sx(0), 5, accent, 2);
    const stride = Math.max(1, Math.ceil(list.length / 28));
    list.forEach((i, j) => {
      if (j % stride && j !== list.length - 1) return;
      dot(sx(j), 301.5, 5, paper);
      dot(sx(j), 301.5, 3, pos >= i ? accent : ink);
    });
    rect(train - 13, 276, 26, 18, accent, 5);
    for (const x of [-9, -2, 5]) rect(train + x, 280, 5, 6, ink, 1);
    for (const x of [-7, 7]) dot(train + x, 294, 3, paper);
    type(date(0), L, 336, 14, 680, paper);
    type(changeText, w / 2, 336, 14, 730, accent, W * 0.51, align);
    type(date(end), R, 336, 14, 680, paper, 72, 'right');
  } else if (theme === 'pulse') {
    const rail = L + 8;
    rect(rail - 1, 118, 2, 195, line);
    rect(rail - 1, 313 - f * 195, 2, f * 195, accent);
    for (let i = 0; i <= 20; i++) rect(rail, 117 + i * 9.75, i % 5 ? 5 : 10, 1.5, muted);
    dot(rail, 313 - f * 195, 6, accent);
    const unit = (W - 28) / 3;
    for (let j = 0; j <= 3; j++)
      curve(
        [
          [w / 2 + 12 + (j - 1.5) * unit * 0.42, 107],
          [L + 28 + j * unit, 273],
        ],
        line,
      );
    entries.forEach(({ color, v, no, label, amount, name }, j) => {
      const center = L + 28 + (j + 0.5) * unit;
      const px = (k: number) => center + (w / 2 + 12 - center) * k * 0.58;
      for (let i = 0; i < 36; i++) {
        const k = i / 36,
          dx = unit * 0.39 * (1 - k * 0.58);
        const y = 269 - k * 160;
        curve(
          [
            [px(k) - dx, y],
            [px(k) + dx, y],
          ],
          k < v ? color : line,
          k < v ? 3 : 1,
        );
      }
      const y = 265 - v * 160;
      c.save();
      c.shadowBlur = 14;
      c.shadowColor = color;
      curve(
        [
          [px(v) - 12, y + 4],
          [px(v), y],
          [px(v) + 12, y + 4],
        ],
        paper,
        3,
      );
      c.restore();
      swap(j, true);
      type(label, center, 299, 24, 850, color, unit - 6, align);
      type(no + '  ' + name, center, 323, 16, 690, paper, unit - 7, align);
      type(amount, center, 342, 12, 550, muted, unit - 9, align);
      c.restore();
    });
    type(changeText, R, 102, 11, 640, muted, 110, 'right');
  } else if (theme === 'lanterns') {
    const list = stops(t, 'lanterns');
    const last = Math.max(0, list.filter((i) => Math.round(pos) >= i).length - 1);
    const sx = (i: number) => stopX(i, list.length, w);
    const sy = (i: number) => 302 + 12 * Math.sin((i * Math.PI) / Math.max(1, list.length - 1));
    curve(
      list.map((_, j) => [sx(j), sy(j)]),
      line,
      1.5,
    );
    list.forEach((v, j) => {
      const x = sx(j),
        y = sy(j);
      lantern(b, x, y, j === last ? 10 : 6, j === last ? accent : '#cb4333');
      type(t[v].to.slice(5, 7), x, y + 28, 13, 700, j === last ? accent : muted, 22, align);
    });
    entries.forEach(({ v, name, no, amount, label, color }, j) => {
      const x = L + (W * (j + 0.5)) / 3;
      const y = 193 - v * 64;
      rect(x - 0.5, 98, 1, y - 98, line);
      lantern(b, x, y, 17 + v * 14, ['#ff7244', '#e54752', '#e79148'][j]);
      type(no, x, y + 4, 13, 810, ink, 20, align);
      const max = W / 3 - 9;
      swap(j, true);
      type(name, x, 245, 15, 725, paper, max, align);
      type(label, x, 271, 24, 770, color, max, align);
      type(amount, x, 288, 12, 660, muted, max, align);
      c.restore();
    });
    type(changeText, w / 2, 101, 11, 600, muted, W * 0.33, align);
  }
  c.restore();
}
export function drawHeadliners(b: Brush, rows: Story['models'], total: number, ms: number) {
  const { c, theme, w, paper, ink, muted, line, type, rect, dot, trackColor, money, pct } = b;
  const { margin: L, width: W } = plotBounds(w);
  const { arc } = pen(b);
  const solo = rows.length === 1;
  const step = rows.length === 2 ? 105 : 80;
  rows.forEach(({ name, tokens }, i) => {
    const v = tokens / total;
    const grow = 1 - (1 - Math.min(1, Math.max(0, (ms - 200 - i * 100) / 820))) ** 3;
    const y = solo ? 219 : 223 + (i - (rows.length - 1) / 2) * step;
    const color = trackColor(i);
    const x = L + (solo ? 60 : 30);
    const r = solo ? 46 : 23;
    const center = 'center';
    if (theme === 'train') {
      rect(L, y - r - (solo ? 25 : 9), W, 2 * r + (solo ? 50 : 18), paper, 9);
      for (const xx of [L, L + W]) dot(xx, y, 6, ink);
      for (let j = -r; j < r; j += 8) rect(x + r + 12, y + j, 1, 4, ink);
    } else if (theme === 'lanterns') {
      lantern(b, x, y, r * 0.84, i === 0 ? '#ee4c25' : '#c73832');
    } else if (theme === 'pulse' || theme === 'prism') {
      c.save();
      c.translate(x, y);
      c.transform(1, 0, -0.19, 1, 0, 0);
      rect(-r, -r, r * 2, r * 2, color, 4);
      c.restore();
    } else {
      if (theme === 'vinyl') {
        dot(x, y, r + 6, paper);
        for (let k = 1; k < 4; k++) arc(x, y, r * k * 0.25, 0, turn, line, 0.7);
      }
      arc(x, y, r, 0, turn, line, 4);
      arc(x, y, r, -turn / 4, turn * (grow * v - 0.25), color, 4);
      dot(x + Math.sin(turn * grow * v) * r, y - Math.cos(turn * grow * v) * r, 4, color);
    }
    const reverse = theme === 'train' || theme === 'vinyl' || theme === 'prism' || theme === 'pulse';
    type(
      String(i + 1).padStart(2, '0'),
      x,
      y + (solo ? 12 : 6),
      solo ? 36 : 18,
      860,
      reverse ? ink : paper,
      r * 1.55,
      center,
    );
    const text = x + r + (theme === 'train' ? 26 : 17),
      end = L + W - 14,
      room = end - text;
    const primary = theme === 'train' ? ink : paper;
    const secondary = theme === 'train' ? ink : muted;
    type(name, text, y - (solo ? 31 : 7), solo ? 28 : 21, 770, primary, room);
    if (solo) type(pct(v), text, y + 18, 46, 830, theme === 'train' ? ink : color, room);
    else type(pct(v), end, y + 16, 18, 800, theme === 'train' ? ink : color, room * 0.33, 'right');
    type(money(tokens), text, y + (solo ? 47 : 16), solo ? 18 : 15, 610, secondary, room * (solo ? 1 : 0.64));
    if (!solo && theme !== 'train') rect(text, y + 26, room, 1, line);
  });
}

export function drawRanking(
  b: Brush,
  rows: { name: string; tokens: number }[],
  total: number,
  story: Story,
  visible: number,
  offset: number,
  ms: number,
) {
  const { c, theme, w, ink, line, muted, paper, trackColor, type, rect, dot, money, pct } = b;
  const { margin: L, width: W } = plotBounds(w);
  const { arc, curve } = pen(b);
  const cards = columns(theme) === 2;
  const cols = cards && visible > 1 ? 2 : 1;
  const step = Math.min(244 / Math.ceil(visible / cols), cols === 2 ? 96 : 66);
  const cell = W / cols;
  const first = Math.floor(offset / cols) * cols;
  const bottom = 103 + step * Math.ceil(visible / cols);
  c.save();
  c.translate(0, (347 - bottom) / 2);
  c.beginPath();
  c.rect(L, 103, W, bottom - 103);
  c.clip();
  for (let i = first; i < Math.min(rows.length, first + visible + cols); i++) {
    const { name, tokens } = rows[i];
    const label = String(i + 1).padStart(2, '0');
    const color = trackColor(i);
    const p = tokens / total;
    const grow = 1 - Math.pow(1 - Math.max(0, Math.min(1, (ms - 55 * Math.min(7, i)) / 750)), 3);
    const v = p * grow;
    const x = L + cell * (i % cols);
    const y = 103 + step * (0.5 + Math.floor(i / cols) - offset / cols);
    c.save();
    c.globalAlpha *= Math.max(0, Math.min(1, (y - 103) / (step * 0.4), (bottom - y) / (step * 0.4)));
    if (cards) {
      const left = x + 3,
        width = cell - 6;
      let inset = 10;
      if (theme === 'train') {
        rect(left, y - step / 2 + 3, width, step - 6, paper, 6);
        for (const xx of [left, left + width]) dot(xx, y, 4, ink);
        rect(left + 8, y + step / 2 - 9, width - 16, 2, muted);
        rect(left + 8, y + step / 2 - 9, (width - 16) * v, 2, ink);
      } else if (theme === 'vinyl') {
        rect(left, y - 23, width, 46, paper, 3);
        rect(left + 1, y - 22, width - 2, 44, i % 2 ? '#ffedb5' : '#fff6f1', 2);
        dot(left + 20, y, 16, paper);
        dot(left + 20, y, 8, color);
        dot(left + 20, y, 2, ink);
        arc(left + 20, y, 12, ms / 500, ms / 500 + v * turn, '#ffffff', 2);
        inset = 40;
      } else if (theme === 'pulse') {
        c.save();
        c.translate(x + 10, y);
        c.transform(1, 0, -0.22, 1, 0, 0);
        rect(0, -23, cell - 20, 46, line);
        rect(1, -22, cell - 22, 44, ink);
        rect(0, -23, (cell - 20) * v, 3, color);
        c.restore();
        inset = 14;
      } else {
        lantern(b, x + 19, y, 7 + v * 9, '#e05731');
        rect(left, y + step / 2 - 1, width, 1, line);
        inset = 33;
      }
      const start = left + inset;
      const span = width - inset - 11;
      const textColor = theme === 'train' ? ink : paper;
      const detail = theme === 'train' ? ink : muted;
      type(label, start, y - 4, 12, 720, theme === 'train' ? ink : color, 17);
      type(name, start + 21, y - 4, 15, 740, textColor, span - 21);
      type(money(tokens), start, y + 15, 12, 570, detail, span * 0.59);
      type(pct(p), start + span, y + 15, 15, 820, theme === 'train' ? ink : color, span * 0.39, 'right');
    } else {
      const R = w - L;
      const h = Math.min(12, step * 0.38);
      const mid = L + W * 0.455;
      if (theme === 'orbit') {
        arc(L + 14, y, h, 0, turn, line, 1);
        arc(L + 14, y, h, -Math.PI / 2, -Math.PI / 2 + turn * v, color, 2.8);
        dot(L + 14 + h * Math.sin(turn * v), y - h * Math.cos(turn * v), 2.3, color);
      } else if (theme === 'prism') {
        c.save();
        c.translate(L + 4, y);
        c.transform(1, 0, -0.4, 1, 0, 0);
        rect(0, -h, 25, h * 2, color);
        c.restore();
      } else rect(L, y + h, W, 1, line);
      const n = theme === 'prism' ? ink : color;
      type(label, L + 15, y + 4, 12, 730, n, 18, 'center');
      type(name, L + 35, y + 5, 16, 750, paper, W * 0.345);
      if (theme === 'mountains') {
        const series = story.timeline;
        curve(
          series.map((d, k) => [
            mid + (W * 0.126 * k) / Math.max(1, series.length - 1),
            y + h * 0.75 - (h * 1.6 * grow * d.modelTokens[i]) / story.timelineMax,
          ]),
          color,
          1,
        );
      } else if (theme === 'prism') {
        const dx = v * W * 0.065;
        curve(
          [
            [mid, y],
            [mid + W * 0.065, y - dx * 0.36],
            [mid + W * 0.13, y],
            [mid + W * 0.065, y + dx * 0.36],
            [mid, y],
          ],
          color,
          1.5,
        );
      } else {
        rect(mid, y - 2, W * 0.13, 4, line, 3);
        rect(mid, y - 2, W * 0.13 * v, 4, color, 3);
      }
      type(money(tokens), R - W * 0.16, y + 5, 13, 570, muted, W * 0.238, 'right');
      type(pct(p), R, y + 6, 17, 770, color, W * 0.15, 'right');
    }
    c.restore();
  }
  c.restore();
}

export function drawRun(b: Brush, values: number[], tint: string, ms: number) {
  const { theme, w, c, line, rect, ink, accent, dot, type, paper, pct } = b;
  const { margin: L, width: W } = plotBounds(w);
  const { curve, arc } = pen(b);
  const step = W / values.length;
  const points: number[][] = [];
  values.forEach((v, i) => {
    const height =
      115 * v * (1 - (1 - Math.max(0, Math.min(1, (ms - (1350 * i) / values.length) / 720))) ** 3);
    const x = L + step * (i + 0.5),
      y = theme === 'lanterns' ? 280 - height * 0.88 : 302 - height;
    const r = Math.min(31, step * 0.4);
    if (theme === 'orbit' || theme === 'vinyl') {
      const cy = 226 + Math.sin(((i + 0.5) * turn) / values.length) * 29;
      if (theme === 'vinyl') dot(x, cy, r, paper);
      arc(x, cy, r * 0.8, 0, turn, line, 2);
      arc(x, cy, r * 0.8, -Math.PI / 2, -Math.PI / 2 + (height * turn) / 115, tint, Math.min(4, r * 0.32));
      dot(x, cy, r * 0.31, theme === 'vinyl' ? ink : tint);
      points.push([x, cy]);
    } else if (theme === 'lanterns') {
      rect(x - 0.5, 165, 1, y - 165, line);
      lantern(b, x, y, Math.min(14, r * 0.84), '#ed5a33');
    } else if (theme === 'train') {
      rect(x - 0.5, y, 1, 310 - y, line);
      dot(x, y, Math.min(6, r), paper);
      dot(x, y, Math.min(4, r * 0.7), ink);
    } else if (theme === 'pulse') {
      for (let j = 0; j < height; j += 6) rect(x - step * 0.4, 304 - j, step * 0.8, 4, tint);
    } else if (theme === 'prism') {
      const dx = step * 0.39,
        top = 295 - height;
      const grad = c.createLinearGradient(x - dx, 240, x + dx, 240);
      grad.addColorStop(0, tint);
      grad.addColorStop(0.5, ink);
      grad.addColorStop(1, accent);
      c.beginPath();
      c.moveTo(x, top);
      c.lineTo(x + dx, (top + 310) / 2);
      c.lineTo(x, 310);
      c.lineTo(x - dx, (top + 310) / 2);
      c.closePath();
      c.fillStyle = grad;
      c.fill();
    } else {
      const grad = c.createLinearGradient(x, y, x, 310);
      grad.addColorStop(0, tint);
      grad.addColorStop(1, ink);
      c.beginPath();
      c.moveTo(Math.max(L, x - step * 0.8), 310);
      c.lineTo(x, y);
      c.lineTo(Math.min(w - L, x + step * 0.8), 310);
      c.fillStyle = grad;
      c.fill();
    }
    if (theme !== 'orbit' && theme !== 'vinyl') points.push([x, y]);
    if (step >= 35)
      type(
        pct(v),
        x,
        theme === 'orbit' || theme === 'vinyl'
          ? points[i][1] + r + 16
          : theme === 'lanterns'
            ? y - 19
            : theme === 'prism'
              ? y - 13
              : y - 9,
        12,
        700,
        paper,
        step * 0.95,
        'center',
      );
  });
  if (['train', 'mountains'].includes(theme)) curve(points, tint, 2);
}
