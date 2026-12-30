import type { YearRecap } from '../components/settings/usage/yearRecap';
import { color, dark, ease, ink, light, mix, nightAt, palette } from './recapPalette';

type Brush = CanvasRenderingContext2D;
const tau = Math.PI * 2;
const { sin, cos } = Math;
function random(i: number) {
  const x = sin(i * 17.133 + 22.5) * 4975.8;
  return x - Math.floor(x);
}

function noise(x: number) {
  const lo = Math.floor(x);
  return mix(random(lo), random(lo + 1), ease(x - lo)) - 0.5;
}

function path(c: Brush, d: string, fill: string) {
  c.fillStyle = fill;
  c.fill(new Path2D(d));
}

function stroke(c: Brush, d: string, line: string, width: number) {
  c.strokeStyle = line;
  c.lineWidth = width;
  c.stroke(new Path2D(d));
}

function cat(c: Brush, t: number) {
  c.save();
  c.lineCap = 'round';
  const tail = 5 * sin(t * 1.4);
  const curl = 'M 9 0 C 31 0 40 19 59 14 S 82 ' + (tail - 7) + ' 95 ' + (tail + 2);
  stroke(c, curl, ink.black, 8);
  stroke(c, curl, ink.fur, 3);
  path(c, 'M-24 4 Q-23 -16 -16 -25 Q-11 -36 -13 -49 L9 -53 C13 -32 30 -25 27 1 Q24 9 -24 4', ink.black);
  path(c, 'M-23 1 Q-22 -18 -16 -25 Q-10 -38 -13 -48 Q-9 -39 -13 -28 C-17 -20 -11 -19 -22 -8Z', ink.rim);
  path(c, 'M14 -33 Q29 -16 24 -4 Q19 -15 12 -15 L18 -17 L12 -19 Q20 -17 14 -33', ink.fur);
  c.save();
  c.translate(-3, -56);
  c.rotate(-0.09 + 0.048 * cos(t * 0.96));
  const flick = 0.5 + 0.5 * cos(t * 3.6);
  path(
    c,
    'M-18 -3 L-20 -23 Q-19 -25 -16 -22 L-7 -14 Q-1 -17 7 -14 L19 -24 Q21 -25 20 -19 L19 -5 Q22 0 20 4 L23 4 L19 8 L21 9 Q15 18 1 18 Q-15 18 -21 8 L-24 5 L-21 5 Q-23 0 -18 -3',
    ink.black,
  );
  path(
    c,
    'M-18 -3 L-20 -23 Q-19 -25 -16 -22 L-7 -14 Q-11 -13 -15 -8 Q-18 -14 -18 -20 L-17 -5 Q-23 1 -21 4 Q-24 2 -18 -3',
    ink.rim,
  );
  path(c, 'M-10 -12 L-18 -21 L-15 -13 L-16 -9Z', ink.shade);
  path(c, 'M3 -13 L7 -11 L15 -19 L18 -14 L18 -6 Q13 -11 11 -7 L12 -11 Q9 -7 10 -6 Q5 -13 3 -13', ink.fur);
  stroke(c, 'M-19 -3 L-20 -22 Q-20 -25 -17 -22 L-8 -14 Q-2 -16 4 -15', ink.gold, 0.77);
  stroke(c, 'M-24 4 L-18 8 L-22 8 Q-17 12 -12 13', ink.rim, 1);
  for (let j = 0; j < 3; j++)
    stroke(c, 'M-17 ' + (5 + j * 1.2) + ' q-7 ' + (j - 2) + ' -14 ' + (j * 2 - 2 + flick), ink.black, 0.56);
  c.restore();
  for (let k = 1; k >= 0; k--) {
    const n = 66;
    const ribbon = new Path2D();
    for (let i = 0; i <= n * 2; i++) {
      const u = i > n ? (n * 2 - i) / n : i / n;
      const x = 7 + u * (k ? 73 : 103) + u * 3 * sin(t * 2 + u * 6);
      const y =
        -43 +
        u * (k ? 19 : -11) +
        sin(u * 8 - t * 2.42 + k) * u * 8 -
        4 * sin(u * 5) +
        (i > n ? 1 : -1) * (5 - 2 * u + 1.4 * sin(u * 9 - t * 2.42));
      ribbon.lineTo(x, y);
    }
    c.fillStyle = k ? ink.shade : ink.scarf;
    c.fill(ribbon);
  }
  path(c, 'M-17 -45 Q-3 -39 12 -46 L15 -38 Q-1 -31 -16 -37 L-18 -40Z', ink.scarf);
  stroke(c, 'M-16 -44 Q-3 -38 12 -45', ink.edge, 1);
  path(c, 'M-6 -41 L0 -38 L-6 -35 L-6 -37 L-3 -38 L-6 -39Z', ink.paper);
  c.restore();
}

function birds(c: Brush, t: number, w: number, narrow: boolean) {
  c.fillStyle = ink.night;
  for (let i = 0; i < 7; i++) {
    const x = w + 190 - ((t * 31 + 40 + i * 20) % (w + 290));
    if (!narrow && x < 469) continue;
    const y = (narrow ? 226 : 112) + sin(i * 3.7) * 13 + Math.abs(i - 3) * 6 + 13 * sin(x / 112);
    const lift = 4.5 * sin(t * 4 + i * 2.7);
    c.save();
    c.translate(x, y);
    c.globalAlpha = narrow ? 1 : ease((x - 469) / 68);
    const s = 0.55 + 0.5 * random(i);
    c.scale(s, s);
    path(
      c,
      'M-8 ' +
        (-lift + 1) +
        ' Q-3 ' +
        -lift +
        ' 0 0 Q4 ' +
        (-lift - 1) +
        ' 9 ' +
        (-lift - 1) +
        ' Q3 ' +
        (-lift + 1) +
        ' 0 2 Q-4 ' +
        (-lift + 1) +
        ' -8 ' +
        (-lift + 1),
      ink.night,
    );
    c.restore();
  }
}

function texture() {
  const sheet = document.createElement('canvas');
  sheet.width = sheet.height = 256;
  const ctx = sheet.getContext('2d')!;
  const pixels = ctx.createImageData(256, 256);
  for (let i = 0; i < pixels.data.length; i += 4) {
    const grain = random(i);
    const value = grain > 0.5 ? 255 : 0;
    pixels.data.set([value, value, value, Math.abs(grain - 0.5) * 19], i);
  }
  ctx.putImageData(pixels, 0, 0);
  return sheet;
}

export function createStage(data: YearRecap, w: number, h: number) {
  const narrow = w < h;
  const grain = texture();
  const total = data.days.length;
  const peak = data.days.findIndex((d) => d.day === data.peak.day);
  const ridge = data.days.map((d) => Math.sqrt(d.tokens / data.peak.tokens));
  const terrain = Array.from({ length: 9 }, (_, j) => {
    const depth = 13 - j * 1.12;
    const vertices = [];
    for (let i = -420; i <= 420; i++) {
      const x = i * 0.022;
      const a = 40 * j;
      const rise =
        noise(a + x * 0.56) * 1.41 +
        noise(a + x * 1.7) * 0.65 +
        noise(a + x * 4.9) * 0.25 +
        noise(a + x * 11) * 0.14 +
        noise(a + x * 25) * 0.071 +
        noise(a + x * 62) * 0.046;
      vertices.push({ x, y: rise, z: depth + 0.35 * noise(x + j * 5) + 0.21 * sin(x * 1.7 + j) });
    }
    return vertices;
  });
  return function draw(c: Brush, t: number) {
    const colors = palette(t);
    const night = nightAt(t);
    const sky = c.createLinearGradient(0, 0, 0, 363);
    sky.addColorStop(0, colors('sky'));
    sky.addColorStop(narrow ? 0.33 : 0.49, colors('sky'));
    sky.addColorStop(0.74, colors('horizon'));
    sky.addColorStop(1, colors('mist'));
    c.fillStyle = sky;
    c.fillRect(0, 0, w, h);
    const xSun = w * (narrow ? 0.33 : 0.748) + sin(t * 0.31) * 16;
    const ySun =
      (narrow ? 271 : 206) - 21 * sin(t * 0.34) - night * 20 + (narrow ? 24 * ease((t - 15) / 3) : 0);
    const size = (narrow ? 65 : 105) - night * 25 + 9 * cos(0.46 * t);
    const halo = c.createRadialGradient(xSun, ySun, 0, xSun, ySun, size * 2.4);
    halo.addColorStop(0, colors('glow', 0.85));
    halo.addColorStop(1, colors('glow', 0));
    c.fillStyle = halo;
    c.fillRect(0, 0, w, h);
    c.save();
    c.globalAlpha = night;
    for (let i = 0; i < total; i++) {
      const x = random(i + 3) * w;
      const y = random(i + 74) * (narrow ? 276 : 236);
      c.globalAlpha =
        night * (x < (narrow ? 285 : 394) && y < 201 ? 0.11 : 0.92) * (0.69 + 0.31 * sin(t * 2.4 + i));
      const radius = 0.36 + 1.08 * ridge[i];
      c.fillStyle = ink.gold;
      c.beginPath();
      c.arc(x, y, radius, 0, tau);
      c.fill();
      if (i === peak || i % 13 === 4) {
        c.fillRect(x - 0.4, y - 3.6, 0.8, 7.2);
        c.fillRect(x - 2.9, y - 0.4, 5.8, 0.8);
      }
    }
    c.restore();
    c.save();
    c.beginPath();
    c.arc(xSun, ySun, size, 0, tau);
    c.clip();
    const disk = c.createLinearGradient(0, ySun - size, 0, ySun + size);
    disk.addColorStop(0, colors('sun'));
    disk.addColorStop(1, colors('sunBase'));
    c.fillStyle = disk;
    c.fillRect(0, 0, w, h);
    c.restore();
    for (let i = 0; i < 34; i++) {
      const x = ((random(i + 23) * (w + 290) + t * (4 + (i % 3) * 1.4)) % (w + 290)) - 191;
      const y = (narrow ? 233 : 161) + random(i + 119) * 93;
      const width = random(i + 45) * 146 + 31;
      const thickness = random(i + 91) * 2.3 + 0.4;
      const glow = c.createLinearGradient(x, y, x + width, y);
      glow.addColorStop(0, colors('sky', 0));
      glow.addColorStop(0.58, colors('sky', 0.27));
      glow.addColorStop(1, colors('sky', 0));
      c.fillStyle = glow;
      c.fillRect(x, y, width, thickness);
    }
    birds(c, t, w, narrow);
    const cameraX = 1.51 * sin(t * 0.165 - 1.2);
    const cameraZ = 0.45 * sin(t * 0.32);
    const f = 640;
    const horizon = narrow ? 264 : 210;
    for (const [j, layer] of terrain.entries()) {
      const outline = new Path2D();
      let lastX = -1;
      for (const v of layer) {
        const k = f / (v.z - cameraZ);
        const x = w * 0.5 + (v.x - cameraX) * k;
        if (lastX > w) break;
        const y =
          horizon +
          (0.69 + j * 0.078 - v.y * 0.66) * k +
          j * 3 +
          (narrow ? 0 : 82 * (1 - ease((x - 305) / 259)));
        if (x < 0) outline.moveTo(x, y);
        else outline.lineTo(x, y);
        lastX = x;
      }
      outline.lineTo(w + 6, h + 8);
      outline.lineTo(-6, h + 8);
      outline.closePath();
      const blend = (kind: 'front' | 'distant') => light[kind].map((a, i) => mix(a, dark[kind][i], night));
      const mist = c.createLinearGradient(0, horizon + j * 10, 0, 420 + j * 7);
      mist.addColorStop(0, color(blend('distant'), blend('front'), j / 8));
      mist.addColorStop(1, colors('mist'));
      c.fillStyle = mist;
      c.fill(outline);
      c.lineWidth = 0.5;
      c.strokeStyle = colors('glow', 0.38);
      c.stroke(outline);
    }
    const drift = sin(t * 0.52) * 5;
    const trail = new Path2D();
    const route = data.days.map((day, i) => {
      const x = total === 1 ? w * 0.39 : (narrow ? 22 : 43) + w * (narrow ? 0.76 : 0.82) * (i / (total - 1));
      const y = (narrow ? 353 : 342) + drift - 58 * ridge[i];
      return { x, y };
    });
    const trace = ease((t - 11.7) / 1.3) * (1 - ease((t - 15.35) / 0.94));
    const count = Math.floor(total * ease((t - 11.6) / 2.18));
    if (trace > 0 && count > 0) {
      c.save();
      c.globalAlpha = trace;
      c.lineJoin = 'round';
      for (const { x, y } of route.slice(0, count)) trail.lineTo(x, y);
      c.lineWidth = 1.24;
      c.strokeStyle = ink.gold;
      c.stroke(trail);
      trail.lineTo((route[count - 1]?.x ?? 0) + 58, 399);
      trail.lineTo(-44, 415);
      const ember = c.createLinearGradient(0, 270, 0, 411);
      ember.addColorStop(0, '#fd334888');
      ember.addColorStop(1, '#f5464800');
      c.fillStyle = ember;
      c.fill(trail);
      for (let i = 0; i < count; i++) {
        const { x, y } = route[i];
        if (i !== peak) continue;
        c.fillStyle = i === peak ? ink.scarf : ink.paper;
        c.beginPath();
        c.arc(x, y, i === peak ? 4 : 1.25, 0, tau);
        c.fill();
        if (i === peak) {
          c.beginPath();
          c.arc(x, y, 7 + 2 * sin(t * 4.3), 0, tau);
          c.stroke();
        }
      }
      c.restore();
    }
    const catX = (narrow ? w * 0.733 : w * 0.79) + 6 * sin(t * 0.42);
    const catY = narrow ? 393 : 367;
    const cliff = new Path2D();
    for (let x = -2; x < w + 5; x++) {
      const dx = x - catX;
      const y =
        catY +
        2 +
        Math.max(0, -dx - 23) * 0.47 -
        Math.max(0, dx - 50) * 0.08 +
        Math.min(1, Math.abs(dx) * 0.027) *
          (noise(x * 0.024) * 18 + noise(x * 0.066) * 8 + noise(x * 0.21) * 4 + noise(x) * 2);
      cliff.lineTo(
        x,
        Math.min(y, 439 + sin(x * 0.018 + t * 0.2) * 17 + noise(x * 0.03) * 10 + noise(x * 0.19) * 4),
      );
    }
    cliff.lineTo(w, h);
    cliff.lineTo(0, h);
    cliff.closePath();
    const bank = c.createLinearGradient(0, catY, 0, h);
    bank.addColorStop(0, ink.fur);
    bank.addColorStop(0.7, ink.black);
    c.fillStyle = bank;
    c.fill(cliff);
    c.save();
    c.translate(catX, catY);
    const factor = narrow ? 0.85 : 1.3;
    c.scale(factor, factor);
    cat(c, t);
    c.restore();
    for (let i = 0; i < 22; i++) {
      const u = (i * 0.732 + t * (0.018 + 0.017 * random(i + 2))) % 1;
      const x = u * (w + 60) - 30;
      const y = 310 + random(i + 16) * 120 + sin(u * 12 + i) * 20;
      c.save();
      c.translate(x, y);
      c.rotate(t * 0.88 + i + sin(t + i));
      const s = 0.4 + random(i) * 0.69;
      c.scale(s, s);
      path(c, 'M-4 0 Q1 -3 5 1 Q0 2 -4 0', i % 3 ? ink.scarf : ink.gold);
      c.restore();
    }
    const pattern = c.createPattern(grain, 'repeat');
    if (pattern) {
      c.fillStyle = pattern;
      c.fillRect(0, 0, w, h);
    }
  };
}
