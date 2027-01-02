import * as currentDb from '../../client/current.js';
import { findPendingAgentHandoffEntry } from '../../agentHandoffPendingQueries.js';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  collaborationSettingsDefaults,
  notifyBotRotationIntervalChanged,
  readHostCollaborationSettings,
} from '../../../maker-host/collaborationSettingsCore.js';
import { defaultBotRotation } from '../../../../shared/botRotationSettings.js';
import { setCurrentDbClient, clearCurrentDbClient } from '../../client/current.js';
import { contextSnapshotForEvent } from '../../../maker-ipc/sessionContextSnapshot.js';
import { rememberRotationContext } from '../../../maker-ipc/botRotationContext.js';
import { ScheduleReplyOrigins, withScheduleReplyOrigin } from '../../../scheduler-host/replyOrigin.js';
import * as grants from '../../../scheduler-host/feishuDeliveryStore.js';
import { scheduleReplyOrigins } from '../../../scheduler-host/replyOriginFilesCore.js';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { readAgentHandoffHistoryPage } from '../../agentHandoffHistory.js';
import type { DbClient } from '../../client/DbClient.js';
import { currentDbRpcAdmissionClass } from '../../client/rpcAdmission.js';
import type { DbTxName } from '../../client/tx/types.js';
import { tx } from '../../worker/opHandlers/tx.js';
import { attachHandoffToUserMessage, createAgentHandoffPendingRegistry } from '../../../maker-ipc/agentHandoff.js';
import { configureBotCanonicalReplacementCoordinator } from '../../../maker-ipc/botCanonicalReplacementCoordinator.js';
import { tryBeginSessionWrite } from '../../../maker-ipc/clearSessionBoundary.js';
import { throwIpcError } from '../../../utils/ipcValidate.js';
import {
  BOT_CANONICAL_ROTATE_AGE_MIN_MESSAGES,
  BOT_CANONICAL_ROTATE_HARD_BYTES,
  BOT_CANONICAL_ROTATE_HARD_MESSAGES,
  BOT_CANONICAL_ROTATE_IDLE_MS,
  BOT_CANONICAL_ROTATE_MAX_AGE_MS,
  BOT_CANONICAL_ROTATE_SOFT_BYTES,
  BOT_CANONICAL_ROTATE_SOFT_MESSAGES,
  BOT_CANONICAL_ROTATION_CANDIDATES_SQL,
  BOT_CANONICAL_ROTATION_STATS_SQL,
  evaluateBotCanonicalRotation,
  restoreRotatedBotCanonicalSessions,
  rotateOversizedBotCanonicalSessions,
  startBotCanonicalRotationMaintenance,
  type BotCanonicalRotationPolicy,
} from '../botCanonicalRotationCore.js';
import { rotateOversizedBotGroupMainLanes } from '../botSessionSlimmingCore.js';
import { readShownCardClientIds } from '../../../git-context/shownCards.js';
import {
  BOT_CANONICAL_ROTATE_HANDOFF_MAX_BYTES,
  buildBotNativeRotationHandoff,
  syncPostCanonicalRotationRuntime,
} from '../botCanonicalRotationHandoff.js';
import { bindingStore, SqliteBindingStore } from '../../../im/binding.js';
import { createCompanionMirror, type CompanionMirrorRow } from '../../../companion-cloud/mirror.js';
import { importCloudHistoryDetailed } from '../../../companion-cloud/materialize.js';
import { fakeApi, memoryState } from '../../../companion-cloud/__tests__/fakes.js';
import { buildLocalCloudMessageMatcher } from '../../../mcp-integrations/companionCloudHistory.js';

function createPendingHandoff() {
  return createAgentHandoffPendingRegistry(async () => null);
}

function idleQueuePorts() {
  return {
    ensureQueueRestored: async () => true,
    hasPendingInput: () => false,
  };
}

function idleRestorePorts() {
  return {
    pendingHandoff: createPendingHandoff(),
    ...idleQueuePorts(),
    onScheduleChanged: vi.fn(),
    getScheduleReplyOrigins: () => scheduleReplyOrigins,
  };
}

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
    CREATE INDEX idx_messages_session_created ON messages (session_id, created_at);
    CREATE INDEX idx_bot_profiles_status_updated ON bot_profiles (status, updated_at);
    CREATE UNIQUE INDEX uniq_bot_session_links_session ON bot_session_links (session_id);
    CREATE UNIQUE INDEX uniq_bot_session_links_canonical_per_bot ON bot_session_links (bot_id) WHERE role = 'canonical';
    CREATE INDEX idx_bot_session_links_bot_role ON bot_session_links (bot_id, role);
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

  it.each(['sealed', 'clear in progress', 'owner changed'] as const)(
    'keeps newer group handoff cache state when the rotation is interrupted (%s)',
    async interruption => {
      const { sqlite, client } = createFixtureDb();
      const sessionId = 'group-guard';
      try {
        const lastActivityAt = 100_000;
        seedCompanion(sqlite, {
          botId: 'group-guard-bot',
          sessionId,
          createdAt: 1,
          lastActivityAt,
          messageCount: 40,
          messageStartAt: 1,
          messageContent: 'prior group conversation',
        });
        sqlite.prepare("UPDATE bot_session_links SET role = 'group', route_key = 'room:main' WHERE session_id = ?").run(sessionId);
        const pending = createPendingHandoff();
        pending.set(sessionId, 'old-group');
        const clear = vi.spyOn(pending, 'clear');
        let current = true;
        const commit = client.tx.bind(client);
        vi.spyOn(client, 'tx').mockImplementationOnce(async (...args) => {
          const result = await commit(...args);
          if (interruption === 'sealed') pending.sealClearBoundary(sessionId);
          if (interruption === 'clear in progress') {
            const release = tryBeginSessionWrite(sessionId, 'clear');
            if (!release) throw new Error('Could not start clear');
            onTestFinished(release);
          }
          if (interruption === 'owner changed') {
            current = false;
            pending.set(sessionId, 'new-owner');
          }
          return result;
        });
        const rotation = rotateOversizedBotGroupMainLanes({
          client,
          pendingHandoff: pending,
          assertCurrent() {
            if (!current) throw new Error('Account changed');
          },
          closeSession: async () => {},
          now: () => lastActivityAt + 15 * 86_400_000,
        });
        if (interruption === 'owner changed') await expect(rotation).rejects.toThrow('Account changed');
        else await expect(rotation).resolves.toEqual([]);
        expect(clear).not.toHaveBeenCalled();
        if (interruption === 'sealed') expect(await pending.peek(sessionId)).toBeNull();
        else if (interruption === 'owner changed') expect(await pending.peek(sessionId)).toBe('new-owner');
        else expect(await pending.peek(sessionId)).toBe('old-group');
      } finally {
        sqlite.close();
      }
    },
  );

  it('drops the cached miss when the group lane is archived during rotation', async () => {
    const { sqlite, client } = createFixtureDb();
    const sessionId = 'group-session';
    try {
      const lastActivityAt = 100_000;
      seedCompanion(sqlite, {
        botId: 'group-bot',
        sessionId,
        createdAt: 1,
        lastActivityAt,
        messageCount: 40,
        messageStartAt: 1,
        messageContent: 'prior group conversation',
      });
      sqlite.prepare("UPDATE bot_session_links SET role = 'group', route_key = 'room:main' WHERE session_id = ?").run(sessionId);
      vi.spyOn(currentDb, 'getDbClient').mockReturnValue(client);
      const pending = createAgentHandoffPendingRegistry(findPendingAgentHandoffEntry);
      expect(await pending.peek(sessionId)).toBeNull();
      const rotated = await rotateOversizedBotGroupMainLanes({
        client,
        pendingHandoff: pending,
        assertCurrent: () => {},
        closeSession: vi.fn(async () => {
          sqlite.prepare('UPDATE bot_session_links SET archived_at = ? WHERE session_id = ?').run(lastActivityAt, sessionId);
        }),
        now: () => lastActivityAt + 15 * 86_400_000,
      });
      expect(rotated).toEqual([]);
      expect(sqlite.prepare('SELECT sdk_session_id FROM sessions WHERE id = ?').pluck().get(sessionId)).toBeNull();
      const saved = await findPendingAgentHandoffEntry(sessionId);
      expect(saved?.text).toContain('prior group conversation');
      expect(saved?.text).toContain('search_chat_history');
      const first = attachHandoffToUserMessage('continue', (await pending.peek(sessionId)) ?? '');
      expect(first.attached).toBe(true);
      expect(first.wire).toBe(`${saved!.text}\n\ncontinue`);
      pending.consume(sessionId);
      expect(await pending.peek(sessionId)).toBeNull();
    } finally {
      sqlite.close();
    }
  });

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

      const query = vi.fn(async () => null);
      const pendingHandoff = createAgentHandoffPendingRegistry(query);
      expect(await pendingHandoff.peek('sess-rotate')).toBeNull();
      const rotated = await rotateOversizedBotCanonicalSessions({
        pendingHandoff,
        ...idleQueuePorts(),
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
      expect(await pendingHandoff.peek('sess-rotate')).toBe(parsed.handoff);
      pendingHandoff.consume('sess-rotate');
      expect(await pendingHandoff.peek('sess-rotate')).toBeNull();
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      sqlite.close();
    }
  });

  it('rotates only idle current native contexts, preserving history and links', async () => {
    const { sqlite, client } = createFixtureDb();
    onTestFinished(() => { sqlite.close(); });
    seedCompanion(sqlite, { botId: 'b', sessionId: 's', createdAt: 1000, lastActivityAt: 5000,
      messageCount: 2, contextTokens: 82_000 });
    sqlite.exec(`INSERT INTO schedules VALUES ('job', 'active', 's', 1);
      CREATE TABLE im_bindings (target_session_id TEXT);
      INSERT INTO im_bindings VALUES ('s');`);
    let now = 5999;
    let draft = false;
    let running = false;
    configureBotCanonicalReplacementCoordinator(async (_, operation) => {
      if (running) throwIpcError('SESSION_RUNNING', 'Running');
      return operation();
    });
    const closeSession = vi.fn(async () => {});
    setCurrentDbClient(client, 'owner');
    onTestFinished(() => clearCurrentDbClient(client));
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const session = { id: 's', sdkSessionId: 'old', instanceId: 'i', agentKind: 'pi' as const, getTurnGeneration: () => 1 };
    const record = (data: Record<string, number>) => {
      const event = { type: 'status' as const, data: { status: 'Done', isRunning: false, ...data } };
      const snapshot = contextSnapshotForEvent(session, event);
      if (snapshot) rememberRotationContext(session, event, snapshot.contextTokens);
    };
    const scan = () => rotateOversizedBotCanonicalSessions({
      client, pendingHandoff: createPendingHandoff(), ...idleQueuePorts(), assertCurrent() {}, now: () => now,
      policy: { ...policy, contextTokens: 80_000 }, closeSession, hasDraft: () => draft,
    });
    await expect(scan()).resolves.toEqual([]);
    now++;
    record({ contextTokens: 82_000 });
    await expect(scan()).resolves.toEqual([]);
    session.sdkSessionId = 'sdk-s';
    record({ totalTokens: 100_000, cacheReadTokens: 90_000 });
    await expect(scan()).resolves.toEqual([]);
    now--;
    record({ contextTokens: 82_000, cacheReadTokens: 70_000 });
    await expect(scan()).resolves.toEqual([]);
    now++;
    running = true;
    await expect(scan()).resolves.toEqual([]);
    running = false;
    draft = true;
    await expect(scan()).resolves.toEqual([]);
    draft = false;
    sqlite.exec("INSERT INTO bot_delegations (id, parent_session_id, status) VALUES ('d', 's', 'running')");
    await expect(scan()).resolves.toEqual([]);
    sqlite.exec("UPDATE bot_delegations SET status = 'completed'");
    expect(closeSession).not.toHaveBeenCalled();
    await expect(scan()).resolves.toMatchObject([{ sessionId: 's', reason: 'context-tokens' }]);
    expect(sqlite.prepare('SELECT canonical_session_id FROM bot_profiles').pluck().get()).toBe('s');
    expect(sqlite.prepare('SELECT target_session_id FROM schedules').pluck().get()).toBe('s');
    expect(sqlite.prepare('SELECT target_session_id FROM im_bindings').pluck().get()).toBe('s');
    expect(sqlite.prepare("SELECT COUNT(*) FROM messages WHERE session_id = 's'").pluck().get()).toBe(3);
    expect(sqlite.prepare('SELECT sdk_session_id FROM sessions').pluck().get()).toBeNull();
    sqlite.exec("UPDATE sessions SET sdk_session_id = 'sdk-s', context_tokens = 82000");
    now += 5000;
    await expect(scan()).resolves.toEqual([]);
  });

  it('leaves a session alone during clear and abandons a rotation cleared while closing', async () => {
    const { sqlite, client } = createFixtureDb();
    const id = 'clearing';
    const pendingHandoff = createPendingHandoff();
    const closeSession = vi.fn(async () => pendingHandoff.sealClearBoundary(id));
    const rotate = () => rotateOversizedBotCanonicalSessions({
      client, pendingHandoff, ...idleQueuePorts(), policy, closeSession, assertCurrent() {}, now: () => 50_000,
    });
    try {
      seedCompanion(sqlite, { botId: 'bot', sessionId: id, createdAt: 1, lastActivityAt: 2, messageCount: 10 });
      const release = tryBeginSessionWrite(id, 'clear');
      if (!release) throw new Error('Could not start clear');
      try {
        expect(await rotate()).toEqual([]);
        expect(closeSession).not.toHaveBeenCalled();
      } finally {
        release();
      }
      expect(await rotate()).toEqual([]);
      expect(closeSession).toHaveBeenCalledOnce();
      expect(sqlite.prepare("SELECT COUNT(*) FROM messages WHERE role = 'context_rebuild'").pluck().get()).toBe(0);
      expect(await pendingHandoff.peek(id)).toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it.each(['rollback', 'clear started', 'clear sealed', 'owner changed', 'link moved'])(
    'never publishes a stale handoff when the rotation is interrupted (%s)', async interruption => {
      const { sqlite, client } = createFixtureDb();
      const id = 'rotating';
      const pendingHandoff = createPendingHandoff();
      let current = true;
      try {
        seedCompanion(sqlite, { botId: 'bot', sessionId: id, createdAt: 1, lastActivityAt: 2, messageCount: 10 });
        expect(await pendingHandoff.peek(id)).toBeNull();
        if (interruption === 'rollback') {
          sqlite.exec(`CREATE TRIGGER reject_marker BEFORE INSERT ON messages WHEN NEW.role = 'context_rebuild'
            BEGIN SELECT RAISE(ABORT, 'marker failed'); END`);
        }
        const commit = client.tx.bind(client);
        vi.spyOn(client, 'tx').mockImplementationOnce(async (...args) => {
          const result = await commit(...args);
          if (interruption === 'owner changed') current = false;
          if (interruption === 'link moved') sqlite.prepare("UPDATE bot_session_links SET role = 'history'").run();
          if (interruption === 'clear started') {
            const release = tryBeginSessionWrite(id, 'clear');
            if (!release) throw new Error('Could not start clear');
            onTestFinished(release);
            pendingHandoff.invalidate(id);
          }
          if (interruption === 'clear sealed') pendingHandoff.sealClearBoundary(id);
          return result;
        });
        const rotation = rotateOversizedBotCanonicalSessions({
          client, pendingHandoff, ...idleQueuePorts(), policy, closeSession: async () => {}, now: () => 50_000,
          assertCurrent() { if (!current) throw new Error('Account changed'); },
        });
        if (interruption === 'owner changed') await expect(rotation).rejects.toThrow('Account changed');
        else await rotation;
        expect(client.tx).toHaveBeenCalledOnce();
        expect(sqlite.prepare("SELECT COUNT(*) FROM messages WHERE role = 'context_rebuild'").pluck().get())
          .toBe(interruption === 'rollback' ? 0 : 1);
        expect(await pendingHandoff.peek(id)).toBeNull();
      } finally {
        sqlite.close();
      }
    },
  );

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
        pendingHandoff: createPendingHandoff(),
        ...idleQueuePorts(),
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
        pendingHandoff: createPendingHandoff(),
        ...idleQueuePorts(),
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

  it('keeps a fresh native session when its clear boundary changes during the sweep', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      seedCompanion(sqlite, {
        botId: 'bot-first', sessionId: 'sess-first', createdAt: 10_000,
        lastActivityAt: 20_000, messageCount: policy.hardMessages,
      });
      seedCompanion(sqlite, {
        botId: 'bot-fresh', sessionId: 'sess-fresh', createdAt: 10_000,
        lastActivityAt: 48_000, messageCount: policy.hardMessages - 2,
      });
      const closeSession = vi.fn(async (sessionId: string) => {
        if (sessionId !== 'sess-first') return;
        sqlite.prepare(
          "UPDATE sessions SET cleared_at = 49000, sdk_session_id = 'sdk-fresh', updated_at = 49500, last_activity_at = 49500 WHERE id = 'sess-fresh'",
        ).run();
        sqlite.prepare(
          `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
           VALUES ('fresh-user', 'fresh-user', 'sess-fresh', 'user', 'hi', 49100),
                  ('fresh-reply', 'fresh-reply', 'sess-fresh', 'assistant', 'hello', 49500)`,
        ).run();
      });

      const rotated = await rotateOversizedBotCanonicalSessions({
        pendingHandoff: createPendingHandoff(),
        ...idleQueuePorts(),
        client,
        assertCurrent: () => {},
        closeSession,
        now: () => 50_000,
        policy,
      });

      expect(rotated.map(item => item.sessionId)).toEqual(['sess-first']);
      expect(closeSession.mock.calls).toEqual([['sess-first']]);
      expect(sqlite.prepare("SELECT sdk_session_id, cleared_at FROM sessions WHERE id = 'sess-fresh'").get())
        .toEqual({ sdk_session_id: 'sdk-fresh', cleared_at: 49_000 });
    } finally {
      sqlite.close();
    }
  });

  it('discards oversized statistics if a rebuild replaces the native session after the read', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      seedCompanion(sqlite, {
        botId: 'bot-rebuilt', sessionId: 'sess-rebuilt', createdAt: 10_000,
        lastActivityAt: 48_000, messageCount: policy.hardMessages,
      });
      const originalQueryOne = client.queryOne.bind(client);
      vi.spyOn(client, 'queryOne').mockImplementationOnce(async (sqlText, params) => {
        const result = await originalQueryOne(sqlText, params);
        tx(sqlite, {
          name: 'context.rebuild',
          args: {
            sessionId: 'sess-rebuilt', markerId: 'rebuild', markerClientId: 'rebuild',
            markerContent: JSON.stringify({ reason: 'native-session-recovery', handoff: 'KEEP_HISTORY' }),
            markerCreatedAt: 49_000, updatedAt: 49_000,
            expectedSdkSessionId: 'sdk-sess-rebuilt', expectedClearedAt: null,
          },
        });
        sqlite.prepare(
          "UPDATE sessions SET sdk_session_id = 'sdk-rebuilt', updated_at = 49500, last_activity_at = 49500 WHERE id = 'sess-rebuilt'",
        ).run();
        sqlite.prepare(
          `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
           VALUES ('rebuilt-user', 'rebuilt-user', 'sess-rebuilt', 'user', 'hi', 49100),
                  ('rebuilt-reply', 'rebuilt-reply', 'sess-rebuilt', 'assistant', 'hello', 49500)`,
        ).run();
        return result;
      });
      const closeSession = vi.fn(async () => {});
      const ports = { client, pendingHandoff: createPendingHandoff(), ...idleQueuePorts(), assertCurrent: () => {}, closeSession, now: () => 50_000, policy };

      expect(await rotateOversizedBotCanonicalSessions(ports)).toEqual([]);
      expect(await rotateOversizedBotCanonicalSessions(ports)).toEqual([]);
      expect(closeSession).not.toHaveBeenCalled();
      expect(sqlite.prepare("SELECT sdk_session_id, cleared_at FROM sessions WHERE id = 'sess-rebuilt'").get())
        .toEqual({ sdk_session_id: 'sdk-rebuilt', cleared_at: null });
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
        pendingHandoff: createPendingHandoff(),
        ...idleQueuePorts(),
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

  it('limits both message lookups to one indexed session range in the statistics snapshot', () => {
    const { sqlite } = createFixtureDb();
    try {
      const explain = (sqlText: string, params: unknown[] = []): string[] =>
        (sqlite.prepare(`EXPLAIN QUERY PLAN ${sqlText}`).all(...params) as Array<{ detail: string }>)
          .map(row => row.detail);

      const candidatesPlan = explain(BOT_CANONICAL_ROTATION_CANDIDATES_SQL);
      const statsPlan = explain(BOT_CANONICAL_ROTATION_STATS_SQL, ['sess-1']);
      expect(candidatesPlan.join('\n')).not.toMatch(/\bmessages\b/i);
      expect(statsPlan.join('\n')).not.toMatch(/CORRELATED SCALAR SUBQUERY|\bSCAN (?:messages|m)\b|USE TEMP B-TREE/i);
      expect(statsPlan.filter(detail =>
        /SEARCH (?:messages|m) USING INDEX idx_messages_session_created \(session_id=\? AND created_at>\?\)/.test(detail),
      )).toHaveLength(2);
    } finally {
      sqlite.close();
    }
  });

  it('respects cleared_at and non-rewound agent_switch boundaries and counts UTF-8 bytes via octet_length', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      const now = 60_000;
      seedCompanion(sqlite, {
        botId: 'bot-cleared',
        sessionId: 'sess-cleared',
        createdAt: 1_000,
        lastActivityAt: 40_000,
        messageCount: 0,
      });
      sqlite.prepare("UPDATE sessions SET cleared_at = 30000 WHERE id = 'sess-cleared'").run();
      sqlite.prepare(
        `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
         VALUES ('cl-rb', 'c-cl-rb', 'sess-cleared', 'context_rebuild', '{}', 20000, 20000),
                ('cl-old-1', 'c-cl-old-1', 'sess-cleared', 'user', 'old-before-clear', 25000, NULL),
                ('cl-new-1', 'c-cl-new-1', 'sess-cleared', 'user', 'after-clear', 35000, NULL)`,
      ).run();

      seedCompanion(sqlite, {
        botId: 'bot-switch',
        sessionId: 'sess-switch',
        createdAt: 1_000,
        lastActivityAt: 45_000,
        messageCount: 0,
      });
      sqlite.prepare("UPDATE sessions SET cleared_at = 10000 WHERE id = 'sess-switch'").run();
      sqlite.prepare(
        `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
         VALUES ('sw-old', 'c-sw-old', 'sess-switch', 'user', 'before-switch', 15000, NULL),
                ('sw-ok', 'c-sw-ok', 'sess-switch', 'agent_switch', '{}', 20000, NULL),
                ('sw-rewound', 'c-sw-rewound', 'sess-switch', 'agent_switch', '{}', 40000, 40500)`,
      ).run();
      const utf8Payload = '你好世界🚀'.repeat(40);
      const expectedPerMessageBytes = Buffer.byteLength(utf8Payload, 'utf8');
      sqlite.prepare(
        `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
         VALUES ('sw-m1', 'c-sw-m1', 'sess-switch', 'user', ?, 30000, NULL),
                ('sw-m2', 'c-sw-m2', 'sess-switch', 'assistant', ?, 45000, NULL)`,
      ).run(utf8Payload, utf8Payload);

      const rotated = await rotateOversizedBotCanonicalSessions({
        pendingHandoff: createPendingHandoff(),
        ...idleQueuePorts(),
        client,
        assertCurrent: () => {},
        closeSession: vi.fn(async () => {}),
        now: () => now,
        policy: {
          ...policy,
          softBytes: expectedPerMessageBytes * 2,
          hardBytes: expectedPerMessageBytes * 4,
        },
      });

      expect(rotated).toEqual([
        {
          botId: 'bot-switch',
          sessionId: 'sess-switch',
          previousSdkSessionId: 'sdk-sess-switch',
          reason: 'soft-bytes',
          messageCount: 2,
          contentBytes: expectedPerMessageBytes * 2,
        },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it('yields between companions and checks assertCurrent before querying subsequent companions', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      const now = 50_000;
      seedCompanion(sqlite, { botId: 'bot-a', sessionId: 'sess-a', createdAt: 45_000, lastActivityAt: 48_000, messageCount: 1 });
      seedCompanion(sqlite, { botId: 'bot-b', sessionId: 'sess-b', createdAt: 45_000, lastActivityAt: 48_000, messageCount: 1 });

      const events: string[] = [];
      let scheduledMacrotask = false;
      const wrappedClient = {
        ...client,
        queryOne: async <T,>(sqlText: string, params: unknown[] = []) => {
          const sessionId = String(params[0] ?? '');
          events.push(`queryOne:${sessionId}`);
          if (sessionId === 'sess-a' && !scheduledMacrotask) {
            scheduledMacrotask = true;
            setImmediate(() => {
              events.push('interleaved-macrotask');
            });
          }
          return client.queryOne<T>(sqlText, params);
        },
      } as unknown as DbClient;

      await rotateOversizedBotCanonicalSessions({
        pendingHandoff: createPendingHandoff(),
        ...idleQueuePorts(),
        client: wrappedClient,
        assertCurrent: () => {},
        closeSession: vi.fn(async () => {}),
        now: () => now,
        policy,
      });

      const firstBIndex = events.indexOf('queryOne:sess-b');
      const macrotaskIndex = events.indexOf('interleaved-macrotask');
      expect(macrotaskIndex).toBeGreaterThan(-1);
      expect(firstBIndex).toBeGreaterThan(macrotaskIndex);
      expect(events).toEqual(['queryOne:sess-a', 'interleaved-macrotask', 'queryOne:sess-b']);

      const queriedSessions: string[] = [];
      let active = true;
      const abortClient = {
        ...client,
        queryOne: async <T,>(sqlText: string, params: unknown[] = []) => {
          const sessionId = String(params[0] ?? '');
          queriedSessions.push(sessionId);
          if (sessionId === 'sess-a') active = false;
          return client.queryOne<T>(sqlText, params);
        },
      } as unknown as DbClient;

      await expect(rotateOversizedBotCanonicalSessions({
        pendingHandoff: createPendingHandoff(),
        ...idleQueuePorts(),
        client: abortClient,
        assertCurrent: () => {
          if (!active) throw new Error('Account switched mid-sweep');
        },
        closeSession: vi.fn(async () => {}),
        now: () => now,
        policy,
      })).rejects.toThrow('Account switched mid-sweep');
      expect(queriedSessions).toEqual(['sess-a']);
    } finally {
      sqlite.close();
    }
  });

  it('handles large multi-companion message volumes without degrading into correlated scans', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      const now = 2_000_000;
      const largeBody = 'a'.repeat(4_096);
      const oversizedCount = BOT_CANONICAL_ROTATE_HARD_MESSAGES + 1_500;
      const historicalCount = 3_000;

      seedCompanion(sqlite, {
        botId: 'bot-large-historical',
        sessionId: 'sess-large-historical',
        createdAt: 1_000,
        lastActivityAt: now - 10_000,
        messageCount: 0,
      });
      seedCompanion(sqlite, {
        botId: 'bot-large-oversized',
        sessionId: 'sess-large-oversized',
        createdAt: 1_000,
        lastActivityAt: now - 5_000,
        messageCount: 0,
      });
      seedCompanion(sqlite, {
        botId: 'bot-large-small',
        sessionId: 'sess-large-small',
        createdAt: 1_000,
        lastActivityAt: now - 10_000,
        messageCount: 0,
      });

      const insertMsg = sqlite.prepare(
        'INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      sqlite.transaction(() => {
        for (let i = 0; i < historicalCount; i += 1) {
          insertMsg.run(
            `hist-${i}`,
            `c-hist-${i}`,
            'sess-large-historical',
            i % 2 === 0 ? 'user' : 'assistant',
            largeBody,
            10_000 + i,
            null,
          );
        }
        insertMsg.run(
          'hist-rb',
          'c-hist-rb',
          'sess-large-historical',
          'context_rebuild',
          '{}',
          500_000,
          500_000,
        );
        for (let i = 0; i < 5; i += 1) {
          insertMsg.run(
            `hist-post-${i}`,
            `c-hist-post-${i}`,
            'sess-large-historical',
            i % 2 === 0 ? 'user' : 'assistant',
            'recent message',
            500_100 + i,
            null,
          );
        }
        for (let i = 0; i < oversizedCount; i += 1) {
          insertMsg.run(
            `over-${i}`,
            `c-over-${i}`,
            'sess-large-oversized',
            i % 2 === 0 ? 'user' : 'assistant',
            largeBody,
            10_000 + i,
            null,
          );
        }
        for (let i = 0; i < 20; i += 1) {
          insertMsg.run(
            `small-${i}`,
            `c-small-${i}`,
            'sess-large-small',
            i % 2 === 0 ? 'user' : 'assistant',
            'small payload',
            10_000 + i,
            null,
          );
        }
      })();

      const closeSession = vi.fn(async () => {});
      const rotated = await rotateOversizedBotCanonicalSessions({
        pendingHandoff: createPendingHandoff(),
        ...idleQueuePorts(),
        client,
        assertCurrent: () => {},
        closeSession,
        now: () => now,
      });

      expect(rotated).toEqual([
        {
          botId: 'bot-large-oversized',
          sessionId: 'sess-large-oversized',
          previousSdkSessionId: 'sdk-sess-large-oversized',
          reason: 'hard-messages',
          messageCount: oversizedCount,
          contentBytes: oversizedCount * largeBody.length,
        },
      ]);
      expect(closeSession).toHaveBeenCalledTimes(1);
      expect(closeSession).toHaveBeenCalledWith('sess-large-oversized');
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
      pendingHandoff: createPendingHandoff(),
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

  it.each(['rollback', 'stale link', 'owner change'] as const)('keeps the handoff cache intact on restore %s', async fault => {
    const { sqlite, client } = createFixtureDb();
    try {
      seedCompanion(sqlite, { botId: 'bot', sessionId: 'current', createdAt: 1000, lastActivityAt: 2000, messageCount: 1 });
      sqlite.exec(`
        INSERT INTO sessions (id, title, status, source, created_at, updated_at, last_activity_at)
        VALUES ('target', 'bot', 'archived', 'bot', 500, 900, 900);
        INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at, archived_at)
        VALUES ('bot:target', 'bot', 'target', 1, 'history', 500, 900);
        INSERT INTO bot_lifecycle_events (id, bot_id, session_id, event_type, payload_json, created_at)
        VALUES ('event', 'bot', 'current', 'canonical-rotated', '{"previousCanonicalSessionId":"target"}', 1500);
      `);
      const pending = createPendingHandoff();
      pending.set('target', 'target-old');
      pending.set('current', 'current-old');
      const clear = vi.spyOn(pending, 'clear');
      let current = true;
      const assertWritable = vi.fn(() => {
        if (fault === 'rollback') {
          sqlite.exec("CREATE TRIGGER reject_restore BEFORE INSERT ON bot_lifecycle_events BEGIN SELECT RAISE(ABORT, 'rejected'); END;");
        } else if (fault === 'stale link') {
          sqlite.prepare("DELETE FROM bot_session_links WHERE session_id = 'target'").run();
        } else {
          current = false;
          pending.set('current', 'new-owner');
        }
      });
      const result = restoreRotatedBotCanonicalSessions({
        ...idleRestorePorts(),
        pendingHandoff: pending,
        client,
        assertWritable,
        closeSession: async () => {},
        assertCurrent() {
          if (!current) throw new Error('owner changed');
        },
      });
      if (fault !== 'owner change') await expect(result).resolves.toEqual([]);
      else await expect(result).rejects.toThrow('owner changed');
      expect(assertWritable).toHaveBeenCalledOnce();
      expect(sqlite.prepare('SELECT canonical_session_id FROM bot_profiles').pluck().get())
        .toBe(fault === 'owner change' ? 'target' : 'current');
      expect(clear).not.toHaveBeenCalled();
      expect(await pending.peek('target')).toBe('target-old');
      expect(await pending.peek('current')).toBe(fault === 'owner change' ? 'new-owner' : 'current-old');
    } finally {
      sqlite.close();
    }
  });

  it.each(['sealed', 'clear in progress'] as const)(
    'skips clearing a restore key whose clear state changed during the transaction (%s)',
    async interruption => {
      const { sqlite, client } = createFixtureDb();
      try {
        seedCompanion(sqlite, { botId: 'bot-key', sessionId: 'current', createdAt: 1000, lastActivityAt: 2000, messageCount: 1, messageContent: 'latest' });
        sqlite.exec(`
          INSERT INTO sessions (id, title, status, source, created_at, updated_at, last_activity_at)
          VALUES ('target', 'bot-key', 'archived', 'bot', 500, 900, 900);
          INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at, archived_at)
          VALUES ('bot-key:target', 'bot-key', 'target', 1, 'history', 500, 900);
          INSERT INTO bot_lifecycle_events (id, bot_id, session_id, event_type, payload_json, created_at)
          VALUES ('event-key', 'bot-key', 'current', 'canonical-rotated', '{"previousCanonicalSessionId":"target"}', 1500);
          INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
          VALUES ('m-current', 'c-current', 'current', 'user', 'latest', 2200, NULL);
        `);
        const pending = createPendingHandoff();
        pending.set('target', 'old-target');
        pending.set('current', 'old-current');
        const targetGeneration = pending.readGeneration('target');
        const currentGeneration = pending.readGeneration('current');
        const clear = vi.spyOn(pending, 'clear');
        const commit = client.tx.bind(client);
        vi.spyOn(client, 'tx').mockImplementationOnce(async (...args) => {
          const result = await commit(...args);
          if (interruption === 'sealed') pending.sealClearBoundary('target');
          else {
            const release = tryBeginSessionWrite('target', 'clear');
            if (!release) throw new Error('Could not start clear');
            onTestFinished(release);
          }
          return result;
        });
        const restored = await restoreRotatedBotCanonicalSessions({
          ...idleRestorePorts(),
          pendingHandoff: pending,
          client,
          assertCurrent: () => {},
          closeSession: async () => {},
          now: () => 30_000,
        });
        expect(restored).toHaveLength(1);
        expect(clear.mock.calls.map(([id]) => id)).toEqual(['current']);
        expect(pending.readGeneration('target')).toBe(targetGeneration + (interruption === 'sealed' ? 1 : 0));
        expect(pending.readGeneration('current')).toBe(currentGeneration + 1);
        expect(await pending.peek('target')).toBe(interruption === 'sealed' ? null : 'old-target');
      } finally {
        sqlite.close();
      }
    },
  );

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
      sqlite.prepare("UPDATE sessions SET permission_mode = 'bypassPermissions' WHERE id = 'sess-1'").run();
      tx(sqlite, { name: 'bots.updateProfile', args: {
        id: 'bot-legacy', expectedCurrentVersion: 1, canonicalPermissionMode: 'ask', now: 24_000,
      } });

      sqlite.prepare(
        "INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES ('m-s2', 'c-s2', 'sess-2', 'user', 'mid message', 12000, NULL), ('m-s3', 'c-s3', 'sess-3', 'user', 'latest message', 22000, NULL)",
      ).run();
      sqlite.prepare(
        "INSERT INTO im_bindings (channel, bot_context_id, user_id, scope_key, target_session_id, attached_at) VALUES ('feishu', 'app-1', 'u-1', '', 'sess-3', 20000)",
      ).run();

      vi.spyOn(currentDb, 'getDbClient').mockReturnValue(client);
      let finish!: (text: string) => void;
      const delayed = new Promise<string>(resolve => { finish = resolve; });
      const query = vi.fn(findPendingAgentHandoffEntry);
      const pending = createAgentHandoffPendingRegistry(query);
      expect(await pending.peek('sess-1')).toBeNull();
      pending.set('sess-2', 'obsolete');
      pending.set('unrelated', 'keep');
      query.mockImplementationOnce(async () => ({ text: await delayed }));
      const oldRead = pending.peek('sess-3');
      let locked = false;
      configureBotCanonicalReplacementCoordinator(async (_, operation) => {
        locked = true;
        try {
          return await operation();
        } finally {
          locked = false;
        }
      });
      const clearedInLock: string[] = [];
      const pendingHandoff = {
        readGeneration: (id: string) => pending.readGeneration(id),
        clear: (id: string) => {
          if (locked) clearedInLock.push(id);
          pending.clear(id);
        },
      };
      const retargetSpy = vi.spyOn(bindingStore, 'retargetSession').mockResolvedValue(true);
      const closeSession = vi.fn(async () => {});
      const onSessionPatched = vi.fn();
      const onBotProfileChanged = vi.fn();

      const restored = await restoreRotatedBotCanonicalSessions({
        ...idleRestorePorts(),
        pendingHandoff,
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
      finish('obsolete');
      const saved = await findPendingAgentHandoffEntry('sess-1');
      expect(saved?.text).toContain('latest message');
      expect(await pending.peek('sess-1')).toBe(saved?.text);
      expect(await oldRead).toBeNull();
      expect(await pending.peek('sess-2')).toBeNull();
      expect(await pending.peek('sess-3')).toBeNull();
      expect(await pending.peek('unrelated')).toBe('keep');
      expect(clearedInLock.sort()).toEqual(['sess-1', 'sess-2', 'sess-3']);
      expect(retargetSpy).toHaveBeenCalledWith('sess-3', 'sess-1');
      expect(onSessionPatched).toHaveBeenCalledTimes(1);
      expect(onSessionPatched).toHaveBeenCalledWith('sess-1', expect.objectContaining({
        status: 'active',
        permissionMode: 'ask',
        sdkSessionId: null,
        contextTokens: 0,
        updatedAt: new Date(30_000).toISOString(),
      }));
      expect(onBotProfileChanged).toHaveBeenCalledWith('bot-legacy');

      const secondPass = await restoreRotatedBotCanonicalSessions({
        ...idleRestorePorts(),
        client,
        assertCurrent: () => {},
        closeSession,
        now: () => 31_000,
      });
      expect(secondPass).toEqual([]);
      expect(tx(sqlite, { name: 'bots.reconcileLanePermission', args: { sessionId: 'sess-1' } }))
        .toMatchObject({ mode: 'ask', changed: false });
      expect(sqlite.prepare(`SELECT l.session_id, l.profile_version, s.permission_mode, s.sdk_session_id
        FROM bot_session_links l JOIN sessions s ON s.id = l.session_id WHERE l.bot_id = 'bot-legacy'`).all())
        .toEqual([{ session_id: 'sess-1', profile_version: 2, permission_mode: 'ask', sdk_session_id: null }]);
    } finally {
      sqlite.close();
    }
  });

  it.each(['confirmed', 'saved without a reply'])('finds cards shown in the messages that a restore moves back into the companion task (%s)', async outcome => {
    const { sqlite, client } = createFixtureDb();
    try {
      seedCompanion(sqlite, { botId: 'bot-cards', sessionId: 'old', createdAt: 1_000, lastActivityAt: 1_000, messageCount: 0 });
      sqlite.exec(`
        UPDATE sessions SET status = 'archived' WHERE id = 'old';
        UPDATE bot_session_links SET role = 'history', archived_at = 2000 WHERE session_id = 'old';
        UPDATE bot_profiles SET canonical_session_id = 'new' WHERE id = 'bot-cards';
        INSERT INTO sessions (id, status, created_at, updated_at) VALUES ('new', 'active', 3000, 3000);
        INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at, archived_at)
          VALUES ('new', 'bot-cards', 'new', 'canonical', 3000, NULL);
        INSERT INTO bot_lifecycle_events VALUES
          ('ev-new', 'bot-cards', 'new', 'canonical-rotated', '{"previousCanonicalSessionId":"old"}', 3000);
        INSERT INTO messages (id, client_id, session_id, role, content, created_at)
          VALUES ('moved', 'moved', 'new', 'tool_result', '{"ok":true,"xdt_card_id":"card-moved"}', 3100);
      `);
      const shown = () => readShownCardClientIds(client, 'old', null, () => true);
      expect(await shown()).toEqual(new Map());
      const ports = { ...idleRestorePorts(), client, assertCurrent: () => {}, closeSession: async () => {}, now: () => 9_000 };
      const send = client.tx.bind(client) as (...args: unknown[]) => Promise<unknown>;
      if (outcome === 'saved without a reply') vi.spyOn(client, 'tx').mockImplementationOnce((async (...args: unknown[]) => {
        await send(...args);
        throw new Error('reply lost');
      }) as never);
      await restoreRotatedBotCanonicalSessions(ports).catch(() => undefined);
      expect(sqlite.prepare("SELECT session_id FROM messages WHERE id = 'moved'").pluck().get()).toBe('old');
      expect(await shown()).toEqual(new Map([['card-moved', new Set(['moved'])]]));
    } finally {
      sqlite.close();
    }
  });

  it('keeps colliding cloud history copies recognizable so restored rows are never uploaded as new messages', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      seedCompanion(sqlite, { botId: 'bot-cloud', sessionId: 'old', createdAt: 1_000, lastActivityAt: 1_000, messageCount: 0 });
      sqlite.exec(`
        UPDATE sessions SET status = 'archived' WHERE id = 'old';
        UPDATE bot_session_links SET role = 'history', archived_at = 2000 WHERE session_id = 'old';
        UPDATE bot_profiles SET canonical_session_id = 'new' WHERE id = 'bot-cloud';
        INSERT INTO sessions (id, status, created_at, updated_at) VALUES ('mid', 'archived', 2000, 2500), ('new', 'active', 3000, 3000);
        INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at, archived_at)
          VALUES ('mid', 'bot-cloud', 'mid', 'history', 2000, 3000), ('new', 'bot-cloud', 'new', 'canonical', 3000, NULL);
        INSERT INTO bot_lifecycle_events VALUES
          ('ev-mid', 'bot-cloud', 'mid', 'canonical-rotated', '{"previousCanonicalSessionId":"old"}', 2000),
          ('ev-new', 'bot-cloud', 'new', 'canonical-rotated', '{"previousCanonicalSessionId":"mid"}', 3000);
      `);
      const withFile = JSON.stringify({ text: 'see file', images: [], files: [{ name: 'a.txt', path: '/synthetic/new.txt' }] });
      const insert = sqlite.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
      const seeded: Array<[string, string, string, string, string, number, number | null]> = [
        ['old-copy', 'cloud-history:c1', 'old', 'user', 'see file', 1_100, null],
        ['mid-copy', 'cloud-history:c1', 'mid', 'user', withFile, 1_100, null],
        ['new-copy', 'cloud-history:c1', 'new', 'user', 'edited', 1_100, null],
        ['old-gone', 'cloud-history:c2', 'old', 'assistant', 'withdrawn', 1_200, 1_300],
        ['new-gone', 'cloud-history:c2', 'new', 'assistant', 'withdrawn copy', 1_200, 1_300],
        ['new-only', 'cloud-history:c3', 'new', 'user', 'single copy', 1_400, null],
        ['old-local', 'typed', 'old', 'user', 'typed before', 1_500, null],
        ['new-local', 'typed', 'new', 'user', 'typed after', 3_100, null],
      ];
      for (const row of seeded) insert.run(...row);

      const ports = { ...idleRestorePorts(), client, assertCurrent: () => {}, closeSession: async () => {}, now: () => 9_000 };
      await expect(restoreRotatedBotCanonicalSessions(ports)).resolves.toHaveLength(1);

      const { api, calls } = fakeApi((route) => {
        if (route === '/conversations') return { id: 'abc-1' };
        if (!route.includes('/messages?')) return {};
        return ['c1', 'c2', 'c3', 'c4'].map((id, index) => ({
          id, seq: String(index + 1), authorId: id === 'c2' ? 'actor' : 'human',
          createdAt: new Date([1_100, 1_200, 1_400, 1_100][index]!).toISOString(), content: [{ type: 'text', text: id }],
        }));
      });
      const columns = 'id, client_id AS clientId, role, content, agent_meta AS agentMeta, created_at AS createdAt';
      const mirror = createCompanionMirror({
        api, state: memoryState().state, humanActorId: () => 'human', canonicalSession: async () => 'old',
        rowsAfter: async (sessionId, cursor, limit) => sqlite.prepare(`SELECT ${columns} FROM messages WHERE session_id = ? AND rewind_at IS NULL
          AND (created_at > ? OR (created_at = ? AND id > ?)) ORDER BY created_at, id LIMIT ?`)
          .all(sessionId, cursor.createdAt, cursor.createdAt, cursor.id, limit) as CompanionMirrorRow[],
        latestRows: async (sessionId, limit) => sqlite.prepare(`SELECT ${columns} FROM messages WHERE session_id = ? AND rewind_at IS NULL
          ORDER BY created_at DESC, id DESC LIMIT ?`).all(sessionId, limit) as CompanionMirrorRow[],
      });
      await mirror.syncBot('bot-cloud', 'actor', 'Bot');
      expect(calls.filter(call => call.route.endsWith('/import'))
        .flatMap(call => (call.data as { messages: Array<{ sourceId: string }> }).messages.map(message => message.sourceId)))
        .toEqual(['cindy:old:old-local', 'cindy:old:new-local']);

      const inserted: string[] = [];
      await importCloudHistoryDetailed({
        api, sessionId: 'old', botActorId: 'actor', roomId: 'abc-1', mode: 'full',
        host: {
          localMessageTimes: async (sessionId, from) => (sqlite.prepare(`SELECT role, created_at AS createdAt, client_id AS clientId, rewind_at AS rewindAt
            FROM messages WHERE session_id = ? AND created_at >= ? AND role IN ('user', 'assistant')`).all(sessionId, from) as
            Array<{ role: string; createdAt: number; clientId: string; rewindAt: number | null }>)
            .map(({ rewindAt, ...row }) => ({ ...row, ...(rewindAt !== null ? { removed: true } : {}) })),
          insertHistory: async (_sessionId, row) => { inserted.push(row.clientId); },
        },
      });
      expect(inserted).toEqual([]);

      const restored = sqlite.prepare(`SELECT id, client_id AS clientId, session_id AS sessionId, role, content, created_at AS createdAt,
        rewind_at AS rewindAt FROM messages WHERE role != 'context_rebuild'`).all() as Array<{ id: string; clientId: string }>;
      expect(new Map(restored.map(row => [row.id, row.clientId]))).toEqual(new Map([
        ['old-copy', 'cloud-history:c1'],
        ['mid-copy', 'restored:mid:mid-copy:cloud-history:c1'],
        ['new-copy', 'restored:new:new-copy:cloud-history:c1'],
        ['old-gone', 'cloud-history:c2'],
        ['new-gone', 'restored:new:new-gone:cloud-history:c2'],
        ['new-only', 'cloud-history:c3'],
        ['old-local', 'typed'],
        ['new-local', 'restored:new:new-local:typed'],
      ]));
      const onlyCopyMatched = buildLocalCloudMessageMatcher([
        { role: 'user', createdAt: 1_100, clientId: restored.find(row => row.id === 'new-copy')!.clientId },
      ]);
      expect(onlyCopyMatched.has({ id: 'c1', role: 'user', createdAt: 1_100 })).toBe(true);
      for (const [id, , , role, content, createdAt, rewindAt] of seeded) {
        expect(restored.find(row => row.id === id)).toMatchObject({ sessionId: 'old', role, content, createdAt, rewindAt });
      }
    } finally {
      sqlite.close();
    }
  });

  it('keeps latest profile version, current route settings, and handoff metadata when restoring multi-hop rotations', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      seedCompanion(sqlite, { botId: 'bot-prof', sessionId: 'sess-1', createdAt: 1_000, lastActivityAt: 5_000, messageCount: 2 });
      sqlite.prepare("UPDATE sessions SET status = 'archived', permission_mode = 'auto', agent_kind = 'cc', model = 'claude-sonnet-4-6' WHERE id = 'sess-1'").run();
      sqlite.prepare("UPDATE bot_session_links SET role = 'history', profile_version = 1, archived_at = 10000 WHERE session_id = 'sess-1'").run();
      sqlite.prepare(
        "INSERT INTO bot_profile_versions (id, bot_id, version, identity_source, capabilities_json, created_at) VALUES ('bot-prof:v2', 'bot-prof', 2, 'updated', '{}', 15000)",
      ).run();
      sqlite.prepare("UPDATE bot_profiles SET current_version = 2, canonical_session_id = 'sess-2' WHERE id = 'bot-prof'").run();
      sqlite.prepare(
        "INSERT INTO sessions (id, title, status, source, permission_mode, agent_kind, model, provider_id, effort, fast_mode, created_at, updated_at, last_activity_at) VALUES ('sess-2', 'Renamed Companion', 'active', 'bot', 'bypassPermissions', 'codex', 'gpt-5', 'openai', 'xhigh', 1, 10000, 20000, 20000)",
      ).run();
      sqlite.prepare(
        "INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at, archived_at) VALUES ('bot-prof:sess-2', 'bot-prof', 'sess-2', 2, 'canonical', 10000, NULL)",
      ).run();
      sqlite.prepare(
        "INSERT INTO bot_lifecycle_events (id, bot_id, session_id, event_type, payload_json, created_at) VALUES ('ev-prof', 'bot-prof', 'sess-2', 'canonical-rotated', ?, 10000)",
      ).run(JSON.stringify({ previousCanonicalSessionId: 'sess-1' }));
      sqlite.prepare(
        "INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES ('m-p2', 'c-p2', 'sess-2', 'user', 'post rotation message', 18000, NULL)",
      ).run();

      const onSessionPatched = vi.fn();
      const restored = await restoreRotatedBotCanonicalSessions({
        ...idleRestorePorts(),
        client,
        assertCurrent: () => {},
        closeSession: vi.fn(async () => {}),
        onSessionPatched,
        now: () => 25_000,
      });

      expect(restored).toHaveLength(1);
      expect(sqlite.prepare("SELECT profile_version FROM bot_session_links WHERE session_id = 'sess-1'").pluck().get()).toBe(2);
      expect(sqlite.prepare("SELECT title, permission_mode, agent_kind, model, provider_id, effort, fast_mode FROM sessions WHERE id = 'sess-1'").get()).toEqual({
        title: 'Renamed Companion',
        permission_mode: 'bypassPermissions',
        agent_kind: 'codex',
        model: 'gpt-5',
        provider_id: 'openai',
        effort: 'xhigh',
        fast_mode: 1,
      });
      const markerJson = sqlite.prepare("SELECT content FROM messages WHERE session_id = 'sess-1' AND role = 'context_rebuild'").pluck().get() as string;
      expect(JSON.parse(markerJson)).toMatchObject({
        sourceAgentKind: 'codex',
        sourceModel: 'gpt-5',
        sourceProviderId: 'openai',
      });
      expect(onSessionPatched).toHaveBeenCalledWith('sess-1', expect.objectContaining({
        status: 'active',
        title: 'Renamed Companion',
        permissionMode: 'bypassPermissions',
        agentKind: 'codex',
        model: 'gpt-5',
        providerId: 'openai',
      }));
    } finally {
      sqlite.close();
    }
  });

  it('respects transient cleared_at boundaries during handoff generation and restoration', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      seedCompanion(sqlite, { botId: 'bot-clear-empty', sessionId: 'ce-1', createdAt: 1_000, lastActivityAt: 2_000, messageCount: 2 });
      sqlite.prepare("UPDATE sessions SET status = 'archived' WHERE id = 'ce-1'").run();
      sqlite.prepare("UPDATE bot_session_links SET role = 'history', archived_at = 5000 WHERE session_id = 'ce-1'").run();
      sqlite.prepare(
        "INSERT INTO sessions (id, title, status, source, cleared_at, created_at, updated_at, last_activity_at) VALUES ('ce-2', 'bot-clear-empty', 'active', 'bot', 12000, 5000, 12000, 12000)",
      ).run();
      sqlite.prepare(
        "INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at, archived_at) VALUES ('bot-clear-empty:ce-2', 'bot-clear-empty', 'ce-2', 1, 'canonical', 5000, NULL)",
      ).run();
      sqlite.prepare("UPDATE bot_profiles SET canonical_session_id = 'ce-2' WHERE id = 'bot-clear-empty'").run();
      sqlite.prepare(
        "INSERT INTO bot_lifecycle_events (id, bot_id, session_id, event_type, payload_json, created_at) VALUES ('ev-ce', 'bot-clear-empty', 'ce-2', 'canonical-rotated', ?, 5000)",
      ).run(JSON.stringify({ previousCanonicalSessionId: 'ce-1' }));
      sqlite.prepare(
        "INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES ('m-ce-pre', 'c-ce-pre', 'ce-2', 'user', 'secret before clear', 9000, NULL)",
      ).run();

      vi.spyOn(currentDb, 'getDbClient').mockReturnValue(client);
      const pending = createAgentHandoffPendingRegistry(findPendingAgentHandoffEntry);
      sqlite.prepare("INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES ('old', 'old', 'ce-1', 'context_rebuild', ?, 3000)")
        .run(JSON.stringify({ handoff: 'obsolete', consumed: false }));
      expect(await pending.peek('ce-1')).toBe('obsolete');
      const onSessionPatchedEmpty = vi.fn();
      await restoreRotatedBotCanonicalSessions({
        ...idleRestorePorts(),
        pendingHandoff: pending,
        client,
        assertCurrent: () => {},
        closeSession: vi.fn(async () => {}),
        onSessionPatched: onSessionPatchedEmpty,
        now: () => 20_000,
      });

      expect(sqlite.prepare("SELECT cleared_at FROM sessions WHERE id = 'ce-1'").pluck().get()).toBe(12_000);
      expect(sqlite.prepare("SELECT COUNT(*) FROM messages WHERE session_id = 'ce-1' AND role = 'context_rebuild'").pluck().get()).toBe(0);
      expect(await pending.peek('ce-1')).toBeNull();
      expect(onSessionPatchedEmpty).toHaveBeenCalledWith('ce-1', expect.objectContaining({
        clearedAt: new Date(12_000).toISOString(),
        preview: null,
      }));

      seedCompanion(sqlite, {
        botId: 'bot-clear-post',
        sessionId: 'cp-1',
        createdAt: 1_000,
        lastActivityAt: 2_000,
        messageCount: 2,
        messageContent: 'ARCHIVED_SECRET_BEFORE_CLEAR',
      });
      sqlite.prepare("UPDATE sessions SET status = 'archived' WHERE id = 'cp-1'").run();
      sqlite.prepare("UPDATE bot_session_links SET role = 'history', archived_at = 5000 WHERE session_id = 'cp-1'").run();
      sqlite.prepare(
        "INSERT INTO sessions (id, title, status, source, cleared_at, created_at, updated_at, last_activity_at) VALUES ('cp-2', 'bot-clear-post', 'active', 'bot', 12000, 5000, 15000, 15000)",
      ).run();
      sqlite.prepare(
        "INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at, archived_at) VALUES ('bot-clear-post:cp-2', 'bot-clear-post', 'cp-2', 1, 'canonical', 5000, NULL)",
      ).run();
      sqlite.prepare("UPDATE bot_profiles SET canonical_session_id = 'cp-2' WHERE id = 'bot-clear-post'").run();
      sqlite.prepare(
        "INSERT INTO bot_lifecycle_events (id, bot_id, session_id, event_type, payload_json, created_at) VALUES ('ev-cp', 'bot-clear-post', 'cp-2', 'canonical-rotated', ?, 5000)",
      ).run(JSON.stringify({ previousCanonicalSessionId: 'cp-1' }));
      sqlite.prepare(
        "INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES ('m-cp-pre', 'c-cp-pre', 'cp-2', 'user', 'SECRET_BEFORE_CLEAR', 9000, NULL), ('m-cp-post', 'c-cp-post', 'cp-2', 'user', 'VISIBLE_AFTER_CLEAR', 15000, NULL)",
      ).run();

      await restoreRotatedBotCanonicalSessions({
        ...idleRestorePorts(),
        client,
        assertCurrent: () => {},
        closeSession: vi.fn(async () => {}),
        now: () => 20_000,
      });

      expect(sqlite.prepare("SELECT cleared_at FROM sessions WHERE id = 'cp-1'").pluck().get()).toBe(12_000);
      const markerRow = sqlite.prepare("SELECT content, created_at FROM messages WHERE session_id = 'cp-1' AND role = 'context_rebuild'").get() as { content: string; created_at: number };
      expect(markerRow.created_at).toBeGreaterThan(12_000);
      expect(markerRow.content).toContain('VISIBLE_AFTER_CLEAR');
      expect(markerRow.content).not.toContain('SECRET_BEFORE_CLEAR');
      expect(markerRow.content).not.toContain('ARCHIVED_SECRET_BEFORE_CLEAR');
    } finally {
      sqlite.close();
    }
  });

  it('skips multi-hop restoration when any intermediate transient session still has a composer draft', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      seedCompanion(sqlite, { botId: 'bot-draft', sessionId: 'dr-1', createdAt: 1_000, lastActivityAt: 2_000, messageCount: 2 });
      sqlite.prepare("UPDATE sessions SET status = 'archived' WHERE id = 'dr-1'").run();
      sqlite.prepare("UPDATE bot_session_links SET role = 'history', archived_at = 5000 WHERE session_id = 'dr-1'").run();
      sqlite.prepare(
        "INSERT INTO sessions (id, title, status, source, created_at, updated_at, last_activity_at) VALUES ('dr-2', 'bot-draft', 'archived', 'bot', 5000, 6000, 6000), ('dr-3', 'bot-draft', 'active', 'bot', 7000, 8000, 8000)",
      ).run();
      sqlite.prepare(
        "INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at, archived_at) VALUES ('bot-draft:dr-2', 'bot-draft', 'dr-2', 1, 'history', 5000, 7000), ('bot-draft:dr-3', 'bot-draft', 'dr-3', 1, 'canonical', 7000, NULL)",
      ).run();
      sqlite.prepare("UPDATE bot_profiles SET canonical_session_id = 'dr-3' WHERE id = 'bot-draft'").run();
      sqlite.prepare(
        "INSERT INTO bot_lifecycle_events (id, bot_id, session_id, event_type, payload_json, created_at) VALUES ('ev-dr-1', 'bot-draft', 'dr-2', 'canonical-rotated', ?, 5000), ('ev-dr-2', 'bot-draft', 'dr-3', 'canonical-rotated', ?, 7000)",
      ).run(
        JSON.stringify({ previousCanonicalSessionId: 'dr-1' }),
        JSON.stringify({ previousCanonicalSessionId: 'dr-2' }),
      );

      const onSessionPatched = vi.fn();
      const restored = await restoreRotatedBotCanonicalSessions({
        ...idleRestorePorts(),
        client,
        assertCurrent: () => {},
        closeSession: vi.fn(async () => {}),
        hasDraft: id => id === 'dr-2',
        onSessionPatched,
        now: () => 20_000,
      });

      expect(restored).toEqual([]);
      expect(onSessionPatched).not.toHaveBeenCalled();
      expect(sqlite.prepare("SELECT status FROM sessions WHERE id = 'dr-2'").pluck().get()).toBe('archived');
      expect(sqlite.prepare("SELECT canonical_session_id FROM bot_profiles WHERE id = 'bot-draft'").pluck().get()).toBe('dr-3');
    } finally {
      sqlite.close();
    }
  });

  it('ignores archive-only slimming cleared_at on archived chain sessions and aborts if a draft appears mid-restore', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      seedCompanion(sqlite, { botId: 'bot-slim', sessionId: 'sl-1', createdAt: 1_000, lastActivityAt: 2_000, messageCount: 0 });
      sqlite.prepare("UPDATE sessions SET status = 'archived', cleared_at = 50000 WHERE id = 'sl-1'").run();
      sqlite.prepare("UPDATE bot_session_links SET role = 'history', archived_at = 5000 WHERE session_id = 'sl-1'").run();
      sqlite.prepare(
        "INSERT INTO sessions (id, title, status, source, cleared_at, created_at, updated_at, last_activity_at) VALUES ('sl-2', 'bot-slim', 'archived', 'bot', 50000, 5000, 10000, 10000), ('sl-3', 'bot-slim', 'active', 'bot', NULL, 10000, 25000, 25000)",
      ).run();
      sqlite.prepare(
        "INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at, archived_at) VALUES ('bot-slim:sl-2', 'bot-slim', 'sl-2', 1, 'history', 5000, 10000), ('bot-slim:sl-3', 'bot-slim', 'sl-3', 1, 'canonical', 10000, NULL)",
      ).run();
      sqlite.prepare("UPDATE bot_profiles SET canonical_session_id = 'sl-3' WHERE id = 'bot-slim'").run();
      sqlite.prepare(
        "INSERT INTO bot_lifecycle_events (id, bot_id, session_id, event_type, payload_json, created_at) VALUES ('ev-sl-1', 'bot-slim', 'sl-2', 'canonical-rotated', ?, 5000), ('ev-sl-2', 'bot-slim', 'sl-3', 'canonical-rotated', ?, 10000)",
      ).run(
        JSON.stringify({ previousCanonicalSessionId: 'sl-1' }),
        JSON.stringify({ previousCanonicalSessionId: 'sl-2' }),
      );
      sqlite.prepare(
        "INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES ('m-sl-3', 'c-sl-3', 'sl-3', 'user', 'LIVE_ACTIVE_MESSAGE', 25000, NULL)",
      ).run();

      let draftCreated = false;
      const aborted = await restoreRotatedBotCanonicalSessions({
        ...idleRestorePorts(),
        client,
        assertCurrent: () => {},
        closeSession: vi.fn(async () => {
          draftCreated = true;
        }),
        hasDraft: id => draftCreated && id === 'sl-3',
        now: () => 60_000,
      });
      expect(aborted).toEqual([]);
      expect(sqlite.prepare("SELECT canonical_session_id FROM bot_profiles WHERE id = 'bot-slim'").pluck().get()).toBe('sl-3');

      const restored = await restoreRotatedBotCanonicalSessions({
        ...idleRestorePorts(),
        client,
        assertCurrent: () => {},
        closeSession: vi.fn(async () => {}),
        hasDraft: () => false,
        now: () => 60_000,
      });
      expect(restored).toHaveLength(1);
      expect(sqlite.prepare("SELECT cleared_at FROM sessions WHERE id = 'sl-1'").pluck().get()).toBeNull();
      const markerContent = sqlite.prepare("SELECT content FROM messages WHERE session_id = 'sl-1' AND role = 'context_rebuild'").pluck().get() as string;
      expect(markerContent).toContain('LIVE_ACTIVE_MESSAGE');
    } finally {
      sqlite.close();
    }
  });
});

describe('startBotCanonicalRotationMaintenance', () => {
  it.each(['canonical', 'group', 'context'])('stops database reads when shutdown interrupts the %s draft check', async mode => {
    vi.useFakeTimers();
    const { sqlite, client } = createFixtureDb();
    onTestFinished(() => { sqlite.close(); });
    seedCompanion(sqlite, {
      botId: 'bot', sessionId: 'session', createdAt: 1, lastActivityAt: mode === 'group' ? Date.now() : 1000,
      messageCount: BOT_CANONICAL_ROTATE_SOFT_MESSAGES,
    });
    if (mode === 'group') {
      sqlite.exec(`
        UPDATE bot_session_links SET role = 'group', route_key = 'room';
        ALTER TABLE sessions ADD COLUMN active_turn_started_at INTEGER;
        ALTER TABLE sessions ADD COLUMN last_turn_ended_at INTEGER;
      `);
    }
    if (mode === 'context') {
      setCurrentDbClient(client, 'owner');
      onTestFinished(() => clearCurrentDbClient(client));
      rememberRotationContext(
        { id: 'session', sdkSessionId: 'sdk-session', instanceId: 'i', getTurnGeneration: () => 1 },
        { type: 'status', data: { status: 'Done', isRunning: false } },
        42_000,
      );
    }
    const select = vi.spyOn(client.drizzle, 'select');
    const stats = vi.spyOn(client, 'queryOne');
    const closeSession = vi.fn(async () => {});
    let checks = 0;
    const interruptAt = mode === 'context' ? 2 : 1;
    const stop = startBotCanonicalRotationMaintenance(() => ({
      ...idleRestorePorts(), client, closeSession, assertCurrent() {},
      async hasDraft() {
        if (++checks === interruptAt) {
          stop();
          select.mockClear();
          stats.mockClear();
        }
        return false;
      },
    }), { readSettings: async () => ({ ...defaultBotRotation, contextTokens: 40_000 }) });
    onTestFinished(stop);

    await vi.advanceTimersByTimeAsync(90_000);
    if (mode === 'group') {
      expect(checks).toBe(0);
      await vi.advanceTimersByTimeAsync(3_600_000);
    }
    expect(checks).toBe(interruptAt);
    expect(select).not.toHaveBeenCalled();
    expect(stats).not.toHaveBeenCalled();
    expect(closeSession).not.toHaveBeenCalled();
  });

  it.each([
    ['soft', 'provider_id', 1],
    ['hard', 'provider_id', 1],
    ['group', 'provider_id', 1],
    ['restore', 'WHERE bot_id = ?', 1],
    ['restore', 'provider_id', 1],
    ['restore', 'provider_id', 2],
    ['soft', '"archived_at" from "sessions"', 1],
    ['restore', '"archived_at" from "bot_session_links"', 1],
    ['soft', 'select "cleared_at", "source"', 1],
    ['restore', 'from "messages"', 1],
    ['soft', 'from "messages"', 1],
    ['soft', 'SELECT s.source AS source', 1],
    ['soft', 'SELECT l.session_id AS sessionId', 1],
  ] as const)('stops reading during %s maintenance at %s (match %i)', async (mode, fragment, occurrence) => {
    vi.useFakeTimers();
    const { sqlite, client } = createFixtureDb();
    onTestFinished(() => { sqlite.close(); });
    seedCompanion(sqlite, {
      botId: 'bot', sessionId: 'session', createdAt: 1, lastActivityAt: 2,
      messageCount: mode === 'hard' ? BOT_CANONICAL_ROTATE_HARD_MESSAGES : BOT_CANONICAL_ROTATE_SOFT_MESSAGES,
    });
    if (mode === 'group') {
      sqlite.exec("UPDATE bot_session_links SET role = 'group', route_key = 'room'");
    }
    if (mode === 'restore') {
      sqlite.exec(`
        INSERT INTO sessions (id, status, created_at, updated_at) VALUES ('old', 'archived', 1, 2);
        INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES ('history', 'bot', 'old', 'history', 1);
        INSERT INTO bot_lifecycle_events VALUES ('event', 'bot', 'session', 'canonical-rotated', '{"previousCanonicalSessionId":"old"}', 2);
      `);
    }
    const closeSession = vi.fn(async () => {});
    const hasDraft = vi.fn(async () => false);
    const warn = vi.fn();
    const stop = startBotCanonicalRotationMaintenance(() => ({
      ...idleRestorePorts(), client, closeSession, hasDraft, log: { warn }, assertCurrent() {},
    }));
    onTestFinished(stop);
    const prepare = sqlite.prepare.bind(sqlite);
    const afterStop: string[] = [];
    let matches = 0;
    vi.spyOn(sqlite, 'prepare').mockImplementation(sql => {
      if (matches === occurrence) afterStop.push(sql);
      else if (sql.includes(fragment) && ++matches === occurrence) {
        stop();
        hasDraft.mockClear();
      }
      return prepare(sql);
    });

    await vi.advanceTimersByTimeAsync(90_000);
    expect(warn).not.toHaveBeenCalledWith('Skipped restore carry-over handoff after read error', expect.anything());
    expect(matches).toBe(occurrence);
    expect(afterStop).toEqual([]);
    expect(hasDraft).not.toHaveBeenCalled();
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('stops reading and closing further sessions when stopped during restore close', async () => {
    vi.useFakeTimers();
    const { sqlite, client } = createFixtureDb();
    onTestFinished(() => { sqlite.close(); });
    seedCompanion(sqlite, { botId: 'bot', sessionId: 'session', createdAt: 1, lastActivityAt: 2, messageCount: 1 });
    sqlite.exec(`
      INSERT INTO sessions (id, status, created_at, updated_at) VALUES ('old', 'archived', 1, 2);
      INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES ('history', 'bot', 'old', 'history', 1);
      INSERT INTO bot_lifecycle_events VALUES ('event', 'bot', 'session', 'canonical-rotated', '{"previousCanonicalSessionId":"old"}', 2);
    `);
    const closeSession = vi.fn(async () => { stop(); });
    const stop = startBotCanonicalRotationMaintenance(() => ({
      ...idleRestorePorts(), client, closeSession, assertCurrent() {},
    }));
    onTestFinished(stop);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(closeSession).toHaveBeenCalledTimes(1);
  });

  function createRestoreMaintenanceHarness(options: {
    count: number;
    historyDelayMs?: number;
    failHistoryAttempts?: number;
  }) {
    const historyDelayMs = options.historyDelayMs ?? 10_000;
    let activeHistory = 0;
    let peakHistory = 0;
    let historyAttempts = 0;
    const historyStarted: string[] = [];
    const restoreCandidateCalls: number[] = [];
    const rotateCandidateCalls: number[] = [];
    const admissions: string[] = [];
    const client = {
      query: async <T,>(sqlText: string, params: unknown[] = []) => {
        admissions.push(currentDbRpcAdmissionClass());
        if (sqlText.includes("event_type = 'canonical-rotated'") && sqlText.includes('WHERE bot_id = ?')) {
          const botId = String(params[0] ?? '');
          historyAttempts += 1;
          historyStarted.push(botId);
          activeHistory += 1;
          peakHistory = Math.max(peakHistory, activeHistory);
          try {
            await new Promise<void>((resolve) => setTimeout(resolve, historyDelayMs));
            if (historyAttempts <= (options.failHistoryAttempts ?? 0)) {
              throw new Error('transient history query failure');
            }
            return [] as T[];
          } finally {
            activeHistory -= 1;
          }
        }
        if (sqlText.includes('bp.canonical_session_id AS currentSessionId')) {
          restoreCandidateCalls.push(Date.now());
          return Array.from({ length: options.count }, (_, index) => ({
            botId: `bot-${index}`,
            currentSessionId: `sess-new-${index}`,
            payloadJson: JSON.stringify({ previousCanonicalSessionId: `sess-old-${index}` }),
          })) as T[];
        }
        if (sqlText === BOT_CANONICAL_ROTATION_CANDIDATES_SQL) {
          rotateCandidateCalls.push(Date.now());
          return [] as T[];
        }
        if (sqlText.includes("event_type = 'canonical-rotation-reverted'")) {
          return [] as T[];
        }
        throw new Error(`Unexpected maintenance query: ${sqlText}`);
      },
      drizzle: {},
      tx: async () => {
        throw new Error('Unexpected maintenance transaction');
      },
    } as unknown as DbClient;
    const read = vi.fn(() => ({
      ...idleRestorePorts(),
      client,
      assertCurrent: () => {},
      closeSession: vi.fn(async () => {}),
      hasDraft: async () => true,
    }));
    return {
      read,
      historyStarted,
      restoreCandidateCalls,
      rotateCandidateCalls,
      admissions,
      get peakHistory() {
        return peakHistory;
      },
    };
  }

  it('reschedules a pending check when rotation settings change', async () => {
    vi.useFakeTimers();
    const harness = createRestoreMaintenanceHarness({ count: 0 });
    const botRotation = { ...defaultBotRotation, intervalMinutes: 1 };
    const stop = startBotCanonicalRotationMaintenance(harness.read, {
      initialDelayMs: 10, restoreInitialDelayMs: 10,
      readSettings: async () => botRotation,
    });
    await vi.advanceTimersByTimeAsync(10);
    notifyBotRotationIntervalChanged({ ...collaborationSettingsDefaults, botRotation });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.rotateCandidateCalls).toHaveLength(2);
    stop();
    notifyBotRotationIntervalChanged(collaborationSettingsDefaults);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('falls back to default rotation policy and logs error code when settings file cannot be read', async () => {
    vi.useFakeTimers();
    const profileDir = await mkdtemp(path.join(os.tmpdir(), 'bot-rotation-eisdir-'));
    const { sqlite, client } = createFixtureDb();
    let stop: (() => void) | undefined;
    try {
      await mkdir(path.join(profileDir, 'collaboration-settings.json'));
      const now = 10_000_000;
      seedCompanion(sqlite, {
        botId: 'bot-eisdir',
        sessionId: 'sess-eisdir',
        createdAt: now - 2 * 60 * 60_000,
        lastActivityAt: now - 60 * 60_000,
        messageCount: BOT_CANONICAL_ROTATE_SOFT_MESSAGES,
      });
      const log = { warn: vi.fn() };
      let markReadSettled!: () => void;
      const readSettled = new Promise<void>(resolve => { markReadSettled = resolve; });
      let readAttempts = 0;
      stop = startBotCanonicalRotationMaintenance(() => ({
        ...idleRestorePorts(),
        client,
        assertCurrent: () => {},
        closeSession: vi.fn(async () => {}),
        hasDraft: async () => false,
        now: () => now,
        log,
      }), {
        initialDelayMs: 10,
        restoreInitialDelayMs: 10,
        log,
        readSettings: async () => {
          readAttempts += 1;
          try {
            return (await readHostCollaborationSettings(profileDir)).botRotation;
          } finally {
            markReadSettled();
          }
        },
      });

      await vi.advanceTimersByTimeAsync(10);
      await readSettled;
      await vi.advanceTimersByTimeAsync(0);

      expect(readAttempts).toBe(1);
      expect(log.warn).toHaveBeenCalledWith(
        'Companion canonical rotation settings unavailable, using defaults',
        { error: 'EISDIR' },
      );
      expect(JSON.stringify(log.warn.mock.calls)).not.toContain(profileDir);
      expect(sqlite.prepare("SELECT sdk_session_id FROM sessions WHERE id = 'sess-eisdir'").pluck().get()).toBeNull();
      expect(sqlite.prepare("SELECT COUNT(*) FROM messages WHERE session_id = 'sess-eisdir' AND role = 'context_rebuild'").pluck().get())
        .toBe(1);
    } finally {
      stop?.();
      sqlite.close();
      await rm(profileDir, { recursive: true, force: true });
    }
  });

  it('uses the latest interval after each sweep and returns to hourly checks on reset', async () => {
    vi.useFakeTimers();
    const harness = createRestoreMaintenanceHarness({ count: 0 });
    let intervalMinutes: number | undefined = 2;
    const stop = startBotCanonicalRotationMaintenance(harness.read, {
      initialDelayMs: 10, restoreInitialDelayMs: 10,
      readSettings: async () => intervalMinutes ? {
        intervalMinutes, idleMinutes: 30, softMessages: 800, hardMessages: 2000,
        softBytes: 8388608, hardBytes: 16777216,
      } : undefined,
    });
    try {
      await vi.advanceTimersByTimeAsync(10);
      intervalMinutes = undefined;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(harness.rotateCandidateCalls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(3599999);
      expect(harness.rotateCandidateCalls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(harness.rotateCandidateCalls).toHaveLength(3);
    } finally {
      stop();
    }
  });

  it('runs quick restore, periodic scans, and stops cleanly when disposed', async () => {
    vi.useFakeTimers();
    const { sqlite, client } = createFixtureDb();
    try {
      const read = vi.fn(() => ({
        ...idleRestorePorts(),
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

  it('restores a legacy rotation at startup and still rotates oversized bots on the scheduled scan', async () => {
    vi.useFakeTimers();
    const { sqlite, client } = createFixtureDb();
    try {
      seedCompanion(sqlite, {
        botId: 'bot-restore',
        sessionId: 'sess-restore-new',
        createdAt: 1_000,
        lastActivityAt: 2_000,
        messageCount: 1,
      });
      sqlite.exec(`
        INSERT INTO sessions (id, title, status, source, created_at, updated_at, last_activity_at)
        VALUES ('sess-restore-old', 'bot-restore', 'archived', 'bot', 500, 900, 900);
        INSERT INTO bot_session_links (id, bot_id, session_id, profile_version, role, created_at, archived_at)
        VALUES ('bot-restore:sess-restore-old', 'bot-restore', 'sess-restore-old', 1, 'history', 500, 900);
        INSERT INTO bot_lifecycle_events (id, bot_id, session_id, event_type, payload_json, created_at)
        VALUES ('ev-restore', 'bot-restore', 'sess-restore-new', 'canonical-rotated',
                '{"previousCanonicalSessionId":"sess-restore-old"}', 1_500);
      `);
      seedCompanion(sqlite, {
        botId: 'bot-rotate',
        sessionId: 'sess-rotate',
        createdAt: 40_000,
        lastActivityAt: 48_000,
        messageCount: 2,
      });
      const policy: BotCanonicalRotationPolicy = {
        softMessages: BOT_CANONICAL_ROTATE_SOFT_MESSAGES,
        hardMessages: 2,
        softBytes: BOT_CANONICAL_ROTATE_SOFT_BYTES,
        hardBytes: BOT_CANONICAL_ROTATE_HARD_BYTES,
        maxAgeMs: BOT_CANONICAL_ROTATE_MAX_AGE_MS,
        ageMinMessages: BOT_CANONICAL_ROTATE_AGE_MIN_MESSAGES,
        idleMs: BOT_CANONICAL_ROTATE_IDLE_MS,
      };
      const read = vi.fn(() => ({
        ...idleRestorePorts(),
        client,
        assertCurrent: () => {},
        closeSession: vi.fn(async () => {}),
        hasDraft: async () => false,
        now: () => 50_000,
        policy,
      }));
      const stop = startBotCanonicalRotationMaintenance(read, {
        restoreInitialDelayMs: 5,
        initialDelayMs: 50,
        intervalMs: 1_000,
      });
      try {
        await vi.advanceTimersByTimeAsync(5);
        expect(sqlite.prepare("SELECT canonical_session_id FROM bot_profiles WHERE id = 'bot-restore'").pluck().get())
          .toBe('sess-restore-old');
        expect(sqlite.prepare("SELECT sdk_session_id FROM sessions WHERE id = 'sess-rotate'").pluck().get())
          .toBe('sdk-sess-rotate');

        await vi.advanceTimersByTimeAsync(45);
        expect(sqlite.prepare("SELECT sdk_session_id FROM sessions WHERE id = 'sess-rotate'").pluck().get()).toBeNull();
        expect(sqlite.prepare("SELECT COUNT(*) FROM messages WHERE session_id = 'sess-rotate' AND role = 'context_rebuild'").pluck().get())
          .toBe(1);
      } finally {
        stop();
      }
    } finally {
      sqlite.close();
    }
  });

  it.each([8, 9, 12])(
    'keeps restore work single-flight across startup and first scan for %i short history RPCs',
    async (count) => {
      vi.useFakeTimers();
      const harness = createRestoreMaintenanceHarness({ count });
      const stop = startBotCanonicalRotationMaintenance(harness.read);
      try {
        await vi.advanceTimersByTimeAsync(90_001);

        expect(harness.peakHistory).toBe(1);
        expect(harness.historyStarted).toHaveLength(9);
        expect(harness.rotateCandidateCalls).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(count * 10_000 + 1_000);
        expect(harness.peakHistory).toBe(1);
        expect(harness.historyStarted).toHaveLength(count === 8 ? 16 : count);
        expect(harness.rotateCandidateCalls).toHaveLength(1);
        expect(harness.admissions.every((admission) => admission === 'background')).toBe(true);
      } finally {
        stop();
      }
    },
  );

  it('retries restore after the startup failure and keeps periodic rotation scheduled', async () => {
    vi.useFakeTimers();
    const harness = createRestoreMaintenanceHarness({ count: 2, failHistoryAttempts: 1 });
    const stop = startBotCanonicalRotationMaintenance(harness.read);
    try {
      expect(harness.historyStarted).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(90_000);
      expect(harness.restoreCandidateCalls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(20_001);
      expect(harness.historyStarted).toHaveLength(3);
      expect(harness.peakHistory).toBe(1);
      expect(harness.rotateCandidateCalls).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(harness.restoreCandidateCalls).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(20_001);
      expect(harness.rotateCandidateCalls).toHaveLength(2);
      expect(harness.historyStarted).toHaveLength(5);
    } finally {
      stop();
    }
  });

  it('stops mid-restore without starting rotation or additional candidate queries', async () => {
    vi.useFakeTimers();
    const harness = createRestoreMaintenanceHarness({ count: 3 });
    const stop = startBotCanonicalRotationMaintenance(harness.read);
    try {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(harness.historyStarted).toEqual(['bot-0']);
      stop();

      await vi.advanceTimersByTimeAsync(120_000);
      expect(harness.historyStarted).toEqual(['bot-0']);
      expect(harness.rotateCandidateCalls).toHaveLength(0);
      expect(harness.read).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it('aborts restore after an account switch before querying another candidate', async () => {
    vi.useFakeTimers();
    let active = true;
    let finishHistory: (() => void) | undefined;
    let candidateQueries = 0;
    let historyQueries = 0;
    let rotationQueries = 0;
    const client = {
      query: async <T,>(sqlText: string) => {
        if (sqlText.includes('bp.canonical_session_id AS currentSessionId')) {
          candidateQueries += 1;
          return [0, 1, 2].map((index) => ({
            botId: `bot-${index}`,
            currentSessionId: `sess-new-${index}`,
            payloadJson: JSON.stringify({ previousCanonicalSessionId: `sess-old-${index}` }),
          })) as T[];
        }
        if (sqlText.includes("event_type = 'canonical-rotated'") && sqlText.includes('WHERE bot_id = ?')) {
          historyQueries += 1;
          await new Promise<void>((resolve) => {
            finishHistory = resolve;
          });
          return [] as T[];
        }
        if (sqlText === BOT_CANONICAL_ROTATION_CANDIDATES_SQL) {
          rotationQueries += 1;
          return [] as T[];
        }
        throw new Error(`Unexpected maintenance query: ${sqlText}`);
      },
      drizzle: {},
      tx: async () => {
        throw new Error('Unexpected maintenance transaction');
      },
    } as unknown as DbClient;
    const read = vi.fn(() => active
      ? {
          ...idleRestorePorts(),
          client,
          closeSession: vi.fn(async () => {}),
          assertCurrent: () => {
            if (!active) throw new Error('Account changed');
          },
          hasDraft: async () => true,
        }
      : null);
    const stop = startBotCanonicalRotationMaintenance(read);
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(candidateQueries).toBe(1);
      expect(historyQueries).toBe(1);

      active = false;
      finishHistory?.();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(85_000);

      expect(candidateQueries).toBe(1);
      expect(historyQueries).toBe(1);
      expect(rotationQueries).toBe(0);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
  });

  it('yields between restore candidates before querying the next companion', async () => {
    const events: string[] = [];
    const { sqlite, client } = createFixtureDb();
    try {
      const wrappedClient = {
        ...client,
        query: async <T,>(sqlText: string, params: unknown[] = []) => {
          if (sqlText.includes('bp.canonical_session_id AS currentSessionId')) {
            return [
              {
                botId: 'bot-a',
                currentSessionId: 'sess-a',
                payloadJson: JSON.stringify({ previousCanonicalSessionId: 'sess-a-old' }),
              },
              {
                botId: 'bot-b',
                currentSessionId: 'sess-b',
                payloadJson: JSON.stringify({ previousCanonicalSessionId: 'sess-b-old' }),
              },
            ] as T[];
          }
          if (sqlText.includes('WHERE bot_id = ?')) {
            const botId = String(params[0] ?? '');
            events.push(`history:${botId}`);
            if (botId === 'bot-a') {
              setImmediate(() => events.push('interleaved-macrotask'));
            }
            return [] as T[];
          }
          return client.query<T>(sqlText, params);
        },
      } as unknown as DbClient;
      const restored = await restoreRotatedBotCanonicalSessions({
        ...idleRestorePorts(),
        client: wrappedClient,
        assertCurrent: () => {},
        closeSession: vi.fn(async () => {}),
        hasDraft: async () => true,
      });
      expect(restored).toEqual([]);
      expect(events).toEqual([
        'history:bot-a',
        'interleaved-macrotask',
        'history:bot-b',
      ]);
    } finally {
      sqlite.close();
    }
  });
});

describe('buildBotNativeRotationHandoff & syncPostCanonicalRotationRuntime', () => {
  it.each([
    ['recall', 'SELECT l.session_id AS sessionId', 1],
    ['recall', 'SELECT child_session_id AS sessionId', 1],
    ['replay', 'from "messages"', 1],
    ['replay', 'from "messages"', 2],
    ['authorization', 'from "sessions"', 2],
  ] as const)('propagates cancellation during %s at %s (%i)', async (role, fragment, occurrence) => {
    const { sqlite, client } = createFixtureDb();
    onTestFinished(() => { sqlite.close(); });
    seedCompanion(sqlite, { botId: 'bot', sessionId: 'session', createdAt: 1, lastActivityAt: 2, messageCount: 4 });
    if (role === 'authorization') {
      sqlite.exec(`
        CREATE TABLE orca_workers (session_id TEXT, team_id TEXT);
        CREATE TABLE orca_teams (id TEXT, lead_session_id TEXT, status TEXT);
        INSERT INTO orca_workers VALUES ('session', 'team');
        INSERT INTO orca_teams VALUES ('team', 'lead', 'active');
        INSERT INTO sessions (id, status, created_at, updated_at) VALUES ('lead', 'active', 1, 2);
      `);
    }
    let matches = 0;
    const afterStop: string[] = [];
    const prepare = sqlite.prepare.bind(sqlite);
    vi.spyOn(sqlite, 'prepare').mockImplementation(sql => {
      if (matches === occurrence) afterStop.push(sql);
      else if (sql.includes(fragment)) matches++;
      return prepare(sql);
    });
    const assertCurrent = () => {
      if (matches === occurrence) throw new Error('stopped');
    };
    const result = role === 'recall'
      ? buildBotNativeRotationHandoff({ client, sessionId: 'session', assertCurrent })
      : readAgentHandoffHistoryPage('session', { client, limit: 1, role, detectTruncation: true, assertCurrent });
    await expect(result).rejects.toThrow('stopped');
    expect(afterStop).toEqual([]);
  });

  it.each(['binding', 'grant'] as const)('propagates cancellation during %s retargeting', async stage => {
    let stopped = false;
    const warn = vi.fn();
    const binding = vi.spyOn(bindingStore, 'retargetSession').mockImplementation(async () => {
      stopped = stage === 'binding';
      return true;
    });
    const grant = vi.spyOn(grants, 'retargetScheduleGrants').mockImplementation(async () => {
      stopped = true;
      throw new Error('stopped');
    });
    await expect(syncPostCanonicalRotationRuntime({
      botId: 'bot', previousSessionIds: ['one', 'two'], nextSessionId: 'next',
      retargetedScheduleIds: ['schedule'], retargetedImBindings: 1, retargetedDelegations: 0,
      assertCurrent() { if (stopped) throw new Error('stopped'); },
      warn,
    })).rejects.toThrow('stopped');
    expect(binding).toHaveBeenCalledTimes(1);
    expect(grant).toHaveBeenCalledTimes(stage === 'binding' ? 0 : 1);
    expect(warn).not.toHaveBeenCalled();
  });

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

  it('restores queue before locking and skips oversized native rotation when pending input exists or arrives before commit', async () => {
    const { sqlite, client } = createFixtureDb();
    try {
      const now = 50_000;
      seedCompanion(sqlite, { botId: 'bot-unrestored', sessionId: 'sess-unrestored', createdAt: 40_000, lastActivityAt: 48_000, messageCount: 12 });
      seedCompanion(sqlite, { botId: 'bot-queued', sessionId: 'sess-queued', createdAt: 40_000, lastActivityAt: 48_000, messageCount: 12 });
      seedCompanion(sqlite, { botId: 'bot-late-input', sessionId: 'sess-late-input', createdAt: 40_000, lastActivityAt: 48_000, messageCount: 12 });
      seedCompanion(sqlite, { botId: 'bot-clean', sessionId: 'sess-clean', createdAt: 40_000, lastActivityAt: 48_000, messageCount: 12 });

      const order: string[] = [];
      let latePending = false;
      configureBotCanonicalReplacementCoordinator(async (sessionId, operation) => {
        order.push(`lock:${sessionId}`);
        return operation();
      });

      const rotationPolicy = {
        softMessages: 5,
        hardMessages: 10,
        softBytes: 500,
        hardBytes: 1000,
        maxAgeMs: 100_000,
        ageMinMessages: 2,
        idleMs: 1_000,
      };
      const onSessionPatched = vi.fn();
      const closeSession = vi.fn(async (sessionId: string) => {
        order.push(`close:${sessionId}`);
        if (sessionId === 'sess-late-input') latePending = true;
      });
      const pendingHandoff = createAgentHandoffPendingRegistry(async () => null);
      const rotated = await rotateOversizedBotCanonicalSessions({
        pendingHandoff,
        client,
        assertCurrent: () => {},
        assertWritable: () => {},
        closeSession,
        onSessionPatched,
        ensureQueueRestored: async (sessionId) => {
          order.push(`restore:${sessionId}`);
          await Promise.resolve();
          return sessionId !== 'sess-unrestored';
        },
        hasPendingInput: (sessionId) => {
          order.push(`pending:${sessionId}:${latePending ? 'late' : 'early'}`);
          return sessionId === 'sess-queued' || (sessionId === 'sess-late-input' && latePending);
        },
        now: () => now,
        policy: rotationPolicy,
      });

      expect(rotated.map(item => item.sessionId)).toEqual(['sess-clean']);
      expect(order.indexOf('restore:sess-clean')).toBeLessThan(order.indexOf('lock:sess-clean'));
      expect(order).not.toContain('lock:sess-unrestored');
      expect(order.indexOf('close:sess-late-input')).toBeLessThan(order.indexOf('pending:sess-late-input:late'));
      expect(closeSession.mock.calls.map(([id]) => id).sort()).toEqual(['sess-clean', 'sess-late-input']);
      expect(onSessionPatched.mock.calls.map(([id]) => id)).toEqual(['sess-clean']);
      expect(
        sqlite.prepare("SELECT COUNT(*) FROM messages WHERE session_id = 'sess-late-input' AND role = 'context_rebuild'").pluck().get(),
      ).toBe(0);
      expect(await pendingHandoff.peek('sess-late-input')).toBeNull();
      const rows = sqlite.prepare('SELECT id, sdk_session_id FROM sessions WHERE id IN (?, ?, ?, ?) ORDER BY id')
        .all('sess-clean', 'sess-late-input', 'sess-queued', 'sess-unrestored') as Array<{ id: string; sdk_session_id: string | null }>;
      expect(rows).toEqual([
        { id: 'sess-clean', sdk_session_id: null },
        { id: 'sess-late-input', sdk_session_id: 'sdk-sess-late-input' },
        { id: 'sess-queued', sdk_session_id: 'sdk-sess-queued' },
        { id: 'sess-unrestored', sdk_session_id: 'sdk-sess-unrestored' },
      ]);
    } finally {
      sqlite.close();
    }
  });
});
