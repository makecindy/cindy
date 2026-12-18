import type Database from 'better-sqlite3';
import type { ChatHistoryMessage, ChatHistoryState } from '@cindy/maker-shared/chat-history';

export type ChatCacheRoomMetaState = Omit<ChatHistoryState, 'messages'>;

export interface ChatCacheMessageEntry {
  id: string;
  message: ChatHistoryMessage;
}

export type ChatCacheTransaction =
  | { action: 'read'; namespace: string; room: string }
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
    };

export interface ChatCacheResult {
  version: number | null;
  state?: ChatHistoryState;
  conflict?: boolean;
}

function parseStoredRoomState(raw: string): { generation: string | null; state: ChatCacheRoomMetaState } {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const { _cachedAt: _ignored, ...rest } = parsed;
  return {
    generation: typeof parsed.generation === 'string' ? parsed.generation : null,
    state: rest as unknown as ChatCacheRoomMetaState,
  };
}

function serializeRoomState(state: ChatCacheRoomMetaState, now: number | undefined): string {
  const cachedAt = typeof now === 'number' && Number.isFinite(now) ? Math.floor(now) : Date.now();
  return JSON.stringify({ ...state, _cachedAt: cachedAt });
}

export function runChatCacheTransaction(db: Database.Database, input: ChatCacheTransaction): ChatCacheResult {
  return db.transaction(() => {
    const args = [input.namespace, input.room];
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
