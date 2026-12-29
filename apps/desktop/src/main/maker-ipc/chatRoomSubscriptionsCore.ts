export const MAX_LIVE_ROOM_SUBSCRIPTIONS = 15;
export const ROOM_SCOPE_BATCH_SIZE = 4;
export const ROOM_SCOPE_BATCH_INTERVAL_MS = 250;
export const OPEN_ROOM_PRIORITY_MS = 5 * 60_000;
export const NON_LIVE_ROOM_POLL_MS = 4_000;

const AUTH_ERROR_CODES = new Set([
  'AUTH_REQUIRED',
  'INVALID_TOKEN',
  'TOKEN_EXPIRED',
  'UNAUTHORIZED',
  'IDENTITY_MISMATCH',
]);

export type RoomScopeFrame =
  | { type: 'subscribe'; scope: string; after: string }
  | { type: 'unsubscribe'; scope: string };

export interface RoomSnapshotSummaryInput {
  room: { revision?: number; updated_at?: string; created_at?: string };
  messages?: ReadonlyArray<{ seq: string; createdAt: string; deleted?: boolean }>;
}

export interface RoomListItemInput {
  id: string;
  state?: string;
  head?: unknown;
  revision?: number;
  updated_at?: string;
  created_at?: string;
  archived?: boolean;
  dissolved_at?: string | null;
}

export interface ChatRoomSubscriptionsPorts {
  isCurrent: () => boolean;
  isSocketOpen: () => boolean;
  sendFrame: (frame: RoomScopeFrame) => void;
  allRooms: () => ReadonlyMap<string, string>;
  isHidden: (roomId: string) => boolean;
  isRunning: (roomId: string) => boolean;
  onRoomDemoted: (roomId: string) => void;
  logWarn?: (message: string, details: Record<string, unknown>) => void;
  now?: () => number;
}

interface RoomPriorityMetadata {
  addedOrder: number;
  activityAt: number;
  openedAt: number;
  openedOrder: number;
  listMeta?: string;
  deliveredMessageSeq?: bigint;
}

export interface ChangedNonLiveRoom {
  roomId: string;
  listMeta: string;
}

export function parseRoomHead(value: unknown): string | null {
  if (typeof value === 'string' && /^\d+$/.test(value)) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
}

function parseTimestamp(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatListMeta(room: { revision?: number; updated_at?: string }): string {
  return `${room.revision ?? ''}:${room.updated_at ?? ''}`;
}

export function createChatRoomSubscriptions(ports: ChatRoomSubscriptionsPorts) {
  const now = ports.now ?? Date.now;
  const metadata = new Map<string, RoomPriorityMetadata>();
  const subscribed = new Set<string>();
  const unconfirmed: string[] = [];
  const rejected = new Set<string>();
  const resetting = new Set<string>();
  let nextAddedOrder = 0;
  let nextOpenedOrder = 0;
  let limit = MAX_LIVE_ROOM_SUBSCRIPTIONS;
  let windowStartedAt = 0;
  let windowSent = 0;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;

  function ensureMeta(roomId: string): RoomPriorityMetadata {
    let entry = metadata.get(roomId);
    if (!entry) {
      entry = {
        addedOrder: ++nextAddedOrder,
        activityAt: 0,
        openedAt: 0,
        openedOrder: 0,
      };
      metadata.set(roomId, entry);
    }
    return entry;
  }

  function removeUnconfirmed(roomId: string): void {
    for (let i = unconfirmed.length - 1; i >= 0; i -= 1) {
      if (unconfirmed[i] === roomId) unconfirmed.splice(i, 1);
    }
  }

  function clearFlushTimer(): void {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
  }

  function desiredRoomIds(): string[] {
    const rooms = ports.allRooms();
    if (!rooms.size || limit <= 0) return [];
    const currentNow = now();
    const candidates: Array<{
      roomId: string;
      running: number;
      opened: number;
      openedOrder: number;
      activityAt: number;
      alreadyLive: number;
      addedOrder: number;
    }> = [];
    for (const roomId of rooms.keys()) {
      if (rejected.has(roomId)) continue;
      const meta = ensureMeta(roomId);
      const isOpened = meta.openedAt > 0 && currentNow - meta.openedAt < OPEN_ROOM_PRIORITY_MS;
      candidates.push({
        roomId,
        running: ports.isRunning(roomId) ? 1 : 0,
        opened: isOpened ? 1 : 0,
        openedOrder: isOpened ? meta.openedOrder : 0,
        activityAt: meta.activityAt,
        alreadyLive: subscribed.has(roomId) ? 1 : 0,
        addedOrder: meta.addedOrder,
      });
    }
    candidates.sort((a, b) => (
      b.running - a.running
      || b.opened - a.opened
      || b.openedOrder - a.openedOrder
      || b.activityAt - a.activityAt
      || b.alreadyLive - a.alreadyLive
      || a.addedOrder - b.addedOrder
    ));
    return candidates.slice(0, limit).map(item => item.roomId);
  }

  function hasPendingWork(): boolean {
    if (!ports.isCurrent() || !ports.isSocketOpen()) return false;
    const desired = desiredRoomIds();
    const desiredSet = new Set(desired);
    for (const roomId of subscribed) {
      if (!desiredSet.has(roomId)) return true;
    }
    if (subscribed.size < limit) {
      for (const roomId of desired) {
        if (!subscribed.has(roomId) && !resetting.has(roomId)) return true;
      }
    }
    return false;
  }

  function scheduleFlush(): void {
    if (flushTimer !== undefined || !hasPendingWork()) return;
    const waitMs = Math.max(1, windowStartedAt + ROOM_SCOPE_BATCH_INTERVAL_MS - now());
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      reconcile();
    }, waitMs);
    flushTimer.unref?.();
  }

  function reconcile(): void {
    if (!ports.isCurrent() || !ports.isSocketOpen()) return;
    const currentNow = now();
    if (windowStartedAt === 0 || currentNow - windowStartedAt >= ROOM_SCOPE_BATCH_INTERVAL_MS) {
      windowStartedAt = currentNow;
      windowSent = 0;
    }
    while (windowSent < ROOM_SCOPE_BATCH_SIZE) {
      if (!ports.isCurrent() || !ports.isSocketOpen()) return;
      const desired = desiredRoomIds();
      const desiredSet = new Set(desired);
      let drop: string | undefined;
      for (const roomId of subscribed) {
        if (!desiredSet.has(roomId)) {
          drop = roomId;
          break;
        }
      }
      if (drop !== undefined) {
        subscribed.delete(drop);
        removeUnconfirmed(drop);
        resetting.delete(drop);
        ports.sendFrame({ type: 'unsubscribe', scope: `conversation:${drop}` });
        windowSent += 1;
        ports.onRoomDemoted(drop);
        continue;
      }
      let add: string | undefined;
      if (subscribed.size < limit) {
        for (const roomId of desired) {
          if (!subscribed.has(roomId) && !resetting.has(roomId)) {
            add = roomId;
            break;
          }
        }
      }
      if (add !== undefined) {
        const cursor = ports.allRooms().get(add) ?? '0';
        subscribed.add(add);
        unconfirmed.push(add);
        ports.sendFrame({ type: 'subscribe', scope: `conversation:${add}`, after: cursor });
        windowSent += 1;
        continue;
      }
      break;
    }
    scheduleFlush();
  }

  function noteRoom(roomId: string, options?: { opened?: boolean; activityAt?: number; listMeta?: string }): void {
    const meta = ensureMeta(roomId);
    if (options?.opened) {
      meta.openedAt = now();
      meta.openedOrder = ++nextOpenedOrder;
      if (limit > 0) rejected.delete(roomId);
    }
    if (typeof options?.activityAt === 'number' && Number.isFinite(options.activityAt) && options.activityAt > meta.activityAt) {
      meta.activityAt = options.activityAt;
    }
    if (options?.listMeta !== undefined) {
      meta.listMeta = options.listMeta;
    }
  }

  function advanceDeliveredMessageSeq(roomId: string, seq: string): void {
    if (!/^\d+$/.test(seq)) return;
    const meta = ensureMeta(roomId);
    const parsed = BigInt(seq);
    if (meta.deliveredMessageSeq === undefined || parsed > meta.deliveredMessageSeq) {
      meta.deliveredMessageSeq = parsed;
    }
  }

  function snapshotMaxMessageSeq(snapshot: RoomSnapshotSummaryInput): bigint {
    let maxSeq = 0n;
    const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
    for (const message of messages) {
      if (/^\d+$/.test(message.seq)) {
        const parsed = BigInt(message.seq);
        if (parsed > maxSeq) maxSeq = parsed;
      }
    }
    return maxSeq;
  }

  function seedDeliveredMessageSeq(roomId: string, snapshot: RoomSnapshotSummaryInput, force = false): void {
    const meta = ensureMeta(roomId);
    const maxSeq = snapshotMaxMessageSeq(snapshot);
    if (meta.deliveredMessageSeq === undefined) {
      meta.deliveredMessageSeq = maxSeq;
      return;
    }
    if (force && maxSeq > meta.deliveredMessageSeq) {
      meta.deliveredMessageSeq = maxSeq;
    }
  }

  function noteSnapshot(roomId: string, snapshot: RoomSnapshotSummaryInput): void {
    let activityAt = Math.max(parseTimestamp(snapshot.room.updated_at), parseTimestamp(snapshot.room.created_at));
    const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
    for (const message of messages) {
      if (!message.deleted) {
        const ts = parseTimestamp(message.createdAt);
        if (ts > activityAt) activityAt = ts;
      }
    }
    noteRoom(roomId, { activityAt, listMeta: formatListMeta(snapshot.room) });
  }

  function noteListRoom(room: RoomListItemInput): void {
    const activityAt = Math.max(parseTimestamp(room.updated_at), parseTimestamp(room.created_at));
    const meta = ensureMeta(room.id);
    noteRoom(room.id, {
      activityAt,
      ...(meta.listMeta === undefined ? { listMeta: formatListMeta(room) } : {}),
    });
  }

  function commitSyncedListMeta(roomId: string, listMeta: string): void {
    const meta = metadata.get(roomId);
    if (meta) meta.listMeta = listMeta;
  }

  function detectListChange(room: RoomListItemInput, knownCursor: string): boolean {
    const head = parseRoomHead(room.head);
    const meta = ensureMeta(room.id);
    const nextMeta = formatListMeta(room);
    if (head !== null) {
      return /^\d+$/.test(knownCursor) ? BigInt(head) > BigInt(knownCursor) : true;
    }
    if (meta.listMeta === undefined) {
      meta.listMeta = nextMeta;
      return false;
    }
    return meta.listMeta !== nextMeta;
  }

  function isLive(roomId: string): boolean {
    return ports.isSocketOpen() && subscribed.has(roomId) && !resetting.has(roomId);
  }

  return {
    noteRoom,
    advanceDeliveredMessageSeq,
    seedDeliveredMessageSeq,
    noteSnapshot,
    noteListRoom,
    commitSyncedListMeta,
    detectListChange,
    deliveredMessageSeq(roomId: string): bigint | undefined {
      return metadata.get(roomId)?.deliveredMessageSeq;
    },
    isLive,
    reconcile,
    forgetRoom(roomId: string): void {
      metadata.delete(roomId);
      rejected.delete(roomId);
      resetting.delete(roomId);
      removeUnconfirmed(roomId);
      reconcile();
    },
    markResetting(roomId: string): void {
      resetting.add(roomId);
      removeUnconfirmed(roomId);
    },
    completeReset(roomId: string): void {
      resetting.delete(roomId);
      subscribed.delete(roomId);
      removeUnconfirmed(roomId);
      reconcile();
    },
    onRoomChanges(roomId: string): void {
      removeUnconfirmed(roomId);
      noteRoom(roomId, { activityAt: now() });
    },
    onSocketReady(): void {
      clearFlushTimer();
      subscribed.clear();
      unconfirmed.length = 0;
      rejected.clear();
      resetting.clear();
      limit = MAX_LIVE_ROOM_SUBSCRIPTIONS;
      windowStartedAt = 0;
      windowSent = 0;
      reconcile();
    },
    onSocketClose(): void {
      clearFlushTimer();
      subscribed.clear();
      unconfirmed.length = 0;
      rejected.clear();
      resetting.clear();
      windowStartedAt = 0;
      windowSent = 0;
    },
    onServerError(event: unknown, socketReady: boolean): { closeSocket: boolean } {
      const record = event && typeof event === 'object' ? event as {
        code?: unknown;
        scope?: unknown;
        error?: { code?: unknown };
      } : {};
      const code = typeof record.error?.code === 'string'
        ? record.error.code
        : typeof record.code === 'string'
          ? record.code
          : 'UNKNOWN';
      const scope = typeof record.scope === 'string' ? record.scope : undefined;
      ports.logWarn?.('Chat realtime server error', { code, ...(scope ? { scope } : {}) });
      const scopedRoomId = scope?.startsWith('conversation:') ? scope.slice(13) : undefined;
      if (code === 'SUBSCRIPTION_LIMIT') {
        const rejectedRoomId = scopedRoomId ?? unconfirmed.pop() ?? [...subscribed].at(-1);
        if (rejectedRoomId) {
          subscribed.delete(rejectedRoomId);
          removeUnconfirmed(rejectedRoomId);
          resetting.delete(rejectedRoomId);
          rejected.add(rejectedRoomId);
          ports.onRoomDemoted(rejectedRoomId);
        }
        limit = Math.min(limit, subscribed.size);
        if (!hasPendingWork()) clearFlushTimer();
        return { closeSocket: false };
      }
      if (scopedRoomId) {
        subscribed.delete(scopedRoomId);
        removeUnconfirmed(scopedRoomId);
        resetting.delete(scopedRoomId);
        rejected.add(scopedRoomId);
        ports.onRoomDemoted(scopedRoomId);
        return { closeSocket: false };
      }
      if (!socketReady || AUTH_ERROR_CODES.has(code)) {
        return { closeSocket: true };
      }
      return { closeSocket: false };
    },
    nonLivePollingCandidates(): string[] {
      if (!ports.isSocketOpen()) return [];
      const desiredSet = flushTimer !== undefined ? new Set(desiredRoomIds()) : undefined;
      const out: string[] = [];
      for (const roomId of ports.allRooms().keys()) {
        if (ports.isHidden(roomId) || isLive(roomId)) continue;
        if (desiredSet?.has(roomId) && !resetting.has(roomId) && !rejected.has(roomId)) continue;
        out.push(roomId);
      }
      return out;
    },
    async collectChangedNonLiveRooms(
      candidates: readonly string[],
      readPage: (after?: string) => Promise<readonly RoomListItemInput[]>,
      onInactive: (roomId: string, dissolved: boolean) => void,
    ): Promise<ChangedNonLiveRoom[]> {
      if (!candidates.length || !ports.isCurrent() || !ports.isSocketOpen()) return [];
      const candidateSet = new Set(candidates);
      const changed: ChangedNonLiveRoom[] = [];
      const seenCursors = new Set<string>();
      let after: string | undefined;
      do {
        const page = await readPage(after);
        if (!ports.isCurrent() || !ports.isSocketOpen()) return [];
        const next = page.length === 100 ? page.at(-1)?.id : undefined;
        if (next) {
          if (seenCursors.has(next)) break;
          seenCursors.add(next);
        }
        for (const room of page) {
          if (!candidateSet.has(room.id)) continue;
          if (room.archived || room.dissolved_at) {
            onInactive(room.id, Boolean(room.dissolved_at));
            continue;
          }
          if (room.state && room.state !== 'joined') continue;
          const knownCursor = ports.allRooms().get(room.id) ?? '0';
          if (detectListChange(room, knownCursor)) {
            changed.push({ roomId: room.id, listMeta: formatListMeta(room) });
          }
        }
        after = next;
      } while (after);
      return changed;
    },
    dispose(): void {
      clearFlushTimer();
      metadata.clear();
      subscribed.clear();
      unconfirmed.length = 0;
      rejected.clear();
      resetting.clear();
    },
  };
}
