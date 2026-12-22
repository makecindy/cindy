import { useEffect, useRef, useSyncExternalStore } from 'react';

import { samplePath, speckKeyframes, type LineShape } from './topologyGeometry';
import type { TopologyFlow } from './topologyModel';

export const MAX_LANES = 8;
export const SPEED = 16;
export const SPACING = 12;

export interface FlowLine {
  id: string;
  shape: LineShape;
  flow: TopologyFlow;
}

export function streamFor(length: number): { count: number; duration: number } {
  return { count: Math.max(3, Math.round(length / SPACING)), duration: Math.max(1, (length / SPEED) * 1000) };
}

function shapeKey(s: LineShape): string {
  return `${s.a.x},${s.a.y},${s.k.x},${s.k.y},${s.b?.x ?? ''},${s.b?.y ?? ''}`;
}

function Dashes({ shape, reverse }: { shape: LineShape; reverse: boolean }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const key = shapeKey(shape);
  const { count } = streamFor(samplePath(shape).length);

  useEffect(() => {
    const host = ref.current;
    if (!host) return;
    const { points, length } = samplePath(shape);
    const { count: n, duration } = streamFor(length);
    const frames = speckKeyframes(points, length, reverse);
    const clocked = typeof document.timeline?.currentTime === 'number';
    const animations: Animation[] = [];
    Array.from(host.children).forEach((el, i) => {
      if (typeof (el as HTMLElement).animate !== 'function') return;
      const a = (el as HTMLElement).animate(frames, { duration, iterations: Infinity, easing: 'linear', iterationStart: i / n });
      if (clocked) a.startTime = 0;
      animations.push(a);
    });
    return () => {
      for (const a of animations) a.cancel();
    };
  }, [key, reverse, count]);

  return (
    <span ref={ref}>
      {Array.from({ length: count }, (_, i) => (
        <span key={i} className="rcv2-gap" />
      ))}
    </span>
  );
}

function subscribeVisibility(cb: () => void): () => void {
  document.addEventListener('visibilitychange', cb);
  return () => document.removeEventListener('visibilitychange', cb);
}

export function TopologyFlowLayer({ lines }: { lines: readonly FlowLine[] }) {
  const visible = useSyncExternalStore(
    subscribeVisibility,
    () => document.visibilityState !== 'hidden',
    () => true,
  );
  if (!visible || lines.length === 0) return null;
  return (
    <div className="pointer-events-none absolute inset-0" aria-hidden>
      {lines.slice(0, MAX_LANES).map((line) => (
        <Dashes key={line.id} shape={line.shape} reverse={line.flow === 'in'} />
      ))}
    </div>
  );
}
