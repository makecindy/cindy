export type WinterSnowMessage =
  | { type: 'init'; canvas: OffscreenCanvas; width: number; height: number; running: boolean }
  | { type: 'size'; width: number; height: number }
  | { type: 'running'; running: boolean }
  | { type: 'pointer'; x: number; y: number }
  | { type: 'pointer-off' };

interface Flake {
  x: number;
  y: number;
  z: number;
  size: number;
  alpha: number;
  vy: number;
  vx: number;
  wiggleAmp: number;
  wiggleFreq: number;
  wigglePhase: number;
  angle: number;
  spin: number;
  aspect: number;
  sprite: number;
  wakeX: number;
  wakeY: number;
}

const IDLE_FRAME_MS = 1000 / 30 - 1;
const POINTER_FRAME_MS = 1000 / 60 - 1;
const MAX_GAP_MS = 100;
const WAKE_RADIUS = 118;

function rand(seed: number) {
  const v = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return v - Math.floor(v);
}

function buildSnowSprites(): OffscreenCanvas[] {
  const size = 48;
  const half = size / 2;

  const make = (draw: (ctx: OffscreenCanvasRenderingContext2D) => void) => {
    const c = new OffscreenCanvas(size, size);
    const ctx = c.getContext('2d');
    if (ctx) draw(ctx);
    return c;
  };

  const softBlob = (
    ctx: OffscreenCanvasRenderingContext2D,
    cx: number,
    cy: number,
    r: number,
    coreStop: number,
    midStop: number,
    midAlpha: number,
  ) => {
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    g.addColorStop(0, 'rgba(255, 255, 255, 1)');
    g.addColorStop(coreStop, 'rgba(252, 254, 255, 0.94)');
    g.addColorStop(midStop, `rgba(236, 245, 255, ${midAlpha})`);
    g.addColorStop(1, 'rgba(220, 236, 255, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
  };

  return [
    make((ctx) => softBlob(ctx, half, half, half * 0.78, 0.38, 0.68, 0.46)),
    make((ctx) => softBlob(ctx, half, half, half * 0.86, 0.46, 0.72, 0.52)),
    make((ctx) => {
      softBlob(ctx, half - 2.0, half - 1.1, half * 0.66, 0.42, 0.7, 0.48);
      softBlob(ctx, half + 2.6, half + 1.5, half * 0.52, 0.38, 0.66, 0.42);
    }),
    make((ctx) => softBlob(ctx, half, half, half * 0.9, 0.4, 0.68, 0.54)),
    make((ctx) => softBlob(ctx, half, half, half, 0.18, 0.5, 0.44)),
    make((ctx) => {
      softBlob(ctx, half - 1.8, half + 0.8, half * 0.8, 0.18, 0.5, 0.4);
      softBlob(ctx, half + 2.4, half - 1.5, half * 0.66, 0.16, 0.48, 0.34);
    }),
  ];
}

function createFlake(index: number, width: number, height: number): Flake {
  const r0 = rand(index * 13.7 + 1.1);
  const r1 = rand(index * 19.3 + 2.7);
  const r2 = rand(index * 29.1 + 4.3);
  const r3 = rand(index * 37.9 + 6.9);
  const r4 = rand(index * 47.3 + 9.1);
  const r5 = rand(index * 59.7 + 11.4);
  const r6 = rand(index * 71.1 + 13.8);

  let z: number;
  let size: number;
  let alpha: number;
  let sprite: number;
  if (r0 < 0.45) {
    const t = r0 / 0.45;
    z = 0.08 + t * 0.24;
    size = 1.6 + t * 1.3;
    alpha = 0.26 + t * 0.26;
    sprite = 0;
  } else if (r0 < 0.75) {
    const t = (r0 - 0.45) / 0.3;
    z = 0.32 + t * 0.28;
    size = 2.9 + t * 1.9;
    alpha = 0.5 + t * 0.28;
    sprite = r5 < 0.55 ? 1 : 2;
  } else if (r0 < 0.94) {
    const t = (r0 - 0.75) / 0.19;
    z = 0.6 + t * 0.24;
    size = 4.9 + t * 2.4;
    alpha = 0.68 + t * 0.24;
    sprite = r5 < 0.45 ? 3 : 2;
  } else {
    const t = (r0 - 0.94) / 0.06;
    z = 0.84 + t * 0.16;
    size = 7.6 + t * 4.0;
    alpha = 0.5 + (1 - t) * 0.24;
    sprite = r5 < 0.6 ? 4 : 5;
  }

  const speedVar = 0.84 + r2 * 0.32;

  return {
    x: r1 * width,
    y: r4 * height,
    z,
    size,
    alpha,
    vy: (24 + z * 138) * speedVar,
    vx: (7 + z * 22) * (0.7 + r3 * 0.6),
    wiggleAmp: (8 + (1 - z * 0.45) * 18) * (0.65 + r5 * 0.7),
    wiggleFreq: 0.75 + r6 * 1.35,
    wigglePhase: r2 * Math.PI * 2,
    angle: r3 * Math.PI * 2,
    spin: (r6 - 0.5) * 1.4,
    aspect: 0.8 + r5 * 0.28,
    sprite,
    wakeX: 0,
    wakeY: 0,
  };
}

const sprites = buildSnowSprites();
let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;
let width = 0;
let height = 0;
const flakes: Flake[] = [];
let seedCursor = 1;
let raf = 0;
let lastTime = 0;
let elapsed = 0;
const pointer = { active: false, moved: false, nextX: 0, nextY: 0, x: 0, y: 0, vx: 0, vy: 0 };
const CPU_RASTERIZER = /swiftshader|llvmpipe|basic render/i;
let cpuRasterized = false;

function detectCpuRasterizer(): boolean {
  try {
    const gl = new OffscreenCanvas(1, 1).getContext('webgl', { antialias: false, depth: false, powerPreference: 'low-power' });
    if (!gl) return false;
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer: unknown = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : '';
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return typeof renderer === 'string' && CPU_RASTERIZER.test(renderer);
  } catch {
    return false;
  }
}

function resize(nextW: number, nextH: number) {
  nextW = Math.max(1, Math.round(nextW));
  nextH = Math.max(1, Math.round(nextH));
  if (!canvas || (nextW === width && nextH === height)) return;
  const sx = width ? nextW / width : 1;
  const sy = height ? nextH / height : 1;
  width = canvas.width = nextW;
  height = canvas.height = nextH;
  for (const f of flakes) {
    f.x *= sx;
    f.y *= sy;
  }
  const targetCount = Math.max(55, Math.min(125, Math.round((width * height) / 6800)));
  while (flakes.length < targetCount) flakes.push(createFlake(seedCursor++, width, height));
  flakes.length = targetCount;
  flakes.sort((a, b) => a.z - b.z);
  draw();
}

function draw() {
  if (!ctx) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, width, height);
  for (const f of flakes) {
    const half = f.size * (f.sprite >= 4 ? 1.1 : 0.89);
    const cos = Math.cos(f.angle);
    const sin = Math.sin(f.angle);
    ctx.globalAlpha = f.alpha;
    ctx.setTransform(cos * f.aspect, sin * f.aspect, -sin, cos, f.x, f.y);
    ctx.drawImage(sprites[f.sprite], -half, -half, half * 2, half * 2);
  }
  ctx.globalAlpha = 1;
}

function trackPointer(dt: number) {
  if (!pointer.moved) return;
  pointer.moved = false;
  if (pointer.active) {
    pointer.vx = Math.max(-650, Math.min(650, (pointer.nextX - pointer.x) / Math.max(0.008, dt)));
    pointer.vy = Math.max(-650, Math.min(650, (pointer.nextY - pointer.y) / Math.max(0.008, dt)));
  }
  pointer.x = pointer.nextX;
  pointer.y = pointer.nextY;
  pointer.active = true;
}

function step(now: number) {
  raf = requestAnimationFrame(step);
  const gap = now - lastTime;
  if (lastTime && gap < (pointer.moved ? POINTER_FRAME_MS : IDLE_FRAME_MS)) return;
  const dt = lastTime && gap < MAX_GAP_MS ? gap / 1000 : 1 / 60;
  lastTime = now;
  elapsed += dt;
  trackPointer(dt);

  const damp = Math.exp(-dt * 3.8);
  for (const f of flakes) {
    if (pointer.active) {
      const dx = f.x - pointer.x;
      const dy = f.y - pointer.y;
      const d2 = dx * dx + dy * dy;
      if (d2 < WAKE_RADIUS * WAKE_RADIUS && d2 > 0.01) {
        const d = Math.sqrt(d2);
        const falloff = (1 - d / WAKE_RADIUS) ** 2;
        const depthGain = 0.55 + f.z * 0.75;
        const pushX = ((dx / d) * 140 + pointer.vx * 0.22) * falloff * depthGain;
        const pushY = Math.max(0, (dy > 0 ? (dy / d) * 38 : 14) + Math.max(0, pointer.vy * 0.14)) * falloff * depthGain;
        f.wakeX += pushX * dt * 4.2;
        f.wakeY = Math.min(110, f.wakeY + pushY * dt * 3.6);
      }
    }

    f.wakeX *= damp;
    f.wakeY *= damp;

    const wiggle =
      Math.sin(elapsed * f.wiggleFreq + f.wigglePhase) * f.wiggleAmp +
      Math.sin(elapsed * f.wiggleFreq * 1.73 + f.wigglePhase * 1.9) * (f.wiggleAmp * 0.35);

    f.x += (f.vx + wiggle + f.wakeX) * dt;
    f.y += (f.vy + Math.max(0, f.wakeY)) * dt;
    f.angle += f.spin * dt;

    const pad = f.size * 2.5 + 8;
    if (f.y > height + pad) {
      f.y = -pad;
      f.x = Math.random() * width;
      f.wakeX = 0;
      f.wakeY = 0;
    }
    if (f.x > width + pad) f.x = -pad;
    else if (f.x < -pad) f.x = width + pad;
  }

  pointer.vx *= Math.exp(-dt * 10);
  pointer.vy *= Math.exp(-dt * 10);

  draw();
}

function setRunning(running: boolean) {
  if (!running || cpuRasterized) {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    pointer.active = false;
    pointer.moved = false;
    pointer.vx = 0;
    pointer.vy = 0;
    return;
  }
  if (!raf) {
    lastTime = 0;
    raf = requestAnimationFrame(step);
  }
}

self.addEventListener('message', (event: MessageEvent<WinterSnowMessage>) => {
  const message = event.data;
  if (message.type === 'init') {
    canvas = message.canvas;
    ctx = canvas.getContext('2d');
    cpuRasterized = detectCpuRasterizer();
    resize(message.width, message.height);
    setRunning(message.running);
  } else if (message.type === 'size') {
    resize(message.width, message.height);
  } else if (message.type === 'running') {
    setRunning(message.running);
  } else if (message.type === 'pointer') {
    pointer.nextX = message.x;
    pointer.nextY = message.y;
    pointer.moved = true;
  } else {
    pointer.active = false;
    pointer.moved = false;
    pointer.vx = 0;
    pointer.vy = 0;
  }
});
