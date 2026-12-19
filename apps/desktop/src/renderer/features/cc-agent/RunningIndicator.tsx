import { useEffect, useMemo, useRef, useState, type AnimationEventHandler, type CSSProperties } from 'react';
import { Check } from 'lucide-react';

import { cn } from '@/lib/utils';
import { useIsDarkMode } from '@/components/markdown/useIsDarkMode';
import { HIDDEN_ANIMATION_ATTR, isWindowHidden } from '@/lib/hiddenAnimationGate';
import { RunningSparklePart } from '@/components/icons/RunningSparkle';
import { orbColorRamp, orbGlow, resolveAccentColor, resolveOrbStops } from './lib/runningIndicatorPalette';
import {
  useMatrixColorPreference,
  useOrbColorPreference,
  type RunningIndicatorStyle,
} from '@/hooks/useRunningIndicatorPreference';
import { InkIndicator } from './InkIndicator';
import type { RunningIndicatorPhase } from './lib/runningIndicatorPhase';

import catIdle from '@/assets/running-cat/cat-idle.png';
import catStretch from '@/assets/running-cat/cat-stretch.png';
import catGroom from '@/assets/running-cat/cat-groom.png';
import catRun from '@/assets/running-cat/cat-run.png';

const PHASE_MIN_HOLD_MS = 1200;

function useHeldPhase(phase: RunningIndicatorPhase): RunningIndicatorPhase {
  const [shown, setShown] = useState(phase);
  const shownAtRef = useRef(Date.now());
  useEffect(() => {
    if (phase === shown) return;
    const wait = phase === 'done' || shown === 'done' ? 0 : PHASE_MIN_HOLD_MS - (Date.now() - shownAtRef.current);
    const apply = () => {
      shownAtRef.current = Date.now();
      setShown(phase);
    };
    if (wait <= 0) {
      apply();
      return;
    }
    const timer = setTimeout(apply, wait);
    return () => clearTimeout(timer);
  }, [phase, shown]);
  return shown;
}

function useAppHidden(): boolean {
  const [hidden, setHidden] = useState(isWindowHidden);
  useEffect(() => {
    const root = document.documentElement;
    const sync = () => setHidden(root.hasAttribute(HIDDEN_ANIMATION_ATTR));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: [HIDDEN_ANIMATION_ATTR] });
    return () => observer.disconnect();
  }, []);
  return hidden;
}

type StarMotion = 'twinkle' | 'spin' | 'burst' | 'orbit';

const STAR_MOTION: Record<Exclude<RunningIndicatorPhase, 'done'>, StarMotion> = {
  thinking: 'twinkle',
  waiting: 'twinkle',
  writing: 'spin',
  tool: 'burst',
  searching: 'burst',
  editing: 'burst',
  image: 'burst',
  delegating: 'burst',
  compacting: 'orbit',
  background: 'orbit',
};

const STAR_PART_CLASS = { main: 'star-main', sparkA: 'star-spark-a', sparkB: 'star-spark-b' } as const;

function StarPart({
  part,
  onAnimationIteration,
}: {
  part: keyof typeof STAR_PART_CLASS;
  onAnimationIteration?: AnimationEventHandler<HTMLSpanElement>;
}) {
  return (
    <span className={`star-part ${STAR_PART_CLASS[part]}`} onAnimationIteration={onAnimationIteration}>
      <span className="star-inner">
        <RunningSparklePart part={part} size={14} />
      </span>
    </span>
  );
}

function SparkleDone({ still }: { still: boolean }) {
  return <Check size={14} strokeWidth={2.5} aria-hidden className={cn('shrink-0', !still && 'status-done-check')} />;
}

function SparkleIndicator({ phase, still }: { phase: Exclude<RunningIndicatorPhase, 'done'>; still: boolean }) {
  const target = STAR_MOTION[phase];
  const [motion, setMotion] = useState(target);
  useEffect(() => {
    if (still) setMotion(target);
  }, [still, target]);
  const waitingToSwitch = !still && motion !== target;
  const handleMainIteration: AnimationEventHandler<HTMLSpanElement> = (event) => {
    if (event.target === event.currentTarget) setMotion(target);
  };

  return (
    <span
      aria-hidden
      className={cn('relative inline-block h-[14px] w-[14px] shrink-0', !still && `star-${motion}`)}
      style={{ contain: 'layout style' }}
    >
      <StarPart part="main" onAnimationIteration={waitingToSwitch ? handleMainIteration : undefined} />
      <StarPart part="sparkA" />
      <StarPart part="sparkB" />
    </span>
  );
}

interface OrbParams {
  spin: number;
  breathe: number;
  wave: number;
  scan: number;
  band: number;
  twist: number;
  twinkle: number;
  pulse: number;
  squash: number;
  dim: number;
}

const ORB_BASE: OrbParams = {
  spin: 0.8, breathe: 0.03, wave: 0, scan: 0, band: 0, twist: 0, twinkle: 0, pulse: 0, squash: 0, dim: 1,
};

const ORB_PARAMS: Record<RunningIndicatorPhase, OrbParams> = {
  thinking: { ...ORB_BASE, spin: 0.7, breathe: 0.08 },
  writing: { ...ORB_BASE, spin: 1.5, wave: 0.16 },
  tool: { ...ORB_BASE, spin: 1.2, band: 1 },
  searching: { ...ORB_BASE, spin: 0.9, scan: 1 },
  editing: { ...ORB_BASE, spin: 1, twist: 1.1 },
  image: { ...ORB_BASE, spin: 0.9, twinkle: 1 },
  delegating: { ...ORB_BASE, spin: 1, pulse: 1 },
  compacting: { ...ORB_BASE, spin: 2.2, squash: 0.32 },
  waiting: { ...ORB_BASE, spin: 0.35, breathe: 0.06, dim: 0.78 },
  background: { ...ORB_BASE, spin: 0.5, band: 0.5, dim: 0.85 },
  done: { ...ORB_BASE, spin: 0.2, breathe: 0 },
};

const ORB_KEYS = Object.keys(ORB_BASE) as (keyof OrbParams)[];
const ORB_EASE_SECONDS = 0.5;
const ORB_SIZE = 24;
const ORB_RADIUS = 9;
const ORB_DOT_RADIUS = 0.85;
const ORB_TILT = 0.42;
const ORB_POINTS = createSpherePoints(7);

interface SpherePoint {
  x: number;
  y: number;
  z: number;
  lat: number;
  seed: number;
}

function createSpherePoints(rows: number): SpherePoint[] {
  const points: SpherePoint[] = [];
  const equatorCount = Math.round(rows * 2.2);
  for (let row = 0; row < rows; row += 1) {
    const lat = -Math.PI / 2 + (Math.PI * (row + 0.5)) / rows;
    const ring = Math.cos(lat);
    const count = Math.max(3, Math.round(equatorCount * ring));
    for (let i = 0; i < count; i += 1) {
      const angle = ((i + (row % 2) * 0.5) / count) * Math.PI * 2;
      points.push({
        x: Math.cos(angle) * ring,
        y: Math.sin(lat),
        z: Math.sin(angle) * ring,
        lat,
        seed: (points.length * 0.618034) % 1,
      });
    }
  }
  return points;
}

const ORB_FLOW_SPEED = 0.5;
const ORB_RAMP_SIZE = 48;

const orbDots = ORB_POINTS.map(() => ({ x: 0, y: 0, z: 0, r: 0, a: 0 }));
const orbOrder = ORB_POINTS.map((_, i) => i);

function drawOrb(
  ctx: CanvasRenderingContext2D,
  params: OrbParams,
  flare: number,
  time: number,
  rotation: number,
  ramp: readonly string[],
): void {
  const center = ORB_SIZE / 2;
  const cosTilt = Math.cos(ORB_TILT);
  const sinTilt = Math.sin(ORB_TILT);
  const scanAt = Math.sin(time * 1.8) * 1.2;
  const bandAt = Math.sin(time * 1.6) * 0.75;
  const pulseAt = ((time * 0.7) % 1) * 2.4 - 1.2;
  const highlightWeight = Math.min(1, params.scan + params.band + params.pulse + params.twinkle);
  const squash = 1 - params.squash * (0.5 + 0.5 * Math.sin(time * 4));

  ORB_POINTS.forEach((point, i) => {
    const angle = rotation + params.twist * point.y * Math.sin(time * 1.3) * 1.2;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const x1 = point.x * cos + point.z * sin;
    const z1 = -point.x * sin + point.z * cos;
    const y1 = point.y * squash;
    const y2 = y1 * cosTilt - z1 * sinTilt;
    const z2 = y1 * sinTilt + z1 * cosTilt;
    const radial =
      (1 + params.breathe * Math.sin(time * 2.2) + params.wave * Math.sin(point.lat * 4 - time * 5)) *
      (1 + 0.06 * flare);
    const depth = (z2 + 1) / 2;
    const viewLongitude = Math.atan2(x1, z1);
    const emphasis =
      params.scan * Math.exp(-((viewLongitude - scanAt) ** 2) / 0.06) * (z1 > 0 ? 1 : 0.3) +
      params.band * Math.exp(-((y2 - bandAt) ** 2) / 0.02) +
      params.pulse * Math.exp(-((point.y - pulseAt) ** 2) / 0.03) +
      params.twinkle * Math.max(0, Math.sin(time * 3.1 + point.seed * 40)) ** 4;
    const alpha =
      (0.18 + 0.82 * depth ** 1.4) * params.dim * (1 - 0.45 * highlightWeight) +
      0.75 * emphasis * (0.35 + 0.65 * depth) +
      0.4 * flare * (0.4 + 0.6 * depth);
    const dot = orbDots[i];
    dot.x = center + x1 * ORB_RADIUS * radial;
    dot.y = center - y2 * ORB_RADIUS * radial;
    dot.z = z2;
    dot.r = ORB_DOT_RADIUS * (0.55 + 0.45 * depth) * (1 + 0.45 * Math.min(emphasis, 1)) * (1 + 0.3 * flare);
    dot.a = Math.min(1, Math.max(0, alpha));
  });
  orbOrder.sort((a, b) => orbDots[a].z - orbDots[b].z);

  ctx.clearRect(0, 0, ORB_SIZE, ORB_SIZE);
  const axis = Math.PI / 4 + Math.sin(time * ORB_FLOW_SPEED) * (Math.PI / 6);
  const axisX = Math.cos(axis);
  const axisY = Math.sin(axis);
  const span = ORB_RADIUS * 2.2;
  for (const index of orbOrder) {
    const dot = orbDots[index];
    if (dot.a < 0.02) continue;
    const along = (dot.x - center) * axisX + (center - dot.y) * axisY;
    const t = Math.min(1, Math.max(0, 0.5 - along / span));
    ctx.fillStyle = ramp[Math.round(t * (ramp.length - 1))];
    ctx.globalAlpha = dot.a;
    ctx.beginPath();
    ctx.arc(dot.x, dot.y, dot.r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

const ORB_DONE_RISE_SECONDS = 0.35;
const ORB_DONE_PEAK = 0.7;
const ORB_DONE_DECAY_SECONDS = 0.5;
function orbDoneFlare(elapsed: number): number {
  if (elapsed <= 0) return 0;
  if (elapsed < ORB_DONE_RISE_SECONDS) {
    const t = elapsed / ORB_DONE_RISE_SECONDS;
    return ORB_DONE_PEAK * t * t * (3 - 2 * t);
  }
  return ORB_DONE_PEAK * Math.exp(-(elapsed - ORB_DONE_RISE_SECONDS) / ORB_DONE_DECAY_SECONDS);
}

function OrbIndicator({ phase, still }: { phase: RunningIndicatorPhase; still: boolean }) {
  const isDark = useIsDarkMode();
  const { color } = useOrbColorPreference();
  const { ramp, glow } = useMemo(() => {
    const stops = resolveOrbStops(color, isDark);
    return { ramp: orbColorRamp(stops, ORB_RAMP_SIZE), glow: orbGlow(stops, isDark) };
  }, [color, isDark]);
  const rampRef = useRef(ramp);
  rampRef.current = ramp;
  const renderRef = useRef<(() => void) | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const targetRef = useRef(ORB_PARAMS[phase]);
  const currentRef = useRef<OrbParams>({ ...ORB_PARAMS[phase] });
  const clockRef = useRef({ time: 0, rotation: 0 });
  targetRef.current = ORB_PARAMS[phase];
  const doneAtRef = useRef<number | null>(null);
  useEffect(() => {
    doneAtRef.current = phase === 'done' ? clockRef.current.time : null;
  }, [phase]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = ORB_SIZE * dpr;
    canvas.height = ORB_SIZE * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const render = () => {
      const done = doneAtRef.current;
      const flare = done === null ? 0 : orbDoneFlare(clockRef.current.time - done);
      drawOrb(ctx, currentRef.current, flare, clockRef.current.time, clockRef.current.rotation, rampRef.current);
    };
    renderRef.current = render;
    if (still) {
      currentRef.current = { ...targetRef.current };
      render();
      return;
    }

    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const current = currentRef.current;
      const target = targetRef.current;
      const k = 1 - Math.exp(-dt / ORB_EASE_SECONDS);
      for (const key of ORB_KEYS) current[key] += (target[key] - current[key]) * k;
      clockRef.current.time += dt;
      clockRef.current.rotation += current.spin * dt;
      render();
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [still]);

  useEffect(() => {
    if (still) renderRef.current?.();
  }, [still, ramp]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      className="-my-[5px] block shrink-0"
      style={{ width: ORB_SIZE, height: ORB_SIZE, filter: glow }}
    />
  );
}

interface CatClip {
  src: string;
  width: number;
  height: number;
  delays: readonly number[];
  anchorX: number;
  footFromBottom: number;
  frames?: readonly number[];
  stripFrames?: number;
}

const CAT_IDLE: CatClip = {
  src: catIdle,
  width: 23,
  height: 22,
  delays: [
    400, 150, 150, 150, 150, 150, 150, 150, 400, 150, 150, 150, 150, 150, 150, 150, 160, 50, 90, 50, 120, 150, 150,
    150, 150, 150, 150, 150,
  ],
  anchorX: 12.5,
  footFromBottom: 0,
};
const CAT_DONE: CatClip = { ...CAT_IDLE, frames: [0, 17, 18], delays: [160, 140, 100], stripFrames: CAT_IDLE.delays.length };
const CAT_GROOM: CatClip = {
  src: catGroom,
  width: 23,
  height: 22,
  delays: [300, 150, 150, 150, 150, 150, 150, 150, 150, 150, 150, 150, 150, 240],
  anchorX: 12.5,
  footFromBottom: 0,
};
const CAT_STRETCH: CatClip = {
  src: catStretch,
  width: 26,
  height: 24,
  delays: [150, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 150, 200, 150, 150, 150, 150, 150, 150, 150],
  anchorX: 12.5,
  footFromBottom: 1,
};
const CAT_RUN: CatClip = {
  src: catRun,
  width: 32,
  height: 23,
  delays: [100, 100, 100, 100],
  anchorX: 16,
  footFromBottom: 0,
};

type CatAction = 'groom' | 'stretch';
type CatMode = 'idle' | 'run' | 'done' | CatAction;

const CAT_MODE: Record<RunningIndicatorPhase, CatMode> = {
  thinking: 'idle',
  writing: 'run',
  tool: 'run',
  searching: 'run',
  editing: 'run',
  image: 'run',
  delegating: 'run',
  compacting: 'stretch',
  waiting: 'groom',
  background: 'stretch',
  done: 'done',
};

const CAT_ACTION_CLIP: Record<CatAction, CatClip> = { groom: CAT_GROOM, stretch: CAT_STRETCH };

const CAT_ACTION_INTERVAL_MS = 12_000;

const CAT_SLOT_WIDTH = 32;
const CAT_FOOT_DROP = 4;

const noop = () => {};

function useCatPlayback(mode: CatMode, still: boolean): { clip: CatClip; once: boolean; playId: number; onDone: () => void } {
  const lastPlayedRef = useRef<Record<CatAction, number>>({ groom: -Infinity, stretch: -Infinity });
  const [playing, setPlaying] = useState<{ action: CatAction; id: number } | null>(null);
  const [wakeTick, setWakeTick] = useState(0);
  const action = mode === 'groom' || mode === 'stretch' ? mode : null;

  useEffect(() => {
    setPlaying(null);
    if (still || !action) return;
    const wait = Math.max(0, lastPlayedRef.current[action] + CAT_ACTION_INTERVAL_MS - Date.now());
    const timer = setTimeout(() => {
      lastPlayedRef.current[action] = Date.now();
      setPlaying({ action, id: Date.now() });
    }, wait);
    return () => clearTimeout(timer);
  }, [action, still, wakeTick]);

  const onDone = () => {
    setPlaying(null);
    setWakeTick((n) => n + 1);
  };

  if (mode === 'done') return { clip: CAT_DONE, once: true, playId: -1, onDone: noop };
  if (playing && playing.action === action) {
    return { clip: CAT_ACTION_CLIP[playing.action], once: true, playId: playing.id, onDone };
  }
  return { clip: mode === 'run' ? CAT_RUN : CAT_IDLE, once: false, playId: 0, onDone };
}

function CatStrip({ clip, once, still, onDone }: { clip: CatClip; once: boolean; still: boolean; onDone: () => void }) {
  const stripRef = useRef<HTMLImageElement>(null);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    const strip = stripRef.current;
    if (!strip || still || typeof strip.animate !== 'function') return;
    const total = clip.delays.reduce((sum, ms) => sum + ms, 0);
    let at = 0;
    const frameAt = (i: number) => clip.frames?.[i] ?? i;
    const keyframes: Keyframe[] = clip.delays.map((ms, i) => {
      const frame = { offset: at / total, transform: `translateX(${-frameAt(i) * clip.width}px)`, easing: 'step-end' };
      at += ms;
      return frame;
    });
    keyframes.push({ offset: 1, transform: `translateX(${-frameAt(clip.delays.length - 1) * clip.width}px)` });
    const animation = strip.animate(keyframes, {
      duration: total,
      iterations: once ? 1 : Infinity,
      fill: 'forwards',
    });
    if (once) animation.onfinish = () => onDoneRef.current();
    return () => animation.cancel();
  }, [clip, once, still]);

  return (
    <img
      ref={stripRef}
      src={clip.src}
      alt=""
      draggable={false}
      width={clip.width * (clip.stripFrames ?? clip.delays.length)}
      height={clip.height}
      style={{ position: 'absolute', left: 0, top: 0, maxWidth: 'none', imageRendering: 'pixelated' }}
    />
  );
}

function CatIndicator({ phase, still }: { phase: RunningIndicatorPhase; still: boolean }) {
  const { clip, once, playId, onDone } = useCatPlayback(CAT_MODE[phase], still);
  const shown = still ? CAT_IDLE : clip;
  const boxStyle: CSSProperties = {
    position: 'absolute',
    bottom: -(CAT_FOOT_DROP + shown.footFromBottom),
    left: Math.round(CAT_SLOT_WIDTH / 2 - shown.anchorX),
    width: shown.width,
    height: shown.height,
    overflow: 'hidden',
  };
  return (
    <span aria-hidden className="relative inline-block h-[14px] shrink-0" style={{ width: CAT_SLOT_WIDTH }}>
      <span style={boxStyle}>
        <CatStrip key={`${shown.src}-${playId}`} clip={shown} once={once} still={still} onDone={onDone} />
      </span>
    </span>
  );
}

type MatrixPattern = 'rings' | 'type' | 'snake' | 'scan' | 'sparks' | 'squeeze' | 'sonar' | 'orbit' | 'check';

const MATRIX_PATTERN: Record<RunningIndicatorPhase, MatrixPattern> = {
  thinking: 'rings',
  writing: 'type',
  tool: 'snake',
  searching: 'scan',
  editing: 'snake',
  image: 'sparks',
  delegating: 'snake',
  compacting: 'squeeze',
  waiting: 'sonar',
  background: 'orbit',
  done: 'check',
};

const MATRIX_AFTERGLOW: Record<MatrixPattern, number> = {
  rings: 0.2,
  type: 0.15,
  snake: 0.35,
  scan: 0.25,
  sparks: 0.38,
  squeeze: 0.12,
  sonar: 0.15,
  orbit: 0.5,
  check: 0.17,
};

const MATRIX_GRID = 7;
const MATRIX_CELLS = MATRIX_GRID * MATRIX_GRID;
const MATRIX_MID = 3;
const MATRIX_SIZE = 20;
const MATRIX_PITCH = 2.6;
const MATRIX_DOT = 2.1;
const MATRIX_INSET = (MATRIX_SIZE - ((MATRIX_GRID - 1) * MATRIX_PITCH + MATRIX_DOT)) / 2;
const MATRIX_BASE_ALPHA = { dark: 0.13, light: 0.07 };

const MATRIX_OUTER_RING: readonly number[] = (() => {
  const last = MATRIX_GRID - 1;
  const ring: number[] = [];
  for (let c = 0; c < last; c += 1) ring.push(c);
  for (let r = 0; r < last; r += 1) ring.push(r * MATRIX_GRID + last);
  for (let c = last; c > 0; c -= 1) ring.push(last * MATRIX_GRID + c);
  for (let r = last; r > 0; r -= 1) ring.push(r * MATRIX_GRID);
  return ring;
})();

const cellAt = (col: number, row: number) => row * MATRIX_GRID + col;
const colOf = (i: number) => i % MATRIX_GRID;
const rowOf = (i: number) => Math.floor(i / MATRIX_GRID);
const inGrid = (col: number, row: number) => col >= 0 && col < MATRIX_GRID && row >= 0 && row < MATRIX_GRID;

const MATRIX_CHECK: readonly number[] = [
  [0, 3], [1, 4], [2, 5], [3, 4], [4, 3], [5, 2], [6, 1],
].map(([col, row]) => cellAt(col, row));

function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PLUS_DIRECTIONS: readonly (readonly [number, number])[] = [[1, 0], [0, 1], [-1, 0], [0, -1]];

interface MatrixEngine {
  advance(dt: number, pattern: MatrixPattern): void;
  draw(ctx: CanvasRenderingContext2D, color: string, isDark: boolean): void;
}

function createMatrixEngine(): MatrixEngine {
  const level = new Float32Array(MATRIX_CELLS);
  const target = new Float32Array(MATRIX_CELLS);
  let pattern: MatrixPattern | null = null;
  let clock = 0;
  let step = -1;
  let random = createRandom(1);
  const snake = { col: MATRIX_MID, row: MATRIX_MID, dir: 0, foodCol: 0, foodRow: 0, ateAt: -1 };
  let hits: number[] = [];

  const lift = (i: number, value: number, into = target) => {
    if (value > into[i]) into[i] = value;
  };
  const pageMask = (pass: number): boolean[] => {
    const words = createRandom(pass + 7);
    return Array.from({ length: MATRIX_CELLS }, () => words() < 0.78);
  };
  const ripple = (col: number, row: number, radius: number, strength: number) => {
    if (strength <= 0) return;
    for (let i = 0; i < MATRIX_CELLS; i += 1) {
      const d = Math.hypot(colOf(i) - col, rowOf(i) - row);
      lift(i, strength * Math.max(0, 1 - Math.abs(d - radius) / 0.75));
    }
  };
  const star = (col: number, row: number, peak: number, into = target) => {
    lift(cellAt(col, row), peak, into);
    for (const [dc, dr] of PLUS_DIRECTIONS) {
      if (inGrid(col + dc, row + dr)) lift(cellAt(col + dc, row + dr), peak * 0.4, into);
    }
  };

  const placeFood = () => {
    do {
      snake.foodCol = Math.floor(random() * MATRIX_GRID);
      snake.foodRow = Math.floor(random() * MATRIX_GRID);
    } while (Math.abs(snake.foodCol - snake.col) + Math.abs(snake.foodRow - snake.row) < 3);
  };

  const moveSnake = () => {
    const options = PLUS_DIRECTIONS.map((_, i) => i).filter(
      (i) => i !== (snake.dir + 2) % 4 && inGrid(snake.col + PLUS_DIRECTIONS[i][0], snake.row + PLUS_DIRECTIONS[i][1]),
    );
    const closer = options.filter((i) => {
      const [dc, dr] = PLUS_DIRECTIONS[i];
      return Math.abs(snake.foodCol - snake.col - dc) + Math.abs(snake.foodRow - snake.row - dr) <
        Math.abs(snake.foodCol - snake.col) + Math.abs(snake.foodRow - snake.row);
    });
    const pool = closer.length > 0 && random() < 0.7 ? closer : options;
    snake.dir = pool.includes(snake.dir) && random() < 0.5 ? snake.dir : pool[Math.floor(random() * pool.length)];
    snake.col += PLUS_DIRECTIONS[snake.dir][0];
    snake.row += PLUS_DIRECTIONS[snake.dir][1];
    if (snake.col === snake.foodCol && snake.row === snake.foodRow) {
      snake.ateAt = clock;
      placeFood();
    }
  };

  const fillTarget = () => {
    target.fill(0);
    switch (pattern) {
      case 'rings': {
        const s = Math.floor(clock / 0.17) % 7;
        if (s === 3) {
          star(MATRIX_MID, MATRIX_MID, 1.7);
          break;
        }
        const ring = s < 3 ? MATRIX_MID - s : s - 3;
        const value = s < 3 ? 1 : 0.45 - (s - 4) * 0.1;
        for (let i = 0; i < MATRIX_CELLS; i += 1) {
          if (Math.max(Math.abs(colOf(i) - MATRIX_MID), Math.abs(rowOf(i) - MATRIX_MID)) === ring) lift(i, value);
        }
        break;
      }
      case 'type': {
        const s = Math.floor(clock / 0.08);
        const span = MATRIX_CELLS + 4;
        const pass = Math.floor(s / span);
        const cursor = s % span;
        const words = pageMask(pass);
        const page = cursor < MATRIX_CELLS ? 0.5 : 1;
        const carrying = cursor < 12 ? 0.45 * (1 - cursor / 12) : 0;
        if (carrying > 0) {
          const previous = pageMask(pass - 1);
          for (let i = 0; i < MATRIX_CELLS; i += 1) if (previous[i]) lift(i, carrying);
        }
        for (let i = 0; i < Math.min(cursor, MATRIX_CELLS); i += 1) if (words[i]) lift(i, page);
        if (cursor < MATRIX_CELLS) lift(cursor, 1.4);
        break;
      }
      case 'snake': {
        const s = Math.floor(clock / 0.12);
        while (step < s) {
          moveSnake();
          step += 1;
        }
        lift(cellAt(snake.foodCol, snake.foodRow), Math.floor(clock / 0.24) % 2 === 0 ? 0.75 : 0.3);
        lift(cellAt(snake.col, snake.row), 1.4);
        const sinceEat = snake.ateAt < 0 ? Infinity : clock - snake.ateAt;
        if (sinceEat < 0.32) ripple(snake.col, snake.row, sinceEat * 7, 1.2 * (1 - sinceEat / 0.32));
        break;
      }
      case 'scan': {
        const s = Math.floor(clock / 0.13);
        const sweep = (MATRIX_GRID - 1) * 2;
        if (s !== step) {
          if (s % sweep === 0 || hits.length === 0) {
            hits = Array.from({ length: 3 }, () => Math.floor(random() * MATRIX_CELLS));
          }
          step = s;
        }
        const k = s % sweep;
        const col = k < MATRIX_GRID ? k : sweep - k;
        for (let row = 0; row < MATRIX_GRID; row += 1) lift(cellAt(col, row), 0.9);
        for (const hit of hits) if (colOf(hit) === col) star(col, rowOf(hit), 1.7);
        break;
      }
      case 'sparks': {
        const s = Math.floor(clock / 0.15);
        while (step < s) {
          step += 1;
          star(Math.floor(random() * MATRIX_GRID), Math.floor(random() * MATRIX_GRID), 1.6, level);
        }
        break;
      }
      case 'squeeze': {
        const s = Math.floor(clock / 0.18) % 7;
        const offset = s <= MATRIX_MID ? s : 6 - s;
        const value = s === MATRIX_MID ? 1.6 : 1;
        for (let col = 0; col < MATRIX_GRID; col += 1) {
          lift(cellAt(col, offset), value);
          lift(cellAt(col, MATRIX_GRID - 1 - offset), value);
          if (s === MATRIX_MID) {
            lift(cellAt(col, MATRIX_MID - 1), 0.35);
            lift(cellAt(col, MATRIX_MID + 1), 0.35);
          }
        }
        break;
      }
      case 'sonar': {
        const period = 2.4;
        const t = (clock % period) / period;
        const breath = 0.5 - 0.5 * Math.cos(t * Math.PI * 2);
        star(MATRIX_MID, MATRIX_MID, 0.7 + 0.9 * breath);
        ripple(MATRIX_MID, MATRIX_MID, 0.8 + t * 3.9, 1.0 * (1 - t * 0.85));
        break;
      }
      case 'orbit': {
        const ring = MATRIX_OUTER_RING.length;
        const s = Math.floor(clock / 0.2) % ring;
        lift(MATRIX_OUTER_RING[s], 1.15);
        lift(MATRIX_OUTER_RING[(s + ring / 2) % ring], 0.55);
        break;
      }
      case 'check': {
        const drawn = Math.min(MATRIX_CHECK.length, Math.floor(clock / 0.05) + 1);
        for (let i = 0; i < drawn; i += 1) lift(MATRIX_CHECK[i], 1 + 0.6 * Math.max(0, 1 - (clock - i * 0.05) / 0.2));
        const burst = (clock - 0.35) / 0.5;
        if (burst > 0 && burst < 1) ripple(3, 3.5, 0.6 + burst * 4.2, 0.9 * (1 - burst));
        const shine = (clock - 0.5) / 0.055;
        for (let i = 0; i < MATRIX_CHECK.length; i += 1) {
          const glow = 0.8 * Math.max(0, 1 - Math.abs(shine - i) / 1.5);
          if (glow > 0) lift(MATRIX_CHECK[i], 1 + glow);
        }
        break;
      }
      default:
        break;
    }
  };

  return {
    advance(dt, next) {
      if (next !== pattern) {
        pattern = next;
        clock = 0;
        step = -1;
        random = createRandom(1);
        hits = [];
        if (next === 'snake') {
          Object.assign(snake, { col: MATRIX_MID, row: MATRIX_MID, dir: 0, ateAt: -1 });
          placeFood();
        }
      } else {
        clock += dt;
      }
      const fade = Math.exp(-dt / MATRIX_AFTERGLOW[next]);
      for (let i = 0; i < MATRIX_CELLS; i += 1) level[i] *= fade;
      fillTarget();
      for (let i = 0; i < MATRIX_CELLS; i += 1) level[i] = Math.max(level[i], target[i]);
    },
    draw(ctx, color, isDark) {
      const dot = (i: number, alpha: number, grow = 0, radius = 0.7) => {
        ctx.globalAlpha = alpha;
        ctx.beginPath();
        ctx.roundRect(
          MATRIX_INSET + colOf(i) * MATRIX_PITCH - grow,
          MATRIX_INSET + rowOf(i) * MATRIX_PITCH - grow,
          MATRIX_DOT + grow * 2,
          MATRIX_DOT + grow * 2,
          radius,
        );
        ctx.fill();
      };
      ctx.clearRect(0, 0, MATRIX_SIZE, MATRIX_SIZE);
      ctx.fillStyle = color;
      const base = isDark ? MATRIX_BASE_ALPHA.dark : MATRIX_BASE_ALPHA.light;
      for (let i = 0; i < MATRIX_CELLS; i += 1) {
        const over = Math.min(1, Math.max(0, level[i] - 1));
        const alpha = isDark ? 0.3 * Math.min(1, Math.max(0, (level[i] - 0.55) / 0.45)) + 0.3 * over : 0.2 * over;
        if (alpha > 0.01) dot(i, Math.min(0.6, alpha), isDark ? 0.8 + 1.1 * over : 0.5 + 0.4 * over, 1.6);
      }
      for (let i = 0; i < MATRIX_CELLS; i += 1) dot(i, base + (1 - base) * Math.min(1, level[i]));
      if (isDark) {
        ctx.globalCompositeOperation = 'lighter';
        for (let i = 0; i < MATRIX_CELLS; i += 1) {
          if (level[i] > 1.02) dot(i, 0.75 * Math.min(1, (level[i] - 1) / 0.6));
        }
        ctx.globalCompositeOperation = 'source-over';
      }
    },
  };
}

const MATRIX_STILL_SECONDS = 1.5;

function MatrixIndicator({ phase, still }: { phase: RunningIndicatorPhase; still: boolean }) {
  const isDark = useIsDarkMode();
  const { color: colorChoice } = useMatrixColorPreference();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const patternRef = useRef(MATRIX_PATTERN[phase]);
  patternRef.current = MATRIX_PATTERN[phase];
  const engineRef = useRef<MatrixEngine | null>(null);
  engineRef.current ??= createMatrixEngine();
  const colorRef = useRef('');
  const isDarkRef = useRef(isDark);
  isDarkRef.current = isDark;
  const renderStillRef = useRef<(() => void) | null>(null);
  const stillPhase = still ? phase : null;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    colorRef.current = resolveAccentColor(colorChoice, isDark) ?? getComputedStyle(canvas).color;
    renderStillRef.current?.();
  }, [colorChoice, isDark]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = MATRIX_SIZE * dpr;
    canvas.height = MATRIX_SIZE * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (still) {
      const engine = createMatrixEngine();
      for (let t = 0; t < MATRIX_STILL_SECONDS; t += 1 / 60) engine.advance(1 / 60, patternRef.current);
      const render = () => engine.draw(ctx, colorRef.current, isDarkRef.current);
      renderStillRef.current = render;
      render();
      return () => {
        renderStillRef.current = null;
      };
    }

    const engine = engineRef.current!;
    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      engine.advance(dt, patternRef.current);
      engine.draw(ctx, colorRef.current, isDarkRef.current);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [still, stillPhase]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      className="-my-[3px] block shrink-0 text-[var(--status-bar-accent)]"
      style={{ width: MATRIX_SIZE, height: MATRIX_SIZE }}
    />
  );
}

export function RunningIndicator({
  variant,
  phase,
  reducedMotion,
}: {
  variant: RunningIndicatorStyle;
  phase: RunningIndicatorPhase;
  reducedMotion: boolean;
}) {
  const appHidden = useAppHidden();
  const heldPhase = useHeldPhase(phase);
  const still = reducedMotion || appHidden;
  if (variant === 'ink') return <InkIndicator phase={heldPhase} still={still} />;
  if (variant === 'orb') return <OrbIndicator phase={heldPhase} still={still} />;
  if (variant === 'matrix') return <MatrixIndicator phase={heldPhase} still={still} />;
  if (variant === 'cat') return <CatIndicator phase={heldPhase} still={still} />;
  if (heldPhase === 'done') return <SparkleDone still={reducedMotion} />;
  return <SparkleIndicator phase={heldPhase} still={reducedMotion} />;
}
