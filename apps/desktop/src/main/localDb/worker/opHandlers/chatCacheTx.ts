import type Database from 'better-sqlite3';
import type { ChatHistoryMessage, ChatHistoryState } from '@cindy/maker-shared/chat-history';

export type ChatCacheRoomMetaState = Omit<ChatHistoryState, 'messages'>;

export interface ChatCacheMessageEntry {
  id: string;
  message: ChatHistoryMessage;
}

export interface ChatCacheProtectedRoom {
  namespace: string;
  room: string;
}

export type ChatCacheTransaction =
  | { action: 'read'; namespace: string; room: string }
  | { action: 'readVersion'; namespace: string; room: string }
  | {
      action: 'write';
      namespace: string;
      room: string;
      version: number | null;
      generation: string | null;
      state: ChatHistoryState | null;
      now?: number;
    }
  | {
      action: 'writeDelta';
      namespace: string;
      room: string;
      version: number;
      generation: string;
      state: ChatCacheRoomMetaState;
      upserted: ChatCacheMessageEntry[];
      removed: string[];
      now?: number;
    }
  | {
      action: 'prune';
      keepNamespaces?: string[];
      protectedRooms?: ChatCacheProtectedRoom[];
      maxRooms: number;
      maxMessages: number;
      staleNamespaceBeforeMs?: number;
      maxDeleteRows?: number;
    };

export interface ChatCacheResult {
  version: number | null;
  generation?: string | null;
  state?: ChatHistoryState;
  conflict?: boolean;
  evictedRooms?: number;
  deletedMessages?: number;
  hasMore?: boolean;
}

interface RoomSummaryRow {
  namespace: string;
  roomId: string;
  cachedAt: number;
  messageCount: number;
}

export function runChatCacheTransaction(db: Database.Database, input: ChatCacheTransaction): ChatCacheResult {
  const defaultPruneMaxDeleteRows = 500;

  const parseStoredRoomState = (raw: string): { generation: string | null; state: ChatCacheRoomMetaState } => {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const { _cachedAt: _ignored, ...rest } = parsed;
    return {
      generation: typeof parsed.generation === 'string' ? parsed.generation : null,
      state: rest as unknown as ChatCacheRoomMetaState,
    };
  };

  const serializeRoomState = (state: ChatCacheRoomMetaState, now: number | undefined): string => {
    const cachedAt = typeof now === 'number' && Number.isFinite(now) ? Math.floor(now) : Date.now();
    return JSON.stringify({ ...state, _cachedAt: cachedAt });
  };

  const runChatCachePrune = (
    pruneInput: Extract<ChatCacheTransaction, { action: 'prune' }>,
  ): ChatCacheResult => {
    const maxRooms = Math.max(0, Math.floor(pruneInput.maxRooms));
    const maxMessages = Math.max(0, Math.floor(pruneInput.maxMessages));
    let budget = Math.max(1, Math.floor(pruneInput.maxDeleteRows ?? defaultPruneMaxDeleteRows));
    let evictedRooms = 0;
    let deletedMessages = 0;
    let hasMore = false;

    const rooms = db.prepare(`
      SELECT r.namespace AS namespace,
             r.room_id AS roomId,
             COALESCE(CAST(json_extract(r.state, '$._cachedAt') AS INTEGER), 0) AS cachedAt,
             (SELECT COUNT(*) FROM chat_cache_messages m WHERE m.namespace = r.namespace AND m.room_id = r.room_id) AS messageCount
        FROM chat_cache_rooms r
    `).all() as RoomSummaryRow[];

    const sumRoomMessages = rooms.reduce((total, room) => total + room.messageCount, 0);
    const totalTableMessages = (db.prepare('SELECT COUNT(*) AS n FROM chat_cache_messages').get() as { n: number }).n;

    if (totalTableMessages > sumRoomMessages) {
      const orphanCount = totalTableMessages - sumRoomMessages;
      const orphanDeleted = db.prepare(`
        DELETE FROM chat_cache_messages
         WHERE rowid IN (
           SELECT m.rowid
             FROM chat_cache_messages m
             LEFT JOIN chat_cache_rooms r
               ON r.namespace = m.namespace AND r.room_id = m.room_id
            WHERE r.room_id IS NULL
            LIMIT ?
         )
      `).run(budget).changes;
      deletedMessages += orphanDeleted;
      budget -= orphanDeleted;
      if (orphanDeleted > 0 && orphanDeleted < orphanCount) {
        return { version: null, evictedRooms, deletedMessages, hasMore: true };
      }
    }

    const protectedSet = new Set((pruneInput.protectedRooms ?? []).map(entry => `${entry.namespace}\0${entry.room}`));
    const keepSet = pruneInput.keepNamespaces ? new Set(pruneInput.keepNamespaces) : null;
    const staleBefore = pruneInput.staleNamespaceBeforeMs;

    const ordered = [...rooms].sort((a, b) =>
      a.cachedAt - b.cachedAt
      || (a.namespace < b.namespace ? -1 : a.namespace > b.namespace ? 1 : 0)
      || (a.roomId < b.roomId ? -1 : a.roomId > b.roomId ? 1 : 0),
    );

    const victims: RoomSummaryRow[] = [];
    const victimKeys = new Set<string>();
    if (keepSet && staleBefore !== undefined) {
      for (const room of ordered) {
        const key = `${room.namespace}\0${room.roomId}`;
        if (protectedSet.has(key)) continue;
        if (!keepSet.has(room.namespace) && room.cachedAt <= staleBefore) {
          victims.push(room);
          victimKeys.add(key);
        }
      }
    }

    let remainingRooms = ordered.length - victims.length;
    let remainingMessages = sumRoomMessages - victims.reduce((total, room) => total + room.messageCount, 0);

    if (remainingRooms > maxRooms || remainingMessages > maxMessages) {
      for (const room of ordered) {
        if (remainingRooms <= maxRooms && remainingMessages <= maxMessages) break;
        const key = `${room.namespace}\0${room.roomId}`;
        if (protectedSet.has(key) || victimKeys.has(key)) continue;
        victims.push(room);
        victimKeys.add(key);
        remainingRooms -= 1;
        remainingMessages -= room.messageCount;
      }
    }

    const deleteRoom = db.prepare('DELETE FROM chat_cache_rooms WHERE namespace=? AND room_id=?');
    const deleteAllRoomMessages = db.prepare('DELETE FROM chat_cache_messages WHERE namespace=? AND room_id=?');
    const deleteRoomMessagesChunk = db.prepare(`
      DELETE FROM chat_cache_messages
       WHERE rowid IN (
         SELECT rowid FROM chat_cache_messages WHERE namespace=? AND room_id=? LIMIT ?
       )
    `);

    for (const room of victims) {
      if (budget <= 0) {
        hasMore = true;
        break;
      }
      deleteRoom.run(room.namespace, room.roomId);
      evictedRooms += 1;
      if (room.messageCount <= 0) {
        budget -= 1;
        continue;
      }
      if (room.messageCount <= budget) {
        const removed = deleteAllRoomMessages.run(room.namespace, room.roomId).changes;
        deletedMessages += removed;
        budget -= removed;
      } else {
        const removed = deleteRoomMessagesChunk.run(room.namespace, room.roomId, budget).changes;
        deletedMessages += removed;
        budget -= removed;
        hasMore = true;
        break;
      }
    }

    return { version: null, evictedRooms, deletedMessages, hasMore };
  };

  return db.transaction(() => {
    if (input.action === 'prune') {
      return runChatCachePrune(input);
    }

    const args = [input.namespace, input.room];
    if (input.action === 'readVersion') {
      const version = db.prepare("SELECT version,json_extract(state,'$.generation') AS generation FROM chat_cache_rooms WHERE namespace=? AND room_id=?")
        .get(...args) as { version: number; generation: string | null } | undefined;
      return version ?? { version: null };
    }
    const row = db.prepare('SELECT version,state FROM chat_cache_rooms WHERE namespace=? AND room_id=?').get(...args) as
      { version: number; state: string } | undefined;

    if (input.action === 'read') {
      if (!row) return { version: null };
      const { state: roomMeta } = parseStoredRoomState(row.state);
      const messages = db.prepare('SELECT message_id,payload FROM chat_cache_messages WHERE namespace=? AND room_id=?').all(...args) as Array<{ message_id: string; payload: string }>;
      return {
        version: row.version,
        state: {
          ...roomMeta,
          messages: Object.fromEntries(messages.map(m => [m.message_id, JSON.parse(m.payload)])),
        },
      };
    }

    const existingGeneration = row ? parseStoredRoomState(row.state).generation : null;

    if (input.action === 'writeDelta') {
      if (!row || row.version !== input.version || existingGeneration !== input.generation) {
        return { conflict: true, version: row?.version ?? null };
      }
      const version = row.version + 1;
      db.prepare('UPDATE chat_cache_rooms SET state=?,version=? WHERE namespace=? AND room_id=?')
        .run(serializeRoomState(input.state, input.now), version, ...args);
      if (input.upserted.length > 0) {
        const upsert = db.prepare(`INSERT INTO chat_cache_messages(namespace,room_id,message_id,payload) VALUES(?,?,?,?)
          ON CONFLICT(namespace,room_id,message_id) DO UPDATE SET payload=excluded.payload`);
        for (const entry of input.upserted) {
          upsert.run(...args, entry.id, JSON.stringify(entry.message));
        }
      }
      if (input.removed.length > 0) {
        const remove = db.prepare('DELETE FROM chat_cache_messages WHERE namespace=? AND room_id=? AND message_id=?');
        for (const id of input.removed) {
          remove.run(...args, id);
        }
      }
      return { version };
    }

    if ((row?.version ?? null) !== input.version || existingGeneration !== input.generation) {
      return { conflict: true, version: row?.version ?? null };
    }
    if (!input.state) {
      db.prepare('DELETE FROM chat_cache_messages WHERE namespace=? AND room_id=?').run(...args);
      db.prepare('DELETE FROM chat_cache_rooms WHERE namespace=? AND room_id=?').run(...args);
      return { version: null };
    }

    const version = (row?.version ?? 0) + 1;
    const { messages, ...roomMeta } = input.state;
    db.prepare(`INSERT INTO chat_cache_rooms(namespace,room_id,state,version) VALUES(?,?,?,?)
      ON CONFLICT(namespace,room_id) DO UPDATE SET state=excluded.state,version=excluded.version`)
      .run(...args, serializeRoomState(roomMeta, input.now), version);

    if (!row || existingGeneration !== input.state.generation) {
      db.prepare('DELETE FROM chat_cache_messages WHERE namespace=? AND room_id=?').run(...args);
      const insert = db.prepare('INSERT INTO chat_cache_messages(namespace,room_id,message_id,payload) VALUES(?,?,?,?)');
      for (const [id, message] of Object.entries(messages)) {
        insert.run(...args, id, JSON.stringify(message));
      }
      return { version };
    }

    const previous = db.prepare('SELECT message_id,payload FROM chat_cache_messages WHERE namespace=? AND room_id=?').all(...args) as Array<{ message_id: string; payload: string }>;
    const known = new Map(previous.map(m => [m.message_id, m.payload]));
    const upsert = db.prepare(`INSERT INTO chat_cache_messages(namespace,room_id,message_id,payload) VALUES(?,?,?,?)
      ON CONFLICT(namespace,room_id,message_id) DO UPDATE SET payload=excluded.payload`);
    for (const [id, message] of Object.entries(messages)) {
      const payload = JSON.stringify(message);
      if (known.get(id) !== payload) upsert.run(...args, id, payload);
      known.delete(id);
    }
    const remove = db.prepare('DELETE FROM chat_cache_messages WHERE namespace=? AND room_id=? AND message_id=?');
    for (const id of known.keys()) remove.run(...args, id);
    return { version };
  })();
}

export function clearAllChatCacheTables(db: Database.Database): number {
  const hasTable = (name: string): boolean =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
  let clearedMessages = 0;
  if (hasTable('chat_cache_messages')) {
    clearedMessages = db.prepare('DELETE FROM chat_cache_messages').run().changes;
  }
  if (hasTable('chat_cache_rooms')) {
    db.prepare('DELETE FROM chat_cache_rooms').run();
  }
  return clearedMessages;
}
