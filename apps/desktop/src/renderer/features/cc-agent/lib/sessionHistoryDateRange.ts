import type { SessionHistoryDateRange } from './sessionHistorySearch';

export type SessionHistoryDateFilter =
  | ({ kind: 'none' } & Pick<SessionHistoryDateRange, 'fromMsInclusive'>)
  | { kind: 'incomplete' }
  | { kind: 'inverted' }
  | ({ kind: 'range' } & SessionHistoryDateRange);

export function isImplausibleHistoryDay(value: string): boolean {
  const year = /^(\d{4,})-\d{2}-\d{2}$/.exec(value)?.[1];
  return year !== undefined && (Number(year) < 1970 || Number(year) > new Date().getFullYear() + 1);
}

function localDay(value: string): [number, number, number] | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
    ? [year, month, day]
    : null;
}

export function resolveSessionHistoryDateRange({
  from,
  to,
  floorMs,
}: {
  from: string;
  to: string;
  floorMs?: number;
}): SessionHistoryDateFilter {
  if (isImplausibleHistoryDay(from) || isImplausibleHistoryDay(to)) return { kind: 'incomplete' };
  const start = localDay(from);
  const end = localDay(to);
  const floor = floorMs !== undefined && Number.isFinite(floorMs) ? floorMs : undefined;
  if (!start && !end) return { kind: 'none', ...(floor !== undefined ? { fromMsInclusive: floor } : {}) };
  const startMs = start ? new Date(start[0], start[1] - 1, start[2]).getTime() : undefined;
  if (startMs !== undefined && end && startMs > new Date(end[0], end[1] - 1, end[2]).getTime()) {
    return { kind: 'inverted' };
  }
  const fromMsInclusive =
    startMs !== undefined && floor !== undefined ? Math.max(startMs, floor) : (startMs ?? floor);
  return {
    kind: 'range',
    ...(fromMsInclusive !== undefined ? { fromMsInclusive } : {}),
    ...(end ? { toMsExclusive: new Date(end[0], end[1] - 1, end[2] + 1).getTime() } : {}),
  };
}
