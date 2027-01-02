import { recapNumbers } from '../components/settings/usage/yearRecap';
import type { RecapScene, YearRecap } from '../components/settings/usage/yearRecap';
import type { Brush } from './recapCharts';
import { plotBounds } from '../components/settings/usage/recapGestures';
import { ease } from './recapPalette';

const serif = '"Bodoni 72","Times New Roman",Georgia,"Songti SC",serif';
const block = '"Arial Black",Inter,system-ui,sans-serif';
const grotesk = 'Inter,system-ui,sans-serif';
const spring = (t: number) => 1 - Math.cos(6 * t) * Math.exp(-6 * t);
const tau = 2 * Math.PI;

function drawYear(
  b: Brush,
  digits: string,
  ms: number,
  x: number,
  y: number,
  width: number,
  font: string,
  fill: string | CanvasGradient,
  tracking: number,
  animation: 'rise' | 'pop' | 'rush' | 'ink',
  outline?: string,
) {
  const { c } = b;
  c.save();
  c.font = font;
  c.textAlign = 'left';
  c.fillStyle = fill;
  c.lineJoin = 'round';
  const widths = Array.from(digits, (n) => c.measureText(n).width);
  const size = widths.reduce((sum, n) => sum + n, 0) + tracking * (widths.length - 1);
  c.translate(x, y);
  c.scale(width / size, 1);
  for (let j = 0; j < widths.length; j++) {
    const t = Math.min(1, Math.max(0, (ms - 68 * j) / 750));
    const e = ease(t);
    c.save();
    if (animation === 'rush') c.translate(-17 * (1 - e), 0);
    if (animation === 'rise') {
      c.translate(0, 8 * (1 - e));
      c.scale(1, 0.72 + 0.28 * spring(t));
    }
    if (animation === 'pop') {
      const k = 0.75 + 0.25 * spring(t);
      c.translate(widths[j] / 2, -39);
      c.scale(k, k);
      c.rotate((j % 2 === 0 ? -1 : 1) * (0.085 + 0.08 * (1 - e)));
      c.translate(-widths[j] / 2, 39);
    }
    c.globalAlpha *= 0.78 + 0.22 * ease(t * 1.8);
    if (animation === 'ink') c.translate(0, 5 * (1 - e));
    if (outline) {
      c.strokeStyle = outline;
      c.lineWidth = 5;
      c.strokeText(digits[j], 0, 5);
      c.strokeText(digits[j], 0, 0);
    }
    c.fillText(digits[j], 0, 0);
    c.restore();
    c.translate(widths[j] + tracking, 0);
  }
  c.restore();
}

function twinkle(b: Brush, x: number, y: number, r: number, paint: string) {
  const { c } = b;
  c.save();
  c.translate(x, y);
  c.scale(r, r);
  c.fillStyle = paint;
  c.fill(new Path2D('M0 -1 Q.1 -.08 1 0 Q.1 .08 0 1 Q-.1 .08 -1 0 Q-.1 -.08 0 -1Z'));
  c.restore();
}

function ticket(b: Brush, x: number, y: number, width: number, h: number, divide: number) {
  const { c, ink, paper, accent, dot, rect } = b;
  rect(x, y, width, h, paper, 10);
  rect(x + 1, y + 1, width - 2, h - 2, '#fff5df', 9);
  if (!divide) return;
  const stub = x + width - divide;
  for (const dy of [y, y + h]) {
    dot(stub, dy, 6, paper);
    dot(stub, dy, 5, ink);
  }
  c.save();
  c.setLineDash([3, 4]);
  c.strokeStyle = accent;
  c.lineWidth = 1;
  c.beginPath();
  c.moveTo(stub, y + 8);
  c.lineTo(stub, y + h - 8);
  c.stroke();
  c.restore();
}

export function drawCover(b: Brush, scene: RecapScene, data: YearRecap, ms: number) {
  const { c, w, theme, ink, paper, muted, accent, type, rect, dot } = b;
  const { width: W, margin: L } = plotBounds(w);
  const R = w - L,
    C = w / 2;
  const year = String(data.year);
  const seconds = ms / 1000;
  const days = recapNumbers(scene.chapter?.language ?? 'en').days.format(data.days.length);
  const title = scene.title;
  const detail = scene.note;
  const center = 'center';
  c.save();
  if (theme === 'story') {
    const starX = R - 27;
    type(title, L, 78, 23, 760, paper, W - 80);
    drawYear(b, year, ms, L - 7, 177, W - 27, '950 119px ' + block, paper, -9, 'rise');
    c.save();
    c.translate(starX, 69);
    c.rotate(0.15 * Math.sin(seconds * 2));
    for (let i = 0; i < 8; i++) {
      c.rotate(tau / 16);
      rect(-3, -21, 6, 42, '#ec2d32', 2);
    }
    dot(0, 0, 4, ink);
    c.restore();
    rect(R - 16, 160, 17, 17, '#ec2d32', 1);
    type(detail, L, 210, 16, 670, muted, W * 0.65);
    type(days, R, 210, 19, 820, accent, W * 0.31, 'right');
  } else if (theme === 'mountains') {
    const sun = c.createLinearGradient(0, 63, 0, 177);
    sun.addColorStop(0, '#fffdee');
    sun.addColorStop(0.74, '#ffdda2');
    sun.addColorStop(1, '#f6a379');
    drawYear(b, year, ms, L + W * 0.04, 154, W * 0.765, 'italic 107px ' + serif, sun, -3, 'ink');
    rect(R - W * 0.112, 88, 27, 51, '#b83525', 4);
    c.save();
    c.translate(R - W * 0.112 + 8, 113);
    c.rotate(-Math.PI / 2);
    type(days, 0, 10, 14, 710, paper, 43, center);
    c.restore();
    type(title, C, 194, 22, 580, paper, W * 0.69, center);
    rect(L + 10, 186, 36, 1, accent);
    rect(R - 46, 186, 36, 1, accent);
    type(detail, C, 220, 15, 550, paper, W * 0.75, center);
  } else if (theme === 'orbit') {
    c.save();
    c.translate(C, 134);
    c.rotate(-0.19 + 0.04 * Math.sin(seconds * 1.8));
    c.strokeStyle = '#7fd5f493';
    c.lineWidth = 0.85;
    c.beginPath();
    c.ellipse(0, 0, W * 0.492, 64, 0, 0, tau);
    c.stroke();
    const theta = seconds * 0.24 - 3.47;
    dot(W * 0.492 * Math.cos(theta), 64 * Math.sin(theta), 5, accent);
    c.restore();
    drawYear(b, year, ms, L + W * 0.13, 161, W * 0.74, '280 96px ' + grotesk, paper, -4, 'rise');
    type(title, C, 90, 16, 600, accent, W * 0.63, center);
    twinkle(b, R - 36, 86, 10 + 3 * Math.sin(seconds * 3), paper);
    type(detail + '   /   ' + days, C, 232, 15, 630, muted, W * 0.96, center);
  } else if (theme === 'train') {
    c.save();
    c.translate(C, 140 + 30 * (1 - ease(ms / 550)));
    c.rotate(-0.046 + 0.012 * Math.sin(seconds * 1.6));
    ticket(b, -W / 2, -78, W, 156, 80);
    type(title, -W / 2 + 17, -47, 17, 760, accent, W - 117);
    drawYear(b, year, ms, -W / 2 + 12, 26, W - 110, '900 84px ' + block, paper, -5, 'rise');
    type(detail, -W / 2 + 17, 58, 16, 610, paper, W - 117);
    const x = W / 2 - 40;
    dot(x, -24, 29, accent);
    dot(x, -24, 27, ink);
    dot(x, -24, 24, accent);
    dot(x, -24, 23, ink);
    type(days, x, -19, 16, 810, accent, 42, center);
    for (let i = 0; i < 3; i++) {
      c.save();
      c.translate(x - 19 + i * 13, 40);
      c.fillStyle = paper;
      c.fill(new Path2D('M-3 -10 L4 -10 L12 0 L4 10 L-3 10 L5 0 Z'));
      c.restore();
    }
    c.restore();
  } else if (theme === 'vinyl') {
    c.save();
    c.translate(C, 135);
    c.rotate(-0.066);
    rect(-W * 0.46, -75, W * 0.67, 31, paper, 3);
    type(title, -W * 0.43, -53, 18, 800, ink, W * 0.6);
    drawYear(b, year, ms, -W * 0.51, 42, W, '900 108px ' + block, '#f5ff4c', -5, 'pop', paper);
    type(detail, -W * 0.43, 74, 16, 775, paper, W * 0.64);
    c.save();
    c.translate(W * 0.37, 61);
    c.rotate(0.22);
    rect(-47, -16, 94, 32, '#fff8e7', 16);
    type(days, 0, 6, 17, 840, paper, 76, center);
    c.restore();
    c.restore();
  } else if (theme === 'pulse') {
    const beam = c.createLinearGradient(0, 67, 0, 177);
    beam.addColorStop(0, paper);
    beam.addColorStop(0.63, '#aafaff');
    beam.addColorStop(0.64, '#49b9ea');
    beam.addColorStop(1, '#e2fbff');
    c.save();
    c.translate(L + 18, 0);
    c.transform(1, 0, -0.23, 1, 0, 0);
    for (let j = 0; j < 4; j++) rect(18 + 11 * j, 61, 7, 15, j === 3 ? '#ff3d63' : accent);
    type(title, 78, 76, 18, 790, paper, W - 85);
    drawYear(b, year, ms, 13, 173, W - 7, '970 114px ' + block, beam, -7, 'rush');
    const ray = (ms % 1600) / 1600;
    rect(20 + W * ray * 0.73, 143, 80, 1, paper);
    c.restore();
    type(detail, L, 210, 16, 630, paper, W * 0.63);
    type(days, R, 210, 21, 800, accent, W * 0.31, 'right');
  } else if (theme === 'prism') {
    const sheen = c.createLinearGradient(L, 100, R, 136);
    sheen.addColorStop(0, '#281c53');
    sheen.addColorStop(0.38, '#621ec7');
    sheen.addColorStop(0.55 + 0.08 * Math.sin(seconds * 2), '#15697b');
    sheen.addColorStop(0.77, '#7940d6');
    sheen.addColorStop(1, paper);
    drawYear(b, year, ms, L - 1, 149, W * 0.91, 'italic 124px ' + serif, sheen, -6, 'ink');
    twinkle(b, R - 12, 62, 11 + 4 * Math.sin(3 * seconds), accent);
    type(title, L, 188, 24, 530, paper, W * 0.73);
    type(detail, L, 216, 15, 630, muted, W * 0.63);
    type(days, R, 214, 19, 650, accent, W * 0.3, 'right');
  } else {
    c.save();
    for (const [x, y] of [
      [L + 12, 84],
      [R - 12, 108],
    ]) {
      rect(x, 47, 1, y - 47, '#ad6b39');
      const h = 12 + Math.sin(seconds * 2 + x);
      rect(x - h, y, h * 2, 32, '#c63220', 11);
      rect(x - 6, y - 2, 12, 3, accent);
      rect(x - 6, y + 30, 12, 3, accent);
      rect(x - 1, y + 34, 2, 14, accent);
    }
    const gold = c.createLinearGradient(C, 60, C, 155);
    gold.addColorStop(0, '#ffb553');
    gold.addColorStop(0.58, '#ffebc8');
    gold.addColorStop(1, '#ffc06d');
    drawYear(b, year, ms, L + W * 0.12, 143, W * 0.76, 'bold 104px ' + serif, gold, -2, 'ink');
    type(title, C, 187, 24, 620, paper, W * 0.78, center);
    type(detail + '    ·    ' + days, C, 218, 15, 680, paper, W * 0.9, center);
    c.restore();
  }
  c.restore();
}

function countAndUnit(b: Brush, value: string, area: number, mid: number, y: number) {
  const { theme, paper, accent, c, type } = b;
  const match = value.match(/^([\p{N}.,\s]+)\s+(.+)$/u);
  const digits = match?.[1].trim() ?? value;
  const suffix = match?.[2] ?? '';
  const formal = theme === 'mountains' || theme === 'lanterns' || theme === 'prism';
  const face = formal ? serif : theme === 'story' || theme === 'vinyl' ? block : grotesk;
  const style = theme === 'pulse' || theme === 'prism' ? 'italic ' : '';
  const weight = theme === 'orbit' ? '380' : formal ? 'bold' : '900';
  const unitWidth = suffix ? Math.min(area * 0.34, Math.max(72, suffix.length * 10)) : 0;
  const available = area - unitWidth - (suffix ? 9 : 0);
  const font = style + weight + ' 63px ' + face;
  c.save();
  c.font = font;
  c.textAlign = 'left';
  c.fillStyle = theme === 'lanterns' ? accent : paper;
  const width = Math.min(available, c.measureText(digits).width);
  const start = mid - (width + unitWidth + (suffix ? 9 : 0)) / 2;
  c.fillText(digits, start, y, available);
  if (suffix)
    type(suffix, start + width + 9, y - 2, 19, 700, theme === 'lanterns' ? paper : accent, unitWidth);
  c.restore();
}
export function drawPoster(b: Brush, scene: RecapScene, pair: string, ms: number) {
  const { c, w, theme, paper, accent, muted, line, ink, rect, type, dot } = b;
  const { margin: L, width: W } = plotBounds(w);
  const C = w / 2;
  const center = 'center';
  const pass = theme === 'train';
  const disco = theme === 'vinyl';
  const book = theme === 'mountains' || theme === 'lanterns';
  c.save();
  if (pass) {
    c.translate(C, 139);
    c.rotate(-0.023);
    c.translate(-C, -139);
    ticket(b, L - 4, 54, W + 8, 181, 0);
  } else if (disco) {
    c.translate(C, 128);
    c.rotate(-0.037);
    c.translate(-C, -128);
    rect(L - 3, 80, W + 8, 66, paper, 5);
    rect(L - 6, 76, W + 8, 66, '#f5ff54', 5);
  } else if (theme === 'orbit') {
    c.save();
    c.translate(C, 112);
    c.rotate(-0.12);
    c.beginPath();
    c.ellipse(0, 0, W * 0.51, 51, 0, 0, tau);
    c.strokeStyle = line;
    c.lineWidth = 0.75;
    c.stroke();
    const angle = ms / 1550;
    dot(W * 0.51 * Math.cos(angle), 51 * Math.sin(angle), 3.5, accent);
    c.restore();
  } else if (theme === 'pulse') {
    c.save();
    c.transform(1, 0, -0.28, 1, 0, 0);
    for (let i = 0; i < 6; i++) rect(L + 17 + i * 9, 55, 5, 13, i === 5 ? '#ff3371' : accent);
    c.restore();
  } else if (theme === 'prism') {
    twinkle(b, L + 25, 69, 13, accent);
    twinkle(b, w - L - 17, 75, 7, paper);
  } else if (book) {
    for (const s of [-1, 1]) {
      const x = C + s * (W * 0.32);
      rect(x - 19, 61, 38, 1, accent);
      dot(x + s * 25, 61, 2, accent);
    }
  }
  const inset = pass ? 12 : 6;
  const content = W - 2 * inset;
  const y = pass ? 77 : 65;
  type(
    scene.title,
    C,
    y,
    pass ? 15 : 17,
    630,
    pass ? accent : muted,
    book ? W * 0.51 : theme === 'pulse' ? W * 0.55 : W * 0.68,
    center,
  );
  countAndUnit(b, scene.value, content, C, pass ? 132 : 128);
  if (!disco && !book && theme !== 'orbit') rect(L + inset, 146, content, 1, line);
  if (!scene.stats?.length) {
    type(scene.note, C, 182, 21, 660, paper, content, center);
  }
  const step = content / (scene.stats?.length || 1);
  scene.stats?.forEach(([label, value], i) => {
    const x = L + inset + step * (i + 0.5);
    c.save();
    const enter = ease((ms - 80 - i * 56) / 420);
    c.translate(0, 9 * (1 - enter));
    c.globalAlpha *= enter;
    if (i && !book) rect(x - step / 2, 158, 1, 31, line);
    type(value, x, 174, 21, 780, paper, step - 8, center);
    type(label, x, 193, 12, 580, pass ? muted : paper, step - 7, center);
    c.restore();
  });
  if (pair && (theme === 'story' || disco || theme === 'pulse')) {
    const fill = theme === 'story' ? accent : paper;
    c.font = '700 15px ' + grotesk;
    const width = Math.min(W, c.measureText(pair).width + 35);
    rect(C - width / 2, 204, width, 26, fill, disco ? 2 : 13);
    type(pair, C, 222, 15, 700, ink, width - 14, center);
  } else type(pair, C, 221, 16, 720, pass ? accent : paper, content, center);
  c.restore();
}
