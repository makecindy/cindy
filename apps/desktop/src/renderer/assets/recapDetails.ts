import type { YearRecap } from '../components/settings/usage/yearRecap';
import type { Story, Words } from '../components/settings/usage/recapStory';
import { plotBounds, turn } from '../components/settings/usage/recapGestures';
import type { Brush } from './recapCharts';
import { ease } from './recapPalette';

export function drawDuet(
  b: Brush,
  title: string,
  share: string,
  combo: Story['combo'],
  total: number,
  ms: number,
) {
  const { c, theme, w, accent, ink, line, muted, paper, type, rect, dot, pct, money } = b;
  const { margin: L, width: W } = plotBounds(w);
  const C = w / 2,
    R = w - L;
  const aligned = theme === 'orbit' || theme === 'mountains' || theme === 'lanterns';
  const stack = theme === 'pulse' || theme === 'vinyl';
  const ticket = theme === 'train';
  const slide = 1 - ease(ms / 620);
  const center = 'center';
  c.save();
  if (aligned) {
    type(title, C, 63, 16, 570, muted, W * 0.66, center);
    for (const s of [-1, 1]) {
      const x = C + s * W * 0.42;
      if (theme === 'orbit') {
        c.beginPath();
        c.ellipse(x, 134, 19, 54, s * 0.45, 0, turn);
        c.strokeStyle = line;
        c.lineWidth = 0.85;
        c.stroke();
        const theta = ms / 420 + s * 0.9;
        dot(
          x + 19 * Math.cos(theta) * 0.9 - 54 * Math.sin(theta) * Math.sin(s * 0.45),
          134 + 19 * Math.cos(theta) * Math.sin(s * 0.45) + 54 * Math.sin(theta) * 0.9,
          4,
          accent,
        );
      } else if (theme === 'lanterns') {
        rect(x, 64, 1, 72, line);
        rect(x - 10, 127, 21, 26, '#c63220', 9);
        rect(x - 4, 125, 9, 3, accent);
        rect(x - 4, 151, 9, 3, accent);
        rect(x, 154, 1, 13, accent);
      } else {
        rect(x - 12, 132, 24, 1, accent);
        dot(x, 132, 3, accent);
      }
    }
    type(combo.model, C - 16 * slide, 116, 42, 760, paper, W * 0.72, center);
    type('×', C, 147, 26, 480, accent, 38, center);
    type(combo.engine, C + 16 * slide, 184, 32, 640, accent, W * 0.71, center);
  } else if (stack) {
    type(title, L, 71, 17, 740, muted, W * 0.8);
    for (const [i, label] of [combo.model, combo.engine].entries()) {
      const sign = i === 0 ? -1 : 1;
      const x = C + sign * W * (0.06 + 0.08 * slide);
      const y = 107 + 54 * i;
      const bg = i === 0 ? paper : theme === 'vinyl' ? '#ebff5c' : accent;
      const text = i === 0 ? ink : theme === 'vinyl' ? paper : ink;
      c.save();
      c.translate(x, y);
      if (theme === 'vinyl') c.rotate(i === 0 ? -0.043 : 0.03);
      else c.transform(1, 0, -0.19, 1, 0, 0);
      rect(-W * 0.42, -23, W * 0.84, 48, bg, 3);
      type(label, 0, 12, 35, 840, text, W * 0.74, center);
      c.restore();
    }
    dot(C, 134, 14, ink);
    type('×', C, 141, 24, 790, paper, 24, center);
  } else {
    type(title, L, 71, 18, 710, muted, W);
    if (ticket) {
      rect(L, 85, W, 101, paper, 10);
      for (const x of [L, R]) dot(x, 135, 6, ink);
    }
    const x = L + (ticket ? 17 : 0);
    type(combo.model, x + slide * 32, 127, 44, 810, ticket ? ink : paper, W * 0.76);
    type(combo.engine, x + slide * 52, 171, 38, 740, ticket ? ink : accent, W * 0.76);
    c.translate(R - 37, 135);
    c.rotate((1 - ease(ms / 800)) * Math.PI * 0.5);
    if (theme === 'story') {
      for (let i = 0; i < 12; i++) {
        c.rotate(turn / 12);
        rect(-5, -32, 10, 64, accent, 2);
      }
    } else dot(0, 0, 29, ticket ? ink : accent);
    type('×', 0, 12, 40, 660, ticket ? paper : ink, 40, center);
  }
  c.restore();
  type(money(combo.tokens), L, 220, 17, 740, paper, W * 0.51);
  type(share + '   ' + pct(combo.tokens / total), R, 220, 16, 680, paper, W * 0.46, 'right');
}
export function drawDesk(b: Brush, title: string, words: Words, desk: NonNullable<YearRecap['desk']>, ms: number) {
  const { c, theme, w, accent, paper, muted, ink, line, type, rect, dot } = b;
  const { margin: L, width: W } = plotBounds(w);
  const R = w - L,
    C = w / 2;
  const { connections, computers, usedProviders } = desk;
  const live = !!connections?.providers;
  const center = 'center';
  const soft = theme === 'orbit' || theme === 'prism';
  type(title, L, 89, 26, 760, paper);
  c.save();
  if (usedProviders) {
    const y = live ? 152 : 212;
    if (computers) rect(C, y - 40, 1, 66, line);
    for (const [i, n] of [computers, usedProviders].entries()) {
      if (!n) continue;
      const x = computers ? L + W * (i ? 0.755 : 0.245) : C;
      type(String(n), x, y + 5 * (1 - ease(ms / 540)), 48, 840, accent, W * 0.43, center);
      type(i ? words.usedProviders : words.computers, x, y + 25, 15, 610, muted, W * 0.46, center);
    }
  } else if (computers) {
    const y = live ? 134 : 195;
    const count = Math.min(12, computers);
    const spacing = Math.min(38, (W * 0.6) / count);
    const scale = Math.min(1.5, spacing / 24);
    type(String(computers), L - 2, y + 36, 76, 860, accent, W * 0.3);
    type(words.computers, L + W * 0.332, y + 34, 16, 600, muted, W * 0.66);
    const first = L + W * 0.332;
    for (let i = 0; i < count; i++) {
      const lit = ease((ms - (550 * i) / count) / 470);
      const color = lit > 0.5 ? paper : line;
      const width = 18 * scale;
      const x = first + i * spacing;
      const h = width * 0.67;
      c.save();
      c.translate(x, y + 4 + 7 * (1 - lit));
      rect(0, -h, width, h, color, 2);
      rect(1.6, 1.6 - h, width - 3.2, h - 3.2, ink, 1);
      rect(width * 0.42, 0, width * 0.16, scale * 3, color);
      rect(width * 0.22, scale * 2, width * 0.56, scale * 1.7, color, 1);
      if (lit > 0.5) {
        const size = Math.max(0.85, scale);
        const wave = 0.4 + 0.6 * Math.abs(Math.sin(ms * 0.003 + i * 0.52));
        for (let j = 0; j < 3; j++)
          rect(
            width * (0.22 + 0.21 * j),
            -h * 0.26 - (2 + j) * wave * size,
            width * 0.125,
            (2 + j) * wave * size,
            accent,
          );
      }
      c.restore();
    }
    if (computers > count) type('+', first + spacing * count, y + 2, 16, 650, muted, 12);
  }
  if (live) {
    const pad = computers || usedProviders ? 0 : -58;
    c.translate(0, pad);
    const cols = connections.accounts ? 2 : 1;
    const left = cols === 2 ? L + W * 0.245 : C;
    const right = cols === 2 ? R - W * 0.245 : C;
    const labelWidth = W * 0.67;
    rect(L, 204, W, 1, line);
    rect(C - labelWidth * 0.5, 197, labelWidth, 15, ink);
    type(words.connected, C, 209, 14, 610, muted, labelWidth - 15, center);
    for (const [i, n] of [connections.providers, connections.accounts].entries()) {
      if (!n) continue;
      const x = i ? right : left;
      const gain = ease((ms - 150 * i) / 760);
      c.save();
      c.translate(x, 264);
      if (soft) {
        for (let k = 0; k < 2; k++) {
          c.beginPath();
          c.ellipse(0, 0, 65, 26, 0.32 * (k ? 1 : -1), 0, turn);
          c.strokeStyle = line;
          c.stroke();
        }
      } else if (theme === 'story' || theme === 'train') {
        rect(-W * 0.228, -34, W * 0.456, 69, i ? line : accent, 9);
        for (const dx of [-1, 1]) dot(dx * W * 0.228, 0, 5, ink);
      } else {
        const r = 34;
        const steps = 32;
        for (let k = 0; k < steps; k++) {
          const a = (k * turn) / steps;
          const paint = k / steps < gain ? accent : line;
          dot(r * Math.sin(a), -r * Math.cos(a), k % 4 === 0 ? 2 : 1.05, paint);
        }
      }
      const badge = theme === 'story' || theme === 'train';
      type(
        String(n),
        0,
        15 + 6 * (1 - gain),
        badge ? 52 : 41,
        790,
        badge && !i ? ink : paper,
        badge ? W * 0.39 : 55,
        center,
      );
      type(i ? words.accounts : words.providers, 0, 63, 16, 640, paper, W * 0.46, center);
      c.restore();
    }
  }
  c.restore();
}
