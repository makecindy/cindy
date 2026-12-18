type Brush = CanvasRenderingContext2D;
const tau = 2 * Math.PI;
const night = '#09112c';
const light = '#fff4cb';
const sun = '#ffc16a';

export const recapInk = { light: '#fffaf0', sun, frost: '#c9eafa' };

export function noise(seed: number) {
  const value = Math.sin(seed * 119.31 + 0.2) * 32918;
  return value - Math.floor(value);
}

function glow(c: Brush, x: number, y: number, radius: number, color: string) {
  const g = c.createRadialGradient(x, y, 0, x, y, radius);
  g.addColorStop(0, color);
  g.addColorStop(1, color.slice(0, 7) + '00');
  c.fillStyle = g;
  c.fillRect(x - radius, y - radius, radius * 2, radius * 2);
}

function pine(c: Brush, x: number, y: number, height: number, color: string) {
  c.fillStyle = color;
  c.fillRect(x, y - height, 1, height);
  for (let j = 1; j < height * 0.93; j++) {
    const spread = Math.floor((j + 3) * (0.07 + noise(j + x) * 0.09));
    c.fillRect(x - spread, y - height + j, spread * 2 + 1, 1);
  }
}

function ridge(c: Brush, w: number, y: number, layer: number) {
  const points = [
    [25, 34, 22, 30, 12, 21, 15, 45, 35, 64, 48, 32, 42, 53],
    [48, 38, 40, 16, 23, 8, 16, 25, 12, 8, 5, 15, 25, 36],
    [27, 13, 17, 10, 3, 0, 0, 7, 3, 0, 1, 5, 12, 9],
  ][layer];
  for (let x = 0; x < w; x++) {
    const u = x / w * (points.length - 1);
    const j = Math.floor(u);
    const slope = points[j + 1] - points[j];
    const detail = 1.9 * Math.sin(x * .35 + layer) + 1.3 * Math.sin(x * .84) + 1.4 * noise(x);
    const h = Math.max(0, Math.round(points[j] + (u - j) * slope + detail));
    c.fillStyle = ['#5363a0', '#283f77', '#142854'][layer];
    c.fillRect(x, y - h, 1, h);
    if (!layer) {
      const lit = slope > 0 ? '#a398bd' : '#6c7bb0';
      c.fillStyle = lit;
      c.fillRect(x, y - h, 1, Math.floor(h * (.21 + noise(x) * .16)));
      if (h > 29) {
        c.fillStyle = slope > 0 ? '#ffcfab' : '#dfc6ce';
        c.fillRect(x, y - h, 1, Math.floor((h - 28) * (.14 + noise(x) * .19)));
      }
    }
    if (layer === 2 && h > 3 && x % 2 === 0) pine(c, x, y - h + 1, Math.round(noise(x) * 7 + 3), '#142854');
  }
}

function sprite(c: Brush, x: number, y: number, rows: string[], colors: Record<string, string>) {
  rows.forEach((row, j) => {
    for (let i = 0; i < row.length; i++) {
      const color = colors[row[i]];
      if (color) { c.fillStyle = color; c.fillRect(x + i, y + j, 1, 1); }
    }
  });
}

function travelers(c: Brush, x: number, y: number, tick: number) {
  const colors = { k: night, r: '#ff6757', s: '#b93c4d', o: '#ffaf67', w: light, b: '#8bbad8', d: '#364576', g: '#515d87' };
  sprite(c, x, y - 28, [
    '.......ww.......',
    '......wwwb......',
    '.......bb.......',
    '.....orrrrs.....',
    '....orrrrrrs....',
    '...orrrrrrrss...',
    '...rrrrrrrsss...',
    '..ooooooooorrs..',
    '..orrrrrrrrrrs..',
    '...wkkddddddk...',
    '...wkkkdddddk...',
    '....bkkkdddk....',
    '...orrrrrrrrs...',
    '...rrrrrrrsss...',
    '..wrggggggggdk..',
    '..wrgbbbbbbgdkk.',
    '.wwrgddddddgdkk.',
    '.wbkgdoooobgdkk.',
    '.bbkgddwwddgdkk.',
    '.kkkgddddddgdkk.',
    '...kggggggggk...',
    '...dddddddddk...',
    '...kkkddddkkk...',
    '....gdk..gdk....',
    '....gdk..gdk....',
    '....ddk..ddk....',
    '...kkkk..kkkk...',
    '...kkkk..kkkk...',
  ], colors);
  for (let i = 0; i < 20; i++) {
    const k = Math.round(2 * Math.sin(i * .34 + tick * 4) * i / 20);
    c.fillStyle = i % 7 < 2 ? colors.o : colors.r;
    c.fillRect(x + 13 + i, y - 16 + k, 1, 3);
  }
  sprite(c, x - 15, y - 13, [
    '.w.....w.', '.ww...ww.', '.wwwwwww.', 'wwwwwwwwb', 'wwwwwwwbb', '.wwwwbbb.',
    '..rrrrr..', '..wwwbb..', '.wwwwbbb.', '.wwwwbbb.', 'wwwwwwbbb', 'wwwwwwbbb', '.bbbbbbb.',
  ], colors);
  c.fillStyle = colors.b;
  for (let i = 0; i < 10; i++) c.fillRect(x - 8 + i, y - 2 - Math.round(i / 5 * Math.sin(i * .56 + tick * 2)), 1, 2);
}

export function createRecapLandscape(w: number, h: number) {
  const base = document.createElement('canvas');
  base.width = w;
  base.height = h;
  const c = base.getContext('2d')!;
  const horizon = h - 77;
  const moon = Math.round(w * .74);
  const sky = c.createLinearGradient(0, 0, 0, horizon);
  for (const [offset, color] of [
    [0, '#060d28'], [.35, '#172953'], [.62, '#35588a'], [.81, '#967caf'], [.93, '#ffac91'], [1, '#ffde91'],
  ] as const) sky.addColorStop(offset, color);
  c.fillStyle = sky;
  c.fillRect(0, 0, w, h);
  glow(c, moon, horizon - 52, 127, '#ff9a8180');
  for (let x = 0; x < w; x++) {
    const y = horizon - 68 - 12 * Math.sin(x / 51) - 19 * Math.sin(x / 88 + 2);
    const beam = c.createLinearGradient(0, y - 120, 0, y);
    beam.addColorStop(0, '#50ffc900');
    beam.addColorStop(.88, '#5cf3e383');
    beam.addColorStop(1, '#aafee900');
    c.fillStyle = beam;
    c.globalAlpha = (.45 + .35 * Math.sin(x / 22) + .2 * noise(x)) * x / w;
    c.fillRect(x, 0, 1, horizon);
  }
  c.globalAlpha = 1;
  const lunarY = horizon - 81;
  glow(c, moon, lunarY, 52, '#ffd19199');
  for (let y = -21; y <= 21; y++) {
    const dx = Math.round(Math.sqrt(441 - y * y));
    c.fillStyle = y > 12 ? '#ffd190' : light;
    c.fillRect(moon - dx, lunarY + y, dx * 2 + 1, 1);
  }
  for (let i = 0; i < 84; i++) {
    const x = Math.round(noise(i + 145) * w);
    const y = Math.round(horizon - 40 - noise(i + 758) * 39);
    if (x < w * .55 && y < 159) continue;
    c.fillStyle = i % 3 ? '#ffceb584' : '#ffad8cb0';
    c.fillRect(x, y, Math.floor(noise(i) * 45) + 2, 1);
  }
  for (let i = 0; i < 3; i++) ridge(c, w, horizon, i);
  const lake = c.createLinearGradient(0, horizon, 0, h);
  lake.addColorStop(0, '#e8a3a8');
  lake.addColorStop(.18, '#586196');
  lake.addColorStop(1, '#112854');
  c.fillStyle = lake;
  c.fillRect(0, horizon, w, h - horizon);
  for (let j = 0; j < 460; j++) {
    c.fillStyle = j % 2 ? '#ffd3a839' : '#12245652';
    c.fillRect(Math.floor(w * noise(j)), horizon + Math.floor(noise(j + 453) * 66), Math.floor(15 * noise(j + 246)), 1);
  }
  for (let j = 0; j < 44; j++) {
    const x = Math.floor(noise(j) * w);
    const y = horizon - 1 - Math.floor(noise(j + 191) * 4);
    c.fillStyle = sun;
    c.fillRect(x, y, 1, 1);
    glow(c, x, y, 4, '#ffb04791');
  }
  const shore = document.createElement('canvas');
  shore.width = w;
  shore.height = h;
  const f = shore.getContext('2d')!;
  const camp = Math.round(w * .58);
  for (let x = 0; x < w; x++) {
    const u = x / w;
    const y = Math.round(h - 21 - 54 * Math.pow(Math.abs(u - .55) * 1.7, 3) - 12 * Math.exp(-Math.pow((x - camp) / 46, 2)) + noise(x) * 2);
    f.fillStyle = night;
    f.fillRect(x, y, 1, h - y);
    if (Math.abs(x - camp) < 23) continue;
    f.fillStyle = '#213059';
    f.fillRect(x, y, 1, Math.ceil(noise(x + 4) * 2));
    if (x % 4 === 0 && (u < .33 || u > .83)) pine(f, x, y + 5, Math.ceil(noise(x + 14) * 43 * Math.abs(u - .56) + 9), night);
    if (noise(x + 1) > .73) {
      f.fillStyle = '#ffd794';
      f.fillRect(x, y - Math.ceil(noise(x) * 5), 1, 1);
    }
  }
  for (const [x, size] of [[10, 46], [27, 58], [46, 31], [w - 10, 71], [w - 32, 43], [w - 48, 32]]) pine(f, x, h - 28, size, night);
  const shade = c.createRadialGradient(0, h * .28, 0, 0, h * .28, w * .8);
  shade.addColorStop(0, '#04102bd9');
  shade.addColorStop(1, '#04102b00');
  c.fillStyle = shade;
  c.fillRect(0, 0, w, h);
  return (ctx: Brush, t: number) => {
    ctx.drawImage(base, 0, 0);
    ctx.fillStyle = '#ffe2a9';
    for (let j = 0; j < 65; j++) {
      const depth = noise(j + 138);
      const x = moon + Math.round((noise(j + 61) - .5) * (depth * 98 + 20) + 4 * Math.sin(t * 2 + j));
      ctx.globalAlpha = .34 + .31 * Math.sin(j + t * 3);
      ctx.fillRect(x, horizon + Math.floor(depth * 54), 2 + Math.floor(noise(j) * 9), 1);
    }
    ctx.globalAlpha = 1;
    ctx.drawImage(shore, 0, 0);
    ctx.save();
    ctx.translate(camp, h - 31);
    ctx.scale(1.36, 1.36);
    travelers(ctx, 0, 0, t);
    ctx.restore();
    for (let i = 0; i < 24; i++) {
      const x = Math.floor(noise(i + 3) * w + 4 * Math.sin(i + t * .5));
      const y = h - Math.floor(48 * noise(i + 10) + 6 * Math.cos(t + i));
      ctx.fillStyle = light;
      ctx.fillRect(x, y, 1, 1);
      glow(ctx, x, y, 5, '#ffd47760');
    }
  };
}
