/**
 * Zero-dependency, zero-allocation-per-frame confetti physics and batched 2D
 * renderer shared by the OffscreenCanvas worker and the main-thread fallback.
 *
 * Uses closed-form time integration (`k = 1 + elapsedMs * 0.06`) matching the
 * Star and Quota presets at any display refresh rate (60Hz / 120Hz / 144Hz)
 * without canvas-confetti's 15ms frame-skipping throttle.
 */
import { CONFETTI_COLORS } from '@cindy/maker-shared/confetti-palette';

export type ConfettiPreset = 'star' | 'quota';

export interface ConfettiPresetConfig {
  readonly particleCount: number;
  readonly angle: number;
  readonly spread: number;
  readonly startVelocity: number;
  readonly decay: number;
  readonly gravity: number;
  readonly ticks: number;
  readonly scalar: number;
}

export const CONFETTI_PRESETS: Record<ConfettiPreset, ConfettiPresetConfig> = {
  star: {
    particleCount: 160,
    angle: 90,
    spread: 360,
    startVelocity: 30,
    decay: 0.9,
    gravity: 1.6,
    ticks: 140,
    scalar: 1,
  },
  quota: {
    particleCount: 18,
    angle: 90,
    spread: 80,
    startVelocity: 5.5,
    decay: 0.92,
    gravity: 0.35,
    ticks: 105,
    scalar: 0.45,
  },
};

export interface ConfettiCanvasBounds {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly originX: number;
  readonly originY: number;
}

const PRESET_MARGINS: Record<
  ConfettiPreset,
  { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number }
> = {
  // Max travel at v=45, decay=0.9: horizontal 450px, upward peak ~300px, downward ~1137px.
  star: { left: 500, right: 500, top: 340, bottom: 1200 },
  // Max travel at v=8.25, decay=0.92, gravity=0.35: horizontal ~76px, up ~64px, down ~84px.
  quota: { left: 120, right: 120, top: 110, bottom: 130 },
};

const TWO_PI = Math.PI * 2;
const DEG_TO_RAD = Math.PI / 180;
const TICKS_PER_MS = 60 / 1000;
const OVAL_SCALAR = 0.6;
const DIRTY_PAD = 4;
const EARLY_EXIT_MIN_TICKS = 15;

/**
 * Clamp the burst canvas to the reachable flight region inside the viewport so
 * small bursts (especially quota) and ultrawide monitors avoid full-viewport
 * GPU backing stores and compositor invalidation.
 */
export function computeConfettiCanvasBounds(
  origin: { readonly x: number; readonly y: number },
  viewport: { readonly width: number; readonly height: number },
  preset: ConfettiPreset,
): ConfettiCanvasBounds {
  const vw = Math.max(1, Math.round(viewport.width));
  const vh = Math.max(1, Math.round(viewport.height));
  const clampedX = Math.max(0, Math.min(vw, origin.x));
  const clampedY = Math.max(0, Math.min(vh, origin.y));
  const margin = PRESET_MARGINS[preset];

  const left = Math.max(0, Math.floor(clampedX - margin.left));
  const top = Math.max(0, Math.floor(clampedY - margin.top));
  const right = Math.min(vw, Math.ceil(clampedX + margin.right));
  const bottom = Math.min(vh, Math.ceil(clampedY + margin.bottom));

  const width = Math.max(1, right - left);
  const height = Math.max(1, bottom - top);

  return {
    left,
    top,
    width,
    height,
    originX: Math.max(0, Math.min(width, clampedX - left)),
    originY: Math.max(0, Math.min(height, clampedY - top)),
  };
}

export interface ConfettiRunConfig {
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly originX: number;
  readonly originY: number;
  readonly preset: ConfettiPreset;
  readonly colors?: readonly string[];
}

export interface ConfettiAnimationHandle {
  stop(): void;
}

type Canvas2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

function scheduleFrame(cb: (now: number) => void): number {
  if (typeof requestAnimationFrame === 'function') {
    return requestAnimationFrame(cb);
  }
  return setTimeout(() => cb(performance.now()), 16) as unknown as number;
}

function cancelFrame(id: number): void {
  if (typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(id);
  } else {
    clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  }
}

export function runConfettiAnimation(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  config: ConfettiRunConfig,
  onDone: () => void,
  random: () => number = Math.random,
): ConfettiAnimationHandle {
  const preset = CONFETTI_PRESETS[config.preset];
  const palette = config.colors && config.colors.length > 0 ? config.colors : CONFETTI_COLORS;
  const colorCount = palette.length;
  const count = preset.particleCount;
  const width = Math.max(1, config.width);
  const height = Math.max(1, config.height);
  const dpr = Math.max(1, Math.min(2, config.dpr || 1));

  canvas.width = Math.max(1, Math.round(width * dpr));
  canvas.height = Math.max(1, Math.round(height * dpr));

  const ctx = canvas.getContext('2d', { alpha: true }) as Canvas2D | null;
  if (!ctx) {
    onDone();
    return { stop() {} };
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  // Structure-of-Arrays grouped by color bucket so rendering needs only
  // `colorCount` fill() calls per frame instead of `particleCount`.
  const vx = new Float32Array(count);
  const vy = new Float32Array(count);
  const wobble0 = new Float32Array(count);
  const wobbleSpeed = new Float32Array(count);
  const tilt0 = new Float32Array(count);
  const thickness = new Float32Array(count);
  const shape = new Uint8Array(count); // 0 = square quad, 1 = oval
  const bucketOffsets = new Int32Array(colorCount + 1);

  const basePerBucket = Math.floor(count / colorCount);
  const remainder = count % colorCount;
  let cursor = 0;
  for (let c = 0; c < colorCount; c += 1) {
    bucketOffsets[c] = cursor;
    cursor += basePerBucket + (c < remainder ? 1 : 0);
  }
  bucketOffsets[colorCount] = count;

  const radAngle = preset.angle * DEG_TO_RAD;
  const radSpread = preset.spread * DEG_TO_RAD;
  for (let i = 0; i < count; i += 1) {
    const angle2D = -radAngle + (0.5 * radSpread - random() * radSpread);
    const velocity = preset.startVelocity * 0.5 + random() * preset.startVelocity;
    vx[i] = Math.cos(angle2D) * velocity;
    vy[i] = Math.sin(angle2D) * velocity;
    wobble0[i] = random() * 10;
    wobbleSpeed[i] = Math.min(0.11, random() * 0.1 + 0.05);
    tilt0[i] = (random() * 0.5 + 0.25) * Math.PI;
    thickness[i] = random() + 2;
    shape[i] = random() < 0.5 ? 0 : 1;
  }

  const totalTicks = preset.ticks;
  const decay = preset.decay;
  const invOneMinusDecay = 1 / (1 - decay);
  const gravityPx = preset.gravity * 3;
  const tenScalar = 10 * preset.scalar;
  const cullMargin = tenScalar + 8;
  const originX = config.originX;
  const originY = config.originY;

  let rafId = 0;
  let stopped = false;
  let startTime = -1;
  let hasDirty = false;
  let dirtyMinX = 0;
  let dirtyMinY = 0;
  let dirtyMaxX = 0;
  let dirtyMaxY = 0;

  const clearDirty = () => {
    if (!hasDirty) return;
    ctx.clearRect(
      dirtyMinX,
      dirtyMinY,
      Math.max(0, dirtyMaxX - dirtyMinX),
      Math.max(0, dirtyMaxY - dirtyMinY),
    );
    hasDirty = false;
  };

  const finish = () => {
    if (stopped) return;
    stopped = true;
    rafId = 0;
    clearDirty();
    ctx.globalAlpha = 1;
    onDone();
  };

  const frame = (now: number) => {
    if (stopped) return;
    if (startTime < 0) startTime = now;

    // Start at tick 1 on the first frame so particles launch immediately.
    const k = 1 + Math.max(0, now - startTime) * TICKS_PER_MS;
    if (k >= totalTicks) {
      finish();
      return;
    }

    clearDirty();

    const decayFactor = (1 - Math.pow(decay, k)) * invOneMinusDecay;
    const gravityOffset = gravityPx * k;
    const alpha = Math.max(0, 1 - k / totalTicks);

    let nextMinX = width;
    let nextMinY = height;
    let nextMaxX = 0;
    let nextMaxY = 0;
    let anyStillInPlay = false;

    ctx.globalAlpha = alpha;

    for (let c = 0; c < colorCount; c += 1) {
      const start = bucketOffsets[c]!;
      const end = bucketOffsets[c + 1]!;
      if (start >= end) continue;

      ctx.fillStyle = palette[c]!;
      ctx.beginPath();
      let drewAny = false;

      for (let i = start; i < end; i += 1) {
        const x = originX + vx[i]! * decayFactor;
        const y = originY + vy[i]! * decayFactor + gravityOffset;
        if (y <= height + cullMargin && x >= -cullMargin && x <= width + cullMargin) {
          // Keep particles arcing above the top edge in play since gravity pulls them back down.
          anyStillInPlay = true;
        }
        if (x < -cullMargin || x > width + cullMargin || y < -cullMargin || y > height + cullMargin) {
          continue;
        }

        const wobble = wobble0[i]! + wobbleSpeed[i]! * k;
        const wobbleX = x + tenScalar * Math.cos(wobble);
        const wobbleY = y + tenScalar * Math.sin(wobble);

        const tilt = tilt0[i]! + 0.1 * k;
        const thick = thickness[i]!;
        const tiltX = thick * Math.cos(tilt);
        const tiltY = thick * Math.sin(tilt);

        const x1 = x + tiltX;
        const y1 = y + tiltY;
        const x2 = wobbleX + tiltX;
        const y2 = wobbleY + tiltY;

        if (shape[i] === 1) {
          const rx = Math.abs(x2 - x1) * OVAL_SCALAR;
          const ry = Math.abs(y2 - y1) * OVAL_SCALAR;
          if (rx > 0.15 && ry > 0.15) {
            const rot = (Math.PI / 10) * wobble;
            ctx.moveTo(x + rx * Math.cos(rot), y + rx * Math.sin(rot));
            ctx.ellipse(x, y, rx, ry, rot, 0, TWO_PI);
            const rMax = rx > ry ? rx : ry;
            if (x - rMax < nextMinX) nextMinX = x - rMax;
            if (y - rMax < nextMinY) nextMinY = y - rMax;
            if (x + rMax > nextMaxX) nextMaxX = x + rMax;
            if (y + rMax > nextMaxY) nextMaxY = y + rMax;
            drewAny = true;
          }
        } else {
          ctx.moveTo(x, y);
          ctx.lineTo(wobbleX, y1);
          ctx.lineTo(x2, y2);
          ctx.lineTo(x1, wobbleY);
          ctx.closePath();

          const pMinX = Math.min(x, wobbleX, x1, x2);
          const pMaxX = Math.max(x, wobbleX, x1, x2);
          const pMinY = Math.min(y, wobbleY, y1, y2);
          const pMaxY = Math.max(y, wobbleY, y1, y2);
          if (pMinX < nextMinX) nextMinX = pMinX;
          if (pMinY < nextMinY) nextMinY = pMinY;
          if (pMaxX > nextMaxX) nextMaxX = pMaxX;
          if (pMaxY > nextMaxY) nextMaxY = pMaxY;
          drewAny = true;
        }
      }

      if (drewAny) {
        ctx.fill();
      }
    }

    if (nextMaxX > nextMinX && nextMaxY > nextMinY) {
      dirtyMinX = Math.max(0, Math.floor(nextMinX - DIRTY_PAD));
      dirtyMinY = Math.max(0, Math.floor(nextMinY - DIRTY_PAD));
      dirtyMaxX = Math.min(width, Math.ceil(nextMaxX + DIRTY_PAD));
      dirtyMaxY = Math.min(height, Math.ceil(nextMaxY + DIRTY_PAD));
      hasDirty = dirtyMaxX > dirtyMinX && dirtyMaxY > dirtyMinY;
    } else if (!anyStillInPlay && k >= EARLY_EXIT_MIN_TICKS) {
      // Every particle has permanently exited past the bottom or sides; end early.
      finish();
      return;
    }

    rafId = scheduleFrame(frame);
  };

  rafId = scheduleFrame(frame);

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      if (rafId) {
        cancelFrame(rafId);
        rafId = 0;
      }
      clearDirty();
      ctx.globalAlpha = 1;
    },
  };
}
