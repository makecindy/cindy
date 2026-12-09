import './winter-wreath-ribbons.css';
import { holdWinterFeedback } from './winterDetachedFeedback';
import { winterReducedMotion } from './winterReducedMotion';

export const WREATH_FALL_MS = 1480;
export const WREATH_REST_MS = 250;

const svgNS = 'http://www.w3.org/2000/svg';
const CENTER_X = 15;
const CENTER_Y = 15.5;

const STAR5_D =
  'M0 -2.2 Q.2 -1.32 .63 -.85 Q1.42 -.85 2.1 -.68 Q1.42 -.17 1.0 .32 Q1.24 1.12 1.29 1.78 Q.61 1.3 0 1.05 Q-.61 1.3 -1.29 1.78 Q-1.24 1.12 -1.0 .32 Q-1.42 -.17 -2.1 -.68 Q-1.42 -.85 -.63 -.85 Q-.2 -1.32 0 -2.2 Z';
const SPARKLE4_D =
  'M0 -2.05 Q.34 -.34 2.05 0 Q.34 .34 0 2.05 Q-.34 .34 -2.05 0 Q-.34 -.34 0 -2.05 Z';
const RIBBON_LONG_D =
  'M-4.2 -.48 C-2.5 -2.15 -.78 1.4 1.18 -.36 C2.6 -1.58 3.6 -.48 4.35 .18 C3.38 1.1 2.15 .28 1.0 1.1 C-.82 2.42 -2.42 -.85 -3.88 .72 Z';
const RIBBON_CURL_D =
  'M-3.35 .66 C-2.32 -1.58 .15 -1.95 1.75 -.36 C2.64 .5 3.18 .18 3.54 -.4 C3.18 .96 1.94 1.58 .85 .66 C-.4 -.36 -1.75 .15 -2.75 1.4 Z';

interface PreSparkleSpec {
  x: number;
  y: number;
  px: number;
  py: number;
  scale: number;
  delay: number;
}

interface BurstParticleSpec {
  kind: 'ribbon-long' | 'ribbon-curl' | 'star5' | 'sparkle' | 'confetti' | 'dot';
  tone: 'red' | 'deep-red' | 'gold' | 'bright-gold' | 'green' | 'deep-green';
  angle: number;
  r0: number;
  r1: number;
  driftX: number;
  fallY: number;
  rot0: number;
  spin: number;
  scale: number;
  delay: number;
  dur: number;
}

const preSparkles: readonly PreSparkleSpec[] = [
  { x: -14.2, y: -5.8, px: -1.6, py: -1.0, scale: 0.86, delay: 32 },
  { x: -13.6, y: 6.4, px: -1.5, py: 1.0, scale: 0.72, delay: 56 },
  { x: 14.6, y: -6.4, px: 1.7, py: -1.1, scale: 0.9, delay: 42 },
  { x: 14.2, y: 5.8, px: 1.5, py: 0.9, scale: 0.68, delay: 68 },
];

const burstParticles: readonly BurstParticleSpec[] = [
  { kind: 'ribbon-long', tone: 'gold', angle: -128, r0: 12.6, r1: 23.0, driftX: -2.0, fallY: 9.8, rot0: -44, spin: -56, scale: 0.84, delay: 172, dur: 880 },
  { kind: 'ribbon-long', tone: 'red', angle: -162, r0: 12.8, r1: 24.8, driftX: -2.6, fallY: 12.5, rot0: -14, spin: -68, scale: 0.88, delay: 158, dur: 1060 },
  { kind: 'ribbon-curl', tone: 'deep-red', angle: 138, r0: 12.6, r1: 22.8, driftX: -2.2, fallY: 13.0, rot0: 34, spin: -76, scale: 0.82, delay: 192, dur: 1140 },
  { kind: 'ribbon-curl', tone: 'green', angle: 108, r0: 12.4, r1: 19.6, driftX: -1.4, fallY: 10.6, rot0: 48, spin: -62, scale: 0.78, delay: 204, dur: 820 },
  { kind: 'ribbon-long', tone: 'red', angle: -50, r0: 12.6, r1: 23.2, driftX: 2.0, fallY: 10.2, rot0: 42, spin: 58, scale: 0.84, delay: 168, dur: 910 },
  { kind: 'ribbon-long', tone: 'gold', angle: -18, r0: 12.8, r1: 25.2, driftX: 2.6, fallY: 12.0, rot0: 14, spin: 66, scale: 0.88, delay: 156, dur: 1020 },
  { kind: 'ribbon-long', tone: 'green', angle: 18, r0: 12.8, r1: 23.8, driftX: 2.4, fallY: 13.6, rot0: -12, spin: 74, scale: 0.86, delay: 182, dur: 1180 },
  { kind: 'ribbon-curl', tone: 'bright-gold', angle: 64, r0: 12.4, r1: 20.6, driftX: 1.6, fallY: 11.4, rot0: -48, spin: 64, scale: 0.76, delay: 198, dur: 860 },

  { kind: 'star5', tone: 'bright-gold', angle: -108, r0: 12.6, r1: 21.0, driftX: -1.4, fallY: 9.2, rot0: -16, spin: -46, scale: 0.76, delay: 170, dur: 880 },
  { kind: 'star5', tone: 'gold', angle: -172, r0: 12.8, r1: 26.0, driftX: -2.4, fallY: 14.0, rot0: 10, spin: -62, scale: 0.84, delay: 186, dur: 1190 },
  { kind: 'star5', tone: 'bright-gold', angle: 124, r0: 12.6, r1: 22.0, driftX: -1.8, fallY: 13.2, rot0: -8, spin: -54, scale: 0.8, delay: 202, dur: 1150 },
  { kind: 'star5', tone: 'gold', angle: -66, r0: 12.6, r1: 21.2, driftX: 1.4, fallY: 9.4, rot0: 14, spin: 48, scale: 0.78, delay: 166, dur: 930 },
  { kind: 'star5', tone: 'bright-gold', angle: 48, r0: 12.6, r1: 24.4, driftX: 2.0, fallY: 14.4, rot0: 8, spin: 58, scale: 0.84, delay: 206, dur: 1210 },

  { kind: 'sparkle', tone: 'bright-gold', angle: -86, r0: 12.6, r1: 21.8, driftX: -0.6, fallY: 8.0, rot0: 0, spin: 34, scale: 0.72, delay: 184, dur: 820 },
  { kind: 'sparkle', tone: 'gold', angle: 158, r0: 12.6, r1: 22.8, driftX: -2.2, fallY: 12.4, rot0: -8, spin: -38, scale: 0.68, delay: 218, dur: 1220 },
  { kind: 'sparkle', tone: 'gold', angle: -34, r0: 12.4, r1: 21.4, driftX: 1.8, fallY: 9.2, rot0: -10, spin: 40, scale: 0.7, delay: 190, dur: 900 },
  { kind: 'sparkle', tone: 'bright-gold', angle: 78, r0: 12.4, r1: 21.6, driftX: 1.2, fallY: 12.8, rot0: 12, spin: 44, scale: 0.68, delay: 226, dur: 1230 },

  { kind: 'confetti', tone: 'red', angle: -96, r0: 12.4, r1: 19.6, driftX: -1.0, fallY: 8.8, rot0: 22, spin: -130, scale: 0.82, delay: 176, dur: 760 },
  { kind: 'confetti', tone: 'green', angle: -140, r0: 12.6, r1: 24.6, driftX: -2.4, fallY: 12.2, rot0: -30, spin: -152, scale: 0.86, delay: 192, dur: 960 },
  { kind: 'confetti', tone: 'red', angle: 150, r0: 12.8, r1: 26.0, driftX: -2.8, fallY: 14.8, rot0: -20, spin: -160, scale: 0.88, delay: 216, dur: 1245 },
  { kind: 'confetti', tone: 'gold', angle: 96, r0: 12.4, r1: 21.8, driftX: -0.8, fallY: 13.8, rot0: 36, spin: -134, scale: 0.82, delay: 232, dur: 1235 },
  { kind: 'confetti', tone: 'green', angle: -72, r0: 12.4, r1: 20.0, driftX: 1.0, fallY: 8.6, rot0: -26, spin: 128, scale: 0.82, delay: 180, dur: 780 },
  { kind: 'confetti', tone: 'bright-gold', angle: -40, r0: 12.6, r1: 24.4, driftX: 2.4, fallY: 11.8, rot0: 28, spin: 148, scale: 0.86, delay: 196, dur: 990 },
  { kind: 'confetti', tone: 'red', angle: 2, r0: 12.8, r1: 23.0, driftX: 2.6, fallY: 12.4, rot0: -14, spin: 142, scale: 0.84, delay: 186, dur: 880 },
  { kind: 'confetti', tone: 'gold', angle: 40, r0: 12.8, r1: 25.6, driftX: 2.6, fallY: 15.0, rot0: -34, spin: 162, scale: 0.88, delay: 224, dur: 1240 },

  { kind: 'dot', tone: 'bright-gold', angle: -150, r0: 12.4, r1: 19.6, driftX: -1.6, fallY: 8.4, rot0: 0, spin: 0, scale: 0.85, delay: 182, dur: 840 },
  { kind: 'dot', tone: 'gold', angle: 166, r0: 12.4, r1: 20.4, driftX: -2.0, fallY: 10.6, rot0: 0, spin: 0, scale: 0.78, delay: 208, dur: 1060 },
  { kind: 'dot', tone: 'bright-gold', angle: 116, r0: 12.4, r1: 19.0, driftX: -1.2, fallY: 11.8, rot0: 0, spin: 0, scale: 0.82, delay: 230, dur: 1210 },
  { kind: 'dot', tone: 'gold', angle: -26, r0: 12.4, r1: 19.8, driftX: 1.8, fallY: 8.6, rot0: 0, spin: 0, scale: 0.88, delay: 186, dur: 870 },
  { kind: 'dot', tone: 'bright-gold', angle: 28, r0: 12.4, r1: 20.6, driftX: 1.8, fallY: 11.4, rot0: 0, spin: 0, scale: 0.8, delay: 214, dur: 1120 },
  { kind: 'dot', tone: 'gold', angle: 66, r0: 12.4, r1: 19.2, driftX: 1.0, fallY: 12.0, rot0: 0, spin: 0, scale: 0.74, delay: 234, dur: 1220 },
];

const rayWedges = Array.from({ length: 12 }, (_, index) => {
  const angleDeg = -90 + index * 30;
  const major = index % 2 === 0;
  const radius = major ? 24 : 19.5;
  const halfSpread = (major ? 2.2 : 1.3) * (Math.PI / 180);
  const rad = angleDeg * (Math.PI / 180);
  const x1 = +(Math.cos(rad - halfSpread) * radius).toFixed(2);
  const y1 = +(Math.sin(rad - halfSpread) * radius).toFixed(2);
  const x2 = +(Math.cos(rad + halfSpread) * radius).toFixed(2);
  const y2 = +(Math.sin(rad + halfSpread) * radius).toFixed(2);
  return `0,0 ${x1},${y1} ${x2},${y2}`;
});

const activeRebounds = new WeakMap<HTMLElement, () => void>();
let nextBurstId = 0;

function svgEl<K extends keyof SVGElementTagNameMap>(doc: Document, tag: K) {
  return doc.createElementNS(svgNS, tag);
}

function triggerWreathRebound(button: HTMLButtonElement, win: Window) {
  const art = button.querySelector<HTMLElement>(".winter-send-art[data-winter-glyph='wreath']");
  if (!art) return;
  activeRebounds.get(art)?.();
  art.classList.remove('ws-wreath-pop');
  void art.offsetWidth;
  art.classList.add('ws-wreath-pop');
  const onEnd = (event: AnimationEvent) => {
    if (event.target === art && event.animationName === 'ws-wreath-rebound') cleanup();
  };
  const timer = win.setTimeout(() => cleanup(), 960);
  const cleanup = () => {
    win.clearTimeout(timer);
    art.removeEventListener('animationend', onEnd);
    art.classList.remove('ws-wreath-pop');
    if (activeRebounds.get(art) === cleanup) activeRebounds.delete(art);
  };
  activeRebounds.set(art, cleanup);
  art.addEventListener('animationend', onEnd);
}

function buildDefs(doc: Document, uid: string) {
  const defs = svgEl(doc, 'defs');

  const haloGrad = svgEl(doc, 'radialGradient');
  haloGrad.setAttribute('id', `${uid}-halo`);
  for (const [offset, cls, opacity] of [
    ['0%', 'halo-stop-clear', '0'],
    ['52%', 'halo-stop-clear', '0'],
    ['64%', 'halo-stop-core', '1'],
    ['80%', 'halo-stop-mid', '1'],
    ['100%', 'halo-stop-clear', '0'],
  ] as const) {
    const stop = svgEl(doc, 'stop');
    stop.setAttribute('offset', offset);
    stop.setAttribute('class', cls);
    stop.setAttribute('stop-opacity', opacity);
    haloGrad.append(stop);
  }
  defs.append(haloGrad);

  const rayMaskGrad = svgEl(doc, 'radialGradient');
  rayMaskGrad.setAttribute('id', `${uid}-ray-mask-grad`);
  rayMaskGrad.setAttribute('gradientUnits', 'userSpaceOnUse');
  rayMaskGrad.setAttribute('cx', '0');
  rayMaskGrad.setAttribute('cy', '0');
  rayMaskGrad.setAttribute('r', '24');
  for (const [offset, color] of [
    ['0%', '#000'],
    ['50%', '#000'],
    ['62%', '#fff'],
    ['78%', '#8c8c8c'],
    ['100%', '#000'],
  ] as const) {
    const stop = svgEl(doc, 'stop');
    stop.setAttribute('offset', offset);
    stop.setAttribute('stop-color', color);
    rayMaskGrad.append(stop);
  }
  defs.append(rayMaskGrad);

  const rayMask = svgEl(doc, 'mask');
  rayMask.setAttribute('id', `${uid}-ray-mask`);
  rayMask.setAttribute('maskUnits', 'userSpaceOnUse');
  rayMask.setAttribute('x', '-28');
  rayMask.setAttribute('y', '-28');
  rayMask.setAttribute('width', '56');
  rayMask.setAttribute('height', '56');
  const maskCircle = svgEl(doc, 'circle');
  maskCircle.setAttribute('cx', '0');
  maskCircle.setAttribute('cy', '0');
  maskCircle.setAttribute('r', '24');
  maskCircle.setAttribute('fill', `url(#${uid}-ray-mask-grad)`);
  rayMask.append(maskCircle);
  defs.append(rayMask);

  return defs;
}

function setParticleVars(el: SVGElement, spec: BurstParticleSpec) {
  const rad = spec.angle * (Math.PI / 180);
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const x0 = cos * spec.r0;
  const y0 = sin * spec.r0;
  const x1 = cos * spec.r1;
  const y1 = sin * spec.r1;
  const x2 = x1 + spec.driftX * 0.62;
  const y2 = y1 + spec.fallY * 0.56;
  const x3 = x1 + spec.driftX;
  const y3 = y1 + spec.fallY;

  el.style.setProperty('--x0', `${x0.toFixed(2)}px`);
  el.style.setProperty('--y0', `${y0.toFixed(2)}px`);
  el.style.setProperty('--x1', `${x1.toFixed(2)}px`);
  el.style.setProperty('--y1', `${y1.toFixed(2)}px`);
  el.style.setProperty('--x2', `${x2.toFixed(2)}px`);
  el.style.setProperty('--y2', `${y2.toFixed(2)}px`);
  el.style.setProperty('--x3', `${x3.toFixed(2)}px`);
  el.style.setProperty('--y3', `${y3.toFixed(2)}px`);
  el.style.setProperty('--r0', `${spec.rot0}deg`);
  el.style.setProperty('--r1', `${Math.round(spec.rot0 + spec.spin * 0.32)}deg`);
  el.style.setProperty('--r2', `${Math.round(spec.rot0 + spec.spin * 0.72)}deg`);
  el.style.setProperty('--r3', `${Math.round(spec.rot0 + spec.spin)}deg`);
  el.style.setProperty('--s', String(spec.scale));
  el.style.setProperty('--delay', `${spec.delay}ms`);
  el.style.setProperty('--dur', `${spec.dur}ms`);
}

export function playWinterWreathRibbons(button: HTMLButtonElement) {
  const doc = button.ownerDocument;
  const win = doc.defaultView;
  if (!button.matches(':hover, :focus-visible, :active') || doc.hidden || !win) return;
  if (winterReducedMotion(win).matches) return 'reduced';
  const { left, top, width, height } = button.getBoundingClientRect();
  if (!width || !height) return;

  triggerWreathRebound(button, win);

  const uid = `wrb-${++nextBurstId}`;
  const burst = svgEl(doc, 'svg');
  burst.classList.add('ws-wreath-ribbons');
  burst.setAttribute('aria-hidden', 'true');
  burst.setAttribute('focusable', 'false');
  burst.setAttribute('viewBox', '0 0 30 30');
  burst.style.setProperty('--ws-wreath-duration', `${WREATH_FALL_MS}ms`);
  const expand = 1;
  Object.assign(burst.style, {
    left: `${left - expand}px`,
    top: `${top - expand}px`,
    width: `${width + expand * 2}px`,
    height: `${height + expand * 2}px`,
  });

  burst.append(buildDefs(doc, uid));

  const stage = svgEl(doc, 'g');
  stage.setAttribute('transform', `translate(${CENTER_X} ${CENTER_Y})`);

  const halo = svgEl(doc, 'circle');
  halo.setAttribute('class', 'ws-halo');
  halo.setAttribute('cx', '0');
  halo.setAttribute('cy', '0');
  halo.setAttribute('r', '21');
  halo.setAttribute('fill', `url(#${uid}-halo)`);
  stage.append(halo);

  const raysGroup = svgEl(doc, 'g');
  raysGroup.setAttribute('class', 'ws-rays');
  raysGroup.setAttribute('mask', `url(#${uid}-ray-mask)`);
  for (const points of rayWedges) {
    const wedge = svgEl(doc, 'polygon');
    wedge.setAttribute('points', points);
    raysGroup.append(wedge);
  }
  stage.append(raysGroup);

  const ring = svgEl(doc, 'circle');
  ring.setAttribute('class', 'pop-ring');
  ring.setAttribute('cx', '0');
  ring.setAttribute('cy', '0');
  ring.setAttribute('r', '12.2');
  stage.append(ring);

  for (const sp of preSparkles) {
    const el = svgEl(doc, 'path');
    el.setAttribute('class', 'ws-pre-sparkle');
    el.setAttribute('d', SPARKLE4_D);
    el.style.setProperty('--x', `${sp.x}px`);
    el.style.setProperty('--y', `${sp.y}px`);
    el.style.setProperty('--px', `${sp.px}px`);
    el.style.setProperty('--py', `${sp.py}px`);
    el.style.setProperty('--s', String(sp.scale));
    el.style.setProperty('--delay', `${sp.delay}ms`);
    stage.append(el);
  }

  for (const spec of burstParticles) {
    let el: SVGElement;
    if (spec.kind === 'ribbon-long' || spec.kind === 'ribbon-curl') {
      el = svgEl(doc, 'path');
      el.setAttribute('class', `ws-particle ws-ribbon ${spec.tone}`);
      el.setAttribute('d', spec.kind === 'ribbon-long' ? RIBBON_LONG_D : RIBBON_CURL_D);
    } else if (spec.kind === 'star5') {
      el = svgEl(doc, 'path');
      el.setAttribute('class', `ws-particle ws-star5 ${spec.tone}`);
      el.setAttribute('d', STAR5_D);
    } else if (spec.kind === 'sparkle') {
      el = svgEl(doc, 'path');
      el.setAttribute('class', `ws-particle ws-sparkle ${spec.tone}`);
      el.setAttribute('d', SPARKLE4_D);
    } else if (spec.kind === 'confetti') {
      el = svgEl(doc, 'rect');
      el.setAttribute('class', `ws-particle ws-confetti ${spec.tone}`);
      el.setAttribute('x', '-1.05');
      el.setAttribute('y', '-0.62');
      el.setAttribute('width', '2.1');
      el.setAttribute('height', '1.24');
      el.setAttribute('rx', '0.26');
    } else {
      el = svgEl(doc, 'circle');
      el.setAttribute('class', `ws-particle ws-dot ${spec.tone}`);
      el.setAttribute('cx', '0');
      el.setAttribute('cy', '0');
      el.setAttribute('r', '0.68');
    }
    setParticleVars(el, spec);
    stage.append(el);
  }

  burst.append(stage);

  const cleanup = () => {
    burst.remove();
    win.clearTimeout(timer);
    release();
  };
  const release = holdWinterFeedback(cleanup);
  const timer = win.setTimeout(cleanup, WREATH_FALL_MS + 450);
  burst.addEventListener('animationend', event => {
    if (event.target === burst) cleanup();
  });
  doc.body.append(burst);
  return 'playing';
}
