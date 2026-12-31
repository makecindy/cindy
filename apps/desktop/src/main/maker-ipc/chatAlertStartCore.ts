const MAX_CLOCK_SAMPLE_MS = 5_000;

interface StartPoint {
  localMs: number;
  serverMs: number;
  confirmed: boolean;
}

export function createChatAlertStart(now: () => number = Date.now) {
  let serverOffsetMs = 0;
  let connection: StartPoint | undefined;
  const followed = new Map<string, StartPoint>();
  const synced = new Set<string>();
  const startHere = (): StartPoint => {
    const localMs = now();
    return { localMs, serverMs: localMs + serverOffsetMs, confirmed: false };
  };
  const confirm = (point: StartPoint) => {
    if (point.confirmed) return;
    point.serverMs = point.localMs + serverOffsetMs;
    point.confirmed = true;
  };
  return {
    observeServerTime(date: string | null, requestStartedAt: number): void {
      const receivedAt = now();
      const serverMs = date ? Date.parse(date) : Number.NaN;
      if (!Number.isFinite(serverMs) || receivedAt - requestStartedAt > MAX_CLOCK_SAMPLE_MS) return;
      serverOffsetMs = serverMs - receivedAt;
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
