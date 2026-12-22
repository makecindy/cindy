export const SNOW_TAP_MS = 8500;
const PRESS_MS = 130, HOLD_UNTIL = 2000;
const MAX_LAYERS = 13;
export type SnowTap = { u: number; at: number; initial: number; target: number };
export const sameScoop = (tap: SnowTap, u: number, width: number) => Math.abs(tap.u-u)*width <= 8;
const smooth = (p: number) => p * p * (3 - 2 * p);
export function snowIndent(ms: number, initial = 0, target = 1) {
  if (ms < 0 || ms >= SNOW_TAP_MS) return 0;
  if (ms < PRESS_MS) return initial + (target - initial) * smooth(ms / PRESS_MS);
  if (ms < HOLD_UNTIL) return target;
  return target * (1 - smooth((ms - HOLD_UNTIL) / (SNOW_TAP_MS - HOLD_UNTIL)));
}

export function pressSnow(taps: SnowTap[], u: number, now: number, cssWidth: number) {
  const match = taps.reduce<SnowTap | undefined>((near, t) => sameScoop(t,u,cssWidth) && (!near || Math.abs(t.u-u)<Math.abs(near.u-u)) ? t : near, undefined);
  if (match) {
    const age = now - match.at;
    match.initial = snowIndent(age, match.initial, match.target);
    const prior = age < PRESS_MS ? match.target : match.initial;
    match.target = Math.min(MAX_LAYERS, prior + 1.8 + Math.random() * 1.5);
    match.at = now;
    return match.target - prior;
  }
  const bite = .75 + Math.random() * .65;
  taps.push({ u, at: now, initial: 0, target: bite });
  return bite;
}

export function makeSnowTapPainter() {
  let cache: { original: ImageData; surface: Int32Array; patch: ImageData; weights: Float32Array } | null = null;
  return function drawSnowTap(ctx: CanvasRenderingContext2D, baseCtx: CanvasRenderingContext2D, cssWidth: number,
    taps: readonly SnowTap[], now: number, baseChanged: boolean) {
    const base = baseCtx.canvas, w = base.width, h = base.height;
    ctx.clearRect(0, 0, w, h); ctx.drawImage(base, 0, 0);
    if (!taps.length) { cache = null; return; }
    if (!cache || baseChanged || cache.patch.width !== w || cache.patch.height !== h) {
      const original = baseCtx.getImageData(0, 0, w, h), surface = new Int32Array(w).fill(h);
      for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) {
        if (original.data[(y * w + x) * 4 + 3] >= 48) { surface[x] = y; break; }
      }
      cache = { original, surface, patch: ctx.createImageData(w, h), weights: new Float32Array(w) };
    }
    const { original, surface, patch, weights } = cache, src = original.data, out = patch.data;
    out.set(src); weights.fill(0);
    const dpr = w / cssWidth, radius = Math.min(18, cssWidth * .1) * dpr;
    let left = w, right = 0;
    for (const tap of taps) {
      const amount = snowIndent(now - tap.at, tap.initial, tap.target);
      if (!amount) continue;
      const cx = tap.u * w, l = Math.max(0, Math.floor(cx-radius)), r = Math.min(w, Math.ceil(cx+radius));
      left = Math.min(l, left); right = Math.max(r, right);
      for (let x = l; x < r; x++) {
        const dx = (x + .5 - cx) / radius;
        weights[x] = Math.max(weights[x], amount * Math.max(0, 1 - dx * dx) ** 2);
      }
    }
    for (let x = left; x < right; x++) {
      const top = surface[x], pressure = weights[x];
      if (!pressure) continue;
      const grain = .94 + .06 * Math.cos(x / dpr * .93);
      const cut = Math.min(2.25 * dpr, (h - top) * .21) * pressure * grain;
      if (cut < .005) continue;
      const cleared = cut >= h - top + 1;
      for (let y = 0; y < Math.min(h, top + Math.ceil(cut + 4*dpr)); y++) {
        const i = (y * w + x) * 4, from = y - cut, y0 = Math.floor(from), f = from - y0;
        const alpha = (row: number) => row >= 0 ? src[(row * w + x) * 4 + 3] : 0;
        out[i + 3] = cleared ? 0 : Math.min(src[i + 3], alpha(y0) * (1 - f) + alpha(y0 + 1) * f);
        const shade = .045 * Math.min(1, pressure) * Math.max(0, 1 - Math.abs((y - top - cut) / (2.8 * dpr)));
        for (let k = 0; k < 3; k++) out[i + k] = src[i + k] * (1 - shade);
      }
    }
    if (right > left) ctx.putImageData(patch, 0, 0, left, 0, right - left, h);
  };
}
