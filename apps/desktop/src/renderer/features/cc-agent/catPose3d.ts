export const CAT_TAP_SLOP_PX = 10;
export const CAT_TAP_MAX_MS = 320;
export const CAT_MULTI_TAP_MS = 650;

export type CatTapAction = 'poke' | 'spinBounce' | 'spinDizzy';

export function isCatTap(distancePx: number, durationMs: number): boolean {
  return distancePx < CAT_TAP_SLOP_PX && durationMs < CAT_TAP_MAX_MS;
}

export function exceedsCatTapSlop(dx: number, dy: number): boolean {
  return Math.hypot(dx, dy) >= CAT_TAP_SLOP_PX;
}

export function registerCatTap(
  history: readonly number[],
  now: number,
): { action: CatTapAction; history: number[] } {
  const next = history.filter((ts) => now - ts < CAT_MULTI_TAP_MS);
  next.push(now);
  if (next.length >= 3) return { action: 'spinDizzy', history: [] };
  if (next.length === 2) return { action: 'spinBounce', history: next };
  return { action: 'poke', history: next };
}

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

export function gazeFromScreenOffset(
  dx: number,
  dy: number,
  reach = 170,
): { x: number; y: number; strength: number } {
  const dist = Math.hypot(dx, dy);
  if (!Number.isFinite(dist) || dist < 0.5) return { x: 0, y: 0, strength: 0 };
  const strength = clamp(1 - Math.exp(-dist / Math.max(1, reach)), 0, 0.96);
  return { x: (dx / dist) * strength, y: (-dy / dist) * strength, strength };
}

export function listenDirection(
  cat: { x: number; y: number },
  source: { x: number; y: number },
): { x: number; y: number } | null {
  const dx = source.x - cat.x;
  const dy = cat.y - source.y;
  const len = Math.hypot(dx, dy);
  if (!Number.isFinite(len) || len < 1) return null;
  return { x: dx / len, y: dy / len };
}

export function listenDirectionFromScreenOffset(
  dx: number,
  dy: number,
): { x: number; y: number } | null {
  const len = Math.hypot(dx, dy);
  if (!Number.isFinite(len) || len < 1) return null;
  return { x: dx / len, y: -dy / len };
}

export type CatListenPose = {
  earSide: number;
  tilt: number;
  posX: number;
  lookX: number;
  lookY: number;
  earAsym: number;
};

export const DEFAULT_LISTEN_POSE: CatListenPose = {
  earSide: 1,
  tilt: 0.29,
  posX: 0.022,
  lookX: 0.3,
  lookY: 0.1,
  earAsym: 0.28,
};

export function listenPoseFromDirection(
  dir: { x: number; y: number } | null | undefined,
): CatListenPose {
  if (!dir || !Number.isFinite(dir.x) || !Number.isFinite(dir.y)) return DEFAULT_LISTEN_POSE;
  const len = Math.hypot(dir.x, dir.y);
  if (len < 1e-3) return DEFAULT_LISTEN_POSE;
  const x = dir.x / len;
  const y = dir.y / len;
  const earSide = clamp(x * 2.2, -1, 1);
  return {
    earSide,
    tilt: 0.29 * earSide,
    posX: 0.022 * earSide,
    lookX: clamp(x * 0.66, -0.66, 0.66),
    lookY: clamp(y * 0.68, -0.68, 0.68),
    earAsym: 0.28 * earSide,
  };
}
