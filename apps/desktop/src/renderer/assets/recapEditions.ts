import type { YearRecap } from '../components/settings/usage/yearRecap';

type Brush = CanvasRenderingContext2D;
type Paint = string | CanvasGradient;
const { sin, cos, PI } = Math;
const tau = PI * 2;
const random = (n: number) => (((sin(n * 12.5 + 3) * 12271) % 1) + 1) % 1;
const black = '#131221';
const mint = '#8bffe6';
const peach = '#ffaf80';
const pink = '#ff98bc';
const ivory = '#fff3dc';
const lime = '#e5ff54';
const red = '#ff2646';

export const editions = {
  orbit: { type: '#f2fcff', sub: '#bfdee4', accent: mint, footer: '#c1eff2' },
  train: { type: '#fff2dc', sub: '#ffd4c9', accent: '#ffa47b', footer: '#ffdec5' },
  vinyl: { type: black, sub: '#392039', accent: '#941543', footer: ivory },
};

function rect(c: Brush, x: number, y: number, w: number, h: number, fill: Paint, r = 0) {
  c.fillStyle = fill;
  if (!r) c.fillRect(x, y, w, h);
  else {
    c.beginPath();
    c.roundRect(x, y, w, h, r);
    c.fill();
  }
}
function circle(c: Brush, x: number, y: number, r: number, fill: Paint) {
  c.beginPath();
  c.arc(x, y, r, 0, tau);
  c.fillStyle = fill;
  c.fill();
}
function line(c: Brush, d: string, color: Paint, width = 1) {
  c.strokeStyle = color;
  c.lineWidth = width;
  c.stroke(new Path2D(d));
}
function shape(c: Brush, d: string, color: Paint) {
  c.fillStyle = color;
  c.fill(new Path2D(d));
}
function gradient(c: Brush, y: number, end: number, colors: string[]) {
  const g = c.createLinearGradient(0, y, 0, end);
  colors.forEach((color, i) => g.addColorStop(i / (colors.length - 1), color));
  return g;
}
function glow(c: Brush, x: number, y: number, r: number, tint: string) {
  const g = c.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, tint);
  g.addColorStop(1, tint.slice(0, 7) + '00');
  circle(c, x, y, r, g);
}
function star(c: Brush, x: number, y: number, s: number, color: string) {
  c.save();
  c.translate(x, y);
  c.scale(s, s);
  shape(c, 'M0 -1 Q.04 -.08 .78 0 Q.04 .08 0 1 Q-.04 .08 -.78 0 Q-.04 -.08 0 -1', color);
  c.restore();
}
function face(c: Brush, x: number, y: number, scale: number, t: number, eye: string) {
  c.save();
  c.translate(x, y);
  c.scale(scale, scale);
  shape(
    c,
    'M-21 1 L-20 -21 Q-20 -25 -17 -22 L-7 -14 Q0 -16 7 -14 L18 -22 Q21 -24 21 -19 L21 2 Q22 18 0 18 Q-23 18 -21 1',
    black,
  );
  for (const s of [-1, 1]) {
    c.save();
    c.translate(9 * s, 0);
    c.scale(1, Math.max(0.07, Math.min(1, Math.abs((t % 3.4) - 2.15) * 8)));
    circle(c, 0, 0, 4.7, eye);
    circle(c, -0.75, 0.2, 2.6, black);
    circle(c, 1, -1.8, 0.96, ivory);
    c.restore();
    for (let i = 0; i < 2; i++)
      line(c, 'M' + s * 16 + ' ' + (6 + i * 2) + ' l' + s * 10 + ' ' + (i * 3 - 1), black, 1.2);
  }
  shape(c, 'M-2 5 L2 5 L0 7Z', eye);
  c.restore();
}

function orbit(c: Brush, w: number, t: number, series: number[]) {
  const small = w < 500;
  rect(c, 0, 0, w, 500, gradient(c, 0, 500, ['#050c24', '#0b203a', '#10515d', '#06152a']));
  const x = w * (small ? 0.53 : 0.736) + sin(0.44 * t) * 11;
  const y = (small ? 331 : 237) + cos(0.73 * t) * 6;
  const r = (small ? 81 : 117) + 6 * sin(0.58 * t);
  glow(c, x, y, r * 2.36, '#18ebcf62');
  for (let i = 0; i < 245; i++) {
    const px = (random(i) * w + t * (1 + random(i + 1) * 4)) % w;
    const py = random(i + 900) * 500;
    c.globalAlpha =
      (px < (small ? 312 : 447) && py < (small ? 220 : 299) ? 0.19 : 0.77) * (0.72 + 0.28 * sin(t * 2 + i));
    circle(c, px, py, 0.38 + random(i + 26) * 0.73, ivory);
    if (i % 26 === 1) star(c, px, py, 5 + sin(t * 2 + i), mint);
  }
  c.globalAlpha = 1;
  c.save();
  c.translate(x, y);
  c.rotate(-0.33 + 0.12 * sin(0.49 * t));
  const tilt = 0.272 + 0.096 * cos(t * 0.59);
  function belt(front: boolean) {
    for (let j = 0; j < 26; j++) {
      const radius = r * (1.28 + j * 0.023);
      c.beginPath();
      c.ellipse(0, 0, radius, radius * tilt, 0, front ? 0 : PI, front ? PI : tau);
      c.lineWidth = j % 6 === 0 ? 1.44 : 0.77;
      c.strokeStyle = j === 20 ? ivory : j % 6 === 0 ? '#8deeeace' : '#6bd5ed4a';
      c.stroke();
    }
    series.forEach((v, i) => {
      const a = ((i / series.length) * tau + t * 0.34) % tau;
      if (a < PI !== front) return;
      const d = r * (1.55 + random(i) * 0.32);
      circle(c, d * cos(a), d * tilt * sin(a), 0.54 + v * 1.52, v === 1 ? peach : ivory);
    });
  }
  belt(false);
  const sphere = c.createRadialGradient(-r * 0.57, -r * 0.73, 1, 0, 0, r * 1.08);
  for (const [n, col] of [
    [0, '#fff6d4'],
    [0.25, '#f9bd89'],
    [0.53, '#ec6d6d'],
    [0.69, '#933e76'],
    [0.87, '#37265d'],
    [0.98, '#181838'],
    [1, '#2f999a'],
  ] as const)
    sphere.addColorStop(n, col);
  c.shadowColor = mint;
  c.shadowBlur = 25;
  circle(c, 0, 0, r, sphere);
  c.shadowBlur = 0;
  c.save();
  c.clip();
  for (let i = 0; i < 115; i++) {
    const yy = (random(i + 67) * 2 - 1) * r;
    c.beginPath();
    c.ellipse(0, yy, r * 1.45, 12 + 4 * sin(i + 0.16 * t), 0, 0, PI);
    c.strokeStyle = i % 3 ? '#fffad115' : '#31113818';
    c.lineWidth = 0.22 + random(i) * 3.6;
    c.stroke();
  }
  c.restore();
  belt(true);
  const a = t * 0.62 + 0.9;
  const px = cos(a) * r * 1.8,
    py = sin(a) * tilt * r * 1.8;
  glow(c, px, py, 23, '#f8ac7cdd');
  circle(c, px, py, 3.2, ivory);
  c.restore();
  c.save();
  c.translate(x - r * (small ? 1.26 : 0.69) + 9 * sin(t * 1.6), y + r * 0.86 + 6 * cos(t * 1.4));
  c.rotate(-0.26 + 0.13 * sin(t));
  line(c, 'M-9 9 Q-42 36 -65 15 T-169 35', '#a2dedc', 1.45);
  rect(c, -16, -2, 34, 37, '#a7c4d8', 9);
  for (const s of [-1, 1]) {
    rect(c, s * 9 - 5, 26, 10, 15, ivory, 4);
    rect(c, s * 9 - 6, 36, 12, 7, '#6382a5', 3);
    line(c, 'M' + s * 13 + ' 12 l' + s * 13 + ' ' + (s > 0 ? -8 + sin(t * 4) * 6 : 10), ivory, 8);
  }
  circle(c, 0, -7, 27, ivory);
  circle(c, 0, -7, 24, '#5a95ad');
  circle(c, 0, -7, 21, '#92d6da');
  face(c, 0, -6, 0.78, t, peach);
  line(c, 'M-17 -16 Q-13 -26 0 -26', ivory, 2.1);
  rect(c, -15, 15, 31, 6, red, 3);
  c.restore();
  star(c, x + r * 1.41, y - r * 0.6, 11 + sin(t * 2) * 3, ivory);
}

function passenger(c: Brush, x: number, t: number, scarf: string) {
  c.save();
  c.translate(x, 337);
  const flick = 6 * sin(t * 3);
  c.lineCap = 'round';
  line(c, 'M-8 -4 Q-37 -2 -37 -15 t-9 ' + (-9 + flick), black, 6);
  shape(c, 'M-16 0 Q-16 -29 0 -27 Q16 -29 16 0Z', black);
  for (const dx of [-6, 6]) rect(c, dx - 3, -6, 7, 6, black, 3);
  c.translate(0, sin(t * 4) * 1.3);
  c.rotate(sin(t * 1.5) * 0.08);
  const cloth = new Path2D();
  cloth.moveTo(-6, -17);
  cloth.bezierCurveTo(-26, -13, -38, -40 + flick, -74, -30 - flick);
  cloth.lineTo(-64, -27 - flick);
  cloth.lineTo(-72, -22 - flick);
  cloth.bezierCurveTo(-41, -33 + flick, -22, -6, -6, -11);
  c.fillStyle = scarf;
  c.fill(cloth);
  face(c, 0, -31, 0.88, t, ivory);
  rect(c, -14, -19, 28, 6, scarf, 3);
  c.restore();
}

function train(c: Brush, w: number, t: number, series: number[], scarf?: string) {
  const small = w < 500;
  rect(
    c,
    0,
    0,
    w,
    500,
    gradient(c, 0, 357, ['#161436', '#332859', '#624580', '#cf608e', '#ff996b', '#ffd386']),
  );
  const skyVeil = c.createLinearGradient(0, 0, small ? 0 : 488, small ? 298 : 0);
  skyVeil.addColorStop(0, '#1d143bb0');
  skyVeil.addColorStop(0.69, '#261a47a6');
  skyVeil.addColorStop(1, '#28164600');
  rect(c, 0, 0, w, 358, skyVeil);
  const sunX = w * (small ? 0.74 : 0.781) - (scarf ? sin(t * 0.14) * 30 : t * 1.9);
  const sunY = (small ? 269 : 214) + sin(t * 0.34) * 21;
  const size = small ? 47 : 81;
  glow(c, sunX, sunY, size * 1.83, '#ffa45c70');
  circle(c, sunX, sunY, size, gradient(c, sunY - size, sunY + size, ['#fff6ae', '#ff9565']));
  for (let i = 0; i < 12; i++) {
    const x = ((random(i) * w * 1.55 + t * 7) % (w * 1.55)) - w * 0.33;
    rect(
      c,
      x,
      216 + random(i + 23) * 83,
      34 + random(i + 32) * 137,
      0.5 + random(i + 50) * 2.7,
      '#ffcfbb6a',
      2,
    );
  }
  for (let i = 0; i < 44; i++) {
    const x = random(i + 4) * w;
    const y = random(i + 6) * 184;
    if (x > w * 0.59) star(c, x, y, random(i + 7) * 2.6 + 1, '#ffdfc599');
  }
  for (let j = 0; j < 3; j++) {
    const speed = 9 + j * j * 6;
    const spacing = 13 + j * 7;
    const shift = t * speed;
    for (let n = Math.floor(shift / spacing); n <= (w + shift) / spacing + 1; n++) {
      const x = n * spacing - shift;
      const height = series[n % series.length] * 51 + random(n + 72 * j) * 37;
      const y = 339 - height + j * 14 + (!small && x < 446 ? 54 : 0);
      const col = ['#a85379', '#643968', '#322450'][j];
      rect(c, x, y, spacing + 1, 370 - y, col);
      rect(c, x + 5, y - 6, Math.min(9, spacing - 6), 7, col);
      if (n % 5 === 1) {
        rect(c, x + 6, y - 19, 1, 15, col);
        circle(c, x + 6, y - 19, 1.17, red);
      }
      for (let m = 0; m < 7; m++)
        for (let k = 0; k < 3; k++) {
          if (random(m * 57 + n * 3 + j + k * 5) > 0.59)
            rect(c, x + 2 + (k * spacing) / 3, y + 6 + m * 7, spacing * 0.15, 2.45, m % 3 ? peach : pink);
        }
    }
  }
  rect(c, 0, 357, w, 143, gradient(c, 357, 481, ['#452966', '#281e50', black]));
  for (let i = 0; i < 214; i++) {
    const x = random(i + 14) * w;
    rect(
      c,
      x + sin(t * 4 + i) * 5,
      357 + random(i) * 96,
      random(498 - i) * 20,
      1.1,
      Math.abs(x - sunX) < 50 ? '#ffb36a8a' : '#bf87fc51',
    );
  }
  c.save();
  c.translate(0, small ? 9 : -3);
  const railY = 406;
  const tx = w * 0.46 + sin(t * 0.69) * w * 0.074;
  const car = 163;
  for (let k = -Math.max(4, Math.ceil(tx / car)); k < 2; k++) {
    const x = tx + car * k;
    const lead = k === 1;
    const hull = '#ffdfbc';
    rect(c, x, 337, car - 3, 57, '#291f44', 10);
    rect(c, x, 341, car - 3, 50, hull, 8);
    rect(c, x, 372, car - 3, 12, '#da1b43');
    rect(c, x + 5, 347, car - 13, 22, '#281b45', 4);
    rect(c, x + 8, 349, car - 19, 18, gradient(c, 349, 367, ['#ff9653', '#ffefae']), 2);
    for (let n = 1; n <= 6; n++) {
      const wx = x + 21 * n;
      if (!scarf && k === 0 && n === 2) face(c, wx + 10, 360, 0.33, t, ivory);
      else if (random(n * 72 + k * 3) > 0.24) {
        circle(c, wx + 9, 361, 3.6, '#6e3553');
        rect(c, wx + 4, 364, 11, 4, '#6e3553', 2);
      }
      rect(c, wx, 347, 2, 22, black);
    }
    for (const dx of [24, 123]) {
      circle(c, x + dx, 395, 7, black);
      circle(c, x + dx, 395, 3, '#635278');
    }
    rect(c, x + 74, 343, 15, 46, '#d59877', 1);
    rect(c, x + 76, 344, 11, 44, hull);
    rect(c, x + 77, 348, 9, 18, '#65384c', 2);
    rect(c, x + 77, 372, 9, 12, '#de1736');
    if (lead) {
      circle(c, x + 156, 375, 4, ivory);
      glow(c, x + 156, 375, 34, '#ffd966d4');
    }
    if (k === 0) {
      line(c, 'M' + (x + 36) + ' 338 l18 -11 l-12 -9 h22', black, 2.5);
    }
  }
  rect(c, 0, railY - 4, w, 9, black);
  for (let n = 0; n < w / 112 + 1; n++) {
    const x = n * 112 - ((t * 124) % 112);
    shape(c, 'M' + x + ' 408 l18 0 l-2 54 h-13 Z', black);
  }
  rect(c, 0, 318, w, 1.3, black);
  for (let i = 0; i < w / 302 + 1; i++) {
    const x = i * 302 - ((t * 124) % 302);
    line(c, 'M' + x + ' 286 q151 36 302 0', black, 1.15);
    rect(c, x, 277, 4, 130, black);
    rect(c, x - 10, 285, 29, 3, black);
    rect(c, x - 9, 315, 24, 3, black);
    circle(c, x + 2, 277, 2, red);
  }
  if (scarf) passenger(c, tx - 32, t, scarf);
  c.restore();
  rect(c, 0, 450, w, 50, black);
  for (let j = 0; j < 110; j++) {
    const x = (random(j + 88) * w + t * 82) % w;
    rect(c, w - x, 449 - random(j + 777) * 8, 3, 11, black);
  }
}

export function drawPiano(c: Brush, w: number, t: number) {
  const wide = w > 400;
  const cx = wide ? 628 : w / 2;
  const beat = t * tau;
  const nod = Math.pow(0.5 + 0.5 * cos(2 * beat), 3);
  rect(c, 0, 0, w, 500, '#ffcada');
  c.save();
  c.translate(cx, wide ? 291 : 420);
  if (wide) c.scale(2.65, 2.65);
  const chords = [0, 4, 2, 7, 0, 5, 4, 3];
  const nextKey = (j: number) => chords[(j + 1) % chords.length] * 12 - 42;
  const beatIndex = Math.floor(2 * t);
  const finger = (side: number) => {
    const n = beatIndex + (side < 0 ? 3 : 0);
    const mix = (1 - cos(PI * (t * 2 - beatIndex))) * 0.5;
    return side * 33 + 0.25 * ((1 - mix) * nextKey(n) + mix * nextKey(n + 1));
  };
  for (let j = -17; j < 18; j++) {
    const x = j * 12;
    const lift = 0.48 + 0.2 * sin(beat * 0.5 + j * 0.65) + 0.12 * sin(beat + 0.8 * j) + nod * 0.18;
    const n = Math.round(lift * 9);
    for (let k = 0; k < n; k++) rect(c, x - 4, -9 - k * 5, 8, 3.5, k === n - 1 ? lime : red, 1);
  }
  for (let i = 0; i < 10; i++) {
    const dt = (t * 0.67 + random(i + 4)) % 1;
    const x = (i % 2 ? -1 : 1) * (50 + random(i) * (wide ? 23 : 129)) + 4 * sin(beat + i);
    const y = -16 - dt * 57;
    const gain = sin(dt * PI);
    c.save();
    c.translate(x, y);
    c.rotate(sin(t * 3 + i) * 0.35 + 0.12);
    c.scale(gain, gain);
    if (i % 3) {
      circle(c, 0, 0, 3, black);
      line(c, 'M2 0V-10l5 2', black, 2);
    } else star(c, 0, 0, 8, ivory);
    c.restore();
  }
  c.save();
  c.translate(4 * sin(beat * 0.5), -29 + nod * 4);
  c.rotate(sin(beat) * 0.085);
  circle(c, 0, -1, 32, lime);
  face(c, 0, 2, 1.29, t, lime);
  line(c, 'M-31 4 C-34 -44 34 -44 31 4', black, 7);
  line(c, 'M-31 4 C-34 -44 34 -44 31 4', ivory, 2.5);
  for (const s of [-1, 1]) {
    rect(c, s * 29 - 6, -8, 12, 23, black, 6);
    rect(c, s * 29 - 4, -6, 8, 19, red, 4);
    rect(c, s * 30 - 1, -2, 2, 10, lime, 1);
  }
  c.restore();
  rect(c, -206, -5, 412, 56, black);
  for (let j = -17; j <= 17; j++) {
    const x = j * 12;
    const pressed = Math.min(Math.abs(finger(-1) - x), Math.abs(finger(1) - x)) <= 6;
    rect(c, x - 5.5, -2, 11, 24 - (pressed ? 4 * nod : 0), pressed ? lime : ivory, 1);
  }
  for (let j = -17; j < 18; j++) if (![2, 6].includes((j + 21) % 7)) rect(c, j * 12 + 3, -3, 6, 14, black, 1);
  for (const s of [-1, 1]) {
    const y = -7 + 3 * nod + s * sin(beat) * 3;
    const x = finger(s);
    circle(c, x, y, 10, black);
    for (let i = -1; i <= 1; i++) circle(c, x + i * 5, y + 4 - Math.abs(i), 1.8, pink);
  }
  c.restore();
}

function vinyl(c: Brush, w: number, t: number, series: number[]) {
  const small = w < 500;
  rect(c, 0, 0, w, 500, '#ffb7c9');
  const x = small ? 186 : 600,
    y = small ? 355 : 238;
  const r = small ? 109 : 147;
  c.save();
  c.translate(x, y);
  const splash = small ? 141 : 192;
  c.save();
  c.rotate(-t * 0.061);
  c.beginPath();
  for (let i = 0; i < 60; i++) {
    const a = (tau * i) / 60;
    const rr = i % 2 ? splash : splash * 0.75;
    c.lineTo(cos(a) * rr, sin(a) * rr);
  }
  c.closePath();
  c.fillStyle = lime;
  c.fill();
  c.restore();
  c.save();
  c.rotate(t * 0.56);
  for (let i = 0; i < 12; i++) {
    const a = (tau * i) / 12;
    const v = series[Math.floor((series.length * i) / 12)];
    const d = r * (1.12 + 0.08 * v) + 3 * sin(t * 3 + i);
    if (i % 3 === 0) star(c, d * cos(a), d * sin(a), 9, black);
    else circle(c, d * cos(a), d * sin(a), v * 3 + 1.3, black);
  }
  c.restore();
  circle(c, 5, 8, r, '#921641');
  circle(c, 0, 0, r, black);
  c.save();
  c.rotate(t * 1.54);
  const reflection = c.createConicGradient(0, 0, 0);
  [
    '#18162a',
    '#524f77',
    '#1a172a',
    '#101123',
    '#847b9b',
    '#171625',
    '#353147',
    '#191827',
    '#7d7391',
    '#18162a',
  ].forEach((v, i) => reflection.addColorStop(i / 9, v));
  circle(c, 0, 0, r - 4, reflection);
  for (let i = 0; i < 27; i++) {
    c.beginPath();
    c.arc(0, 0, r * (0.44 + i * 0.0185), 0, tau);
    c.strokeStyle = i % 3 === 0 ? '#090817' : '#151222c2';
    c.lineWidth = i % 6 ? 1 : 2;
    c.stroke();
  }
  const n = series.length;
  for (let i = 0; i < n; i++) {
    c.rotate(tau / n);
    rect(c, -0.6, r * 0.423, 1.2, series[i] * r * 0.12, series[i] === 1 ? lime : ivory);
  }
  circle(c, 0, 0, r * 0.395, red);
  circle(c, 0, 0, r * 0.36, '#ff7687');
  circle(c, 0, 0, r * 0.31, ivory);
  c.restore();
  c.save();
  c.rotate(sin(t * PI) * 0.15);
  face(c, 0, 1, r * 0.011, t, lime);
  c.restore();
  const ax = r * 1.24;
  c.save();
  c.translate(ax, -r * 0.75);
  c.rotate(0.04 * sin(t * 1.57) + (0.12 * t) / 20);
  circle(c, 0, 0, 17, black);
  circle(c, 0, 0, 13, ivory);
  circle(c, 0, 0, 8, black);
  const arm = 'M0 0 L-11 ' + r * 0.78 + ' L' + -r * 0.52 + ' ' + r * 1.06;
  line(c, arm, black, 10);
  line(c, arm, ivory, 5);
  c.translate(-r * 0.52, r * 1.06);
  c.rotate(-0.63);
  rect(c, -14, -9, 30, 18, black, 3);
  rect(c, -11, -6, 24, 12, lime, 2);
  rect(c, -7, -3, 4, 6, black);
  c.restore();
  c.restore();
  for (let j = 0; j < 8; j++) {
    const x = small ? 24 + random(j) * 54 : 411 + random(j) * 42;
    const y = small ? 261 + random(j + 33) * 173 : 39 + random(j + 33) * 372;
    star(c, x, y, 4 + 7 * random(j + 20) + sin(t * 3 + j) * 2, j % 2 ? ivory : black);
  }
  rect(c, 0, 450, w, 50, black);
  for (let i = 0; i < w / 10 + 2; i++)
    for (let j = 0; j < 2; j++) {
      if ((i + j) % 2 === 0) rect(c, i * 10 - ((t * 20) % 20), 440 + j * 10, 10, 10, j ? pink : black);
    }
}

export function createEdition(theme: keyof typeof editions, data: YearRecap, w: number) {
  const series = data.days.map((d) => Math.sqrt(d.tokens / data.peak.tokens));
  const render = { orbit, train, vinyl }[theme];
  return (c: Brush, t: number, scarf?: string) => render(c, w, t, series, scarf);
}
