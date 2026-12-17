import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Animated, { Easing, cancelAnimation, useAnimatedProps, useAnimatedStyle, useSharedValue, withDelay, withTiming } from 'react-native-reanimated';
import { Path } from 'react-native-svg';
import { getCachedReduceMotionEnabled } from '@/hooks/useReduceMotion';

const MAC_WELL = 34;
export const TUBE_STAGGER = 0.06;
const RISE_SECONDS = 0.9;
const ARRIVAL = 0.5;
const SLOSH_TILT = 5;
const RISE_SHIVER = 0.3;
const RISE_ROCK = 1.1;
const RISE_ROCK_PERIOD = 0.34;
const SLOSH_SECONDS = 4.6;
const WAVE_PERIOD = 3.6;
const COUNT_FRAME_MS = 1000 / 30;
const TAU = 2 * Math.PI;

const between = (min: number, max: number) => min + Math.random() * (max - min);
export const randomSlosh = () => ({
  direction: Math.random() < 0.5 ? 1 : -1, strength: between(0.8, 1.15), period: between(0.82, 1.12),
  decay: between(1, 1.5), secondRatio: between(0.18, 0.4), secondPeriodRatio: between(0.4, 0.55),
  arrivalShift: between(-0.06, 0.08),
});
type Slosh = ReturnType<typeof randomSlosh>;

function fillCurve(x: number): number {
  'worklet';
  const bezier = (t: number, p1: number, p2: number) => 3 * (1 - t) ** 2 * t * p1 + 3 * (1 - t) * t ** 2 * p2 + t ** 3;
  let t = x;
  for (let pass = 0; pass < 6; pass++) {
    const slope = 3 * (1 - t) ** 2 * 0.22 + 6 * (1 - t) * t * (0.36 - 0.22) + 3 * t ** 2 * (1 - 0.36);
    if (slope < 1e-6) break;
    t = Math.max(0, Math.min(1, t - (bezier(t, 0.22, 0.36) - x) / slope));
  }
  return bezier(t, 1, 1);
}

type Well = { x: number; bottom: number; width: number; level: number; fraction: number; phase: number };

export function openingLiquid(t: number, well: Well, slosh: Slosh): string {
  'worklet';
  const height = well.level * fillCurve(Math.max(0, Math.min(1, t / RISE_SECONDS)));
  if (height <= 0) return 'M0 0';
  const arrival = ARRIVAL + slosh.arrivalShift;
  let ripple = 0;
  let tilt = 0;
  let second = 0;
  if (t < arrival) {
    tilt = RISE_ROCK * (0.5 + 0.5 * well.fraction) * Math.sin(Math.PI * t / arrival) * Math.sin(TAU * t / RISE_ROCK_PERIOD) * slosh.direction;
    ripple = RISE_SHIVER;
  } else if (t < arrival + SLOSH_SECONDS) {
    const s = t - arrival;
    const momentum = Math.max(0.04, well.fraction ** 1.5);
    tilt = slosh.direction * slosh.strength * SLOSH_TILT * momentum * Math.exp(-s / slosh.decay) * Math.sin(TAU * s / slosh.period);
    second = -slosh.direction * slosh.secondRatio * SLOSH_TILT * momentum
      * Math.exp(-s / (slosh.decay * 0.7)) * Math.sin(TAU * s / (slosh.period * slosh.secondPeriodRatio));
    ripple = RISE_SHIVER * Math.exp(-s / 0.6);
  }
  const scale = well.width / MAC_WELL;
  const amp = Math.min(ripple * scale, height / 4);
  const k = TAU / (well.width * 1.35);
  const phase = t * TAU / WAVE_PERIOD + well.phase;
  const top = well.bottom - height;
  const y = (x: number) => {
    const u = x / well.width;
    const wave = 0.65 * Math.sin(k * x + phase) + 0.35 * Math.sin(1.7 * k * x - 1.3 * phase);
    return top + amp * (1 + wave) - scale * (tilt * (1 - 2 * u) + second * Math.cos(TAU * u));
  };
  const n = (value: number) => value.toFixed(2);
  const corner = Math.min(4, height / 2, well.width / 4);
  const floor = n(well.bottom + 4);
  const left = well.x;
  const right = well.x + well.width;
  let d = `M${n(left)} ${floor}L${n(left)} ${n(y(0) + corner)}Q${n(left)} ${n(y(0))} ${n(left + corner)} ${n(y(corner))}`;
  for (let step = 1; step < 16; step++) {
    const x = corner + (well.width - 2 * corner) * step / 16;
    d += `L${n(left + x)} ${n(y(x))}`;
  }
  return `${d}L${n(right - corner)} ${n(y(well.width - corner))}Q${n(right)} ${n(y(well.width))} ${n(right)} ${n(y(well.width) + corner)}L${n(right)} ${floor}Z`;
}

export function useOpeningMotion(): boolean {
  return useState(() => getCachedReduceMotionEnabled() === false)[0];
}

const AnimatedPath = Animated.createAnimatedComponent(Path);

type LiquidProps = { level: number; index: number; fill: string; fillOpacity: number; ready?: boolean };

export function AndroidOpeningLiquid({ level, index, fill, fillOpacity, ready = true }: LiquidProps) {
  const progress = useSharedValue(0);
  useEffect(() => {
    if (!ready) return;
    progress.value = withDelay(index * TUBE_STAGGER * 1000,
      withTiming(1, { duration: RISE_SECONDS * 1000, easing: Easing.bezier(0.22, 1, 0.36, 1) }));
    return () => cancelAnimation(progress);
  }, [progress, ready, index]);
  const rise = useAnimatedStyle(() => ({ transform: [{ translateY: level * (1 - progress.value) }] }));
  const radius = Math.min(4, level / 2);
  return <Animated.View style={[{
    position: 'absolute', bottom: 0, left: 0, right: 0, height: level, backgroundColor: fill, opacity: fillOpacity,
    borderTopLeftRadius: radius, borderTopRightRadius: radius,
  }, rise]} />;
}

export function OpeningLiquid({ x, bottom, width, level, fraction, index, fill, fillOpacity, ready = true }: LiquidProps & {
  x: number; bottom: number; width: number; fraction: number;
}) {
  const [slosh] = useState(randomSlosh);
  const clock = useSharedValue(0);
  useEffect(() => {
    if (!ready) return;
    const seconds = index * TUBE_STAGGER + ARRIVAL + 0.1 + SLOSH_SECONDS;
    clock.value = withTiming(seconds, { duration: seconds * 1000, easing: Easing.linear });
    return () => cancelAnimation(clock);
  }, [clock, index, ready]);
  const animatedProps = useAnimatedProps(() => ({
    d: openingLiquid(clock.value - index * TUBE_STAGGER, { x, bottom, width, level, fraction, phase: index * 1.3 }, slosh),
  }));
  return <AnimatedPath animatedProps={animatedProps} fill={fill} fillOpacity={fillOpacity} />;
}

const NUMBER_TEXT = /^(\D*)(\d(?:[\s\S]*\d)?)(\D*)$/;

const samples = new Map<string, string>();
const formats = new Map<string, Intl.NumberFormat>();

function cached<T>(cache: Map<string, T>, key: string, create: () => T): T {
  const existing = cache.get(key);
  if (existing !== undefined) return existing;
  const value = create();
  if (cache.size >= 64) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
  return value;
}

function readNumber(core: string, locale: string): ((value: number) => string) & { value: number } | null {
  const sample = /^12(\D?)345(\D)6$/.exec(cached(samples, locale, () => new Intl.NumberFormat(locale).format(12345.6)));
  if (!sample) return null;
  const [, group = '', decimal = '.'] = sample;
  const [whole = '', fraction = '', extra] = core.split(decimal);
  if (extra !== undefined) return null;
  const digits = group ? whole.split(group).join('') : whole;
  if (!/^\d+$/.test(digits) || !/^\d*$/.test(fraction)) return null;
  const useGrouping = !!group && whole.includes(group);
  const format = cached(formats, `${locale}:${fraction.length}:${useGrouping}`, () => new Intl.NumberFormat(locale, {
    minimumFractionDigits: fraction.length, maximumFractionDigits: fraction.length, useGrouping,
  })).format;
  const value = Number(digits + '.' + (fraction || '0'));
  return format(value) === core ? Object.assign((n: number) => format(n), { value }) : null;
}

export function countUpFrames(text: string, locale: string): ((progress: number) => string) | null {
  const match = NUMBER_TEXT.exec(text);
  if (!match) return null;
  const [, prefix = '', core = '', suffix = ''] = match;
  let read: ReturnType<typeof readNumber> = null;
  try {
    read = readNumber(core, locale) ?? readNumber(core, 'en-US');
  } catch {
  }
  if (!read) return null;
  const count = read;
  return progress => {
    const shown = prefix + count(count.value * progress) + suffix;
    return ' '.repeat(Math.max(0, text.length - shown.length)) + shown;
  };
}

export function CountUp({ text, locale, delay = 0, play, ready = true, onDone }: {
  text: string; locale: string; delay?: number; play: boolean; ready?: boolean; onDone?: () => void;
}) {
  const frames = useMemo(() => countUpFrames(text, locale), [text, locale]);
  const initial = useMemo(() => play && frames ? frames(0) : text, [play, frames, text]);
  const [shown, setShown] = useState<string | null>(null);
  const done = useRef(!play);
  const start = useRef<number | undefined>(undefined);
  const previous = useRef(initial);
  const latest = useRef({ text, frames, onDone });
  useLayoutEffect(() => {
    latest.current = { text, frames, onDone };
    if (shown === null) previous.current = initial;
  }, [text, frames, onDone, initial, shown]);
  useEffect(() => {
    if (done.current || !ready) return;
    const finish = () => {
      done.current = true;
      latest.current.onDone?.();
    };
    if (!play || !latest.current.frames) {
      finish();
      return;
    }
    let frame = 0;
    let drawnAt = -Infinity;
    const tick = (ms: number) => {
      start.current ??= ms + delay * 1000;
      const next = Math.max(0, Math.min(1, (ms - start.current) / (RISE_SECONDS * 1000)));
      if (next < 1) frame = requestAnimationFrame(tick);
      if (next === 0 || (next < 1 && ms - drawnAt < COUNT_FRAME_MS)) return;
      drawnAt = ms;
      const current = latest.current;
      const value = next >= 1 || !current.frames ? current.text : current.frames(fillCurve(next));
      if (next >= 1) finish();
      if (value === previous.current) return;
      previous.current = value;
      setShown(value);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [play, ready, delay]);
  return done.current || !play || !frames ? text : shown ?? initial;
}
