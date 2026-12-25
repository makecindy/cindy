const WALL_RADIX_LENGTH = 10;
const COUNTER_RADIX_LENGTH = 4;
const COUNTER_MAX = 36 ** COUNTER_RADIX_LENGTH - 1;
export const HLC_PREFIX_LENGTH = WALL_RADIX_LENGTH + 1 + COUNTER_RADIX_LENGTH + 1;

export type HlcTimestamp = string;

export interface HlcClock {
  wallMs: number;
  counter: number;
  nodeId: string;
}

export function createHlcClock(nodeId: string, wallMs = 0): HlcClock {
  const normalizedNodeId = nodeId.trim();
  if (!normalizedNodeId) throw new Error('hlc nodeId is required');
  if (normalizedNodeId.includes('.')) throw new Error('hlc nodeId must not contain "."');
  return { wallMs: Math.max(0, Math.floor(wallMs)), counter: 0, nodeId: normalizedNodeId };
}

export function formatHlc(clock: HlcClock): HlcTimestamp {
  const wall = Math.max(0, Math.floor(clock.wallMs)).toString(36).padStart(WALL_RADIX_LENGTH, '0');
  const counter = Math.max(0, Math.floor(clock.counter)).toString(36).padStart(COUNTER_RADIX_LENGTH, '0');
  return `${wall}.${counter}.${clock.nodeId}`;
}

export function isCanonicalHlc(value: unknown): value is HlcTimestamp {
  if (typeof value !== 'string') return false;
  const wallEnd = WALL_RADIX_LENGTH;
  const counterEnd = wallEnd + 1 + COUNTER_RADIX_LENGTH;
  if (value.length < counterEnd + 2) return false;
  if (value[wallEnd] !== '.' || value[counterEnd] !== '.') return false;
  if (!isBase36(value.slice(0, wallEnd)) || !isBase36(value.slice(wallEnd + 1, counterEnd))) {
    return false;
  }
  const nodeId = value.slice(counterEnd + 1);
  return nodeId.length > 0 && !nodeId.includes('.');
}

export function hlcNodeId(stamp: HlcTimestamp): string | null {
  if (!isCanonicalHlc(stamp)) return null;
  return stamp.slice(WALL_RADIX_LENGTH + 1 + COUNTER_RADIX_LENGTH + 1);
}

function isBase36(segment: string): boolean {
  for (const char of segment) {
    const isDigit = char >= '0' && char <= '9';
    const isLower = char >= 'a' && char <= 'z';
    if (!isDigit && !isLower) return false;
  }
  return segment.length > 0;
}

export function hlcWallMs(stamp: HlcTimestamp): number {
  const wall = stamp.slice(0, WALL_RADIX_LENGTH);
  const parsed = Number.parseInt(wall, 36);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function compareHlc(a: HlcTimestamp, b: HlcTimestamp): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function maxHlc(a: HlcTimestamp, b: HlcTimestamp): HlcTimestamp {
  return compareHlc(a, b) >= 0 ? a : b;
}

export function minHlc(a: HlcTimestamp, b: HlcTimestamp): HlcTimestamp {
  return compareHlc(a, b) <= 0 ? a : b;
}

export function tickHlc(clock: HlcClock, nowMs: number): { clock: HlcClock; stamp: HlcTimestamp } {
  const now = Math.max(0, Math.floor(nowMs));
  const next: HlcClock = now > clock.wallMs
    ? { wallMs: now, counter: 0, nodeId: clock.nodeId }
    : { wallMs: clock.wallMs, counter: clock.counter + 1, nodeId: clock.nodeId };
  if (next.counter > COUNTER_MAX) {
    return tickHlc({ wallMs: clock.wallMs + 1, counter: -1, nodeId: clock.nodeId }, now);
  }
  return { clock: next, stamp: formatHlc(next) };
}

export function observeHlc(clock: HlcClock, remote: HlcTimestamp, nowMs: number): HlcClock {
  const remoteWall = hlcWallMs(remote);
  const remoteCounter = readCounter(remote);
  const now = Math.max(0, Math.floor(nowMs));
  const wallMs = Math.max(clock.wallMs, remoteWall, now);
  if (wallMs > clock.wallMs && wallMs > remoteWall) {
    return { wallMs, counter: 0, nodeId: clock.nodeId };
  }
  const counter = wallMs === clock.wallMs && wallMs === remoteWall
    ? Math.max(clock.counter, remoteCounter)
    : wallMs === remoteWall
      ? remoteCounter
      : clock.counter;
  return { wallMs, counter, nodeId: clock.nodeId };
}

function readCounter(stamp: HlcTimestamp): number {
  const start = WALL_RADIX_LENGTH + 1;
  const parsed = Number.parseInt(stamp.slice(start, start + COUNTER_RADIX_LENGTH), 36);
  return Number.isFinite(parsed) ? parsed : 0;
}
