import type { Editor } from '@tiptap/react';
import { useEffect, useRef } from 'react';
import { useActiveLimitedAppearance } from '@/hooks/useLimitedAppearancePreference';
import { WinterMascot } from './WinterMascot';
import { WinterSnowcapArt } from './WinterSnowcapArt';
import { winterReducedMotion } from './winterReducedMotion';
import { watchWinterWindowShown } from './winterWindowShown';
import './winter.css';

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

function rand(seed: number) {
  const v = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return v - Math.floor(v);
}

function buildSnowSprites(): HTMLCanvasElement[] {
  const size = 48;
  const half = size / 2;

  const make = (draw: (ctx: CanvasRenderingContext2D) => void) => {
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d');
    if (ctx) draw(ctx);
    return c;
  };

  const softBlob = (
    ctx: CanvasRenderingContext2D,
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

function createFlake(index: number, width: number, height: number, spawnAtTop: boolean): Flake {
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
  const vy = (24 + z * 138) * speedVar;
  const vx = (7 + z * 22) * (0.7 + r3 * 0.6);

  return {
    x: r1 * width,
    y: spawnAtTop ? -size - r4 * 24 : r4 * height,
    z,
    size,
    alpha,
    vy,
    vx,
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

function WinterSnowField() {
  const fieldRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const surface = fieldRef.current;
    const canvas = canvasRef.current;
    const host = surface?.parentElement;
    if (!surface || !canvas || !host) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const sprites = buildSnowSprites();
    const reducedQuery = winterReducedMotion(window);
    const view = watchWinterWindowShown(() => onVisibility());
    const hoverQuery = window.matchMedia?.('(any-hover: hover)');

    let width = 0;
    let height = 0;
    let dpr = 1;
    let flakes: Flake[] = [];
    let seedCursor = 1;
    let raf = 0;
    let lastTime = 0;
    let elapsed = 0;

    const pointer = { active: false, x: 0, y: 0, vx: 0, vy: 0, lastX: 0, lastY: 0, lastAt: 0 };

    function syncSize() {
      if (!surface || !canvas || !ctx) return;
      const rect = surface.getBoundingClientRect();
      const nextW = Math.max(1, Math.round(rect.width));
      const nextH = Math.max(1, Math.round(rect.height));
      const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
      if (nextW === width && nextH === height && nextDpr === dpr && flakes.length) return;

      const prevW = width || nextW;
      const prevH = height || nextH;
      width = nextW;
      height = nextH;
      dpr = nextDpr;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const targetCount = Math.max(55, Math.min(125, Math.round((width * height) / 6800)));
      if (!flakes.length) {
        flakes = Array.from({ length: targetCount }, (_, i) => createFlake(i + 1, width, height, false));
        seedCursor = targetCount + 1;
      } else {
        const sx = width / prevW;
        const sy = height / prevH;
        for (const f of flakes) {
          f.x *= sx;
          f.y *= sy;
        }
        while (flakes.length < targetCount) {
          flakes.push(createFlake(seedCursor++, width, height, false));
        }
        if (flakes.length > targetCount) flakes.length = targetCount;
      }
      flakes.sort((a, b) => a.z - b.z);
      drawFrame();
    }

    function drawFrame() {
      if (!ctx || !width || !height) return;
      ctx.clearRect(0, 0, width, height);
      for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i];
        const drawSize = f.size * (f.sprite >= 4 ? 2.2 : 1.78);
        const half = drawSize * 0.5;
        ctx.globalAlpha = f.alpha;
        if (f.sprite === 0) {
          ctx.drawImage(sprites[0], f.x - half, f.y - half, drawSize, drawSize);
        } else {
          ctx.save();
          ctx.translate(f.x, f.y);
          ctx.rotate(f.angle);
          ctx.scale(f.aspect, 1);
          ctx.drawImage(sprites[f.sprite], -half, -half, drawSize, drawSize);
          ctx.restore();
        }
      }
      ctx.globalAlpha = 1;
    }

    function step(now: number) {
      raf = 0;
      if (!view.shown() || reducedQuery.matches) return;
      const dt = lastTime ? Math.min(0.05, (now - lastTime) / 1000) : 0.016;
      lastTime = now;
      elapsed += dt;

      const damp = Math.exp(-dt * 3.8);
      const wakeRadius = 118;
      const wakeRadiusSq = wakeRadius * wakeRadius;

      for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i];
        if (pointer.active) {
          const dx = f.x - pointer.x;
          const dy = f.y - pointer.y;
          const d2 = dx * dx + dy * dy;
          if (d2 < wakeRadiusSq && d2 > 0.01) {
            const d = Math.sqrt(d2);
            const falloff = (1 - d / wakeRadius) ** 2;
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

      drawFrame();
      raf = requestAnimationFrame(step);
    }

    function start() {
      if (raf || !view.shown() || reducedQuery.matches) return;
      lastTime = 0;
      raf = requestAnimationFrame(step);
    }

    function stop() {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      lastTime = 0;
    }

    function onPointerMove(event: PointerEvent) {
      if (reducedQuery.matches || !hoverQuery?.matches || event.pointerType === 'touch') return;
      const rect = surface!.getBoundingClientRect();
      const nx = event.clientX - rect.left;
      const ny = event.clientY - rect.top;
      const now = performance.now();
      if (pointer.active && pointer.lastAt) {
        const dt = Math.max(0.008, (now - pointer.lastAt) / 1000);
        pointer.vx = Math.max(-650, Math.min(650, (nx - pointer.lastX) / dt));
        pointer.vy = Math.max(-650, Math.min(650, (ny - pointer.lastY) / dt));
      }
      pointer.x = nx;
      pointer.y = ny;
      pointer.lastX = nx;
      pointer.lastY = ny;
      pointer.lastAt = now;
      pointer.active = true;
    }

    function onPointerReset() {
      pointer.active = false;
      pointer.vx = 0;
      pointer.vy = 0;
    }

    function onVisibility() {
      if (!view.shown()) stop();
      else start();
    }

    function onReducedChange() {
      if (reducedQuery.matches) {
        stop();
        drawFrame();
      } else {
        start();
      }
    }

    const resize = new ResizeObserver(syncSize);
    resize.observe(surface);
    syncSize();
    start();

    host.addEventListener('pointermove', onPointerMove, { passive: true });
    host.addEventListener('pointerleave', onPointerReset);
    window.addEventListener('blur', onPointerReset);
    reducedQuery.addEventListener('change', onReducedChange);

    return () => {
      stop();
      resize.disconnect();
      host.removeEventListener('pointermove', onPointerMove);
      host.removeEventListener('pointerleave', onPointerReset);
      window.removeEventListener('blur', onPointerReset);
      view.dispose();
      reducedQuery.removeEventListener('change', onReducedChange);
    };
  }, []);

  return (
    <div aria-hidden="true" className="winter-field" ref={fieldRef}>
      <canvas className="winter-snow-canvas" ref={canvasRef} />
    </div>
  );
}

export function WinterSnow() {
  const active = useActiveLimitedAppearance() === 'christmas';
  if (!active) return null;
  return <WinterSnowField />;
}

export function WinterCap({ editor, mascot, busy = false }: { editor: Editor | null; mascot: boolean; busy?: boolean }) {
  const active = useActiveLimitedAppearance() === 'christmas';
  if (!active) return null;
  return <><WinterSnowcapArt editor={editor} />
    {mascot && <WinterMascot busy={busy} />}</>;
}
