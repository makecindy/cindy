import { useEffect, useRef } from 'react';
import { loadSnowAtlas, makeSnowPainter, SNOW_TOTAL_SECONDS } from './winterSnowcapEngine';
import { makeSnowTapPainter, pressSnow, sameScoop, SNOW_TAP_MS, type SnowTap } from './winterSnowTap';
import { snowPuff } from './winterSnowPuff';
import { winterReducedMotion } from './winterReducedMotion';
import { watchWinterWindowShown } from './winterWindowShown';
import type { WinterTyping } from './winterTyping';
import { WINTER_CAT_IMPACT, type WinterCatImpact } from './winterCatCarry';

const ACCUMULATE_MS = 250;
const DUSTING_SECONDS = 30;
let accumulated = 0;

export function WinterSnowcapArt({ typing }: { typing: WinterTyping | null }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const puffRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const base = document.createElement('canvas');
    const baseCtx = base.getContext('2d');
    if (!ctx || !baseCtx) return;
    const drawSnowTap = makeSnowTapPainter();
    const motion = winterReducedMotion(window);
    const view = watchWinterWindowShown(() => { if (view.shown()) start(); else pause(); });
    const scope = canvas.closest('.winter-panel') ?? canvas.parentElement?.parentElement?.parentElement;
    let disposed = false, elapsed = motion.matches ? SNOW_TOTAL_SECONDS : accumulated;
    let since: number | null = null;
    const taps: SnowTap[] = [];
    let raf = 0, timer = 0, previous = -Infinity, w = 0, h = 0;
    let lastPuff = -Infinity, inputFrame = 0;
    let cornerRadius = 0;
    let painter: ReturnType<typeof makeSnowPainter> | undefined;
    const nowAt = (now: number) => Math.min(SNOW_TOTAL_SECONDS, elapsed + (since === null ? 0 : (now - since) / 1000));
    const render = (now: number, force = false) => {
      if (!painter || !w || !h) return;
      const seconds = nowAt(now), settled = seconds === SNOW_TOTAL_SECONDS;
      const baseChanged = force || (!settled && now - previous >= ACCUMULATE_MS) || (settled && since !== null);
      if (baseChanged) {
        painter(baseCtx, w, h, DUSTING_SECONDS + seconds * (1 - DUSTING_SECONDS / SNOW_TOTAL_SECONDS), cornerRadius);
        previous = now;
      }
      if (settled) { elapsed = SNOW_TOTAL_SECONDS; since = null; }
      const wasTapping = taps.length > 0;
      for (let i = taps.length - 1; i >= 0; i--) if (now - taps[i].at >= SNOW_TAP_MS) taps.splice(i, 1);
      if (baseChanged || wasTapping) drawSnowTap(ctx, baseCtx, w, taps, now, baseChanged);
    };
    const schedule = () => {
      if (raf) return;
      if (taps.length) {
        window.clearTimeout(timer); timer = 0;
        raf = requestAnimationFrame(tick);
      } else if (since !== null && !timer) {
        timer = window.setTimeout(() => { timer = 0; if (!raf) raf = requestAnimationFrame(tick); }, ACCUMULATE_MS);
      }
    };
    const tick = (now: number) => {
      raf = 0;
      if (disposed || !view.shown() || motion.matches) return;
      render(now);
      schedule();
    };
    const start = () => {
      if (!painter || disposed || !w || !h || !view.shown() || motion.matches) return;
      if (elapsed < SNOW_TOTAL_SECONDS && since === null) since = performance.now();
      schedule();
    };
    const halt = () => {
      elapsed = nowAt(performance.now()); since = null;
      accumulated = Math.max(accumulated, elapsed);
      cancelAnimationFrame(inputFrame); inputFrame = 0;
      cancelAnimationFrame(raf); raf = 0;
      window.clearTimeout(timer); timer = 0;
    };
    const pause = () => {
      halt();
      taps.length = 0; puffRef.current?.replaceChildren();
      render(performance.now(), true);
    };
    const size = (force = false) => {
      const r = canvas.getBoundingClientRect();
      const width = r.width;
      const height = r.height;
      if (!width || !height) {
        w = width;
        h = height;
        pause();
        return;
      }
      const changed = force || width !== w || height !== h;
      w = width;
      h = height;
      if (!changed) {
        start();
        return;
      }
      cornerRadius = parseFloat(getComputedStyle(canvas.parentElement!).borderTopLeftRadius) || 0;
      const ratio = Math.min(2, window.devicePixelRatio || 1);
      base.width = canvas.width = Math.round(w * ratio); base.height = canvas.height = Math.round(h * ratio);
      baseCtx.setTransform(base.width / w, 0, 0, base.height / h, 0, 0);
      baseCtx.imageSmoothingQuality = 'high';
      render(performance.now(), true);
      start();
    };
    const onTap = (event: Event) => {
      const e = event as PointerEvent;
      if (e.button !== 0 || (!e.isPrimary && e.pointerType !== 'touch') || !painter || motion.matches || !view.shown()) return;
      if ((e.target as Element | null)?.closest?.('button,a,input,textarea,select,[contenteditable="true"],[role="button"],.winter-mascot')) return;
      const r = canvas.getBoundingClientRect();
      if (!r.width || !r.height || e.clientX < r.left || e.clientX >= r.right || e.clientY < r.top || e.clientY >= r.bottom) return;
      const u = (e.clientX-r.left)/r.width, v = (e.clientY-r.top)/r.height;
      const x = Math.floor(u * canvas.width), y = Math.floor(v * canvas.height), now = performance.now();
      const column = ctx.getImageData(x, 0, 1, canvas.height).data;
      const pad = Math.ceil(2 * canvas.height / r.height);
      const hitsSnow = (pixels: Uint8ClampedArray) => {
        for (let row = Math.max(0, y - pad); row <= Math.min(canvas.height - 1, y + pad); row++) {
          if (pixels[row * 4 + 3] >= 48) return true;
        }
        return false;
      };
      if (!hitsSnow(column)) {
        if (!taps.some(t => now - t.at < SNOW_TAP_MS && sameScoop(t, u, r.width)) ||
            !hitsSnow(baseCtx.getImageData(x, 0, 1, canvas.height).data) ||
            !column.some((alpha, i) => i % 4 === 3 && alpha > 8)) return;
      }
      const bite = pressSnow(taps, u, now, r.width);
      let surface = 0;
      while (surface < canvas.height && column[surface * 4 + 3] < 9) surface++;
      if (puffRef.current && surface < canvas.height) snowPuff(puffRef.current, u, surface * r.height / canvas.height, bite);
      start();
    };
    const onCat = (event: Event) => {
      const { kind, clientX, strength } = (event as CustomEvent<WinterCatImpact>).detail;
      if (!painter || motion.matches || !view.shown() || !puffRef.current) return;
      const r = canvas.getBoundingClientRect();
      if (!r.width || !r.height || clientX < r.left || clientX >= r.right) return;
      const u = (clientX - r.left) / r.width;
      const column = ctx.getImageData(Math.floor(u * canvas.width), 0, 1, canvas.height).data;
      let surface = 0;
      while (surface < canvas.height && column[surface * 4 + 3] < 9) surface++;
      if (surface >= canvas.height) return;
      if (kind === 'land') {
        const now = performance.now(), paw = 9 / r.width;
        for (const at of [u - paw, u + paw]) if (at > 0 && at < 1) pressSnow(taps, at, now, r.width);
        start();
      }
      snowPuff(puffRef.current, u, surface * r.height / canvas.height, strength, kind);
    };
    const shed = () => {
      if (!painter || !w || !h || !view.shown() || motion.matches) return;
      const caret = typing?.caretLeft();
      if (caret == null) return;
      const now = performance.now();
      const rim = canvas.getBoundingClientRect();
      const center = Math.max(0, Math.min(w - 1, caret - rim.left));
      const dpr = canvas.width / w, mid = Math.floor(center * dpr);
      const reach = Math.ceil(8 * dpr), left = Math.max(0, mid - reach);
      const width = Math.min(canvas.width, mid + reach + 1) - left;
      const patch = ctx.getImageData(left, 0, width, canvas.height).data;
      for (let delta = 0; delta <= reach; delta += Math.max(1, Math.round(dpr))) {
        for (const x of delta ? [mid - delta, mid + delta] : [mid]) {
          if (x < left || x >= left + width) continue;
          for (let y = 0; y < canvas.height; y++) {
            if (patch[(y * width + x - left) * 4 + 3] < 36) continue;
            const u = x / canvas.width;
            taps.push({ u, at: now, initial: 0, target: 1 });
            start();
            if (puffRef.current && now - lastPuff >= 220) {
              snowPuff(puffRef.current, u, y * h / canvas.height, 1, 'typing');
              lastPuff = now;
            }
            return;
          }
        }
      }
    };
    const queueShed = () => {
      if (!inputFrame && !motion.matches && view.shown()) inputFrame = requestAnimationFrame(() => { inputFrame = 0; shed(); });
    };
    const reduced = () => { if (motion.matches) { pause(); elapsed = SNOW_TOTAL_SECONDS; render(performance.now(), true); } else start(); };
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => size());
    resize?.observe(canvas);
    const unlisten = typing?.listen(queueShed);
    scope?.addEventListener('pointerdown', onTap, { passive:true, capture:true });
    const perch = canvas.parentElement?.parentElement;
    perch?.addEventListener(WINTER_CAT_IMPACT, onCat);
    motion.addEventListener('change', reduced);
    loadSnowAtlas().then(atlas => { if (!disposed) { painter = makeSnowPainter(atlas); size(true); } }).catch(e => { if (!disposed) console.warn('Unable to load snow rim', e); });
    return () => {
      disposed = true; halt(); resize?.disconnect();
      unlisten?.();
      scope?.removeEventListener('pointerdown', onTap, true);
      perch?.removeEventListener(WINTER_CAT_IMPACT, onCat);
      view.dispose(); motion.removeEventListener('change', reduced);
    };
  }, [typing]);
  return <span className="winter-cap" aria-hidden="true"><canvas className="winter-cap-canvas" ref={ref} aria-hidden="true" />
    <span ref={puffRef} className="winter-powder-air" aria-hidden="true" /></span>;
}
