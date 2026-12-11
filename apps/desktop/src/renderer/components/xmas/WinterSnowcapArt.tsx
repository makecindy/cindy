import type { Editor } from '@tiptap/react';
import { useEffect, useRef } from 'react';
import { loadSnowAtlas, makeSnowPainter, SNOW_TOTAL_SECONDS } from './winterSnowcapEngine';
import { makeSnowTapPainter, pressSnow, sameScoop, SNOW_TAP_MS, type SnowTap } from './winterSnowTap';

import { snowPuff } from './winterSnowPuff';
import { winterReducedMotion } from './winterReducedMotion';
import { watchWinterWindowShown } from './winterWindowShown';

export function WinterSnowcapArt({ editor }: { editor: Editor | null }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const trailRef = useRef<HTMLSpanElement>(null);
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
    const view = watchWinterWindowShown(() => visibility());
    const scope = canvas.closest('.winter-panel') ?? canvas.parentElement?.parentElement?.parentElement;
    let disposed = false, elapsed = motion.matches ? SNOW_TOTAL_SECONDS : 0;
    let since: number | null = null;
    const taps: SnowTap[] = [];
    let raf = 0, previous = -Infinity, w = 0, h = 0;
    const composer = editor && !editor.isDestroyed ? editor.view.dom : null;
    const draftLength = () => editor && !editor.isDestroyed ? editor.getText().trim().length : 0;
    let length = draftLength();
    const updateTrail = (next: number, returning: boolean) => {
      const trail = trailRef.current;
      if (!trail) return;
      trail.toggleAttribute('data-returning', returning);
      trail.style.opacity = String(Math.max(0, 1 - next / 18));
    };
    updateTrail(length, false);
    let lastPuff = -Infinity, inputFrame = 0;
    let cornerRadius = 0;
    let painter: ReturnType<typeof makeSnowPainter> | undefined;
    const nowAt = (now: number) => Math.min(SNOW_TOTAL_SECONDS, elapsed + (since === null ? 0 : (now - since) / 1000));
    const render = (now: number, force = false) => {
      if (!painter || !w || !h) return;
      const seconds = nowAt(now), settled = seconds === SNOW_TOTAL_SECONDS;
      const baseChanged = force || (!settled && now - previous >= 100) || (settled && since !== null);
      if (baseChanged) {
        const dusting = 30;
        painter(baseCtx, w, h, dusting + seconds * (1 - dusting / SNOW_TOTAL_SECONDS), cornerRadius);
        canvas.dataset.snowTime = seconds.toFixed(2);
        previous = now;
      }
      if (settled) { elapsed = SNOW_TOTAL_SECONDS; since = null; }
      const wasTapping = taps.length > 0;
      for (let i = taps.length - 1; i >= 0; i--) if (now - taps[i].at >= SNOW_TAP_MS) taps.splice(i, 1);
      if (baseChanged || wasTapping) drawSnowTap(ctx, baseCtx, w, taps, now, baseChanged);
    };
    const tick = (now: number) => {
      raf = 0;
      if (disposed || !view.shown() || motion.matches) return;
      render(now);
      if (since !== null || taps.length) raf = requestAnimationFrame(tick);
    };
    const start = () => {
      if (!painter || disposed || !view.shown() || motion.matches) return;
      if (elapsed < SNOW_TOTAL_SECONDS && since === null) since = performance.now();
      if (!raf && (since !== null || taps.length)) raf = requestAnimationFrame(tick);
    };
    const size = () => {
      const r = canvas.getBoundingClientRect(); w = r.width; h = r.height;
      if (!w || !h) return;
      cornerRadius = parseFloat(getComputedStyle(canvas.parentElement!).borderTopLeftRadius) || 0;
      const ratio = Math.min(2, window.devicePixelRatio || 1);
      base.width = canvas.width = Math.round(w * ratio); base.height = canvas.height = Math.round(h * ratio);
      baseCtx.setTransform(base.width / w, 0, 0, base.height / h, 0, 0);
      baseCtx.imageSmoothingQuality = 'high'; render(performance.now(), true);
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
    const shed = () => {
      if (!composer || !painter || !w || !h || !view.shown() || motion.matches) return;
      const now = performance.now();
      if (!editor || editor.isDestroyed || !editor.isFocused) return;
      const caret = editor.view.coordsAtPos(editor.state.selection.head);
      const rim = canvas.getBoundingClientRect();
      const center = Math.max(0, Math.min(w - 1, caret.left - rim.left));
      const dpr = canvas.width / w, mid = Math.floor(center * dpr);
      const reach = Math.ceil(8 * dpr), left = Math.max(0, mid - reach);
      const width = Math.min(canvas.width, mid + reach + 1) - left;
      const patch = ctx.getImageData(left, 0, width, canvas.height).data;
      let found = false;
      for (let delta = 0; delta <= reach && !found; delta += Math.max(1, Math.round(dpr))) {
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
            found = true; break;
          }
          if (found) break;
        }
      }
    };
    const queueShed = () => {
      if (!inputFrame && !motion.matches && view.shown()) inputFrame = requestAnimationFrame(() => { inputFrame = 0; shed(); });
    };
    const onInput = (event: Event) => {
      const input = event as InputEvent;
      if (!input.isComposing && input.inputType?.startsWith('insert')) queueShed();
    };
    const onTransaction = ({ transaction }: { transaction: { docChanged: boolean } }) => {
      if (!transaction.docChanged) return;
      const next = draftLength();
      if (next > length && editor?.isFocused && !editor.view.composing) queueShed();
      if (next !== length) updateTrail(next, next < length);
      length = next;
    };
    const onCommit = (event: CompositionEvent) => { if (event.data) queueShed(); };
    const pause = () => {
      elapsed = nowAt(performance.now()); since = null; taps.length = 0; puffRef.current?.replaceChildren();
      cancelAnimationFrame(inputFrame); inputFrame = 0;
      cancelAnimationFrame(raf); raf = 0;
      render(performance.now(), true);
    };
    const visibility = () => { if (!view.shown()) pause(); else start(); };
    const reduced = () => { if (motion.matches) { pause(); elapsed = SNOW_TOTAL_SECONDS; render(performance.now(), true); } else start(); };
    const resize = new ResizeObserver(size); resize.observe(canvas);
    editor?.on('transaction', onTransaction);
    composer?.addEventListener('input', onInput, true);
    composer?.addEventListener('compositionend', onCommit, true);
    scope?.addEventListener('pointerdown', onTap, { passive:true, capture:true });
    window.addEventListener('resize', size); motion.addEventListener('change', reduced);
    loadSnowAtlas().then(atlas => { if (!disposed) { painter = makeSnowPainter(atlas); size(); start(); } }).catch(e => { if (!disposed) console.warn('Unable to load snow rim', e); });
    return () => {
      disposed = true; cancelAnimationFrame(raf); resize.disconnect();
      editor?.off('transaction', onTransaction);
      cancelAnimationFrame(inputFrame);
      composer?.removeEventListener('input', onInput, true);
      composer?.removeEventListener('compositionend', onCommit, true);
      scope?.removeEventListener('pointerdown', onTap, true); window.removeEventListener('resize', size);
      view.dispose(); motion.removeEventListener('change', reduced);
    };
  }, [editor]);
  return <><span className="winter-cap" aria-hidden="true"><canvas className="winter-cap-canvas" data-snow-source="reference-six" data-snow-clock="foreground" ref={ref} aria-hidden="true" />
    <span ref={puffRef} className="winter-powder-air" aria-hidden="true" /></span>
    <span className="winter-paw-trail" ref={trailRef} aria-hidden="true" /></>;
}
