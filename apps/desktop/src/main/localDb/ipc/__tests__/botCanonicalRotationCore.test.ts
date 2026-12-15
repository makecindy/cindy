import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../../client/DbClient.js';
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
  rotateOversizedBotCanonicalSessions,
  startBotCanonicalRotationMaintenance,
  type BotCanonicalRotationPolicy,
} from '../botCanonicalRotationCore.js';
import {
  BOT_CANONICAL_ROTATE_HANDOFF_MAX_BYTES,
  buildBotCanonicalRotationHandoff,
  syncPostCanonicalRotationRuntime,
} from '../botCanonicalRotationHandoff.js';
import { bindingStore, SqliteBindingStore } from '../../../im/binding.js';

function createFixtureDb(): { sqlite: Database.Database; client: DbClient } {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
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
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      source TEXT NOT NULL DEFAULT 'bot',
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
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      rewind_at INTEGER,
      created_at INTEGER NOT NULL
    );
  `);
  const client = { drizzle: drizzle(sqlite) } as unknown as DbClient;
  return { sqlite, client };
}

function seedCompanion(
  sqlite: Database.Database,
  opts: {
    botId: string;
    sessionId: string;
    status?: string;
    version?: number;
    createdAt: number;
    lastActivityAt: number;
    messageCount: number;
    messageContent?: string;
  },
) {
  sqlite.prepare(
    'INSERT INTO bot_profiles (id, display_name, status, current_version, canonical_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(opts.botId, opts.botId, opts.status ?? 'active', opts.version ?? 1, opts.sessionId, opts.createdAt, opts.lastActivityAt);
  sqlite.prepare(
    'INSERT INTO sessions (id, title, status, source, created_at, updated_at, last_activity_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(opts.sessionId, opts.botId, 'active', 'bot', opts.createdAt, opts.lastActivityAt, opts.lastActivityAt);
  sqlite.prepare(
    'INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
  ).run(`${opts.botId}:${opts.sessionId}`, opts.botId, opts.sessionId, opts.version ?? 1, 'canonical', opts.createdAt);
  const insertMsg = sqlite.prepare(
    'INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  const body = opts.messageContent ?? 'hello';
  for (let i = 0; i < opts.messageCount; i++) {
    insertMsg.run(`${opts.sessionId}:m${i}`, opts.sessionId, i % 2 === 0 ? 'user' : 'assistant', body, opts.lastActivityAt);
  }
}

afterEach(() => {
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

  it('counts only messages since a live rebuild and restarts the age window', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      seedCompanion(sqlite, { botId: 'b', sessionId: 's', createdAt: 1, lastActivityAt: 20_000, messageCount: 12 });
      sqlite.exec("INSERT INTO messages(id,session_id,role,content,created_at) VALUES ('r','s','context_rebuild','{}',45000),('u','s','user','a',46000),('a','s','assistant','b',47000)");
      const rotate = vi.fn();
      await rotateOversizedBotCanonicalSessions({ client, policy, assertCurrent: () => {}, now: () => 50_000, rotate });
      expect(rotate).not.toHaveBeenCalled();
    } finally {
      sqlite.close();
    }
  });

  it('rotates oversized idle companions while skipping small, paused, draft-holding, and running companions', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      const now = 50_000;
      seedCompanion(sqlite, { botId: 'bot-rotate', sessionId: 'sess-rotate', version: 3, createdAt: 40_000, lastActivityAt: 48_000, messageCount: 6 });
      seedCompanion(sqlite, { botId: 'bot-small', sessionId: 'sess-small', createdAt: 45_000, lastActivityAt: 48_000, messageCount: 3 });
      seedCompanion(sqlite, { botId: 'bot-paused', sessionId: 'sess-paused', status: 'paused', createdAt: 10_000, lastActivityAt: 20_000, messageCount: 12 });
      seedCompanion(sqlite, { botId: 'bot-draft', sessionId: 'sess-draft', createdAt: 40_000, lastActivityAt: 48_000, messageCount: 12 });
      seedCompanion(sqlite, { botId: 'bot-busy', sessionId: 'sess-busy', createdAt: 40_000, lastActivityAt: 48_000, messageCount: 12 });

      const rotate = vi.fn(async (input) => {
        if (input.botId === 'bot-busy') {
          throwIpcError('SESSION_RUNNING', 'Companion task is still running');
        }
        return {
          created: true,
          canonicalSessionId: `${input.botId}-next`,
          session: {} as never,
        };
      });

      const outcomes = await rotateOversizedBotCanonicalSessions({
        client,
        assertCurrent: () => {},
        hasDraft: sessionId => sessionId === 'sess-draft',
        rotate,
        now: () => now,
        policy,
      });

      expect(outcomes).toEqual([
        {
          botId: 'bot-rotate',
          previousSessionId: 'sess-rotate',
          nextSessionId: 'bot-rotate-next',
          reason: 'soft-messages',
          messageCount: 6,
          contentBytes: 30,
        },
      ]);
      expect(rotate).toHaveBeenCalledWith({
        botId: 'bot-rotate',
        expectedCanonicalSessionId: 'sess-rotate',
        expectedProfileVersion: 3,
        allowRotateActive: true,
      });
      expect(rotate).not.toHaveBeenCalledWith(expect.objectContaining({ botId: 'bot-draft' }));
      expect(rotate).not.toHaveBeenCalledWith(expect.objectContaining({ botId: 'bot-paused' }));
      expect(rotate).not.toHaveBeenCalledWith(expect.objectContaining({ botId: 'bot-small' }));
    } finally {
      sqlite.close();
    }
  });

  it('aborts the sweep immediately when owner scope changes mid-sweep', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      const now = 50_000;
      seedCompanion(sqlite, { botId: 'bot-a', sessionId: 'sess-a', createdAt: 40_000, lastActivityAt: 48_000, messageCount: 12 });
      seedCompanion(sqlite, { botId: 'bot-b', sessionId: 'sess-b', createdAt: 40_000, lastActivityAt: 48_000, messageCount: 12 });

      let ownerCurrent = true;
      const rotate = vi.fn(async (input) => {
        ownerCurrent = false;
        return { created: true, canonicalSessionId: `${input.botId}-next`, session: {} as never };
      });

      await expect(rotateOversizedBotCanonicalSessions({
        client,
        assertCurrent: () => {
          if (!ownerCurrent) throw new Error('Account changed');
        },
        rotate,
        now: () => now,
        policy,
      })).rejects.toThrow('Account changed');
      expect(rotate).toHaveBeenCalledTimes(1);
    } finally {
      sqlite.close();
    }
  });

  it('schedules periodic sweeps and stops cleanly when disposed', async () => {
    vi.useFakeTimers();
    const { sqlite, client } = createFixtureDb();
    try {
      const now = 50_000;
      seedCompanion(sqlite, { botId: 'bot-timer', sessionId: 'sess-timer', createdAt: 40_000, lastActivityAt: 48_000, messageCount: 12 });
      const rotate = vi.fn(async () => ({ created: false, canonicalSessionId: 'sess-timer', session: {} as never }));
      const stop = startBotCanonicalRotationMaintenance(
        () => ({ client, assertCurrent: () => {}, rotate, now: () => now, policy }),
        { initialDelayMs: 500, intervalMs: 1_000 },
      );

      await vi.advanceTimersByTimeAsync(500);
      expect(rotate).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(rotate).toHaveBeenCalledTimes(2);

      stop();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(rotate).toHaveBeenCalledTimes(2);
    } finally {
      sqlite.close();
    }
  });

  it('defers soft rotation when active bot delegations exist but still rotates on hard ceiling', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      sqlite.exec(`
        CREATE TABLE bot_delegations (
          id TEXT PRIMARY KEY,
          requesting_bot_id TEXT NOT NULL,
          target_bot_id TEXT NOT NULL,
          parent_session_id TEXT NOT NULL,
          child_session_id TEXT,
          status TEXT NOT NULL
        );
      `);
      const now = 50_000;
      seedCompanion(sqlite, { botId: 'bot-soft', sessionId: 'sess-soft', createdAt: 1_000, lastActivityAt: 10_000, messageCount: 6 });
      seedCompanion(sqlite, { botId: 'bot-hard', sessionId: 'sess-hard', createdAt: 40_000, lastActivityAt: 49_000, messageCount: 12 });
      sqlite.prepare(`INSERT INTO bot_delegations (id, requesting_bot_id, target_bot_id, parent_session_id, child_session_id, status)
        VALUES ('d1', 'bot-soft', 'other', 'sess-soft', 'c1', 'running'),
               ('d2', 'bot-hard', 'other', 'sess-hard', 'c2', 'running')`).run();

      const rotate = vi.fn(async (input) => ({
        created: true,
        canonicalSessionId: `${input.botId}-next`,
        session: {} as never,
      }));
      const outcomes = await rotateOversizedBotCanonicalSessions({
        client,
        assertCurrent: () => {},
        rotate,
        now: () => now,
        policy,
      });
      expect(outcomes.map(o => o.botId)).toEqual(['bot-hard']);
      expect(rotate).not.toHaveBeenCalledWith(expect.objectContaining({ botId: 'bot-soft' }));
    } finally {
      sqlite.close();
    }
  });

  it('builds a compact carry-over handoff with companion history recall session ids', async () => {
    const sqlite = new Database(':memory:');
    try {
      sqlite.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          source TEXT NOT NULL,
          cleared_at INTEGER,
          created_at INTEGER NOT NULL,
          agent_kind TEXT NOT NULL DEFAULT 'acp',
          model TEXT NOT NULL DEFAULT 'gemini-4',
          provider_id TEXT
        );
        CREATE TABLE bot_session_links (
          id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          role TEXT NOT NULL,
          route_key TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE bot_delegations (
          id TEXT PRIMARY KEY,
          requesting_bot_id TEXT NOT NULL,
          target_bot_id TEXT NOT NULL,
          child_session_id TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          client_id TEXT,
          session_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          tool_use_id TEXT,
          agent_meta TEXT,
          created_at INTEGER NOT NULL,
          rewind_at INTEGER
        );
      `);
      sqlite.prepare("INSERT INTO sessions (id, source, created_at, agent_kind, model) VALUES ('s-old', 'bot', 100, 'acp', 'gemini-4'), ('s-older', 'bot', 50, 'acp', 'gemini-4')").run();
      sqlite.prepare("INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES ('l1', 'bot-1', 's-old', 'canonical', 100), ('l2', 'bot-1', 's-older', 'history', 50)").run();
      sqlite.prepare("INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES ('m1', 'c1', 's-old', 'user', ?, 101), ('m2', 'c2', 's-old', 'assistant', ?, 102)").run(
        JSON.stringify({ text: 'Remember we agreed on full-screen fold layout.' }),
        JSON.stringify({ text: 'Understood, keeping full-screen fold stage with black side bars.' }),
      );

      const client = {
        drizzle: drizzle(sqlite),
        queryOne: async (sqlText: string, params?: unknown[]) => sqlite.prepare(sqlText).get(...(params ?? [])),
        query: async (sqlText: string, params?: unknown[]) => sqlite.prepare(sqlText).all(...(params ?? [])),
      } as unknown as DbClient;

      const marker = await buildBotCanonicalRotationHandoff({
        client,
        previousSessionId: 's-old',
        nextSessionId: 's-new',
        nextAgentKind: 'acp',
      });
      expect(marker).not.toBeNull();
      const parsed = JSON.parse(marker!.content) as {
        handoff: string;
        consumed: boolean;
        reason: string;
        previousCanonicalSessionId: string;
      };
      expect(parsed.consumed).toBe(false);
      expect(parsed.reason).toBe('canonical-rotation');
      expect(parsed.previousCanonicalSessionId).toBe('s-old');
      expect(Buffer.byteLength(parsed.handoff, 'utf8')).toBeLessThanOrEqual(BOT_CANONICAL_ROTATE_HANDOFF_MAX_BYTES + 2048);
      expect(parsed.handoff).toContain('full-screen fold layout');
      expect(parsed.handoff).toContain('Recalling earlier history');
      expect(parsed.handoff).toContain('search_chat_history');
      expect(parsed.handoff).toContain('"s-new"');
      expect(parsed.handoff).toContain('"s-old"');
      expect(parsed.handoff).toContain('"s-older"');
    } finally {
      sqlite.close();
    }
  });

  it('retargets in-memory IM bindings atomically on canonical rotation', async () => {
    const store = new SqliteBindingStore();
    const events: Array<{ value: string | null; prevValue?: string | null }> = [];
    store.onChange(event => events.push({ value: event.value, prevValue: event.prevValue }));
    const identity = { channel: 'feishu', botContextId: 'app-1', userId: 'ou_1', scopeKey: '' };
    await store.reloadFromSnapshot(() => ({
      winnersByTarget: new Map([['s-old', { identity, cardMessageId: 'card-1', attachedAt: 1 }]]),
      staleIdentities: [],
    }));
    expect(store.get(identity)).toBe('s-old');
    expect(store.findByTarget('s-old')).toEqual(identity);

    expect(await store.retargetSession('s-old', 's-new')).toBe(true);
    expect(store.get(identity)).toBe('s-new');
    expect(store.findByTarget('s-old')).toBeNull();
    expect(store.findByTarget('s-new')).toEqual(identity);
    expect(store.getAttachCardMessageId(identity)).toBe('card-1');
    expect(events).toEqual([{ value: 's-new', prevValue: 's-old' }]);
    expect(await store.retargetSession('s-missing', 's-new')).toBe(false);
  });

  it('syncs in-memory bindingStore after canonical rotation without failing on zero schedule grants', async () => {
    const identity = { channel: 'feishu', botContextId: 'app-sync', userId: 'ou_sync', scopeKey: '' };
    const warn = vi.fn();
    await bindingStore.reloadFromSnapshot(() => ({
      winnersByTarget: new Map([['s-rot-old', { identity, cardMessageId: null, attachedAt: 1 }]]),
      staleIdentities: [],
    }));
    try {
      await syncPostCanonicalRotationRuntime({
        botId: 'bot-sync',
        previousSessionId: 's-rot-old',
        nextSessionId: 's-rot-new',
        retargetedScheduleIds: [],
        retargetedImBindings: 1,
        retargetedDelegations: 0,
        assertCurrent: () => {},
        warn,
      });
      expect(bindingStore.get(identity)).toBe('s-rot-new');
      expect(bindingStore.findByTarget('s-rot-old')).toBeNull();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      bindingStore.resetRuntime();
    }
  });
});
