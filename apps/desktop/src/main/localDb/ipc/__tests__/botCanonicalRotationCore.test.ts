import { ScheduleReplyOrigins, withScheduleReplyOrigin } from '../../../scheduler-host/replyOrigin.js';
import * as grants from '../../../scheduler-host/feishuDeliveryStore.js';
import { scheduleReplyOrigins } from '../../../scheduler-host/replyOriginFilesCore.js';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../../client/DbClient.js';
import type { DbTxName } from '../../client/tx/types.js';
import { tx } from '../../worker/opHandlers/tx.js';
import { configureBotCanonicalReplacementCoordinator } from '../../../maker-ipc/botCanonicalReplacementCoordinator.js';
import { throwIpcError } from '../../../utils/ipcValidate.js';
import {
  BOT_CANONICAL_ROTATE_AGE_MIN_MESSAGES,
  BOT_CANONICAL_ROTATE_HARD_BYTES,
  BOT_CANONICAL_ROTATE_HARD_MESSAGES,
  BOT_CANONICAL_ROTATE_IDLE_MS,
  BOT_CANONICAL_ROTATE_MAX_AGE_MS,
  BOT_CANONICAL_ROTATE_SOFT_BYTES,
  BOT_CANONICAL_ROTATE_SOFT_MESSAGES,
  evaluateBotCanonicalRotation,
  restoreRotatedBotCanonicalSessions,
  rotateOversizedBotCanonicalSessions,
  startBotCanonicalRotationMaintenance,
  type BotCanonicalRotationPolicy,
} from '../botCanonicalRotationCore.js';
import {
  BOT_CANONICAL_ROTATE_HANDOFF_MAX_BYTES,
  buildBotNativeRotationHandoff,
  syncPostCanonicalRotationRuntime,
} from '../botCanonicalRotationHandoff.js';
import { bindingStore, SqliteBindingStore } from '../../../im/binding.js';

function createFixtureDb(): { sqlite: Database.Database; client: DbClient } {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE schedules (id TEXT PRIMARY KEY, status TEXT, target_session_id TEXT, updated_at INTEGER);
    CREATE TABLE bot_profiles (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      avatar TEXT NOT NULL DEFAULT '',
      avatar_color TEXT NOT NULL DEFAULT 'blue',
      status TEXT NOT NULL DEFAULT 'active',
      current_version INTEGER NOT NULL DEFAULT 1,
      canonical_session_id TEXT,
      hidden_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE bot_profile_versions (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      identity_source TEXT NOT NULL DEFAULT '',
      capabilities_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      title_source TEXT,
      working_dir TEXT,
      project_dir TEXT,
      workspace_kind TEXT NOT NULL DEFAULT 'dialogue',
      model TEXT NOT NULL DEFAULT 'claude-sonnet-4-6',
      effort TEXT NOT NULL DEFAULT 'high',
      permission_mode TEXT NOT NULL DEFAULT 'auto',
      status TEXT NOT NULL DEFAULT 'active',
      sdk_session_id TEXT,
      total_token_usage INTEGER NOT NULL DEFAULT 0,
      total_cost_usd REAL NOT NULL DEFAULT 0,
      context_tokens INTEGER NOT NULL DEFAULT 0,
      context_window INTEGER NOT NULL DEFAULT 200000,
      fast_mode INTEGER NOT NULL DEFAULT 0,
      plan_mode_enabled INTEGER NOT NULL DEFAULT 0,
      agent_kind TEXT NOT NULL DEFAULT 'cc',
      extra_dirs TEXT NOT NULL DEFAULT '[]',
      writable_dirs TEXT NOT NULL DEFAULT '[]',
      notifications_muted INTEGER NOT NULL DEFAULT 0,
      pinned_at INTEGER,
      snoozed_until INTEGER,
      snoozed_at INTEGER,
      used_project_context INTEGER NOT NULL DEFAULT 0,
      created_by_session TEXT,
      provider_id TEXT,
      source TEXT NOT NULL DEFAULT 'bot',
      cleared_at INTEGER,
      list_preview TEXT,
      list_preview_role TEXT,
      list_message_count INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_activity_at INTEGER
    );
    CREATE TABLE bot_session_links (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      profile_version INTEGER NOT NULL DEFAULT 1,
      role TEXT NOT NULL,
      route_key TEXT,
      created_at INTEGER NOT NULL,
      archived_at INTEGER
    );
    CREATE TABLE bot_lifecycle_events (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      session_id TEXT,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE bot_delegations (
      id TEXT PRIMARY KEY,
      requesting_bot_id TEXT NOT NULL DEFAULT '',
      target_bot_id TEXT NOT NULL DEFAULT '',
      parent_session_id TEXT NOT NULL,
      child_session_id TEXT,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_use_id TEXT,
      agent_meta TEXT,
      agent_kind TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER
    );
    CREATE UNIQUE INDEX uniq_messages_session_client ON messages (session_id, client_id);
  `);
  const client = {
    drizzle: drizzle(sqlite),
    query: async <T,>(sqlText: string, params: unknown[] = []) =>
      sqlite.prepare(sqlText).all(...params) as T[],
    queryOne: async <T,>(sqlText: string, params: unknown[] = []) =>
      (sqlite.prepare(sqlText).get(...params) as T | undefined) ?? null,
    tx: async <T,>(name: DbTxName, args: unknown, _opts?: unknown, assertWritable?: () => void) => {
      assertWritable?.();
      return tx(sqlite, { name, args }) as T;
    },
  } as unknown as DbClient;
  return { sqlite, client };
}

function seedCompanion(
  sqlite: Database.Database,
  opts: {
    botId: string;
    sessionId: string;
    status?: string;
    version?: number;
    sdkSessionId?: string | null;
    contextTokens?: number;
    createdAt: number;
    lastActivityAt: number;
    messageCount: number;
    messageContent?: string;
    messageStartAt?: number;
  },
) {
  sqlite.prepare(
    'INSERT INTO bot_profiles (id, display_name, status, current_version, canonical_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(opts.botId, opts.botId, opts.status ?? 'active', opts.version ?? 1, opts.sessionId, opts.createdAt, opts.lastActivityAt);
  sqlite.prepare(
    'INSERT INTO bot_profile_versions (id, bot_id, version, identity_source, capabilities_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(`${opts.botId}:v${opts.version ?? 1}`, opts.botId, opts.version ?? 1, 'identity', '{}', opts.createdAt);
  sqlite.prepare(
    `INSERT INTO sessions (id, title, status, source, sdk_session_id, context_tokens, created_at, updated_at, last_activity_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.sessionId,
    opts.botId,
    'active',
    'bot',
    opts.sdkSessionId === undefined ? `sdk-${opts.sessionId}` : opts.sdkSessionId,
    opts.contextTokens ?? 42_000,
    opts.createdAt,
    opts.lastActivityAt,
    opts.lastActivityAt,
  );
  sqlite.prepare(
    'INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
  ).run(`${opts.botId}:${opts.sessionId}`, opts.botId, opts.sessionId, opts.version ?? 1, 'canonical', opts.createdAt);
  const insertMsg = sqlite.prepare(
    'INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
  );
  const body = opts.messageContent ?? 'hello';
  const startAt = opts.messageStartAt ?? opts.lastActivityAt;
  for (let i = 0; i < opts.messageCount; i++) {
    const ts = opts.messageCount > 1 && startAt < opts.lastActivityAt
      ? Math.round(startAt + ((opts.lastActivityAt - startAt) * i) / (opts.messageCount - 1))
      : opts.lastActivityAt;
    insertMsg.run(`${opts.sessionId}:m${i}`, `${opts.sessionId}:c${i}`, opts.sessionId, i % 2 === 0 ? 'user' : 'assistant', body, ts);
  }
}

afterEach(() => {
  configureBotCanonicalReplacementCoordinator(async (_sessionId, operation) => operation());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('evaluateBotCanonicalRotation', () => {
  const now = 1_750_000_000_000;

  it('keeps normal sessions below caps unrotated', () => {
    expect(evaluateBotCanonicalRotation({
      messageCount: 120,
      contentBytes: 50_000,
      createdAt: now - 5 * 86_400_000,
      lastActivityAt: now - BOT_CANONICAL_ROTATE_IDLE_MS - 1,
    }, now)).toEqual({ shouldRotate: false });
  });

  it('defers soft message, soft byte, and age rotations until the idle window elapses', () => {
    const activeAt = now - BOT_CANONICAL_ROTATE_IDLE_MS + 1_000;
    const idleAt = now - BOT_CANONICAL_ROTATE_IDLE_MS;

    expect(evaluateBotCanonicalRotation({
      messageCount: BOT_CANONICAL_ROTATE_SOFT_MESSAGES,
      contentBytes: 1_000,
      createdAt: now - 86_400_000,
      lastActivityAt: activeAt,
    }, now)).toEqual({ shouldRotate: false });
    expect(evaluateBotCanonicalRotation({
      messageCount: BOT_CANONICAL_ROTATE_SOFT_MESSAGES,
      contentBytes: 1_000,
      createdAt: now - 86_400_000,
      lastActivityAt: idleAt,
    }, now)).toEqual({ shouldRotate: true, reason: 'soft-messages' });

    expect(evaluateBotCanonicalRotation({
      messageCount: 20,
      contentBytes: BOT_CANONICAL_ROTATE_SOFT_BYTES,
      createdAt: now - 86_400_000,
      lastActivityAt: idleAt,
    }, now)).toEqual({ shouldRotate: true, reason: 'soft-bytes' });

    expect(evaluateBotCanonicalRotation({
      messageCount: BOT_CANONICAL_ROTATE_AGE_MIN_MESSAGES - 1,
      contentBytes: 1_000,
      createdAt: now - BOT_CANONICAL_ROTATE_MAX_AGE_MS - 1,
      lastActivityAt: idleAt,
    }, now)).toEqual({ shouldRotate: false });
    expect(evaluateBotCanonicalRotation({
      messageCount: BOT_CANONICAL_ROTATE_AGE_MIN_MESSAGES,
      contentBytes: 1_000,
      createdAt: now - BOT_CANONICAL_ROTATE_MAX_AGE_MS,
      lastActivityAt: idleAt,
    }, now)).toEqual({ shouldRotate: true, reason: 'age' });
  });

  it('rotates immediately at hard message or byte caps regardless of idle window', () => {
    expect(evaluateBotCanonicalRotation({
      messageCount: BOT_CANONICAL_ROTATE_HARD_MESSAGES,
      contentBytes: 1_000,
      createdAt: now - 60_000,
      lastActivityAt: now - 1_000,
    }, now)).toEqual({ shouldRotate: true, reason: 'hard-messages' });

    expect(evaluateBotCanonicalRotation({
      messageCount: 10,
      contentBytes: BOT_CANONICAL_ROTATE_HARD_BYTES,
      createdAt: now - 60_000,
      lastActivityAt: now - 1_000,
    }, now)).toEqual({ shouldRotate: true, reason: 'hard-bytes' });
  });
});

describe('rotateOversizedBotCanonicalSessions', () => {
  const policy: BotCanonicalRotationPolicy = {
    softMessages: 5,
    hardMessages: 10,
    softBytes: 500,
    hardBytes: 1_000,
    maxAgeMs: 10_000,
    ageMinMessages: 2,
    idleMs: 1_000,
  };

  it('rotates only the backing native session in place while keeping canonical_session_id and all visible messages intact', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      const now = 50_000;
      seedCompanion(sqlite, { botId: 'bot-rotate', sessionId: 'sess-rotate', version: 3, createdAt: 40_000, lastActivityAt: 48_000, messageCount: 6 });
      seedCompanion(sqlite, { botId: 'bot-no-sdk', sessionId: 'sess-no-sdk', sdkSessionId: null, createdAt: 10_000, lastActivityAt: 20_000, messageCount: 12 });
      seedCompanion(sqlite, { botId: 'bot-small', sessionId: 'sess-small', createdAt: 45_000, lastActivityAt: 48_000, messageCount: 3 });
      seedCompanion(sqlite, { botId: 'bot-paused', sessionId: 'sess-paused', status: 'paused', createdAt: 10_000, lastActivityAt: 20_000, messageCount: 12 });
      seedCompanion(sqlite, { botId: 'bot-draft-soft', sessionId: 'sess-draft-soft', createdAt: 40_000, lastActivityAt: 48_000, messageCount: 6 });
      seedCompanion(sqlite, { botId: 'bot-draft-hard', sessionId: 'sess-draft-hard', createdAt: 40_000, lastActivityAt: 49_500, messageCount: 12 });
      seedCompanion(sqlite, { botId: 'bot-busy', sessionId: 'sess-busy', createdAt: 40_000, lastActivityAt: 48_000, messageCount: 12 });

      configureBotCanonicalReplacementCoordinator(async (sessionId, operation) => {
        if (sessionId === 'sess-busy') {
          throwIpcError('SESSION_RUNNING', 'Companion task is still running');
        }
        return operation();
      });

      const closeSession = vi.fn(async () => {});
      const onSessionPatched = vi.fn();

      const rotated = await rotateOversizedBotCanonicalSessions({
        client,
        assertCurrent: () => {},
        closeSession,
        onSessionPatched,
        hasDraft: id => id === 'sess-draft-soft' || id === 'sess-draft-hard',
        now: () => now,
        policy,
      });

      expect(rotated).toEqual([
        {
          botId: 'bot-draft-hard',
          sessionId: 'sess-draft-hard',
          previousSdkSessionId: 'sdk-sess-draft-hard',
          reason: 'hard-messages',
          messageCount: 12,
          contentBytes: 60,
        },
        {
          botId: 'bot-rotate',
          sessionId: 'sess-rotate',
          previousSdkSessionId: 'sdk-sess-rotate',
          reason: 'soft-messages',
          messageCount: 6,
          contentBytes: 30,
        },
      ]);

      expect(closeSession.mock.calls).toEqual([['sess-draft-hard'], ['sess-rotate']]);
      expect(onSessionPatched).toHaveBeenCalledWith('sess-rotate', {
        sdkSessionId: null,
        contextTokens: 0,
        updatedAt: new Date(now).toISOString(),
      });

      expect(sqlite.prepare("SELECT canonical_session_id FROM bot_profiles WHERE id = 'bot-rotate'").pluck().get())
        .toBe('sess-rotate');
      expect(sqlite.prepare("SELECT status, sdk_session_id, context_tokens, cleared_at FROM sessions WHERE id = 'sess-rotate'").get())
        .toEqual({ status: 'active', sdk_session_id: null, context_tokens: 0, cleared_at: null });
      expect(sqlite.prepare("SELECT COUNT(*) FROM messages WHERE session_id = 'sess-rotate' AND rewind_at IS NULL").pluck().get())
        .toBe(6);

      const rebuildRow = sqlite.prepare(
        "SELECT role, content, rewind_at FROM messages WHERE session_id = 'sess-rotate' AND role = 'context_rebuild'",
      ).get() as { role: string; content: string; rewind_at: number } | undefined;
      expect(rebuildRow).toBeDefined();
      expect(rebuildRow?.rewind_at).toBe(now);
      const parsed = JSON.parse(rebuildRow!.content) as {
        consumed: boolean;
        reason: string;
        sourceSdkSessionId: string;
        handoff: string;
      };
      expect(parsed.consumed).toBe(false);
      expect(parsed.reason).toBe('canonical-rotation');
      expect(parsed.sourceSdkSessionId).toBe('sdk-sess-rotate');
      expect(parsed.handoff).toContain('full conversation history intact');
    } finally {
      sqlite.close();
    }
  });

  it('measures message counts and age strictly after the latest context_rebuild boundary', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      const now = 50_000;
      seedCompanion(sqlite, {
        botId: 'bot-epoch',
        sessionId: 'sess-epoch',
        createdAt: 1_000,
        messageStartAt: 2_000,
        lastActivityAt: 10_000,
        messageCount: 15,
      });
      sqlite.prepare(
        "INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES ('rb-1', 'c-rb-1', 'sess-epoch', 'context_rebuild', '{}', 45000, 45000)",
      ).run();
      sqlite.prepare(
        "INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES ('m-after-1', 'c-after-1', 'sess-epoch', 'user', 'hi', 46000, NULL), ('m-after-2', 'c-after-2', 'sess-epoch', 'assistant', 'hey', 47000, NULL)",
      ).run();
      sqlite.prepare("UPDATE sessions SET last_activity_at = 47000, updated_at = 47000 WHERE id = 'sess-epoch'").run();

      const closeSession = vi.fn(async () => {});
      const rotated = await rotateOversizedBotCanonicalSessions({
        client,
        assertCurrent: () => {},
        closeSession,
        now: () => now,
        policy,
      });

      expect(rotated).toEqual([]);
      expect(closeSession).not.toHaveBeenCalled();
    } finally {
      sqlite.close();
    }
  });

  it('skips soft rotations while bot delegations are active but still rotates at hard cap', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      const now = 50_000;
      seedCompanion(sqlite, { botId: 'bot-soft', sessionId: 'sess-soft', createdAt: 10_000, lastActivityAt: 40_000, messageCount: 6 });
      seedCompanion(sqlite, { botId: 'bot-hard', sessionId: 'sess-hard', createdAt: 10_000, lastActivityAt: 49_500, messageCount: 12 });
      sqlite.prepare("INSERT INTO bot_delegations (id, parent_session_id, status) VALUES ('d1', 'sess-soft', 'running'), ('d2', 'sess-hard', 'waiting')").run();

      const closeSession = vi.fn(async () => {});
      const rotated = await rotateOversizedBotCanonicalSessions({
        client,
        assertCurrent: () => {},
        closeSession,
        now: () => now,
        policy,
      });

      expect(rotated.map(item => item.botId)).toEqual(['bot-hard']);
      expect(closeSession).toHaveBeenCalledTimes(1);
    } finally {
      sqlite.close();
    }
  });

  it('aborts the sweep immediately when the active account changes', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      const now = 50_000;
      seedCompanion(sqlite, { botId: 'bot-1', sessionId: 'sess-1', createdAt: 10_000, lastActivityAt: 20_000, messageCount: 8 });
      seedCompanion(sqlite, { botId: 'bot-2', sessionId: 'sess-2', createdAt: 10_000, lastActivityAt: 20_000, messageCount: 8 });

      let active = true;
      const closeSession = vi.fn(async () => {
        active = false;
      });
      await expect(rotateOversizedBotCanonicalSessions({
        client,
        assertCurrent: () => {
          if (!active) throw new Error('Account changed');
        },
        closeSession,
        now: () => now,
        policy,
      })).rejects.toThrow('Account changed');
      expect(closeSession).toHaveBeenCalledTimes(1);
    } finally {
      sqlite.close();
    }
  });
});

describe('restoreRotatedBotCanonicalSessions', () => {
  it('retries only confirmed reply origins after interruption and preserves newer bindings and cancellations', async () => {
    const { sqlite, client } = createFixtureDb();
    const records = new Map<string, string>();
    const open = () => new ScheduleReplyOrigins(() => ({
      assertCurrent() {},
      async read(id) { return records.get(id) ?? null; },
      async write(id, value) { records.set(id, value); },
    }));
    const origins = open();
    const save = (id: string, targetSessionId: string, clientId?: string) =>
      withScheduleReplyOrigin({
        targetSessionId, request: clientId ? { sessionId: targetSessionId, clientId } : undefined,
      }, async () => { await (await origins.prepare(id, targetSessionId))(); });
    const onScheduleChanged = vi.fn();
    const ensureQueueRestored = vi.fn(async (_id: string) => true);
    const hasPendingInput = vi.fn(() => false);
    const ports = {
      client, assertCurrent() {}, closeSession: vi.fn(async () => {}), onScheduleChanged,
      getScheduleReplyOrigins: () => origins, ensureQueueRestored, hasPendingInput,
    };
    try {
      vi.spyOn(grants, 'retargetScheduleGrants').mockResolvedValue(0);
      seedCompanion(sqlite, { botId: 'bot', sessionId: 'new', createdAt: 2, lastActivityAt: 3, messageCount: 1 });
      sqlite.exec(`
        INSERT INTO sessions (id, status, created_at, updated_at) VALUES ('old', 'archived', 1, 2);
        INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES ('history', 'bot', 'old', 'history', 1);
        INSERT INTO bot_lifecycle_events VALUES ('event', 'bot', 'new', 'canonical-rotated', '{"previousCanonicalSessionId":"old"}', 2);
        UPDATE messages SET agent_meta = '{"imSource":{"im":"feishu"}}';
      `);
      const insert = sqlite.prepare('INSERT INTO schedules VALUES (?, ?, ?, 3)');
      for (const id of ['local', 'paused', 'rebound', 'cancelled', 'changed', 'missing', 'wrong', 'expired', 'unrelated', 'legacy']) {
        insert.run(id, id === 'paused' ? 'paused' : id === 'expired' ? 'expired' : 'active', id === 'unrelated' ? 'old' : 'new');
        if (id !== 'legacy') await save(id, id === 'wrong' ? 'other' : 'new',
          id === 'missing' ? 'gone' : id === 'local' ? undefined : 'new:c0');
      }
      const before = new Map(records);
      ensureQueueRestored.mockRejectedValueOnce(new Error('snapshot unavailable')).mockResolvedValueOnce(false);
      await expect(restoreRotatedBotCanonicalSessions(ports)).resolves.toEqual([]);
      await expect(restoreRotatedBotCanonicalSessions(ports)).resolves.toEqual([]);
      hasPendingInput.mockReturnValueOnce(true);
      await expect(restoreRotatedBotCanonicalSessions(ports)).resolves.toEqual([]);
      expect(ensureQueueRestored).toHaveBeenCalledWith('new');
      expect(ports.closeSession).not.toHaveBeenCalled();
      expect(records).toEqual(before);
      vi.spyOn(origins, 'restoreCanonicalTarget').mockRejectedValue(new Error('write interrupted'));
      await expect(restoreRotatedBotCanonicalSessions(ports)).resolves.toHaveLength(1);
      expect(records).toEqual(before);
      expect(onScheduleChanged.mock.calls.flat().sort()).toEqual(
        ['cancelled', 'changed', 'legacy', 'local', 'missing', 'paused', 'rebound', 'wrong'],
      );
      await expect(origins.read('local', 'old')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
      await save('rebound', 'other');
      await save('changed', 'new');
      sqlite.exec(`
        UPDATE schedules SET target_session_id = 'other' WHERE id = 'rebound';
        DELETE FROM schedules WHERE id = 'cancelled';
      `);
      const reopened = open();
      const restarted = { ...ports, client: { ...client }, getScheduleReplyOrigins: () => reopened };
      await expect(restoreRotatedBotCanonicalSessions(restarted)).resolves.toEqual([]);
      expect(await reopened.read('local', 'old')).toBeNull();
      expect(await reopened.read('paused', 'old')).toEqual({ sessionId: 'old', clientId: 'new:c0' });
      expect(await reopened.read('rebound', 'other')).toBeNull();
      expect(await reopened.read('changed', 'new')).toBeNull();
      expect(records.has('legacy')).toBe(false);
      for (const id of ['wrong', 'missing', 'cancelled', 'expired', 'unrelated']) {
        expect(records.get(id)).toBe(before.get(id));
        await expect(reopened.read(id, 'old')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
      }
      const recovered = new Map(records);
      await restoreRotatedBotCanonicalSessions({ ...ports, client: { ...client }, getScheduleReplyOrigins: open });
      expect(records).toEqual(recovered);
      sqlite.exec(`UPDATE bot_lifecycle_events SET payload_json = '{"retargetedScheduleCount":1,"restoredFromSessionIds":["new"]}'
                    WHERE event_type = 'canonical-rotation-reverted'`);
      records.set('local', before.get('local')!);
      await restoreRotatedBotCanonicalSessions({ ...ports, client: { ...client }, getScheduleReplyOrigins: open });
      await expect(reopened.read('local', 'old')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    } finally {
      sqlite.close();
    }
  });

  it('automatically restores multi-hop legacy canonical rotations and merges post-rotation messages back', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      sqlite.exec(`
        CREATE TABLE im_bindings (
          channel TEXT NOT NULL,
          bot_context_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          scope_key TEXT NOT NULL DEFAULT '',
          target_session_id TEXT NOT NULL,
          attached_at INTEGER NOT NULL,
          PRIMARY KEY (channel, bot_context_id, user_id, scope_key)
        );
      `);
      seedCompanion(sqlite, { botId: 'bot-legacy', sessionId: 'sess-1', createdAt: 1_000, lastActivityAt: 5_000, messageCount: 3 });

      sqlite.prepare("UPDATE sessions SET status = 'archived', sdk_session_id = 'sdk-old' WHERE id = 'sess-1'").run();
      sqlite.prepare("UPDATE bot_session_links SET role = 'history', archived_at = 10000 WHERE session_id = 'sess-1'").run();

      sqlite.prepare(
        "INSERT INTO sessions (id, title, status, source, sdk_session_id, created_at, updated_at, last_activity_at) VALUES ('sess-2', 'bot-legacy', 'archived', 'bot', NULL, 10000, 15000, 15000)",
      ).run();
      sqlite.prepare(
        "INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at, archived_at) VALUES ('bot-legacy:sess-2', 'bot-legacy', 'sess-2', 1, 'history', 10000, 20000)",
      ).run();
      sqlite.prepare(
        "INSERT INTO bot_lifecycle_events (id, bot_id, session_id, event_type, payload_json, created_at) VALUES ('ev-1', 'bot-legacy', 'sess-2', 'canonical-rotated', ?, 10000)",
      ).run(JSON.stringify({ previousCanonicalSessionId: 'sess-1' }));

      sqlite.prepare(
        "INSERT INTO sessions (id, title, status, source, sdk_session_id, created_at, updated_at, last_activity_at) VALUES ('sess-3', 'bot-legacy', 'active', 'bot', 'sdk-3', 20000, 25000, 25000)",
      ).run();
      sqlite.prepare(
        "INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at, archived_at) VALUES ('bot-legacy:sess-3', 'bot-legacy', 'sess-3', 1, 'canonical', 20000, NULL)",
      ).run();
      sqlite.prepare("UPDATE bot_profiles SET canonical_session_id = 'sess-3' WHERE id = 'bot-legacy'").run();
      sqlite.prepare(
        "INSERT INTO bot_lifecycle_events (id, bot_id, session_id, event_type, payload_json, created_at) VALUES ('ev-2', 'bot-legacy', 'sess-3', 'canonical-rotated', ?, 20000)",
      ).run(JSON.stringify({ previousCanonicalSessionId: 'sess-2' }));

      sqlite.prepare(
        "INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES ('m-s2', 'c-s2', 'sess-2', 'user', 'mid message', 12000, NULL), ('m-s3', 'c-s3', 'sess-3', 'user', 'latest message', 22000, NULL)",
      ).run();
      sqlite.prepare(
        "INSERT INTO im_bindings (channel, bot_context_id, user_id, scope_key, target_session_id, attached_at) VALUES ('feishu', 'app-1', 'u-1', '', 'sess-3', 20000)",
      ).run();

      const retargetSpy = vi.spyOn(bindingStore, 'retargetSession').mockResolvedValue(true);
      const closeSession = vi.fn(async () => {});
      const onSessionPatched = vi.fn();
      const onBotProfileChanged = vi.fn();

      const restored = await restoreRotatedBotCanonicalSessions({
        ensureQueueRestored: async () => true, hasPendingInput: () => false,
        onScheduleChanged: vi.fn(),
        getScheduleReplyOrigins: () => scheduleReplyOrigins,
        client,
        assertCurrent: () => {},
        closeSession,
        onSessionPatched,
        onBotProfileChanged,
        now: () => 30_000,
      });

      expect(restored).toEqual([
        {
          botId: 'bot-legacy',
          previousCanonicalSessionId: 'sess-3',
          restoredCanonicalSessionId: 'sess-1',
          restoredMessageCount: 2,
        },
      ]);
      expect(sqlite.prepare("SELECT canonical_session_id FROM bot_profiles WHERE id = 'bot-legacy'").pluck().get())
        .toBe('sess-1');
      expect(sqlite.prepare("SELECT COUNT(*) FROM messages WHERE session_id = 'sess-1' AND rewind_at IS NULL").pluck().get())
        .toBe(5);
      expect(retargetSpy).toHaveBeenCalledWith('sess-3', 'sess-1');
      expect(onSessionPatched).toHaveBeenCalledWith('sess-1', {
        status: 'active',
        sdkSessionId: null,
        contextTokens: 0,
        updatedAt: new Date(30_000).toISOString(),
      });
      expect(onBotProfileChanged).toHaveBeenCalledWith('bot-legacy');

      const secondPass = await restoreRotatedBotCanonicalSessions({
        ensureQueueRestored: async () => true, hasPendingInput: () => false,
        onScheduleChanged: vi.fn(),
        getScheduleReplyOrigins: () => scheduleReplyOrigins,
        client,
        assertCurrent: () => {},
        closeSession,
        now: () => 31_000,
      });
      expect(secondPass).toEqual([]);
    } finally {
      sqlite.close();
    }
  });
});

describe('startBotCanonicalRotationMaintenance', () => {
  it('runs quick restore, periodic scans, and stops cleanly when disposed', async () => {
    vi.useFakeTimers();
    const { sqlite, client } = createFixtureDb();
    try {
      const read = vi.fn(() => ({
        ensureQueueRestored: async () => true, hasPendingInput: () => false,
        onScheduleChanged: vi.fn(),
        getScheduleReplyOrigins: () => scheduleReplyOrigins,
        client,
        assertCurrent: () => {},
        closeSession: vi.fn(async () => {}),
      }));
      const stop = startBotCanonicalRotationMaintenance(read, {
        restoreInitialDelayMs: 20,
        initialDelayMs: 50,
        intervalMs: 100,
      });

      await vi.advanceTimersByTimeAsync(20);
      expect(read).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(30);
      expect(read).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(100);
      expect(read).toHaveBeenCalledTimes(3);

      stop();
      await vi.advanceTimersByTimeAsync(500);
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      sqlite.close();
    }
  });
});

describe('buildBotNativeRotationHandoff & syncPostCanonicalRotationRuntime', () => {
  it('builds a compact canonical-rotation carry-over handoff with companion history recall scope', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      seedCompanion(sqlite, { botId: 'bot-h', sessionId: 'sess-current', createdAt: 1_000, lastActivityAt: 5_000, messageCount: 0 });
      sqlite.prepare(
        "INSERT INTO sessions (id, title, status, source, created_at, updated_at) VALUES ('sess-older', 'bot-h', 'archived', 'bot', 500, 900)",
      ).run();
      sqlite.prepare(
        "INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at, archived_at) VALUES ('bot-h:sess-older', 'bot-h', 'sess-older', 1, 'history', 500, 900)",
      ).run();
      sqlite.prepare(
        `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
         VALUES ('m1', 'c1', 'sess-current', 'user', 'Remember to deploy billing v2 on Friday', 1000, NULL),
                ('m2', 'c2', 'sess-current', 'assistant', 'Got it, billing v2 deployment is noted for Friday.', 1100, NULL)`,
      ).run();

      const built = await buildBotNativeRotationHandoff({
        client,
        sessionId: 'sess-current',
        agentKind: 'acp',
        model: 'gemini-4',
        providerId: 'acp-1',
        sdkSessionId: 'sdk-old',
      });

      expect(built).not.toBeNull();
      expect(built!.sourceUserClientId).toBe('c1');
      expect(Buffer.byteLength(built!.handoff, 'utf8')).toBeLessThanOrEqual(
        BOT_CANONICAL_ROTATE_HANDOFF_MAX_BYTES,
      );
      expect(built!.handoff).toContain('Remember to deploy billing v2 on Friday');
      expect(built!.handoff).toContain('sess-current');
      expect(built!.handoff).toContain('sess-older');
      expect(built!.handoff).toContain('search_chat_history');

      const parsed = JSON.parse(built!.marker.content) as {
        consumed: boolean;
        reason: string;
        sourceSdkSessionId: string;
        sourceAgentKind: string;
      };
      expect(parsed.consumed).toBe(false);
      expect(parsed.reason).toBe('canonical-rotation');
      expect(parsed.sourceSdkSessionId).toBe('sdk-old');
      expect(parsed.sourceAgentKind).toBe('acp');
    } finally {
      sqlite.close();
    }
  });

  it('retargets in-memory SqliteBindingStore entries atomically across canonical restore', async () => {
    const store = new SqliteBindingStore();
    const events: Array<{ value: string | null; prevValue?: string | null }> = [];
    store.onChange(event => events.push({ value: event.value, prevValue: event.prevValue }));
    const identity = { channel: 'feishu', botContextId: 'app-1', userId: 'ou-1', scopeKey: '' };
    await store.reloadFromSnapshot(() => ({
      winnersByTarget: new Map([['sess-new', { identity, cardMessageId: 'card-1', attachedAt: 1 }]]),
      staleIdentities: [],
    }));
    expect(store.get(identity)).toBe('sess-new');
    expect(store.findByTarget('sess-new')).toEqual(identity);

    expect(await store.retargetSession('sess-new', 'sess-old')).toBe(true);
    expect(store.get(identity)).toBe('sess-old');
    expect(store.findByTarget('sess-new')).toBeNull();
    expect(store.findByTarget('sess-old')).toEqual(identity);
    expect(store.getAttachCardMessageId(identity)).toBe('card-1');
    expect(events).toEqual([{ value: 'sess-old', prevValue: 'sess-new' }]);
    expect(await store.retargetSession('sess-missing', 'sess-x')).toBe(false);

    const retargetSpy = vi.spyOn(bindingStore, 'retargetSession').mockResolvedValue(true);
    await syncPostCanonicalRotationRuntime({
      botId: 'bot-h',
      previousSessionIds: ['sess-new'],
      nextSessionId: 'sess-old',
      retargetedScheduleIds: [],
      retargetedImBindings: 1,
      retargetedDelegations: 0,
      assertCurrent: () => {},
      warn: vi.fn(),
    });
    expect(retargetSpy).toHaveBeenCalledWith('sess-new', 'sess-old');
  });
});
