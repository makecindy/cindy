const DATE_HEADER_RESOLUTION_MS = 1_000;
const DECIDABLE_RANGE_MS = 2_000;

interface StartPoint {
  monotonicMs: number;
  wallMs: number;
}

export function createChatAlertStart(clock: { monotonic: () => number; wall: () => number } = {
  monotonic: () => performance.now(), wall: () => Date.now(),
}) {
  let serverOffset: { min: number; max: number } | undefined;
  let withoutServerTime = false;
  let connection: StartPoint | undefined;
  const followed = new Map<string, StartPoint>();
  const synced = new Set<string>();
  const startHere = (): StartPoint => ({ monotonicMs: clock.monotonic(), wallMs: clock.wall() });
  return {
    timeRequest(): (dateHeader: string | null) => void {
      const requestedAt = clock.monotonic();
      return dateHeader => {
        if (!connection || requestedAt < connection.monotonicMs) return;
        const serverMs = dateHeader ? Date.parse(dateHeader) : Number.NaN;
        if (Number.isNaN(serverMs)) { withoutServerTime = true; return; }
        const sample = { min: serverMs - clock.monotonic(), max: serverMs + DATE_HEADER_RESOLUTION_MS - requestedAt };
        const min = Math.max(serverOffset?.min ?? -Infinity, sample.min);
        const max = Math.min(serverOffset?.max ?? Infinity, sample.max);
        serverOffset = min <= max ? { min, max } : sample;
      };
    },
    connected(): void {
      connection = startHere();
      serverOffset = undefined;
      withoutServerTime = false;
      followed.clear();
      synced.clear();
    },
    follow(roomId: string): void {
      if (!followed.has(roomId)) followed.set(roomId, startHere());
    },
    keep(roomId: string): void {
      if (connection && !followed.has(roomId)) followed.set(roomId, connection);
    },
    forget(roomId: string): void {
      followed.delete(roomId);
      synced.delete(roomId);
    },
    isNew(roomId: string, createdAt: string, alreadyFollowed: boolean): boolean | 'undecided' {
      const point = followed.get(roomId) ?? (alreadyFollowed ? connection : undefined);
      if (!point) return false;
      const createdMs = Date.parse(createdAt);
      if (!serverOffset) return withoutServerTime ? createdMs >= point.wallMs : 'undecided';
      const earliest = point.monotonicMs + serverOffset.min;
      const latest = point.monotonicMs + serverOffset.max;
      if (createdMs >= earliest && createdMs < latest && latest - earliest > DECIDABLE_RANGE_MS) return 'undecided';
      return createdMs >= (earliest + latest) / 2;
    },
    synced: (roomId: string): boolean => synced.has(roomId),
    markSynced(roomId: string): void { synced.add(roomId); },
  };
}
