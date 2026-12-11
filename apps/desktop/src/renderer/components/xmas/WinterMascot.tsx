import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { WinterCatArt } from './WinterCatArt';
import { watchWinterPerch } from './watchWinterPerch';
import { winterLure } from './winterLure';
import { winterCatPet } from './winterCatPet';
import { winterReducedMotion } from './winterReducedMotion';

export function WinterMascot({ busy }: { busy: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const { t } = useTranslation();
  const waitingLabel = t('ccAgent.agentStatus.waitingRemoteResponse');
  const workingLabel = t('ccAgent.agentStatus.working');
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let layers = Array.from(el.querySelectorAll<SVGElement>('[data-depth]'));
    let pupils = Array.from(el.querySelectorAll<SVGEllipseElement>('.winter-pupil'));
    const reduced = winterReducedMotion(window);
    const pet = winterCatPet(el);
    function pose(t: number, x: number, y: number) {
      if (el && (!pupils[0]?.isConnected || !layers[0]?.isConnected)) {
        layers = Array.from(el.querySelectorAll<SVGElement>('[data-depth]'));
        pupils = Array.from(el.querySelectorAll<SVGEllipseElement>('.winter-pupil'));
      }
      for (const layer of layers) {
        const side = Number(layer.dataset.side) || 0;
        layer.style.setProperty('--offset', `${Number(layer.dataset.depth) * t - side * 2 * t * t}px`);
        layer.style.setProperty('--width', String(1 - Math.max(0, side * t) * .26));
      }
      const n = Math.max(1, Math.hypot(x, y));
      for (const pupil of pupils) {
        pupil.setAttribute('cx', String(1.65 * x / n));
        pupil.setAttribute('cy', String(.92 * y / n));
      }
    }
    type Point = { x: number; y: number };
    let thought: Point | null = null, toy: Point | null = null, pointer: Point | null = null;
    const aim = () => {
      const point = thought ?? toy ?? (reduced.matches ? null : pointer);
      if (!point) { pose(0, 0, 0); return; }
      const b = el.getBoundingClientRect();
      const dx = point.x - b.left - b.width / 2, dy = point.y - b.top - b.height * .52;
      const nearToy = !thought && Math.abs(dx) <= 66 && dy >= -81 && dy <= 0;
      pose(Math.tanh(dx / (nearToy ? 57 : 110)), Math.tanh(dx / (nearToy ? 25 : 60)), Math.tanh(dy / (nearToy ? 30 : 85)));
    };
    const composer = el.parentElement;
    let statusVisible = false;
    let napTimer: number | undefined;
    const cancelNap = () => { window.clearTimeout(napTimer); napTimer = undefined; };
    const scheduleNap = () => {
      if (busy || statusVisible || napTimer !== undefined || el.hasAttribute('data-napping')) return;
      napTimer = window.setTimeout(() => {
        napTimer = undefined;
        delete el.dataset.brushed;
        el.toggleAttribute('data-napping', true);
      }, 12_000);
    };
    const wake = () => {
      cancelNap(); el.removeAttribute('data-napping'); scheduleNap();
    };
    let playTimer: number | undefined, earTimer: number | undefined;
    let nextLeft = true, nextGreeting = 0;
    const greetings = ['playful', 'cheek', 'sniff', 'knead'] as const;
    let press: { id:number; x:number; y:number; ear:'left'|'right'|null } | null = null;
    const stopEar = () => { window.clearTimeout(earTimer); delete el.dataset.petted; };
    const stopPlay = () => { window.clearTimeout(playTimer); delete el.dataset.play; delete el.dataset.feather; toy = null; };
    const swat = (x:number, high:number, clicked = false) => {
      if ((!clicked && (thought || el.dataset.greeting)) || reduced.matches || el.hasAttribute('data-no-room') || el.dataset.play) return;
      wake(); stopEar();
      if (clicked) {
        const b = el.getBoundingClientRect();
        toy = {x: b.left + b.width * (x < 0 ? .08 : .92), y: b.top + b.height * .46};
        el.dataset.feather = x < 0 ? 'left' : 'right'; aim();
      }
      el.style.setProperty('--lure-side', `${(x * 5).toFixed(2)}px`);
      el.style.setProperty('--lure-rise', `${(-15 - high * 7).toFixed(2)}px`);
      el.dataset.play = x < 0 ? 'left' : 'right';
      playTimer = window.setTimeout(() => { stopPlay(); aim(); }, clicked ? 1050 : 900);
    };
    const lure = winterLure(swat);
    wake();
    const unwatch = watchWinterPerch(el, waitingLabel, (point, showingStatus, labelText) => {
      statusVisible = showingStatus;
      if ((point && !thought) || el.hasAttribute('data-no-room')) { lure.reset(); stopPlay(); }
      el.toggleAttribute('data-paw-at-status', showingStatus && labelText === workingLabel && !el.hasAttribute('data-no-room'));
      if (showingStatus) wake(); else scheduleNap();
      const wasThinking = !!thought;
      thought = point;
      el.toggleAttribute('data-thinking', !!point);
      if (point || wasThinking) aim();
    });
    let tapTimer: number | undefined, smileTimer: number | undefined;
    let lastTap: {x:number; y:number; kind:string; single:()=>void} | null = null;
    const clearTap = () => { window.clearTimeout(tapTimer); lastTap = null; };
    const reset = () => { clearTap(); window.clearTimeout(smileTimer); pet.stop(); press = null; lure.reset(); stopPlay(); stopEar(); delete el.dataset.brushed; pointer = null; aim(); };
    function earAt(e: PointerEvent): 'left'|'right'|null {
      for (const side of ['left','right'] as const) {
        const path = el?.querySelector<SVGPathElement>(`.ear-${side} path`), matrix = path?.getScreenCTM();
        if (!matrix || !path) continue;
        const inverse = matrix.inverse();
        for (const [dx,dy] of [[0,0],[1.4,0],[-1.4,0],[0,1.4],[0,-1.4]]) {
          if (path.isPointInFill(new DOMPoint(e.clientX+dx,e.clientY+dy).matrixTransform(inverse))) return side;
        }
      }
      return null;
    }
    const guarded = (e:PointerEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('input,textarea,select,[contenteditable="true"],button,a,[role="button"],[role="dialog"]')) return true;
      const text = target?.closest('[data-running-status-label]')?.querySelector('span.truncate');
      if (!text) return false;
      const range = document.createRange(); range.selectNodeContents(text);
      return e.clientX <= Math.min(text.getBoundingClientRect().right, range.getBoundingClientRect().right);
    };
    const release = (e:PointerEvent) => {
      if (!press || e.pointerId !== press.id) return;
      const hit = press; press = null;
      if (!el || document.hidden || guarded(e) || el.hasAttribute('data-no-room') || Math.hypot(e.clientX-hit.x,e.clientY-hit.y)>5) return;
      wake();
      const {clientX: x, clientY: y, pointerType: kind} = e;
      if (lastTap && lastTap.kind === kind && Math.hypot(x-lastTap.x,y-lastTap.y) <= 8) {
        clearTap(); stopPlay(); stopEar(); lure.reset();
        pointer = {x, y}; aim();
        if (reduced.matches) {
          el.dataset.greeting = 'delighted';
          window.clearTimeout(smileTimer);
          smileTimer = window.setTimeout(() => { delete el.dataset.greeting; }, 1100);
        } else pet.play(nextLeft ? -1 : 1, 'delighted');
        return;
      }
      const pending = lastTap; clearTap(); pending?.single();
      const single = () => {
        if (reduced.matches || document.hidden || el.hasAttribute('data-no-room')) return;
        if (hit.ear) {
          if (!el.dataset.feather) stopPlay();
          stopEar(); el.dataset.petted = hit.ear;
          pointer = {x:e.clientX,y:e.clientY}; aim();
          pet.play(hit.ear === 'left' ? -1 : 1, 'nuzzle');
          earTimer = window.setTimeout(stopEar, 680);
        } else {
          const b = el.getBoundingClientRect(), x = (e.clientX-b.left)/b.width;
          const left = x < .4 || (x <= .6 && nextLeft); nextLeft = !left;
          const greeting = greetings[nextGreeting];
          nextGreeting = (nextGreeting + 1) % greetings.length;
          stopEar(); if (!el.dataset.feather) stopPlay();
          pointer = { x: e.clientX, y: e.clientY }; aim();
          if (greeting === 'playful') swat(left ? -.85 : .85, .65, true);
          pet.play(left ? -1 : 1, greeting);
        }
      };
      lastTap = {x, y, kind, single};
      tapTimer = window.setTimeout(() => { clearTap(); single(); }, 320);
    };
    const cancelPress = () => { press = null; };
    function follow(e: PointerEvent) {
      if (!el || el.hasAttribute('data-no-room') || !el.offsetWidth) return;
      const b = el.getBoundingClientRect();
      const x = (e.clientX - b.left) / b.width, y = (e.clientY - b.top) / b.height;
      const inside = x >= 0 && x <= 1 && y >= 0 && y <= 1;
      if (e.type === 'pointerdown') {
        if (e.button !== 0 || !e.isPrimary || !inside || guarded(e) || document.hidden) return;
        press = { id:e.pointerId, x:e.clientX, y:e.clientY, ear:earAt(e) };
        lure.reset(); wake(); return;
      }
      if (press && Math.hypot(e.clientX-press.x,e.clientY-press.y)>5) press=null;
      if (inside) wake();
      const target = e.target instanceof Element ? e.target : null;
      const canPlay = !thought && !reduced.matches && e.type === 'pointermove' && e.pointerType === 'mouse' && !e.buttons && !document.hidden &&
        !target?.closest('input,textarea,[contenteditable="true"],button,[role="button"],[data-running-status-label]');
      if (canPlay) {
        if (lure.move(e.clientX - b.left - b.width / 2, e.clientY - b.top, performance.now())) wake();
      } else lure.reset();
      if (el.hasAttribute('data-napping') || reduced.matches || e.pointerType === 'touch') return;
      const ear = y > 0 && y < .39 ? (x > .08 && x < .37 ? 'left' : x > .66 && x < .94 ? 'right' : '') : '';
      if (ear) el.dataset.brushed = ear; else delete el.dataset.brushed;
      pointer = { x: e.clientX, y: e.clientY };
      if (!thought) aim();
    }
    composer?.addEventListener('input', wake, true);
    document.addEventListener('pointerup', release, { passive: true });
    document.addEventListener('pointercancel', cancelPress);
    document.addEventListener('pointerdown', follow, { passive: true });
    document.addEventListener('pointermove', follow, { passive: true });
    document.documentElement.addEventListener('pointerleave', reset);
    document.addEventListener('visibilitychange', reset);
    window.addEventListener('blur', reset); reduced.addEventListener('change', reset);
    return () => {
      unwatch(); clearTap(); window.clearTimeout(smileTimer); cancelNap(); stopPlay(); stopEar(); pet.stop();
      document.removeEventListener('pointerup', release);
      document.removeEventListener('pointercancel', cancelPress);
      document.removeEventListener('visibilitychange', reset);
      composer?.removeEventListener('input', wake, true);
      document.removeEventListener('pointerdown', follow);
      document.removeEventListener('pointermove', follow); document.documentElement.removeEventListener('pointerleave', reset);
      window.removeEventListener('blur', reset); reduced.removeEventListener('change', reset);
    };
  }, [waitingLabel, workingLabel, busy]);
  return <span ref={ref} className="winter-mascot" aria-hidden="true"><WinterCatArt/></span>;
}
