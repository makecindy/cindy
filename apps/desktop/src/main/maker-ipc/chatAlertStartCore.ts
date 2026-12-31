const DATE_HEADER_RESOLUTION_MS = 1_000;

interface StartPoint {
  localMs: number;
  serverMs: number;
  confirmed: boolean;
}

export function createChatAlertStart(now: () => number = Date.now) {
  let serverOffset: { min: number; max: number } | undefined;
  let connection: StartPoint | undefined;
  const followed = new Map<string, StartPoint>();
  const synced = new Set<string>();
  const toServerMs = (localMs: number) => localMs + (serverOffset ? (serverOffset.min + serverOffset.max) / 2 : 0);
  const startHere = (): StartPoint => {
    const localMs = now();
    return { localMs, serverMs: toServerMs(localMs), confirmed: false };
  };
  const confirm = (point: StartPoint) => {
    if (point.confirmed) return;
    point.serverMs = toServerMs(point.localMs);
    point.confirmed = true;
  };
  return {
    observeServerTime(date: string | null, requestStartedAt: number): void {
      const serverMs = date ? Date.parse(date) : Number.NaN;
      const sample = { min: serverMs - now(), max: serverMs + DATE_HEADER_RESOLUTION_MS - requestStartedAt };
      if (!(sample.min <= sample.max)) return;
      const narrowed = serverOffset && { min: Math.max(serverOffset.min, sample.min), max: Math.min(serverOffset.max, sample.max) };
      serverOffset = narrowed && narrowed.min <= narrowed.max ? narrowed : sample;
      if (connection) confirm(connection);
      for (const point of followed.values()) confirm(point);
    },
    connected(): void {
      connection = startHere();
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
    isNew(roomId: string, createdAt: string, alreadyFollowed: boolean): boolean {
      const point = followed.get(roomId) ?? (alreadyFollowed ? connection : undefined);
      return point !== undefined && Date.parse(createdAt) >= point.serverMs;
    },
    synced: (roomId: string): boolean => synced.has(roomId),
    markSynced(roomId: string): void { synced.add(roomId); },
  };
}
