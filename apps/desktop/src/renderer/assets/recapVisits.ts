import { plotBounds, turn } from '../components/settings/usage/recapGestures';
import type { Story } from '../components/settings/usage/recapStory';
import type { Brush } from './recapCharts';
import { ease } from './recapPalette';

const date = (day: string) => day.slice(5).replace('-', '.');

function seal({ c, dot, accent, ink, paper, theme }: Brush, x: number, y: number, r: number, tilt: number) {
  c.save();
  c.translate(x, y);
  c.rotate(tilt);
  c.scale(r / 40, r / 40);
  const vinyl = theme === 'vinyl';
  const fill = vinyl ? paper : accent;
  dot(0, 0, 39, fill);
  c.strokeStyle = ink;
  c.lineWidth = 1.6;
  c.beginPath();
  c.arc(0, 0, 34, 0, turn);
  c.stroke();
  if (vinyl) {
    for (let j = 28; j >= 23; j -= 5) {
      c.beginPath();
      c.arc(0, 0, j, 0, turn);
      c.stroke();
    }
    dot(0, 0, 19, accent);
    c.scale(0.7, 0.7);
  }
  c.fillStyle = ink;
  c.fill(
    new Path2D(
      'M-14 9 Q-16 16 -10 18 C-6 20 -4 16 0 16 C4 16 6 20 10 18 Q16 16 14 9 Q6 -3 0 -3 Q-6 -3 -14 9Z',
    ),
  );
  for (const s of [-1, 1]) {
    c.beginPath();
    c.ellipse(6 * s, -13, 4.9, 7.5, 0.19 * s, 0, turn);
    c.fill();
    c.beginPath();
    c.ellipse(16 * s, -4, 4.5, 6.6, 0.43 * s, 0, turn);
    c.fill();
  }
  c.restore();
}
export function drawStamp(b: Brush, title: string, story: Story, first: string, ms: number) {
  const { w, c, muted, accent, paper, type, rect, line } = b;
  const { margin: L, width: W } = plotBounds(w);
  const mid = w / 2;
  const enter = ease((ms - 160) / 490);
  type(title, L, 87, 19, 650, muted, W * 0.62);
  type(date(first), L + W, 87, 21, 750, accent, W * 0.36, 'right');
  c.save();
  c.strokeStyle = line;
  c.lineWidth = 2;
  for (let j = -1; j <= 1; j++) {
    c.beginPath();
    for (let i = 0; i <= W; i += 2) c.lineTo(L + i, 161 + j * 11 + 3.7 * Math.sin(0.087 * i - ms / 500));
    c.stroke();
  }
  c.restore();
  seal(
    b,
    mid,
    158,
    52 * enter + 3 * Math.sin(enter * Math.PI),
    0.4 - 0.68 * enter + 0.025 * Math.sin(ms / 380),
  );
  type(story.combo.model, mid, 266, 35, 810, paper, W, 'center');
  rect(mid - W * 0.35, 295, W * 0.7, 1, line);
  rect(mid - W * 0.21, 282, W * 0.42, 28, b.ink);
  type(story.combo.engine, mid, 302, 18, 700, accent, W * 0.4, 'center');
}
export function drawVisits(
  b: Brush,
  title: string,
  days: Story['timeline'],
  pos: number,
  story: Story | undefined,
  ms: number,
) {
  const { w, c, type, ink, accent, paper, line, muted, rect, trackColor, money, theme } = b;
  const { margin: L, width: W } = plotBounds(w);
  const step = W / days.length;
  const index = Math.round(pos);
  const current = days[index];
  const mid = w / 2;
  const max = Math.max(...days.map((v) => v.tokens));
  type(title, L, 85, 19, 680, paper, W * 0.69);
  type(date(current.to), L + W, 85, 20, 720, accent, W * 0.29, 'right');
  type(money(current.tokens), mid, 142, 36, 820, paper, W, 'center');
  const top = current.top;
  if (story) {
    const span = W / Math.max(1, top.length);
    for (const [i, row] of top.entries()) {
      const x = L + span * (i + 0.5);
      type(
        story.models[row.model].name,
        x,
        174,
        top.length === 1 ? 19 : 15,
        730,
        trackColor(row.model),
        span - 6,
        'center',
      );
      if (top.length > 1) type(money(row.tokens), x, 192, 12, 540, muted, span - 5, 'center');
    }
  }
  const base = 308;
  const height = (i: number) => 12 + 57 * (days[i].tokens / max) * ease(ms / 460);
  const x = (i: number) => L + (i + 0.5) * step;
  const y = (i: number) => base - height(i);
  const bars = theme === 'pulse' || theme === 'vinyl';
  const hops = theme === 'train' || theme === 'lanterns';
  rect(L, base, W, 1, line);
  const barWidth = Math.min(step * 0.54, 43);
  for (let i = 0; i < days.length; i++) {
    const strength = ease(1 - Math.abs(i - pos));
    const col = i === index ? accent : muted;
    if (bars) {
      for (let s = 0; s < height(i) - 3; s += 6) rect(x(i) - barWidth / 2, base - 4 - s, barWidth, 4, col, 1);
    } else {
      if (i + 1 < days.length) {
        c.beginPath();
        c.moveTo(x(i), y(i));
        c.bezierCurveTo(
          x(i + 0.5),
          y(i) - (hops ? 26 : 0),
          x(i + 0.5),
          y(i + 1) - (hops ? 26 : 0),
          x(i + 1),
          y(i + 1),
        );
        c.strokeStyle = line;
        c.lineWidth = 2;
        c.stroke();
      }
      rect(x(i) - 0.65, y(i), 1.3, height(i), line);
      b.dot(x(i), y(i), 5 + 2 * strength, col);
      b.dot(x(i), y(i), 2, ink);
    }
    if (i === index)
      rect(x(i) - Math.min(27, step * 0.47), base + 10, Math.min(54, step * 0.94), 24, accent, 12);
    type(date(days[i].to), x(i), base + 27, 13, 700, i === index ? ink : muted, step - 8, 'center');
  }
  const a = Math.floor(pos),
    delta = pos - a,
    progress = ease(delta);
  const cy = y(a) + (y(Math.ceil(pos)) - y(a)) * progress;
  seal(b, x(a + progress), cy - 9 - 16 * Math.sin(progress * Math.PI), 18, 0.24 * Math.cos(pos * Math.PI));
}
