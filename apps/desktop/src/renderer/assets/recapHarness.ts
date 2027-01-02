import type { Brush } from './recapCharts';
import { plotBounds, turn } from '../components/settings/usage/recapGestures';
import { ease } from './recapPalette';

type Row = { name: string; tokens: number };
export function drawHarness(b: Brush, rows: Row[], total: number, ms: number) {
  const { w, c, theme, trackColor, line, accent, ink, paper, muted, rect, type, dot, pct, money } = b;
  const { margin: L, width: W } = plotBounds(w);
  const R = w - L;
  const shares = rows.map((r) => r.tokens / total);
  const reveal = ease(ms / 1100);
  const orbit = theme === 'orbit';
  const record = theme === 'vinyl';
  const moon = theme === 'lanterns';
  const radial = orbit || record || moon || theme === 'story';
  const cx = L + W * 0.213,
    cy = 218,
    r = W * 0.196;
  const legend = radial ? L + W * 0.457 : L;
  let cumulative = 0;
  c.save();
  if (radial) {
    const start = record ? ms / 1100 : -turn / 4;
    if (record) {
      dot(cx + 3, cy + 4, r, paper);
      dot(cx, cy, r, paper);
      for (let i = 0; i < 12; i++) {
        c.strokeStyle = '#543453';
        c.lineWidth = 0.95;
        c.beginPath();
        c.arc(cx, cy, r * 0.45 + r * i * 0.046, 0, turn);
        c.stroke();
      }
    } else if (moon) {
      const halo = c.createRadialGradient(cx, cy, 0, cx, cy, 1.45 * r);
      halo.addColorStop(0, '#fa602378');
      halo.addColorStop(1, '#fa602300');
      rect(cx - r * 1.45, cy - r * 1.45, r * 2.9, r * 2.9, halo);
      dot(cx, cy, r * 0.73, '#fee9b9');
    } else if (!orbit) {
      dot(cx + 2, cy + 3, r, paper);
      dot(cx, cy, r, ink);
    }
    for (let i = 0; i < rows.length; i++) {
      const color = trackColor(i);
      const from = start + turn * cumulative * reveal;
      const to = from + turn * shares[i] * reveal;
      const distance = orbit ? r * (1 - i * 0.132) : moon ? r * 0.88 : r * 0.757;
      c.beginPath();
      if (orbit) {
        c.arc(cx, cy, distance, 0, turn);
        c.strokeStyle = line;
        c.lineWidth = 1;
        c.stroke();
        const rotation = -turn / 4 + 0.26 * Math.sin(ms / 1700);
        c.beginPath();
        c.arc(cx, cy, distance, rotation, rotation + turn * shares[i] * reveal);
        c.lineWidth = 5;
        c.strokeStyle = color;
        c.stroke();
        const a = rotation + turn * shares[i] * reveal;
        dot(cx + distance * Math.cos(a), cy + distance * Math.sin(a), 4.3, color);
      } else {
        const gap = Math.min(0.017, (to - from) / 8);
        c.arc(cx, cy, distance, from + gap, to - gap);
        c.strokeStyle = color;
        c.lineWidth = moon ? 11 : record ? 9 : r * 0.42;
        c.stroke();
      }
      cumulative += shares[i];
    }
    if (record) {
      dot(cx, cy, r * 0.43, '#f5ff50');
      dot(cx, cy, 4, paper);
    } else if (orbit) dot(cx, cy, 8, accent);
    else {
      type(pct(shares[0]), cx, cy + 3, 25, 810, moon ? ink : paper, r * 1.02, 'center');
      type(rows[0].name, cx, cy + 20, 12, 690, moon ? ink : muted, r * 0.95, 'center');
    }
  } else {
    const race = theme === 'pulse';
    const train = theme === 'train';
    const hill = theme === 'mountains';
    const base = 165;
    if (train) {
      rect(L, base, W, 2, paper);
      for (let i = 0; i < 35; i++) rect(L + (W * i) / 35, base + 2, 4, 3, line);
    } else if (hill) {
      dot(w / 2, 139, 27, accent);
    }
    for (let i = 0; i < rows.length; i++) {
      const paint = trackColor(i);
      const dx = shares[i] * W;
      const x = L + cumulative * W;
      const k = ease((ms - i * 61) / 760);
      c.save();
      c.beginPath();
      c.rect(x, 99, dx, 72);
      c.clip();
      if (train) {
        const top = 126;
        c.translate((1 - k) * -W, 0);
        rect(x + 1, top, dx - 2, 35, paint, 5);
        for (let j = 0; j < Math.floor(dx / 14); j++) rect(x + 5 + j * 14, top + 6, 9, 13, ink, 2);
        rect(x + 1, top + 25, dx - 2, 2, ink);
        for (const a of [x + 9, x + dx - 9]) dot(a, 161, 3, paper);
      } else if (race) {
        for (let j = 0; j < dx; j += 5) {
          const y = Math.sin(ms * 0.006 + j * 0.26 + i) * 4;
          const h = k * Math.max(5, 54 * (0.5 + 0.45 * Math.sin((j / Math.max(1, dx)) * Math.PI)) + y);
          rect(x + j, base - h, 3, h, paint);
        }
      } else if (hill) {
        const peak = x + dx * 0.45;
        const top = base - k * 54;
        const g = c.createLinearGradient(x, top, x, base);
        g.addColorStop(0, paint);
        g.addColorStop(1, ink);
        c.beginPath();
        c.moveTo(x, base);
        c.lineTo(x + 0.2 * dx, base - 26 * k);
        c.lineTo(peak, top);
        c.lineTo(peak + 0.3 * dx, base - 15 * k);
        c.lineTo(x + dx, base);
        c.closePath();
        c.fillStyle = g;
        c.fill();
      } else {
        const g = c.createLinearGradient(x, 111, x + dx, base);
        g.addColorStop(0, ink);
        g.addColorStop(0.5, paint);
        g.addColorStop(1, ink);
        rect(x, base - 53 * k, dx, 53 * k, g);
        for (let j = 0; j < dx; j += 7) rect(x + j, base - 53 * k, 1, 53 * k, '#ffffff75');
      }
      c.restore();
      cumulative += shares[i];
    }
  }
  const step = Math.min(radial ? 62 : 39, (radial ? 240 : 168) / rows.length);
  const y0 = (radial ? 222 : 260) - (step * (rows.length - 1)) / 2;
  const span = R - legend;
  for (const [i, row] of rows.entries()) {
    const color = trackColor(i);
    const y = y0 + step * i;
    c.save();
    const t = ease((ms - 60 * i) / 460);
    c.globalAlpha *= t;
    c.translate((1 - t) * 9, 0);
    if (radial) {
      dot(legend + 4, y - 7, 4, color);
      type(row.name, legend + 15, y - 2, 17, 740, paper, span * 0.54);
      type(money(row.tokens), legend + 15, y + 14, 12, 580, muted, span * 0.65);
      type(pct(shares[i]), R, y + 3, 20, 810, color, span * 0.34, 'right');
    } else {
      rect(legend, y - 9, 10, 10, color, theme === 'mountains' ? 5 : 2);
      type(row.name, legend + 20, y + 2, 17, 690, paper, span * 0.42);
      type(money(row.tokens), R - span * 0.217, y + 1, 14, 550, muted, span * 0.3, 'right');
      type(pct(shares[i]), R, y + 2, 18, 760, color, span * 0.19, 'right');
    }
    c.restore();
  }
  c.restore();
}
