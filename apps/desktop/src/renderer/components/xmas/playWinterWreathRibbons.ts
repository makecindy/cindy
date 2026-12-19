import './winter-wreath-ribbons.css';
import { holdWinterFeedback } from './winterDetachedFeedback';
import { winterReducedMotion } from './winterReducedMotion';

export const WREATH_FALL_MS = 1150;
export const WREATH_REST_MS = 150;

const svgNS = 'http://www.w3.org/2000/svg';

const RIBBON_LONG_D =
  'M-4.2 -.48 C-2.5 -2.15 -.78 1.4 1.18 -.36 C2.6 -1.58 3.6 -.48 4.35 .18 C3.38 1.1 2.15 .28 1.0 1.1 C-.82 2.42 -2.42 -.85 -3.88 .72 Z';
const RIBBON_CURL_D =
  'M-3.35 .66 C-2.32 -1.58 .15 -1.95 1.75 -.36 C2.64 .5 3.18 .18 3.54 -.4 C3.18 .96 1.94 1.58 .85 .66 C-.4 -.36 -1.75 .15 -2.75 1.4 Z';
const STAR5_D =
  'M0 -2.2 Q.2 -1.32 .63 -.85 Q1.42 -.85 2.1 -.68 Q1.42 -.17 1.0 .32 Q1.24 1.12 1.29 1.78 Q.61 1.3 0 1.05 Q-.61 1.3 -1.29 1.78 Q-1.24 1.12 -1.0 .32 Q-1.42 -.17 -2.1 -.68 Q-1.42 -.85 -.63 -.85 Q-.2 -1.32 0 -2.2 Z';

type PieceKind = 'ribbon-long' | 'ribbon-curl' | 'star' | 'confetti' | 'dot';

const PIECES: readonly { kind: PieceKind; tone: string }[] = [
  { kind: 'ribbon-long', tone: 'red' }, { kind: 'confetti', tone: 'gold' }, { kind: 'ribbon-curl', tone: 'green' },
  { kind: 'star', tone: '' }, { kind: 'ribbon-long', tone: 'gold' }, { kind: 'confetti', tone: 'deep-red' },
  { kind: 'dot', tone: '' }, { kind: 'ribbon-curl', tone: 'red' }, { kind: 'confetti', tone: 'green' },
  { kind: 'ribbon-long', tone: 'deep-green' }, { kind: 'star', tone: '' }, { kind: 'confetti', tone: 'bright-gold' },
  { kind: 'ribbon-curl', tone: 'deep-red' }, { kind: 'dot', tone: '' }, { kind: 'ribbon-long', tone: 'bright-gold' },
  { kind: 'confetti', tone: 'red' }, { kind: 'ribbon-curl', tone: 'gold' }, { kind: 'star', tone: '' },
  { kind: 'confetti', tone: 'deep-green' }, { kind: 'ribbon-long', tone: 'green' }, { kind: 'dot', tone: '' },
  { kind: 'confetti', tone: 'gold' },
];

const LAUNCH_RADIUS = 10.5;
const DRAG = 5;
const DRIFT_DOWN = 34;
const SAMPLES = 16;

const activeSways = new WeakMap<Element, Animation[]>();

function piece(doc: Document, kind: PieceKind, tone: string): HTMLElement {
  const el = doc.createElement('i');
  const shape = kind === 'ribbon-long' || kind === 'ribbon-curl' ? 'ws-ribbon' : `ws-${kind}`;
  el.className = tone ? `${shape} ${tone}` : shape;
  if (kind === 'confetti' || kind === 'dot') return el;
  const svg = doc.createElementNS(svgNS, 'svg');
  const box = kind === 'star' ? 2.5 : 5;
  svg.setAttribute('viewBox', `${-box} ${-box} ${box * 2} ${box * 2}`);
  const path = doc.createElementNS(svgNS, 'path');
  path.setAttribute('d', kind === 'star' ? STAR5_D : kind === 'ribbon-long' ? RIBBON_LONG_D : RIBBON_CURL_D);
  svg.append(path);
  el.append(svg);
  return el;
}

function flightFrames(kind: PieceKind, angle: number, speed: number, spin: number, size: number, phase: number, seconds: number): Keyframe[] {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const rot0 = (angle * 180) / Math.PI + 90;
  const flutterHz = kind === 'confetti' ? 3.1 : 2.2;
  const frames: Keyframe[] = [];
  for (let i = 0; i <= SAMPLES; i += 1) {
    const p = i / SAMPLES;
    const t = p * seconds;
    const settle = 1 - Math.exp(-DRAG * t);
    const travel = LAUNCH_RADIUS + (speed * settle) / DRAG;
    const x = cos * travel;
    const y = sin * travel + DRIFT_DOWN * (t - settle / DRAG);
    const rot = rot0 + spin * (1 - Math.exp(-2.4 * t));
    const grow = Math.min(1, p / 0.14);
    const scale = size * (0.4 + 0.6 * (1 - (1 - grow) ** 3)) * (1 - 0.22 * p);
    const flutter = kind === 'star' || kind === 'dot' ? 1 : Math.cos(2 * Math.PI * flutterHz * t + phase);
    const squash = kind === 'confetti' ? flutter : 0.62 + 0.38 * flutter;
    const opacity = p < 0.06 ? p / 0.06 : p > 0.6 ? Math.max(0, (1 - p) / 0.4) : 1;
    frames.push({
      offset: p,
      opacity: +opacity.toFixed(3),
      transform: `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px) rotate(${rot.toFixed(1)}deg) scale(${scale.toFixed(3)}, ${(scale * squash).toFixed(3)})`,
    });
  }
  return frames;
}

function swayWreath(button: HTMLButtonElement) {
  const wreath = button.querySelector<HTMLElement>(".winter-send-art[data-winter-glyph='wreath'] > .ws-wreath");
  const bow = wreath?.querySelector<HTMLElement>('.ws-bow');
  if (!wreath || typeof wreath.animate !== 'function') return;
  const styles = getComputedStyle(wreath);
  const duration = parseMotionDuration(styles.getPropertyValue('--winter-wreath-sway-duration'));
  const delay = parseMotionDuration(styles.getPropertyValue('--winter-wreath-bow-delay'));
  const easing = styles.getPropertyValue('--motion-ease-move').trim() || 'linear';
  activeSways.get(wreath)?.forEach(animation => animation.cancel());
  const from = getComputedStyle(wreath).transform;
  const start = from && from !== 'none' ? from : 'rotate(0deg)';
  const sway = wreath.animate([
    { transform: start, easing },
    { transform: 'rotate(-13deg)', offset: 0.2, easing },
    { transform: 'rotate(9deg)', offset: 0.44, easing },
    { transform: 'rotate(-4.5deg)', offset: 0.66, easing },
    { transform: 'rotate(1.6deg)', offset: 0.84, easing },
    { transform: 'rotate(0deg)' },
  ], { duration });
  const animations = [sway];
  if (bow) {
    animations.push(bow.animate([
      { transform: 'rotate(0deg)', easing },
      { transform: 'rotate(8deg)', offset: 0.28, easing },
      { transform: 'rotate(-5deg)', offset: 0.52, easing },
      { transform: 'rotate(1.5deg)', offset: 0.76, easing },
      { transform: 'rotate(0deg)' },
    ], { duration, delay }));
  }
  activeSways.set(wreath, animations);
}

function parseMotionDuration(raw: string): number {
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? value : 0;
}

export function playWinterWreathRibbons(button: HTMLButtonElement) {
  const doc = button.ownerDocument;
  const win = doc.defaultView;
  if (!button.matches(':hover, :focus-visible, :active') || doc.hidden || !win) return;
  if (winterReducedMotion(win).matches) return 'reduced';
  const { left, top, width, height } = button.getBoundingClientRect();
  if (!width || !height) return;

  swayWreath(button);

  const layer = doc.createElement('div');
  layer.className = 'ws-wreath-ribbons';
  layer.setAttribute('aria-hidden', 'true');
  Object.assign(layer.style, { left: `${left + width / 2}px`, top: `${top + height * 0.52}px` });
  doc.body.append(layer);
  const styles = getComputedStyle(layer);
  const flightMin = parseMotionDuration(styles.getPropertyValue('--winter-wreath-flight-min'));
  const flightSpan = parseMotionDuration(styles.getPropertyValue('--winter-wreath-flight-span'));
  const flightDelay = parseMotionDuration(styles.getPropertyValue('--winter-wreath-flight-delay'));
  const flightEasing = styles.getPropertyValue('--motion-ease-move').trim() || 'linear';

  const turn = Math.random() * Math.PI * 2;
  let longest = 0;
  PIECES.forEach(({ kind, tone }, index) => {
    const el = piece(doc, kind, tone);
    layer.append(el);
    if (typeof el.animate !== 'function') return;
    const angle = turn + (index / PIECES.length) * Math.PI * 2 + (Math.random() - 0.5) * 0.32;
    const speed = 45 + Math.random() ** 0.7 * 85;
    const spin = (Math.random() < 0.5 ? -1 : 1) * (140 + Math.random() * 260);
    const size = kind === 'dot' ? 0.9 + Math.random() * 0.3 : 0.78 + Math.random() * 0.3;
    const duration = flightMin + Math.random() * flightSpan;
    longest = Math.max(longest, duration);
    el.animate(flightFrames(kind, angle, speed, spin, size, Math.random() * Math.PI * 2, duration / 1000), {
      duration,
      delay: Math.random() * flightDelay,
      easing: flightEasing,
      fill: 'both',
    });
  });

  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    win.clearTimeout(timer);
    layer.remove();
    release();
  };
  const release = holdWinterFeedback(cleanup);
  const timer = win.setTimeout(cleanup, longest + 120);
  return 'playing';
}
