import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GetMessagesArgs, HistoryCursor, HistoryMessage, HistoryPage } from '@cindy/mcps';
import type { CompanionTranscriptMessage } from '../../../shared/companionCloud.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import * as schema from '../../localDb/schema.js';

const h = vi.hoisted(() => ({
  sqlite: null as Database.Database | null,
  client: null as DbClient | null,
}));

vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => h.client!,
  isDbClientNotReadyError: () => false,
}));

import { fakeApi } from '../../companion-cloud/__tests__/fakes.js';
import { splitMirrorText } from '../../companion-cloud/mirror.js';
import { readCompanionRoomHistory, searchCompanionRooms } from '../../companion-cloud/room.js';
import { getMessagesForHistory } from '../../localDb/chatHistoryReader.js';
import {
  buildLocalCloudMessageMatcher,
  createCompanionCloudHistoryCallbacks,
  mergeHistoryMessagesWithCloud,
} from '../companionCloudHistory.js';

function createFixtureDb(): { sqlite: Database.Database; client: DbClient } {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      working_dir TEXT,
      agent_kind TEXT NOT NULL DEFAULT 'pi',
      workspace_kind TEXT NOT NULL DEFAULT 'normal',
      model TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      source TEXT NOT NULL DEFAULT 'desktop',
      sdk_session_id TEXT,
      permission_mode TEXT NOT NULL DEFAULT 'default',
      plan_mode_enabled INTEGER NOT NULL DEFAULT 0,
      orca_role TEXT,
      orca_remote_lead TEXT,
      parent_session_id TEXT,
      created_by_session TEXT,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      user_send_at INTEGER,
      pinned_at INTEGER,
      hidden_at INTEGER,
      cleared_at INTEGER,
      remote_host_id TEXT,
      agent_device_id TEXT,
      terminal_error_at INTEGER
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
    CREATE TABLE bot_profiles (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE bot_session_links (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      route_key TEXT,
      created_at INTEGER NOT NULL DEFAULT 0,
      archived_at INTEGER
    );
    CREATE TABLE bot_delegations (
      requesting_bot_id TEXT NOT NULL,
      child_session_id TEXT,
      target_bot_id TEXT,
      created_at INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO bot_profiles (id, display_name, status) VALUES
      ('bot-a', 'Cindy', 'active'),
      ('bot-b', 'Vela', 'active'),
      ('bot-deleted', 'Old', 'deleting');
    INSERT INTO sessions (id, title, working_dir, agent_kind, source, status) VALUES
      ('bot-a-main', 'Cindy', '/bots/a', 'pi', 'bot', 'active'),
      ('bot-a-old', 'Cindy Old', '/bots/a', 'pi', 'bot', 'archived'),
      ('bot-a-group', 'Team Group', '/bots/a', 'pi', 'bot', 'active'),
      ('bot-a-delegated-in', 'Delegated In', '/bots/a', 'pi', 'bot', 'archived'),
      ('bot-b-main', 'Vela', '/bots/b', 'pi', 'bot', 'active'),
      ('bot-deleted-main', 'Old', '/bots/old', 'pi', 'bot', 'active'),
      ('child-1', 'Background Task', '/work', 'cc', 'desktop', 'active'),
      ('ordinary', 'Ordinary Task', '/work', 'cc', 'desktop', 'active');
    INSERT INTO bot_session_links (id, bot_id, session_id, role, route_key, created_at, archived_at) VALUES
      ('l1', 'bot-a', 'bot-a-main', 'canonical', NULL, 200, NULL),
      ('l3', 'bot-a', 'bot-a-group', 'group', 'group:g1', 210, NULL),
      ('l4', 'bot-a', 'bot-a-delegated-in', 'history', 'delegation:d1', 120, 130),
      ('l5', 'bot-b', 'bot-b-main', 'canonical', NULL, 200, NULL),
      ('l6', 'bot-deleted', 'bot-deleted-main', 'canonical', NULL, 200, NULL);
    INSERT INTO bot_delegations (requesting_bot_id, child_session_id, target_bot_id, created_at) VALUES
      ('bot-a', 'child-1', NULL, 220),
      ('bot-b', 'bot-a-delegated-in', 'bot-a', 120);
  `);
  const db = drizzle(sqlite, { schema });
  const client = {
    drizzle: db,
    queryOne: async <T,>(sqlText: string, args: unknown[] = []) => sqlite.prepare(sqlText).get(...args) as T | undefined,
    query: async <T,>(sqlText: string, args: unknown[] = []) => sqlite.prepare(sqlText).all(...args) as T[],
  } as unknown as DbClient;
  return { sqlite, client };
}

function linkPreviousSession(status: 'archived' | 'deleted' = 'archived') {
  h.sqlite!.prepare("UPDATE sessions SET status = ? WHERE id = 'bot-a-old'").run(status);
  h.sqlite!.exec("INSERT INTO bot_session_links VALUES ('l2', 'bot-a', 'bot-a-old', 'history', NULL, 100, 150)");
}

function insertLocalMessage(input: {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant' | 'message_tombstone' | 'tool_use';
  text: string;
  createdAt: number;
  clientId?: string;
  rewindAt?: number | null;
  content?: string;
}) {
  const content = input.content ?? (input.role === 'user' ? JSON.stringify({ text: input.text }) : JSON.stringify(input.text));
  h.sqlite!.prepare(
    `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.clientId ?? `client:${input.id}`,
    input.sessionId,
    input.role,
    content,
    input.createdAt,
    input.rewindAt ?? null,
  );
}

beforeEach(() => {
  const fixture = createFixtureDb();
  h.sqlite = fixture.sqlite;
  h.client = fixture.client;
});

afterEach(() => {
  h.sqlite?.close();
  h.sqlite = null;
  h.client = null;
});

describe('buildLocalCloudMessageMatcher', () => {
  it('matches cloud-history ids, chat-direct source ids, mirrored timestamps, and removed rows', () => {
    const matcher = buildLocalCloudMessageMatcher([
      { role: 'user', createdAt: 1_000, clientId: 'cloud-history:cloud-1' },
      { role: 'user', createdAt: 2_500, clientId: 'chat-direct:exec-1:cloud-2' },
      { role: 'assistant', createdAt: 3_000, clientId: 'local-3' },
      { role: 'user', createdAt: 4_000, clientId: 'local-4', removed: true },
    ]);

    expect(matcher.has({ id: 'cloud-1', role: 'user', createdAt: 1_000 })).toBe(true);
    expect(matcher.has({ id: 'cloud-other-same-ms', role: 'user', createdAt: 1_000 })).toBe(false);
    expect(matcher.has({ id: 'cloud-2', role: 'user', createdAt: 2_000 })).toBe(true);
    expect(matcher.has({ id: 'cloud-3-part-0', role: 'assistant', createdAt: 3_000 })).toBe(true);
    expect(matcher.has({ id: 'cloud-3-part-1', role: 'assistant', createdAt: 3_000 })).toBe(true);
    expect(matcher.has({ id: 'cloud-3-wrong-role', role: 'user', createdAt: 3_000 })).toBe(false);
    expect(matcher.has({ id: 'cloud-4-user', role: 'user', createdAt: 4_000 })).toBe(true);
    expect(matcher.has({ id: 'cloud-4-assistant', role: 'assistant', createdAt: 4_000 })).toBe(true);
    expect(matcher.has({ id: 'cloud-5', role: 'user', createdAt: 5_000 })).toBe(false);
  });
});

describe('mergeHistoryMessagesWithCloud', () => {
  const sessionMeta = { id: 'bot-a-main', workingDir: '/bots/a', agentKind: 'pi', title: 'Cindy' };
  const localMsg = (id: string, createdAt: number, text = id): HistoryMessage => ({
    id,
    sessionId: 'bot-a-main',
    sessionWorkingDir: '/bots/a',
    sessionAgentKind: 'pi',
    sessionTitle: 'Cindy',
    role: 'assistant',
    content: text,
    toolUseId: null,
    agentMeta: null,
    createdAt,
    rewindAt: null,
  });

  it('holds back cloud items behind localTail when localPage.hasMore is true so truncated local rows are never skipped', () => {
    const localPage: HistoryPage<HistoryMessage> = {
      items: [localMsg('l-1000', 1_000), localMsg('l-600', 600)],
      nextCursor: { createdAt: 600, id: 'l-600' },
      hasMore: true,
    };
    const cloudMessages: CompanionTranscriptMessage[] = [
      { id: 'c-900', seq: '3', role: 'user', text: 'between', createdAt: 900 },
      { id: 'c-500', seq: '2', role: 'user', text: 'after tail', createdAt: 500 },
    ];
    const merged = mergeHistoryMessagesWithCloud({
      localPage,
      cloudMessages: cloudMessages.map(message => ({ message, session: sessionMeta })),
      filter: { fromMs: null, toMs: null, roles: ['user', 'assistant'], cursor: null, limit: 10, order: 'desc' },
      cloudIncomplete: false,
      cloudFailed: [],
    });
    expect(merged.page.items.map((item) => item.id)).toEqual(['l-1000', 'cloud:c-900', 'l-600']);
    expect(merged.page.hasMore).toBe(true);
    expect(merged.page.nextCursor).toEqual({ createdAt: 600, id: 'l-600' });
  });

  it('keeps attachment-only cloud messages visible with attachment placeholder text', () => {
    const merged = mergeHistoryMessagesWithCloud({
      localPage: { items: [], nextCursor: null, hasMore: false },
      cloudMessages: [
        {
          session: sessionMeta,
          message: { id: 'c-att', seq: '1', role: 'user', text: '', createdAt: 1_000, attachments: [{ mediaId: 'm1', name: 'spec.pdf' }] },
        },
      ],
      filter: { fromMs: null, toMs: null, roles: ['user', 'assistant'], cursor: null, limit: 10, order: 'desc' },
      cloudIncomplete: false,
      cloudFailed: [],
    });
    expect(merged.page.items).toEqual([
      expect.objectContaining({ id: 'cloud:c-att', role: 'user', content: { text: '[附件: spec.pdf]' } }),
    ]);
  });
});

describe('createCompanionCloudHistoryCallbacks', () => {
  const makeHarness = (overrides: {
    scopeCurrent?: () => boolean;
    callerBlocked?: (sessionId: string) => boolean;
    authorizeGroupOwner?: (sessionId: string, botId: string) => Promise<{ assertCurrent: () => void } | null>;
    searchOwnRoom?: ReturnType<typeof vi.fn>;
    searchOtherRooms?: ReturnType<typeof vi.fn>;
    readOwnRoomHistory?: ReturnType<typeof vi.fn>;
    readLocalMessages?: typeof getMessagesForHistory;
    runtimeState?: () => 'available' | 'unavailable' | 'disabled';
  } = {}) => {
    const searchOwnRoom = overrides.searchOwnRoom ?? vi.fn(async () => ({ hits: [], failed: [], incomplete: false }));
    const searchOtherRooms = overrides.searchOtherRooms ?? vi.fn(async () => ({ hits: [], failed: [], incomplete: false }));
    const readOwnRoomHistory = overrides.readOwnRoomHistory ?? vi.fn(async () => ({ messages: [], incomplete: false, failed: null, snapshotBefore: '0' }));
    const runtime = { searchOwnRoom, searchOtherRooms, readOwnRoomHistory };
    const baseGetMessages = vi.fn(async (args: GetMessagesArgs) => ({
      ok: true as const,
      page: await getMessagesForHistory(args),
    }));
    const callbacks = createCompanionCloudHistoryCallbacks({
      getDb: () => h.client,
      isScopeCurrent: () => (overrides.scopeCurrent ? overrides.scopeCurrent() : true),
      getRuntime: () => {
        const state = overrides.runtimeState?.() ?? 'available';
        return state === 'available' ? runtime : state === 'unavailable' ? 'unavailable' : null;
      },
      isCallerBlocked: (id) => overrides.callerBlocked?.(id) ?? false,
      authorizeGroupOwner: overrides.authorizeGroupOwner,
      readLocalMessages: overrides.readLocalMessages ?? getMessagesForHistory,
    });
    return {
      callbacks,
      getMessages: callbacks.wrapGetMessages(baseGetMessages),
      baseGetMessages,
      searchOwnRoom,
      searchOtherRooms,
      readOwnRoomHistory,
    };
  };

  describe('searchCompanionRooms', () => {
    it('requires a selected source after rotation even when an unrelated local row has the same time and role', async () => {
      linkPreviousSession('deleted');
      insertLocalMessage({ id: 'unrelated', sessionId: 'bot-a-main', role: 'assistant', text: 'different', createdAt: 1_000 });
      const { callbacks } = makeHarness({
        searchOwnRoom: vi.fn(async () => ({
          hits: [{ teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'old', role: 'assistant', text: 'old', createdAt: 1_000 }],
          failed: [], incomplete: false,
        })),
      });
      await expect(callbacks.searchCompanionRooms({
        query: 'old', localCandidateIds: [], callerSessionId: 'bot-a-main',
        requestedSessionIds: ['bot-a-main'], scopedSessionIds: ['bot-a-main'], scopeUnrestricted: true,
        roles: ['assistant'], fromMs: null, toMs: null,
      })).resolves.toMatchObject({ hits: [] });
    });

    it('flags own-room search incomplete when explicit selection skips unattributed cloud hits after rotation', async () => {
      linkPreviousSession('deleted');
      const { callbacks } = makeHarness({
        searchOwnRoom: vi.fn(async () => ({
          hits: [
            { teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'old-archived', role: 'user' as const, text: 'lighthouse', createdAt: 1_000 },
            { teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'cloud-only', role: 'assistant' as const, text: 'lighthouse cloud', createdAt: 2_000 },
          ],
          failed: [], incomplete: false,
        })),
      });
      await expect(callbacks.searchCompanionRooms({
        query: 'lighthouse', localCandidateIds: [], callerSessionId: 'bot-a-main',
        requestedSessionIds: ['bot-a-main'], scopedSessionIds: ['bot-a-main'], scopeUnrestricted: false,
        roles: ['user', 'assistant'], fromMs: null, toMs: null,
      })).resolves.toEqual({ hits: [], failed: [], incomplete: true });
    });

    it('does not flag own-room search incomplete when every cloud hit resolves to a selected session source', async () => {
      linkPreviousSession('deleted');
      insertLocalMessage({
        id: 'receipt', sessionId: 'bot-a-main', clientId: 'chat-direct:exec:current',
        role: 'user', text: 'current', createdAt: 3_000,
      });
      const hit = { teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'current', role: 'user' as const, text: 'current', createdAt: 2_000 };
      const { callbacks } = makeHarness({
        searchOwnRoom: vi.fn(async () => ({ hits: [hit], failed: [], incomplete: false })),
      });
      await expect(callbacks.searchCompanionRooms({
        query: 'current', localCandidateIds: [], callerSessionId: 'bot-a-main',
        requestedSessionIds: ['bot-a-main'], scopedSessionIds: ['bot-a-main'], scopeUnrestricted: false,
        roles: ['user'], fromMs: null, toMs: 2_500,
      })).resolves.toEqual({ hits: [{ ...hit, sessionId: 'bot-a-main' }], failed: [], incomplete: false });
    });

    it('deduplicates a partially uploaded attachment cloud hit in explicit search without flagging incomplete', async () => {
      linkPreviousSession('deleted');
      const content = JSON.stringify({
        text: 'Agenda', images: [{ url: 'local-map', originalName: 'map.png' }],
        files: [{ path: '/notes.pdf', name: 'notes.pdf', size: 28 * 1024 * 1024 }],
      });
      insertLocalMessage({ id: 'trip', sessionId: 'bot-a-main', role: 'user', text: 'Agenda', content, createdAt: 8_000 });
      const room = { id: 'actor-a', externalId: 'bot-a', name: 'Cindy', room: async () => 'room-a' };
      const { api } = fakeApi(() => [{
        id: 'trip-copy', seq: '1', authorId: 'human', createdAt: new Date(8_000).toISOString(),
        content: [
          { type: 'text', text: 'Agenda\n[附件: notes.pdf]' },
          { type: 'media', mediaId: 'm1', caption: 'map.png' },
        ],
      }]);
      const { callbacks } = makeHarness({
        searchOwnRoom: vi.fn((_id, query, filter) => searchCompanionRooms(api, [room], query, filter)),
      });
      const search = {
        query: 'Agenda', localCandidateIds: ['trip'], callerSessionId: 'bot-a-main',
        requestedSessionIds: ['bot-a-main'], scopedSessionIds: ['bot-a-main'], scopeUnrestricted: false,
        roles: ['user'] as Array<'user'>, fromMs: null, toMs: null,
      };
      await expect(callbacks.searchCompanionRooms(search)).resolves.toEqual({ hits: [], failed: [], incomplete: false });
      const cloudOnly = await callbacks.searchCompanionRooms({ ...search, localCandidateIds: [] });
      expect(cloudOnly?.hits).toEqual([{
        teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'trip-copy', role: 'user',
        text: 'Agenda\n[附件: notes.pdf]', createdAt: 8_000, sessionId: 'bot-a-main',
      }]);
    });

    it('resolves mirrored local messages in an explicit selection without flagging own-room search incomplete', async () => {
      linkPreviousSession('deleted');
      insertLocalMessage({ id: 'u1', sessionId: 'bot-a-main', role: 'user', text: '蓝色灯塔', createdAt: 5_000 });
      insertLocalMessage({ id: 'a1', sessionId: 'bot-a-main', role: 'assistant', text: '收到。暗号：蓝色灯塔', content: '收到。暗号：蓝色灯塔', createdAt: 5_100 });
      const { callbacks } = makeHarness({
        searchOwnRoom: vi.fn(async () => ({
          hits: [
            { teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'cloud-u1', role: 'user' as const, text: '蓝色灯塔', createdAt: 5_000 },
            { teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'cloud-a1', role: 'assistant' as const, text: '收到。暗号：蓝色灯塔', createdAt: 5_100 },
          ],
          failed: [], incomplete: false,
        })),
      });
      await expect(callbacks.searchCompanionRooms({
        query: '蓝色灯塔', localCandidateIds: ['u1', 'a1'], callerSessionId: 'bot-a-main',
        requestedSessionIds: ['bot-a-main'], scopedSessionIds: ['bot-a-main'], scopeUnrestricted: false,
        roles: ['user', 'assistant'], fromMs: null, toMs: null,
      })).resolves.toEqual({ hits: [], failed: [], incomplete: false });
    });

    it('stays incomplete for a cloud hit that only shares role and time with a local row of another source', async () => {
      linkPreviousSession('deleted');
      insertLocalMessage({ id: 'u1', sessionId: 'bot-a-main', role: 'user', text: '蓝色灯塔', createdAt: 5_000 });
      const { callbacks } = makeHarness({
        searchOwnRoom: vi.fn(async () => ({
          hits: [
            { teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'cloud-u1', role: 'user' as const, text: '蓝色灯塔', createdAt: 5_000 },
            { teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'old-other', role: 'user' as const, text: '橙色罗盘', createdAt: 5_000 },
          ],
          failed: [], incomplete: false,
        })),
      });
      await expect(callbacks.searchCompanionRooms({
        query: '蓝色灯塔', localCandidateIds: ['u1'], callerSessionId: 'bot-a-main',
        requestedSessionIds: ['bot-a-main'], scopedSessionIds: ['bot-a-main'], scopeUnrestricted: false,
        roles: ['user'], fromMs: null, toMs: null,
      })).resolves.toEqual({ hits: [], failed: [], incomplete: true });
    });

    it('deduplicates all local pagination candidates in a scoped companion search and isolates other companions', async () => {
      insertLocalMessage({ id: 'loc-1', sessionId: 'bot-a-main', role: 'user', text: 'coffee', createdAt: 1_000, clientId: 'cloud-history:c1' });
      insertLocalMessage({ id: 'loc-2', sessionId: 'bot-a-main', role: 'user', text: 'coffee mobile', createdAt: 2_400, clientId: 'chat-direct:exec:c2' });
      insertLocalMessage({ id: 'loc-3', sessionId: 'bot-a-main', role: 'assistant', text: 'coffee reply', createdAt: 3_000, clientId: 'local-3' });
      insertLocalMessage({ id: 'loc-4', sessionId: 'bot-a-main', role: 'user', text: 'rewound coffee', createdAt: 4_000, rewindAt: 4_500 });

      const searchOwnRoom = vi.fn(async () => ({
        hits: [
          { teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'c1', role: 'user' as const, text: 'coffee', createdAt: 1_000 },
          { teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'c2', role: 'user' as const, text: 'coffee mobile', createdAt: 2_000 },
          { teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'c3', role: 'assistant' as const, text: 'coffee reply', createdAt: 3_000 },
          { teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'c4', role: 'user' as const, text: 'rewound coffee', createdAt: 4_000 },
          { teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'c5-old-machine', role: 'assistant' as const, text: 'coffee from old mac', createdAt: 500 },
        ],
        failed: [],
        incomplete: false,
      }));
      const { callbacks, searchOtherRooms } = makeHarness({ searchOwnRoom });

      const res = await callbacks.searchCompanionRooms({
        query: 'coffee',
        localCandidateIds: ['loc-1', 'loc-2', 'loc-3'],
        callerSessionId: 'bot-a-main',
        requestedSessionIds: ['bot-a-main', 'child-1'],
        scopedSessionIds: ['bot-a-main', 'child-1'],
        scopeUnrestricted: false,
        roles: ['user', 'assistant'],
        fromMs: null,
        toMs: null,
      });

      expect(searchOwnRoom).toHaveBeenCalledWith('bot-a', 'coffee', { roles: ['user', 'assistant'], fromMs: null, toMs: null });
      expect(searchOtherRooms).not.toHaveBeenCalled();
      expect(res).toEqual({
        hits: [{
          teammateId: 'bot-a',
          teammateName: 'Cindy',
          sessionId: 'bot-a-main',
          messageId: 'c5-old-machine',
          role: 'assistant',
          text: 'coffee from old mac',
          createdAt: 500,
        }],
        failed: [],
        incomplete: false,
      });

      const crossBot = await callbacks.searchCompanionRooms({
        query: 'coffee',
        localCandidateIds: [],
        callerSessionId: 'bot-a-main',
        teammateId: 'bot-b',
        requestedSessionIds: null,
        scopedSessionIds: ['bot-a-main'],
        scopeUnrestricted: false,
        roles: ['user', 'assistant'],
        fromMs: null,
        toMs: null,
      });
      expect(crossBot).toBeNull();
      expect(searchOtherRooms).not.toHaveBeenCalled();
    });

    it('keeps a cloud search hit imported after the local search returned', async () => {
      linkPreviousSession();
      const hit = { teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'c1', role: 'assistant' as const, text: 'coffee', createdAt: 1_000 };
      const { callbacks } = makeHarness({
        searchOwnRoom: vi.fn(async () => {
          insertLocalMessage({
            id: 'imported-row', clientId: 'cloud-history:c1', sessionId: 'bot-a-main',
            role: hit.role, text: hit.text, createdAt: hit.createdAt,
          });
          return { hits: [hit], failed: [], incomplete: false };
        }),
      });

      const result = await callbacks.searchCompanionRooms({
        query: 'coffee', localCandidateIds: [], callerSessionId: 'bot-a-main',
        requestedSessionIds: ['bot-a-main'], scopedSessionIds: ['bot-a-main'], scopeUnrestricted: false,
        roles: ['assistant'], fromMs: null, toMs: null,
      });
      expect(result?.hits).toEqual([{ ...hit, sessionId: 'bot-a-main' }]);
    });

    it('does not query either room search for an explicit empty selection with global access', async () => {
      const { callbacks, searchOwnRoom, searchOtherRooms } = makeHarness();
      await expect(callbacks.searchCompanionRooms({
        query: 'coffee', localCandidateIds: [], callerSessionId: 'bot-a-main',
        requestedSessionIds: [], scopedSessionIds: [], scopeUnrestricted: true,
        roles: ['user'], fromMs: null, toMs: null,
      })).resolves.toBeNull();
      expect(searchOwnRoom).not.toHaveBeenCalled();
      expect(searchOtherRooms).not.toHaveBeenCalled();
    });

    it('skips room search when the selection contains only a child, delegated, or archived direct session', async () => {
      linkPreviousSession();
      const { callbacks, searchOwnRoom, searchOtherRooms } = makeHarness();
      for (const requested of [['child-1'], ['bot-a-delegated-in'], ['bot-a-old']]) {
        const res = await callbacks.searchCompanionRooms({
          query: 'status',
          localCandidateIds: [],
          callerSessionId: 'bot-a-main',
          requestedSessionIds: requested,
          scopedSessionIds: requested,
          scopeUnrestricted: false,
          roles: ['user', 'assistant'],
          fromMs: null,
          toMs: null,
        });
        expect(res).toBeNull();
      }
      expect(searchOwnRoom).not.toHaveBeenCalled();
      expect(searchOtherRooms).not.toHaveBeenCalled();
    });

    it('combines own room and other rooms for a global companion without double-searching itself', async () => {
      linkPreviousSession();
      const searchOwnRoom = vi.fn(async () => ({
        hits: [{ teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'own-1', role: 'user' as const, text: 'own', createdAt: 2_000 }],
        failed: [],
        incomplete: false,
      }));
      const searchOtherRooms = vi.fn(async () => ({
        hits: [{ teammateId: 'bot-b', teammateName: 'Vela', messageId: 'other-1', role: 'assistant' as const, text: 'other', createdAt: 3_000 }],
        failed: [{ teammateId: 'bot-c', teammateName: 'Off', code: 'TIMEOUT' }],
        incomplete: true,
      }));
      const { callbacks } = makeHarness({ searchOwnRoom, searchOtherRooms });

      const res = await callbacks.searchCompanionRooms({
        query: 'topic',
        localCandidateIds: [],
        callerSessionId: 'bot-a-main',
        requestedSessionIds: null,
        scopedSessionIds: null,
        scopeUnrestricted: true,
        roles: ['user', 'assistant'],
        fromMs: null,
        toMs: null,
      });
      expect(searchOtherRooms).toHaveBeenCalledWith('topic', {
        filter: { roles: ['user', 'assistant'], fromMs: null, toMs: null },
        excludeBotId: 'bot-a',
      });
      expect(res?.hits.map((hit) => hit.messageId)).toEqual(['other-1', 'own-1']);
      expect(res?.hits[1]?.sessionId).toBe('bot-a-main');
      expect(res?.failed).toEqual([{ teammateId: 'bot-c', teammateName: 'Off', code: 'TIMEOUT' }]);
      expect(res?.incomplete).toBe(true);

      const narrowedOrdinary = await callbacks.searchCompanionRooms({
        query: 'topic',
        localCandidateIds: [],
        callerSessionId: 'bot-a-main',
        requestedSessionIds: ['ordinary'],
        scopedSessionIds: ['ordinary'],
        scopeUnrestricted: true,
        roles: ['user', 'assistant'],
        fromMs: null,
        toMs: null,
      });
      expect(narrowedOrdinary).toBeNull();
    });

    it('blocks shared guests, unauthorized group turns, inactive companions, and mid-flight account changes', async () => {
      const { callbacks: blockedCallbacks, searchOwnRoom: blockedOwn } = makeHarness({ callerBlocked: () => true });
      expect(await blockedCallbacks.searchCompanionRooms({
        query: 'x', localCandidateIds: [], callerSessionId: 'bot-a-main', requestedSessionIds: null, scopedSessionIds: ['bot-a-main'],
        scopeUnrestricted: false, roles: ['user', 'assistant'], fromMs: null, toMs: null,
      })).toBeNull();
      expect(blockedOwn).not.toHaveBeenCalled();

      const { callbacks: groupDenied, searchOwnRoom: groupOwn } = makeHarness({
        authorizeGroupOwner: async () => null,
      });
      expect(await groupDenied.searchCompanionRooms({
        query: 'x', localCandidateIds: [], callerSessionId: 'bot-a-group', requestedSessionIds: null, scopedSessionIds: ['bot-a-main', 'bot-a-group'],
        scopeUnrestricted: false, roles: ['user', 'assistant'], fromMs: null, toMs: null,
      })).toBeNull();
      expect(groupOwn).not.toHaveBeenCalled();

      const { callbacks: deletedBot, searchOwnRoom: deletedOwn } = makeHarness();
      expect(await deletedBot.searchCompanionRooms({
        query: 'x', localCandidateIds: [], callerSessionId: 'bot-deleted-main', requestedSessionIds: null, scopedSessionIds: ['bot-deleted-main'],
        scopeUnrestricted: false, roles: ['user', 'assistant'], fromMs: null, toMs: null,
      })).toBeNull();
      expect(deletedOwn).not.toHaveBeenCalled();

      let current = true;
      const { callbacks: switched } = makeHarness({
        scopeCurrent: () => current,
        searchOwnRoom: vi.fn(async () => {
          current = false;
          return {
            hits: [{ teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'm1', role: 'user' as const, text: 'x', createdAt: 1_000 }],
            failed: [],
            incomplete: false,
          };
        }),
      });
      expect(await switched.searchCompanionRooms({
        query: 'x', localCandidateIds: [], callerSessionId: 'bot-a-main', requestedSessionIds: null, scopedSessionIds: ['bot-a-main'],
        scopeUnrestricted: false, roles: ['user', 'assistant'], fromMs: null, toMs: null,
      })).toBeNull();
    });
  });

  describe('wrapGetMessages', () => {
    const baseArgs = (overrides: Partial<GetMessagesArgs> = {}): GetMessagesArgs => ({
      sessionIds: ['bot-a-main'],
      workdir: null,
      fromMs: null,
      toMs: null,
      agentKind: null,
      roles: ['user', 'assistant'],
      includeRewound: false,
      limit: 50,
      cursor: null,
      order: 'desc',
      callerSessionId: 'bot-a-main',
      requestedSessionIds: ['bot-a-main'],
      scopeUnrestricted: false,
      ...overrides,
    });

    it.each(['archived', 'deleted'] as const)('isolates explicit history and search after the previous direct session was %s', async status => {
      linkPreviousSession(status);
      const room = { id: 'actor-a', externalId: 'bot-a', name: 'Cindy', room: async () => 'room-a' };
      const { api, calls } = fakeApi(() => ['old', 'current', 'unknown'].map((id, index) => ({
        id, seq: String(index + 1), authorId: 'human', createdAt: new Date(1_000).toISOString(),
        content: [{ type: 'text', text: `marker ${id}` }],
      })));
      const { getMessages, callbacks, searchOtherRooms } = makeHarness({
        readOwnRoomHistory: vi.fn((_id, before) => readCompanionRoomHistory(api, room, { before })),
        searchOwnRoom: vi.fn((_id, query, filter) => searchCompanionRooms(api, [room], query, filter)),
      });
      insertLocalMessage({
        id: 'receipt', sessionId: 'bot-a-main', clientId: 'chat-direct:exec:current',
        role: 'user', text: 'marker current', createdAt: 3_000,
      });
      insertLocalMessage({ id: 'anchor', sessionId: 'bot-a-main', role: 'assistant', text: 'anchor', createdAt: 1_500 });
      const args = baseArgs({ toMs: 2_000, order: 'asc', limit: 1 });
      const first = await getMessages(args);
      expect(first).toMatchObject({
        ok: true, page: { items: [{ id: 'cloud:current', sessionId: 'bot-a-main' }], hasMore: true },
      });
      if (!first.ok) throw new Error('Expected the first page');
      await expect(getMessages({ ...args, cursor: first.page.nextCursor })).resolves.toMatchObject({
        ok: true, page: { items: [{ id: 'anchor' }], hasMore: false, nextCursor: null },
      });
      const search = {
        query: 'marker', localCandidateIds: [], callerSessionId: 'bot-a-main',
        requestedSessionIds: ['bot-a-main'], scopedSessionIds: ['bot-a-main'], scopeUnrestricted: false,
        roles: ['user'] as Array<'user'>, fromMs: null, toMs: 2_000,
      };
      await expect(callbacks.searchCompanionRooms(search)).resolves.toMatchObject({
        hits: [{ messageId: 'current', sessionId: 'bot-a-main' }],
      });
      expect(calls).toHaveLength(3);
      expect(searchOtherRooms).not.toHaveBeenCalled();
      const broad = { requestedSessionIds: null, sessionIds: ['bot-a-main', 'bot-a-old'] };
      await expect(getMessages({ ...args, ...broad, limit: 10 })).resolves.toMatchObject({
        ok: true, page: { items: [{ id: 'cloud:old' }, { id: 'cloud:current' }, { id: 'cloud:unknown' }, { id: 'anchor' }] },
      });
      const result = await callbacks.searchCompanionRooms({ ...search, requestedSessionIds: null, scopedSessionIds: broad.sessionIds });
      expect(result?.hits.map(hit => hit.messageId)).toEqual(['old', 'current', 'unknown']);
    });

    it('flags cloudIncomplete when explicit selection skips cloud messages without a local source after rotation', async () => {
      linkPreviousSession('deleted');
      insertLocalMessage({ id: 'current-local', sessionId: 'bot-a-main', role: 'user', text: 'current local', createdAt: 3_000 });
      const { getMessages } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({
          messages: [
            { id: 'old-archived', seq: '1', role: 'user' as const, text: 'archived secret', createdAt: 1_000 },
            { id: 'cloud-only', seq: '2', role: 'assistant' as const, text: 'cloud only current', createdAt: 4_000 },
          ],
          incomplete: false, failed: null, snapshotBefore: '3',
        })),
      });
      const explicit = await getMessages(baseArgs({ sessionIds: ['bot-a-main'], requestedSessionIds: ['bot-a-main'], order: 'asc' }));
      expect(explicit).toMatchObject({
        ok: true, cloudIncomplete: true,
        page: { items: [{ id: 'current-local', sessionId: 'bot-a-main' }] },
      });
      const broad = await getMessages(baseArgs({
        sessionIds: ['bot-a-main', 'bot-a-old'], requestedSessionIds: null, scopeUnrestricted: true, order: 'asc',
      }));
      expect(broad).toMatchObject({
        ok: true,
        page: { items: [
          { id: 'cloud:old-archived', sessionId: 'bot-a-main' },
          { id: 'current-local', sessionId: 'bot-a-main' },
          { id: 'cloud:cloud-only', sessionId: 'bot-a-main' },
        ] },
      });
      expect(broad.ok && broad.cloudIncomplete).toBeUndefined();
    });

    it('does not flag cloudIncomplete when every cloud message in the window resolves to the selected session', async () => {
      linkPreviousSession('deleted');
      insertLocalMessage({
        id: 'receipt', sessionId: 'bot-a-main', clientId: 'chat-direct:exec:current',
        role: 'user', text: 'marker current', createdAt: 3_000,
      });
      const { getMessages } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({
          messages: [{ id: 'current', seq: '1', role: 'user' as const, text: 'marker current', createdAt: 1_000 }],
          incomplete: false, failed: null, snapshotBefore: '2',
        })),
      });
      const res = await getMessages(baseArgs({ toMs: 2_000, order: 'asc' }));
      expect(res).toMatchObject({ ok: true, page: { items: [{ id: 'cloud:current', sessionId: 'bot-a-main' }] } });
      expect(res.ok && res.cloudIncomplete).toBeUndefined();
    });

    it('does not flag cloudIncomplete when explicit selection only sees mirrored copies of local messages', async () => {
      linkPreviousSession('deleted');
      insertLocalMessage({ id: 'u1', sessionId: 'bot-a-main', role: 'user', text: '请只回复：收到。暗号：蓝色灯塔', createdAt: 5_000 });
      insertLocalMessage({ id: 'a1', sessionId: 'bot-a-main', role: 'assistant', text: '收到。暗号：蓝色灯塔', content: '收到。暗号：蓝色灯塔', createdAt: 5_100 });
      const { getMessages } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({
          messages: [
            { id: 'cloud-u1', seq: '1', role: 'user' as const, text: '请只回复：收到。暗号：蓝色灯塔', createdAt: 5_000 },
            { id: 'cloud-a1', seq: '2', role: 'assistant' as const, text: '收到。暗号：蓝色灯塔', createdAt: 5_100 },
          ],
          incomplete: false, failed: null, snapshotBefore: '3',
        })),
      });
      const res = await getMessages(baseArgs({ order: 'asc' }));
      expect(res).toMatchObject({ ok: true, page: { items: [{ id: 'u1' }, { id: 'a1' }], hasMore: false } });
      expect(res.ok && res.cloudIncomplete).toBeUndefined();
    });

    it('keeps cloudIncomplete when a cloud message only shares role and time with a local row of another source', async () => {
      linkPreviousSession('deleted');
      insertLocalMessage({ id: 'u1', sessionId: 'bot-a-main', role: 'user', text: '蓝色灯塔', createdAt: 5_000 });
      const { getMessages } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({
          messages: [
            { id: 'cloud-u1', seq: '1', role: 'user' as const, text: '蓝色灯塔', createdAt: 5_000 },
            { id: 'old-other', seq: '2', role: 'user' as const, text: '橙色罗盘', createdAt: 5_000 },
          ],
          incomplete: false, failed: null, snapshotBefore: '3',
        })),
      });
      const res = await getMessages(baseArgs({ order: 'asc' }));
      expect(res).toMatchObject({ ok: true, cloudIncomplete: true, page: { items: [{ id: 'u1' }], hasMore: false } });
    });

    it.each([
      ['one skipped file', 'Agenda', ['map.png'], 'Agenda\n[附件: notes.pdf]', false],
      ['no typed text', '', ['map.png'], '[附件: notes.pdf]', false],
      ['other attachment', 'Agenda', ['other.png'], 'Agenda\n[附件: notes.pdf]', true],
      ['oversized file cannot be the upload', 'Agenda', ['notes.pdf'], 'Agenda\n[附件: map.png]', true],
      ['unknown extra upload', 'Agenda', ['map.png', 'other.png'], 'Agenda\n[附件: notes.pdf]', true],
      ['different text', 'Agenda', ['map.png'], 'Other\n[附件: notes.pdf]', true],
      ['no upload evidence', 'Agenda', [], 'Agenda\n[附件: notes.pdf]', true],
    ] as const)('checks the exact partial mirror for an explicit session: %s', async (_, text, names, cloudText, incomplete) => {
      linkPreviousSession('deleted');
      const content = JSON.stringify({
        text, images: [{ url: 'local-map', originalName: 'map.png' }],
        files: [{ path: '/notes.pdf', name: 'notes.pdf', size: 28 * 1024 * 1024 }],
      });
      insertLocalMessage({ id: 'trip', sessionId: 'bot-a-main', role: 'user', text, content, createdAt: 8_000 });
      const attachments = names.map((name, index) => ({ name, mediaId: 'm' + index }));
      const { getMessages } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({
          messages: [{ id: 'trip-copy', seq: '1', role: 'user' as const, text: cloudText, attachments, createdAt: 8_000 }],
          incomplete: false, failed: null, snapshotBefore: '2',
        })),
      });
      const res = await getMessages(baseArgs({ order: 'asc' }));
      expect(res).toMatchObject({ ok: true, page: { items: [{ id: 'trip', sessionId: 'bot-a-main' }], hasMore: false } });
      expect(res.ok && res.cloudIncomplete).toBe(incomplete ? true : undefined);
    });

    it('matches a skipped duplicate name only once and only for the cloud message with the uploaded file', async () => {
      linkPreviousSession('deleted');
      const content = JSON.stringify({
        text: 'Draft', files: [{ path: '/first', name: 'plan.pdf' }, { path: '/second', name: 'plan.pdf' }],
      });
      insertLocalMessage({ id: 'draft', sessionId: 'bot-a-main', role: 'user', text: 'Draft', content, createdAt: 9_000 });
      const copy = {
        id: 'copy', seq: '1', role: 'user' as const, text: 'Draft\n[附件: plan.pdf]', createdAt: 9_000,
        attachments: [{ mediaId: 'm1', name: 'plan.pdf' }],
      };
      const messages = [copy];
      const { getMessages } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({ messages, incomplete: false, failed: null, snapshotBefore: '3' })),
      });
      const first = await getMessages(baseArgs({}));
      expect(first).toMatchObject({ ok: true, page: { items: [{ id: 'draft' }] } });
      expect(first.ok && first.cloudIncomplete).toBeUndefined();
      messages.push({ ...copy, id: 'unrelated', seq: '2', attachments: [{ mediaId: 'm2', name: 'invoice.pdf' }] });
      await expect(getMessages(baseArgs({}))).resolves.toMatchObject({ ok: true, cloudIncomplete: true });
    });

    it('treats split mirrored pieces of one long local message as covered without cloudIncomplete', async () => {
      linkPreviousSession('deleted');
      const long = `${'甲'.repeat(20_000)}${'乙'.repeat(10_100)}`;
      insertLocalMessage({ id: 'long-1', sessionId: 'bot-a-main', role: 'assistant', text: long, content: long, createdAt: 6_000 });
      const pieces = splitMirrorText(long);
      expect(pieces.length).toBeGreaterThan(1);
      const { getMessages } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({
          messages: pieces.map((text, index) => ({
            id: `cloud-long-${index}`, seq: String(index + 1), role: 'assistant' as const, text, createdAt: 6_000,
          })),
          incomplete: false, failed: null, snapshotBefore: String(pieces.length + 1),
        })),
      });
      const res = await getMessages(baseArgs({ order: 'asc' }));
      expect(res).toMatchObject({ ok: true, page: { items: [{ id: 'long-1' }], hasMore: false } });
      expect(res.ok && res.cloudIncomplete).toBeUndefined();
    });

    it('uses the linked session metadata for each selected source, even outside the local search candidates', async () => {
      linkPreviousSession();
      const sessionIds = ['bot-a-main', 'bot-a-old'];
      const messages = ['old', 'current', 'unknown'].map((id, index) => ({
        id, seq: String(index + 1), role: 'user' as const, text: id, createdAt: 1_000,
      }));
      for (const [id, sessionId] of [['old', 'bot-a-old'], ['current', 'bot-a-main']] as const) {
        insertLocalMessage({ id, sessionId, clientId: `chat-direct:exec:${id}`, role: 'user', text: id, createdAt: 2_000 });
      }
      const { getMessages, callbacks } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({ messages, incomplete: false, failed: null, snapshotBefore: '4' })),
        searchOwnRoom: vi.fn(async () => ({
          hits: messages.map(({ id, role, text, createdAt }) => ({
            teammateId: 'bot-a', teammateName: 'Cindy', messageId: id, role, text, createdAt,
          })),
          failed: [], incomplete: false,
        })),
      });
      await expect(getMessages(baseArgs({ sessionIds, requestedSessionIds: sessionIds, toMs: 2_000, order: 'asc' })))
        .resolves.toMatchObject({ ok: true, page: { items: [
          { id: 'cloud:old', sessionId: 'bot-a-old', sessionTitle: 'Cindy Old' },
          { id: 'cloud:current', sessionId: 'bot-a-main', sessionTitle: 'Cindy' },
        ] } });
      const search = {
        query: 'marker', localCandidateIds: [], callerSessionId: 'bot-a-main',
        requestedSessionIds: sessionIds, scopedSessionIds: sessionIds, scopeUnrestricted: false,
        roles: ['user'] as Array<'user'>, fromMs: null, toMs: null,
      };
      await expect(callbacks.searchCompanionRooms(search)).resolves.toMatchObject({
        hits: [{ messageId: 'old', sessionId: 'bot-a-old' }, { messageId: 'current', sessionId: 'bot-a-main' }],
      });
      await expect(callbacks.searchCompanionRooms({ ...search, scopedSessionIds: ['bot-a-main'], localCandidateIds: ['current'] }))
        .resolves.toMatchObject({ hits: [] });
      insertLocalMessage({ id: 'conflict', sessionId: 'bot-a-main', clientId: 'cloud-history:old', role: 'user', text: 'old', createdAt: 1_000 });
      await expect(callbacks.searchCompanionRooms(search)).resolves.toMatchObject({
        hits: [{ messageId: 'current', sessionId: 'bot-a-main' }],
      });
    });

    it.each(['asc', 'desc'] as const)('returns one local copy per shared source across %s page sizes and selections', async order => {
      linkPreviousSession();
      const sessionIds = ['bot-a-main', 'bot-a-old'];
      for (const sessionId of sessionIds) {
        insertLocalMessage({ id: sessionId, sessionId, clientId: 'cloud-history:shared', role: 'user', text: 'shared', createdAt: 1_000 });
      }
      insertLocalMessage({ id: 'anchor', sessionId: 'bot-a-main', role: 'assistant', text: 'anchor', createdAt: 2_000 });
      const { getMessages } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({
          messages: [{ id: 'shared', seq: '1', role: 'user', text: 'shared', createdAt: 1_000 }],
          incomplete: false, failed: null, snapshotBefore: '2',
        })),
      });
      const ids = order === 'asc' ? ['bot-a-main', 'anchor'] : ['anchor', 'bot-a-main'];
      for (const requestedSessionIds of [sessionIds, null]) {
        const args = baseArgs({ sessionIds, requestedSessionIds, order, limit: 1 });
        await expect(getMessages({ ...args, limit: 10 })).resolves.toMatchObject({
          ok: true, page: { items: ids.map(id => ({ id })), hasMore: false },
        });
        const first = await getMessages(args);
        expect(first).toMatchObject({ ok: true, page: { items: [{ id: ids[0] }], hasMore: true } });
        if (!first.ok) throw new Error('Expected the first page');
        await expect(getMessages({ ...args, cursor: first.page.nextCursor })).resolves.toMatchObject({
          ok: true, page: { items: [{ id: ids[1] }], hasMore: false, nextCursor: null },
        });
      }
    });

    it('invalidates the room cursor when a previous direct link makes its sources ambiguous even without a session row', async () => {
      const { getMessages } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({
          messages: [{ id: 'old', seq: '1', role: 'user', text: 'old', createdAt: 1_000 }],
          incomplete: false, failed: null, snapshotBefore: '2',
        })),
      });
      insertLocalMessage({ id: 'local', sessionId: 'bot-a-main', role: 'user', text: 'local', createdAt: 1_500 });
      const args = baseArgs({ limit: 1 });
      const first = await getMessages(args);
      expect(first).toMatchObject({ ok: true, page: { items: [{ id: 'local' }], hasMore: true } });
      if (!first.ok) throw new Error('Expected the first page');
      linkPreviousSession();
      h.sqlite!.exec("DELETE FROM sessions WHERE id = 'bot-a-old'");
      await expect(getMessages({ ...args, cursor: first.page.nextCursor })).resolves.toMatchObject({
        ok: false, errorCode: 'INVALID_ARGS',
      });
      await expect(getMessages(args)).resolves.toMatchObject({
        ok: true, page: { items: [{ id: 'local' }], hasMore: false, nextCursor: null },
      });
    });

    it('discards linked cloud results if the caller is blocked while either request is pending', async () => {
      linkPreviousSession();
      let blocked = false;
      insertLocalMessage({
        id: 'receipt', sessionId: 'bot-a-main', clientId: 'chat-direct:exec:current',
        role: 'user', text: 'current', createdAt: 3_000,
      });
      const { callbacks, getMessages } = makeHarness({
        callerBlocked: () => blocked,
        readOwnRoomHistory: vi.fn(async () => {
          blocked = true;
          return { messages: [{ id: 'current', seq: '1', role: 'user', text: 'current', createdAt: 1_000 }],
            incomplete: false, failed: null, snapshotBefore: '2' };
        }),
        searchOwnRoom: vi.fn(async () => {
          blocked = true;
          return { hits: [{ teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'current', role: 'user', text: 'current', createdAt: 1_000 }],
            failed: [], incomplete: false };
        }),
      });
      await expect(getMessages(baseArgs({ toMs: 2_000 }))).resolves.toMatchObject({ ok: true, page: { items: [] } });
      expect(blocked).toBe(true);
      blocked = false;
      await expect(callbacks.searchCompanionRooms({
        query: 'current', localCandidateIds: [], callerSessionId: 'bot-a-main',
        requestedSessionIds: ['bot-a-main'], scopedSessionIds: ['bot-a-main'], scopeUnrestricted: false,
        roles: ['user'], fromMs: null, toMs: 2_000,
      })).resolves.toBeNull();
      expect(blocked).toBe(true);
    });

    it.each([
      { name: 'listed roles', roles: ['user', 'assistant'] },
      { name: 'empty roles', roles: [] },
      { name: 'unrestricted roles', roles: null },
    ] satisfies Array<{ name: string; roles: GetMessagesArgs['roles'] }>)('reads cloud history on a fresh machine with $name', async ({ roles }) => {
      const readOwnRoomHistory = vi.fn(async () => ({
        messages: [
          { id: 'c1', seq: '1', role: 'user' as const, text: 'old q', createdAt: 1_000 },
          { id: 'c2', seq: '2', role: 'assistant' as const, text: 'old a', createdAt: 2_000 },
        ],
        incomplete: false,
        failed: null,
        snapshotBefore: '3',
      }));
      const { getMessages } = makeHarness({ readOwnRoomHistory });

      const res = await getMessages(baseArgs({ order: 'asc', fromMs: 500, roles }));
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.page.items.map((m) => [m.id, m.sessionId, m.role, m.content])).toEqual([
        ['cloud:c1', 'bot-a-main', 'user', { text: 'old q' }],
        ['cloud:c2', 'bot-a-main', 'assistant', 'old a'],
      ]);
      expect(res.page.hasMore).toBe(false);
    });

    it.each(['during the cloud read', 'before the local page'] as const)(
      'returns an imported message once when it arrives %s',
      async (when) => {
        const cloud = { id: 'c1', seq: '1', role: 'assistant' as const, text: 'restored', createdAt: 1_000 };
        const importMessage = () => insertLocalMessage({
          ...cloud,
          id: 'local-cuid',
          clientId: 'cloud-history:c1',
          sessionId: 'bot-a-main',
        });
        const { getMessages } = makeHarness({
          readOwnRoomHistory: vi.fn(async () => {
            await Promise.resolve();
            if (when === 'during the cloud read') importMessage();
            return { messages: [cloud], incomplete: false, failed: null, snapshotBefore: '2' };
          }),
          readLocalMessages: (args, db) => {
            if (when === 'before the local page') importMessage();
            return getMessagesForHistory(args, db);
          },
        });
        const result = await getMessages(baseArgs());
        expect(result).toMatchObject({
          ok: true,
          page: { items: [{ id: when === 'during the cloud read' ? 'local-cuid' : 'cloud:c1', content: 'restored' }], hasMore: false },
        });
      },
    );

    it.each([
      ['asc', 1, false], ['asc', 2, true], ['asc', 4, true], ['asc', 4, false],
      ['desc', 1, false], ['desc', 2, true], ['desc', 4, true], ['desc', 4, false],
    ] as const)('continues %s local pages when %i room copies are rewound before the page is read (cloud tail: %s)', async (order, rewoundCount, cloudTail) => {
      const sequence = order === 'asc' ? [1, 2, 3, 4, 5] : [5, 4, 3, 2, 1];
      const ordered = sequence.map((seq) => ({
        id: `m${seq}`, seq: String(seq), role: 'assistant' as const, text: `m${seq}`, createdAt: 1_000,
      }));
      const mirrored = ordered.slice(0, 4);
      const cloud = cloudTail ? ordered : mirrored;
      for (const message of mirrored) {
        insertLocalMessage({
          ...message, id: `local-${message.id}`, sessionId: 'bot-a-main', clientId: `cloud-history:${message.id}`,
        });
      }
      let rewound = false;
      const { getMessages } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({ messages: cloud, incomplete: false, failed: null, snapshotBefore: '6' })),
        readLocalMessages: async (args, db) => {
          if (!rewound) {
            rewound = true;
            for (const message of mirrored.slice(0, rewoundCount)) {
              h.sqlite!.prepare('UPDATE messages SET rewind_at = 2000 WHERE id = ?').run(`local-${message.id}`);
            }
          }
          return getMessagesForHistory(args, db);
        },
      });
      const expected = [
        ...mirrored.slice(rewoundCount).map(({ id }) => `local-${id}`),
        ...(cloudTail ? [`cloud:${ordered[4]!.id}`] : []),
      ];
      if (expected.length === 0) {
        expect(await getMessages(baseArgs({ order, limit: 1 }))).toMatchObject({
          ok: true, page: { items: [], hasMore: false, nextCursor: null },
        });
        return;
      }
      let cursor: HistoryCursor | null = null;
      for (const [index, id] of expected.entries()) {
        const result = await getMessages(baseArgs({ order, limit: 1, cursor }));
        const hasMore = index < expected.length - 1;
        expect(result).toMatchObject({ ok: true, page: { items: [{ id }], hasMore } });
        if (!result.ok) throw new Error(result.message);
        cursor = result.page.nextCursor;
        expect(cursor !== null).toBe(hasMore);
      }
    });

    it.each([
      ['asc', 'same session'], ['asc', 'previous session'], ['desc', 'same session'], ['desc', 'previous session'],
    ] as const)('returns the surviving %s copy from the %s when another is rewound before the page is read', async (order, placement) => {
      const sameSession = placement === 'same session';
      if (!sameSession) linkPreviousSession();
      const cloud = ['s1', 's2', 's3'].map((id, index) => ({
        id, seq: String(index + 1), role: 'assistant' as const, text: id, createdAt: 1_000,
      }));
      for (const message of cloud) {
        insertLocalMessage({ ...message, id: `a-${message.id}`, sessionId: 'bot-a-main', clientId: `chat-direct:first:${message.id}` });
      }
      insertLocalMessage({
        ...cloud[1]!, id: 'b-s2', sessionId: sameSession ? 'bot-a-main' : 'bot-a-old', clientId: 'chat-direct:second:s2',
      });
      let rewindBeforeRead = false;
      const { getMessages } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({ messages: cloud, incomplete: false, failed: null, snapshotBefore: '4' })),
        readLocalMessages: async (args, db) => {
          if (rewindBeforeRead) h.sqlite!.prepare("UPDATE messages SET rewind_at = 2000 WHERE id = 'a-s2'").run();
          return getMessagesForHistory(args, db);
        },
      });
      const scope = sameSession ? {} : { sessionIds: ['bot-a-main', 'bot-a-old'], requestedSessionIds: null };
      const sources = order === 'asc' ? ['s1', 's2', 's3'] : ['s3', 's2', 's1'];
      for (const rewound of [false, true]) {
        let cursor: HistoryCursor | null = null;
        for (const [index, source] of sources.entries()) {
          rewindBeforeRead = rewound && index === 1;
          const result = await getMessages(baseArgs({ ...scope, order, limit: 1, cursor }));
          const id = source === 's2' && rewound ? 'b-s2' : `a-${source}`;
          expect(result).toMatchObject({ ok: true, page: { items: [{ id }], hasMore: index < sources.length - 1 } });
          if (!result.ok) throw new Error(result.message);
          cursor = result.page.nextCursor;
        }
        expect(cursor).toBeNull();
      }
    });

    it.each(['asc', 'desc'] as const)('counts each %s source once while skipping rewound copies ahead of duplicated survivors', async (order) => {
      const cloud = Array.from({ length: 8 }, (_, index) => ({
        id: `s${index}`, seq: String(index + 1), role: 'assistant' as const, text: `s${index}`, createdAt: 1_000,
      }));
      for (const message of cloud) {
        for (const copy of ['a', 'b']) {
          insertLocalMessage({ ...message, id: `${copy}-${message.id}`, sessionId: 'bot-a-main', clientId: `chat-direct:${copy}:${message.id}` });
        }
      }
      const sources = order === 'asc' ? cloud : [...cloud].reverse();
      const { getMessages } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({ messages: cloud, incomplete: false, failed: null, snapshotBefore: '9' })),
        readLocalMessages: async (args, db) => {
          const rewind = h.sqlite!.prepare('UPDATE messages SET rewind_at = 2000 WHERE id = ?');
          for (const { id } of sources.slice(0, 5)) {
            rewind.run(`a-${id}`);
            rewind.run(`b-${id}`);
          }
          return getMessagesForHistory(args, db);
        },
      });
      const result = await getMessages(baseArgs({ order, limit: 2 }));
      expect(result).toMatchObject({
        ok: true, page: { items: sources.slice(5, 7).map(({ id }) => ({ id: `a-${id}` })), hasMore: true },
      });
    });

    it.each(['asc', 'desc'] as const)('finds scattered %s survivors of a bulk rewind without a query per skipped copy', async (order) => {
      const cloud = Array.from({ length: 320 }, (_, index) => ({
        id: `m${index}`, seq: String(index + 1), role: 'assistant' as const, text: `m${index}`, createdAt: 1_000 + Math.floor(index / 40),
      }));
      const localId = (index: number) => `local-${String((index * 77) % 320).padStart(3, '0')}`;
      for (const [index, message] of cloud.entries()) {
        insertLocalMessage({ ...message, id: localId(index), sessionId: 'bot-a-main', clientId: `cloud-history:${message.id}` });
      }
      const survivors = [40, 41, 160, 279];
      let queries = 0;
      h.client!.drizzle = drizzle(h.sqlite!, { schema, logger: { logQuery: () => { queries += 1; } } });
      const pageQueries: number[] = [];
      const { getMessages } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({ messages: cloud, incomplete: false, failed: null, snapshotBefore: '321' })),
        readLocalMessages: async (args, db) => {
          if (pageQueries.length === 0) {
            const rewind = h.sqlite!.prepare('UPDATE messages SET rewind_at = 2000 WHERE id = ?');
            for (const index of cloud.keys()) if (!survivors.includes(index)) rewind.run(localId(index));
          }
          const before = queries;
          const page = await getMessagesForHistory(args, db);
          pageQueries.push(queries - before);
          return page;
        },
      });
      const expected = (order === 'asc' ? survivors : [...survivors].reverse()).map(localId);
      const first = await getMessages(baseArgs({ order, limit: 2 }));
      if (!first.ok) throw new Error(first.message);
      expect(first.page.items.map(({ id }) => id)).toEqual(expected.slice(0, 2));
      expect(first.page.hasMore).toBe(true);
      const second = await getMessages(baseArgs({ order, limit: 2, cursor: first.page.nextCursor }));
      if (!second.ok) throw new Error(second.message);
      expect(second.page.items.map(({ id }) => id)).toEqual(expected.slice(2));
      expect(second.page).toMatchObject({ hasMore: false, nextCursor: null });
      expect(pageQueries).toEqual([4, 3]);
    });

    it.each([
      ['asc', 'no copies', 0, 0], ['asc', 'preferred copies', 6, 1], ['asc', 'the leading source', 1, 5], ['asc', 'all leading sources', 3, 5],
      ['desc', 'no copies', 0, 0], ['desc', 'preferred copies', 6, 1], ['desc', 'the leading source', 1, 5], ['desc', 'all leading sources', 3, 5],
    ] as const)('reads one %s body per selected source when %s are rewound', async (order, _case, rewoundSources, rewoundCopies) => {
      const cloud = Array.from({ length: 6 }, (_, index) => ({
        id: `s${index}`, seq: String(index + 1), role: 'assistant' as const, text: `s${index}`, createdAt: 1_000,
      }));
      const copies = ['a', 'b', 'c', 'd', 'e'];
      for (const message of cloud) {
        for (const copy of copies) {
          insertLocalMessage({
            ...message, id: `${copy}-${message.id}`, sessionId: 'bot-a-main', clientId: `chat-direct:${copy}:${message.id}`,
            content: JSON.stringify(`body:${copy}-${message.id}`),
          });
        }
      }
      const sources = order === 'asc' ? cloud : [...cloud].reverse();
      const statementBodies: string[][] = [];
      const { getMessages } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({ messages: cloud, incomplete: false, failed: null, snapshotBefore: '7' })),
        readLocalMessages: async (args, db) => {
          const rewind = h.sqlite!.prepare('UPDATE messages SET rewind_at = 2000 WHERE id = ?');
          for (const { id } of sources.slice(0, rewoundSources)) {
            for (const copy of copies.slice(0, rewoundCopies)) rewind.run(`${copy}-${id}`);
          }
          const prepare = h.sqlite!.prepare.bind(h.sqlite!);
          const spy = vi.spyOn(h.sqlite!, 'prepare').mockImplementation((source: string) => {
            const statement = prepare(source);
            const all = statement.all.bind(statement);
            statement.all = (...params: unknown[]) => {
              const rows = all(...params);
              statementBodies.push(rows.flatMap((row) => Object.values(row as object))
                .filter((value): value is string => typeof value === 'string' && value.startsWith('"body:'))
                .map((value) => (JSON.parse(value) as string).slice('body:'.length)));
              return rows;
            };
            return statement;
          });
          try {
            return await getMessagesForHistory(args, db);
          } finally {
            spy.mockRestore();
          }
        },
      });
      const survivingCopy = rewoundCopies === copies.length ? 'a' : copies[rewoundCopies]!;
      const skipped = rewoundCopies === copies.length ? rewoundSources : 0;
      const expected = sources.slice(skipped, skipped + 3).map(({ id }) => `${survivingCopy}-${id}`);
      const result = await getMessages(baseArgs({ order, limit: 2 }));
      expect(result).toMatchObject({ ok: true, page: { items: expected.slice(0, 2).map((id) => ({ id })), hasMore: true } });
      expect(statementBodies.flat().sort()).toEqual(expected.slice(0, 2).sort());
      expect(statementBodies).toHaveLength(skipped > 0 ? 4 : 3);
    });

    it.each(['asc', 'desc'] as const)('keeps %s room sequence when equal-timestamp chunks are imported between pages', async (order) => {
      const cloud = ['z', 'a', 'm'].map((id, index) => ({
        id, seq: String(9 + index), role: 'assistant' as const, text: id, createdAt: 1_000,
      }));
      const { getMessages } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({ messages: cloud, incomplete: false, failed: null, snapshotBefore: '12' })),
      });
      const first = await getMessages(baseArgs({ order, limit: 1 }));
      const ids = order === 'asc' ? ['z', 'a', 'm'] : ['m', 'a', 'z'];
      expect(first).toMatchObject({ ok: true, page: { items: [{ content: ids[0] }], hasMore: true } });
      if (!first.ok) throw new Error('Expected the first page');

      for (const message of cloud) {
        insertLocalMessage({
          ...message,
          id: `${order === 'asc' ? 'a' : 'z'}-local-${message.id}`,
          clientId: `cloud-history:${message.id}`,
          sessionId: 'bot-a-main',
        });
      }
      const second = await getMessages(baseArgs({ order, limit: 1, cursor: first.page.nextCursor }));
      expect(second).toMatchObject({ ok: true, page: { items: [{ content: ids[1] }], hasMore: true } });
      if (!second.ok) throw new Error('Expected the second page');
      const third = await getMessages(baseArgs({ order, limit: 1, cursor: second.page.nextCursor }));
      expect(third).toMatchObject({ ok: true, page: { items: [{ content: ids[2] }], hasMore: false } });
    });

    it.each(['asc', 'desc'] as const)('keeps a direct receipt on the same side of the %s cursor after delivery', async (order) => {
      insertLocalMessage({ id: 'anchor', sessionId: 'bot-a-main', role: 'assistant', text: 'anchor', createdAt: 2_000 });
      const { getMessages } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({
          messages: [{ id: 'sent', seq: '1', role: 'user', text: 'sent', createdAt: 1_000 }],
          incomplete: false, failed: null, snapshotBefore: '2',
        })),
      });
      const first = await getMessages(baseArgs({ order, limit: 1 }));
      expect(first).toMatchObject({
        ok: true, page: { items: [{ id: order === 'asc' ? 'cloud:sent' : 'anchor' }], hasMore: true },
      });
      if (!first.ok) throw new Error('Expected the first page');
      insertLocalMessage({
        id: 'receipt', clientId: 'chat-direct:exec:sent', sessionId: 'bot-a-main',
        role: 'user', text: 'sent', createdAt: 3_000,
      });
      const second = await getMessages(baseArgs({ order, limit: 1, cursor: first.page.nextCursor }));
      expect(second).toMatchObject({
        ok: true,
        page: { items: [order === 'asc' ? { id: 'anchor' } : { id: 'receipt', createdAt: 1_000 }], hasMore: false },
      });
    });

    it.each(['asc', 'desc'] as const)('keeps an existing receipt in place across a successful %s room refresh', async (order) => {
      insertLocalMessage({ id: 'anchor', sessionId: 'bot-a-main', role: 'assistant', text: 'anchor', createdAt: 2_000 });
      insertLocalMessage({
        id: 'receipt', clientId: 'chat-direct:exec:sent', sessionId: 'bot-a-main',
        role: 'user', text: 'sent', createdAt: 3_000,
      });
      let sourceVisible = false;
      const { api } = fakeApi(route => sourceVisible && !route.includes('before=0') ? [{
        id: 'sent', seq: '1', authorId: 'human', createdAt: new Date(1_000).toISOString(),
        content: [{ type: 'text', text: 'sent' }],
      }] : []);
      const readOwnRoomHistory = vi.fn((_botId: string, before?: string) => readCompanionRoomHistory(api, {
        id: 'actor-a', externalId: 'bot-a', name: 'Cindy', room: async () => 'room-a',
      }, { before }));
      const { getMessages } = makeHarness({ readOwnRoomHistory });
      const args = baseArgs({ order, limit: 1 });
      const [firstId, lastId] = order === 'asc' ? ['anchor', 'receipt'] : ['receipt', 'anchor'];
      const first = await getMessages(args);
      expect(first).toMatchObject({ ok: true, page: { items: [{ id: firstId }], hasMore: true } });
      if (!first.ok) throw new Error('Expected the first page');

      sourceVisible = true;
      await expect(getMessages({ ...args, cursor: first.page.nextCursor })).resolves.toMatchObject({
        ok: true, page: { items: [{ id: lastId }], hasMore: false, nextCursor: null },
      });
      await expect(getMessages({ ...args, limit: 2 })).resolves.toMatchObject({
        ok: true, page: { items: order === 'asc' ? [{ id: 'receipt', createdAt: 1_000 }, { id: 'anchor' }]
          : [{ id: 'anchor' }, { id: 'receipt', createdAt: 1_000 }], hasMore: false },
      });
    });

    it.each(['asc', 'desc'] as const)('keeps the same %s cloud messages across page sizes when showing a projected rewind', async (order) => {
      insertLocalMessage({
        id: 'receipt', clientId: 'chat-direct:exec:sent', sessionId: 'bot-a-main',
        role: 'user', text: 'sent', createdAt: 3_000, rewindAt: 4_000,
      });
      const { getMessages } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({
          messages: [
            { id: 'earlier', seq: '1', role: 'assistant', text: 'earlier', createdAt: 1_000 },
            { id: 'sent', seq: '2', role: 'user', text: 'sent', createdAt: 1_000 },
            { id: 'removed', seq: '3', role: 'assistant', text: 'removed', createdAt: 3_000 },
          ],
          incomplete: false, failed: null, snapshotBefore: '4',
        })),
      });
      const args = baseArgs({ order, includeRewound: true });
      const ids = order === 'asc' ? ['cloud:earlier', 'receipt'] : ['receipt', 'cloud:earlier'];
      const first = await getMessages({ ...args, limit: 1 });
      expect(first).toMatchObject({ ok: true, page: { items: [{ id: ids[0] }], hasMore: true } });
      if (!first.ok) throw new Error('Expected the first page');
      await expect(getMessages({ ...args, limit: 1, cursor: first.page.nextCursor })).resolves.toMatchObject({
        ok: true, page: { items: [{ id: ids[1] }], hasMore: false },
      });
      await expect(getMessages(args)).resolves.toMatchObject({
        ok: true, page: { items: ids.map((id) => ({ id, createdAt: 1_000 })), hasMore: false },
      });
      await expect(getMessages({ ...args, includeRewound: false })).resolves.toMatchObject({
        ok: true, page: { items: [{ id: 'cloud:earlier' }], hasMore: false },
      });
    });

    it('requires a fresh query when a source in the active room window is removed', async () => {
      insertLocalMessage({ id: 'anchor', sessionId: 'bot-a-main', role: 'assistant', text: 'anchor', createdAt: 2_000 });
      const messages = [{ id: 'sent', seq: '1', role: 'user', text: 'sent', createdAt: 1_000 }];
      const readOwnRoomHistory = vi.fn()
        .mockResolvedValueOnce({ messages, incomplete: false, failed: null, snapshotBefore: '2' })
        .mockResolvedValueOnce({ messages: [], incomplete: false, failed: null, snapshotBefore: '2' });
      const { getMessages } = makeHarness({ readOwnRoomHistory });
      const args = baseArgs({ order: 'desc', limit: 1 });
      const first = await getMessages(args);
      expect(first).toMatchObject({ ok: true, page: { items: [{ id: 'anchor' }], hasMore: true } });
      if (!first.ok) throw new Error('Expected the first page');
      await expect(getMessages({ ...args, cursor: first.page.nextCursor })).resolves.toMatchObject({
        ok: false, errorCode: 'INVALID_ARGS',
      });
      expect(readOwnRoomHistory).toHaveBeenLastCalledWith('bot-a', '2');
    });

    it('rejects an unrestricted scope that expires during caller lookup before invoking the base reader', async () => {
      let current = true;
      const { getMessages, baseGetMessages, readOwnRoomHistory } = makeHarness({ scopeCurrent: () => current });
      const result = getMessages(baseArgs({ sessionIds: null, requestedSessionIds: null, scopeUnrestricted: true, fromMs: 50 }));
      current = false;
      await expect(result).resolves.toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
      expect(baseGetMessages).not.toHaveBeenCalled();
      expect(readOwnRoomHistory).not.toHaveBeenCalled();
    });

    it('rejects a group scope that expires while authorizing the caller', async () => {
      let current = true;
      const { getMessages, baseGetMessages, readOwnRoomHistory } = makeHarness({
        scopeCurrent: () => current,
        authorizeGroupOwner: async () => {
          current = false;
          return null;
        },
      });
      await expect(getMessages(baseArgs({ callerSessionId: 'bot-a-group', scopeUnrestricted: true })))
        .resolves.toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
      expect(baseGetMessages).not.toHaveBeenCalled();
      expect(readOwnRoomHistory).not.toHaveBeenCalled();
    });

    it.each(['asc', 'desc'] as const)('keeps %s base ordering when group authorization recovers between pages', async (order) => {
      insertLocalMessage({ id: 'row-first', clientId: 'cloud-history:z', sessionId: 'bot-a-main', role: 'user', text: 'first', createdAt: 1_000 });
      insertLocalMessage({ id: 'row-second', clientId: 'cloud-history:a', sessionId: 'bot-a-main', role: 'user', text: 'second', createdAt: 1_000 });
      const authorizeGroupOwner = vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ assertCurrent() {} });
      const { getMessages, readOwnRoomHistory } = makeHarness({ authorizeGroupOwner });
      const args = baseArgs({ callerSessionId: 'bot-a-group', order, limit: 1 });
      const [firstId, secondId] = order === 'asc' ? ['row-first', 'row-second'] : ['row-second', 'row-first'];
      const first = await getMessages(args);
      expect(first).toMatchObject({ ok: true, page: { items: [{ id: firstId }], hasMore: true } });
      if (!first.ok) throw new Error('Expected the first page');
      await expect(getMessages({ ...args, cursor: first.page.nextCursor })).resolves.toMatchObject({
        ok: true, page: { items: [{ id: secondId }], hasMore: false, nextCursor: null },
      });
      expect(readOwnRoomHistory).not.toHaveBeenCalled();
      await getMessages(args);
      expect(readOwnRoomHistory).toHaveBeenCalledTimes(1);
    });

    it.each(['unavailable', 'disabled'] as const)('reports the %s cloud state consistently in search and reads', async runtimeState => {
      const { callbacks, getMessages, searchOwnRoom, readOwnRoomHistory } = makeHarness({ runtimeState: () => runtimeState });
      const search = {
        query: 'cloud-only', localCandidateIds: [], callerSessionId: 'bot-a-main',
        requestedSessionIds: ['bot-a-main'], scopedSessionIds: ['bot-a-main'], scopeUnrestricted: false,
        roles: ['user', 'assistant'] as Array<'user' | 'assistant'>, fromMs: null, toMs: null,
      };
      const result = { ok: true, page: { items: [], hasMore: false, nextCursor: null } };
      await expect(getMessages(baseArgs())).resolves.toEqual(runtimeState === 'unavailable' ? { ...result, cloudIncomplete: true } : result);
      await expect(callbacks.searchCompanionRooms(search)).resolves.toEqual(runtimeState === 'unavailable'
        ? { hits: [], failed: [], incomplete: true } : null);
      await expect(callbacks.searchCompanionRooms({ ...search, scopedSessionIds: [] })).resolves.toBeNull();
      expect(searchOwnRoom).not.toHaveBeenCalled();
      expect(readOwnRoomHistory).not.toHaveBeenCalled();
    });

    it('merges sandwiched local+cloud gaps and same-millisecond ties across multi-page desc and asc pagination without skips or duplicates', async () => {
      insertLocalMessage({ id: 'l-1', sessionId: 'bot-a-main', role: 'user', text: 'local 1', createdAt: 1_000 });
      insertLocalMessage({ id: 'l-2', sessionId: 'bot-a-main', role: 'assistant', text: 'local 2', createdAt: 2_000 });
      insertLocalMessage({ id: 'l-tie', sessionId: 'bot-a-main', role: 'user', text: 'local tie', createdAt: 5_000 });
      insertLocalMessage({ id: 'l-201', sessionId: 'bot-a-main', role: 'user', text: 'local 201', createdAt: 20_100 });
      insertLocalMessage({ id: 'l-202', sessionId: 'bot-a-main', role: 'assistant', text: 'local 202', createdAt: 20_200, clientId: 'cloud-history:c202' });

      const readOwnRoomHistory = vi.fn(async () => ({
        messages: [
          { id: 'c1-dup', seq: '1', role: 'user' as const, text: 'local 1', createdAt: 1_000 },
          { id: 'c2-dup', seq: '2', role: 'assistant' as const, text: 'local 2', createdAt: 2_000 },
          { id: 'c100', seq: '3', role: 'user' as const, text: 'cloud 100', createdAt: 4_000 },
          { id: 'c-tie', seq: '4', role: 'assistant' as const, text: 'cloud tie', createdAt: 5_000 },
          { id: 'c102', seq: '5', role: 'assistant' as const, text: 'cloud 102', createdAt: 6_000 },
          { id: 'c201-dup', seq: '6', role: 'user' as const, text: 'local 201', createdAt: 20_100 },
          { id: 'c202', seq: '7', role: 'assistant' as const, text: 'local 202', createdAt: 20_200 },
        ],
        incomplete: false,
        failed: null,
        snapshotBefore: '8',
      }));
      const { getMessages } = makeHarness({ readOwnRoomHistory });

      const collectAll = async (order: 'desc' | 'asc') => {
        const all: string[] = [];
        let cursor: HistoryCursor | null = null;
        for (let page = 0; page < 10; page += 1) {
          const res = await getMessages(baseArgs({ order, limit: 2, cursor }));
          expect(res.ok).toBe(true);
          if (!res.ok) break;
          all.push(...res.page.items.map((item) => item.id));
          if (!res.page.hasMore) break;
          cursor = res.page.nextCursor;
          expect(cursor).not.toBeNull();
        }
        return all;
      };

      const descIds = await collectAll('desc');
      expect(descIds).toEqual(['l-202', 'l-201', 'cloud:c102', 'l-tie', 'cloud:c-tie', 'cloud:c100', 'l-2', 'l-1']);

      const ascIds = await collectAll('asc');
      expect(ascIds).toEqual(['l-1', 'l-2', 'cloud:c100', 'cloud:c-tie', 'l-tie', 'cloud:c102', 'l-201', 'l-202']);
    });

    it('degrades gracefully on cloud failure and propagates cloudIncomplete', async () => {
      insertLocalMessage({ id: 'l-1', sessionId: 'bot-a-main', role: 'user', text: 'local only', createdAt: 1_000 });
      const { getMessages: failing } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({
          messages: [],
          incomplete: false,
          failed: { teammateId: 'bot-a', teammateName: 'Cindy', code: 'TIMEOUT' },
        })),
      });
      const failRes = await failing(baseArgs());
      expect(failRes.ok).toBe(true);
      if (failRes.ok) {
        expect(failRes.page.items.map((m) => m.id)).toEqual(['l-1']);
        expect(failRes.cloudFailed).toEqual([{ teammateId: 'bot-a', teammateName: 'Cindy', code: 'TIMEOUT' }]);
      }

      const { getMessages: capped } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({
          messages: [{ id: 'c-old', seq: '1', role: 'assistant' as const, text: 'older', createdAt: 500 }],
          incomplete: true,
          failed: null,
          snapshotBefore: '2',
        })),
      });
      const capRes = await capped(baseArgs());
      expect(capRes.ok).toBe(true);
      if (capRes.ok) {
        expect(capRes.page.items.map((m) => m.id)).toEqual(['l-1', 'cloud:c-old']);
        expect(capRes.cloudIncomplete).toBe(true);
      }
    });

    it.each(['asc', 'desc'] as const)('pauses a %s room cursor during an outage and resumes without skips', async (order) => {
      const messages = ['z', 'a'].map((id, index) => ({
        id, seq: String(index + 1), role: 'assistant' as const, text: id, createdAt: 1_000,
      }));
      for (const msg of messages) {
        insertLocalMessage({ ...msg, id: `row-${msg.id}`, clientId: `cloud-history:${msg.id}`, sessionId: 'bot-a-main' });
      }
      const failure = { teammateId: 'bot-a', teammateName: 'Cindy', code: 'TIMEOUT' };
      const readOwnRoomHistory = vi.fn()
        .mockResolvedValueOnce({ messages, incomplete: false, failed: null, snapshotBefore: '3' })
        .mockResolvedValueOnce({ messages: [], incomplete: true, failed: failure })
        .mockResolvedValueOnce({ messages, incomplete: false, failed: null, snapshotBefore: '3' });
      let unavailable = false;
      const { getMessages } = makeHarness({ readOwnRoomHistory, runtimeState: () => unavailable ? 'unavailable' : 'available' });
      const args = baseArgs({ order, limit: 1 });
      const [firstId, lastId] = order === 'asc' ? ['row-z', 'row-a'] : ['row-a', 'row-z'];
      const first = await getMessages(args);
      expect(first).toMatchObject({ ok: true, page: { items: [{ id: firstId }], hasMore: true } });
      if (!first.ok) throw new Error('Expected the first page');
      const next = { ...args, cursor: first.page.nextCursor };
      unavailable = true;
      await expect(getMessages(next)).resolves.toEqual({
        ok: true, page: { items: [], hasMore: true, nextCursor: next.cursor }, cloudIncomplete: true,
      });
      unavailable = false;
      await expect(getMessages(next)).resolves.toEqual({
        ok: true, page: { items: [], hasMore: true, nextCursor: next.cursor },
        cloudIncomplete: true, cloudFailed: [failure],
      });
      await expect(getMessages(next)).resolves.toMatchObject({
        ok: true, page: { items: [{ id: lastId }], hasMore: false, nextCursor: null },
      });
    });

    it('keeps a local fallback cursor local even when the room is available again', async () => {
      for (const id of ['a', 'z']) {
        insertLocalMessage({
          id: `row-${id}`, clientId: `cloud-history:${id}`, sessionId: 'bot-a-main',
          role: 'assistant', text: id, createdAt: 1_000,
        });
      }
      const readOwnRoomHistory = vi.fn()
        .mockResolvedValueOnce({ messages: [], incomplete: true, failed: { code: 'TIMEOUT' } })
        .mockResolvedValue({ messages: [{ id: 'z', seq: '1', role: 'assistant', text: 'z', createdAt: 1_000 }], incomplete: false, failed: null, snapshotBefore: '2' });
      const { getMessages } = makeHarness({ readOwnRoomHistory });
      const args = baseArgs({ order: 'asc', limit: 1 });
      const first = await getMessages(args);
      expect(first).toMatchObject({ ok: true, page: { items: [{ id: 'row-a' }], hasMore: true } });
      if (!first.ok) throw new Error('Expected the first page');
      await expect(getMessages({ ...args, cursor: first.page.nextCursor })).resolves.toMatchObject({
        ok: true, page: { items: [{ id: 'row-z' }], hasMore: false }, cloudIncomplete: true,
      });
      expect(readOwnRoomHistory).toHaveBeenCalledTimes(1);
    });

    it('keeps a timed query with an explicit empty selection empty for an unrestricted companion', async () => {
      const { getMessages, readOwnRoomHistory } = makeHarness();
      await expect(getMessages(baseArgs({
        sessionIds: [], requestedSessionIds: [], scopeUnrestricted: true, fromMs: 1,
      }))).resolves.toEqual({
        ok: true, page: { items: [], hasMore: false, nextCursor: null },
      });
      expect(readOwnRoomHistory).not.toHaveBeenCalled();
    });

    it.each([true, false])('keeps a selected archived direct session local (has active canonical: %s)', async (hasCanonical) => {
      linkPreviousSession();
      if (!hasCanonical) h.sqlite!.exec("DELETE FROM bot_session_links WHERE session_id = 'bot-a-main'");
      insertLocalMessage({ id: 'archived', sessionId: 'bot-a-old', role: 'user', text: 'archived', createdAt: 1_000 });
      const { getMessages, readOwnRoomHistory } = makeHarness();
      const result = await getMessages(baseArgs({
        callerSessionId: hasCanonical ? 'bot-a-main' : 'bot-a-old',
        sessionIds: ['bot-a-old'], requestedSessionIds: ['bot-a-old'],
      }));
      expect(result).toMatchObject({ ok: true, page: { items: [{ id: 'archived', sessionId: 'bot-a-old' }] } });
      expect(readOwnRoomHistory).not.toHaveBeenCalled();
    });

    it.each([
       'archived', 'deleted',
    ] as const)('keeps room copies of an excluded %s rotated session out of the current main session', async (status) => {
      linkPreviousSession(status);
      insertLocalMessage({ id: 'old-mirrored', sessionId: 'bot-a-old', role: 'user', text: 'old secret', createdAt: 1_000 });
      insertLocalMessage({ id: 'old-imported', sessionId: 'bot-a-old', role: 'assistant', text: 'old secret reply', createdAt: 1_100, clientId: 'cloud-history:c-old-reply' });
      insertLocalMessage({ id: 'old-direct', sessionId: 'bot-a-old', role: 'user', text: 'old secret phone', createdAt: 1_350, clientId: 'chat-direct:exec:c-old-phone' });
      insertLocalMessage({ id: 'main-1', sessionId: 'bot-a-main', role: 'user', text: 'current check', createdAt: 5_000 });
      const room = [
        { id: 'c-old-mirror', seq: '1', role: 'user' as const, text: 'old secret', createdAt: 1_000 },
        { id: 'c-old-reply', seq: '2', role: 'assistant' as const, text: 'old secret reply', createdAt: 1_100 },
        { id: 'c-old-phone', seq: '3', role: 'user' as const, text: 'old secret phone', createdAt: 1_300 },
        { id: 'c-other-mac', seq: '4', role: 'assistant' as const, text: 'secret from another mac', createdAt: 2_000 },
        { id: 'c-main-1', seq: '5', role: 'user' as const, text: 'current check', createdAt: 5_000 },
      ];
      const hit = (message: typeof room[number]) => ({
        teammateId: 'bot-a', teammateName: 'Cindy', messageId: message.id, role: message.role, text: message.text, createdAt: message.createdAt,
      });
      const { getMessages, callbacks } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({ messages: room, incomplete: false, failed: null, snapshotBefore: '6' })),
        searchOwnRoom: vi.fn(async () => ({ hits: room.slice(0, 4).map(hit).reverse(), failed: [], incomplete: false })),
      });

      const read = await getMessages(baseArgs({ order: 'asc' }));
      expect(read).toMatchObject({ ok: true, cloudIncomplete: true, page: { hasMore: false } });
      if (!read.ok) throw new Error('Expected a page');
      expect(read.page.items.map((m) => [m.id, m.sessionId])).toEqual([
        ['main-1', 'bot-a-main'],
      ]);
      const oldReceiptWindow = await getMessages(baseArgs({ fromMs: 1_300, toMs: 1_340 }));
      expect(oldReceiptWindow).toMatchObject({ ok: true, page: { items: [], hasMore: false } });
      expect(oldReceiptWindow).not.toHaveProperty('cloudIncomplete');

      const paged: string[] = [];
      let cursor: HistoryCursor | null = null;
      for (let page = 0; page < 5; page += 1) {
        const res = await getMessages(baseArgs({ order: 'desc', limit: 1, cursor }));
        if (!res.ok) throw new Error('Expected a page');
        paged.push(...res.page.items.map((m) => m.id));
        if (!res.page.hasMore) break;
        cursor = res.page.nextCursor;
      }
      expect(paged).toEqual(['main-1']);

      const search = await callbacks.searchCompanionRooms({
        query: 'secret', localCandidateIds: [], callerSessionId: 'bot-a-main',
        requestedSessionIds: ['bot-a-main'], scopedSessionIds: ['bot-a-main'], scopeUnrestricted: false,
        roles: ['user', 'assistant'], fromMs: null, toMs: null,
      });
      expect(search).toMatchObject({ hits: [], incomplete: true });
    });

    it('matches delayed direct-room receipts only inside the window while honoring rewinds', async () => {
      linkPreviousSession();
      insertLocalMessage({
        id: 'delayed', sessionId: 'bot-a-main', role: 'user', text: 'delayed', createdAt: 2_400,
        clientId: 'chat-direct:exec:c1',
      });
      insertLocalMessage({
        id: 'rewound', sessionId: 'bot-a-main', role: 'user', text: 'rewound', createdAt: 2_500,
        clientId: 'chat-direct:exec:c2', rewindAt: 3_000,
      });
      const { getMessages } = makeHarness({
        readOwnRoomHistory: vi.fn(async () => ({
          messages: [
            { id: 'c1', seq: '1', role: 'user', text: 'delayed', createdAt: 2_000 },
            { id: 'c2', seq: '2', role: 'user', text: 'rewound', createdAt: 2_100 },
          ],
          incomplete: false,
          failed: null,
          snapshotBefore: '3',
        })),
      });
      const beforeDelivery = await getMessages(baseArgs({ fromMs: 2_000, toMs: 2_400 }));
      expect(beforeDelivery).toMatchObject({ ok: true, page: { items: [{ id: 'cloud:c1' }], hasMore: false } });
      const afterDelivery = await getMessages(baseArgs({ fromMs: 2_000, toMs: 2_401 }));
      expect(afterDelivery).toMatchObject({ ok: true, page: { items: [{ id: 'delayed' }], hasMore: false } });
    });

    it('bypasses cloud for ordinary tasks, remote ids, incompatible filters, child tasks, and blocked callers', async () => {
      const { getMessages, readOwnRoomHistory, baseGetMessages } = makeHarness();

      await getMessages(baseArgs({ callerSessionId: 'ordinary', sessionIds: ['ordinary'], requestedSessionIds: ['ordinary'], scopeUnrestricted: true }));
      await getMessages(baseArgs({ sessionIds: ['device-x::bot-a-main'], requestedSessionIds: ['device-x::bot-a-main'] }));
      await getMessages(baseArgs({ workdir: '/bots/a' }));
      await getMessages(baseArgs({ agentKind: 'pi' }));
      await getMessages(baseArgs({ roles: ['tool_use'] }));
      await getMessages(baseArgs({ sessionIds: ['child-1'], requestedSessionIds: ['child-1'] }));
      await getMessages(baseArgs({ sessionIds: [], requestedSessionIds: null, scopeUnrestricted: false }));

      expect(readOwnRoomHistory).not.toHaveBeenCalled();
      expect(baseGetMessages).toHaveBeenCalledTimes(7);

      let current = true;
      const { getMessages: switched } = makeHarness({
        scopeCurrent: () => current,
        readOwnRoomHistory: vi.fn(async () => {
          current = false;
          return { messages: [{ id: 'c1', seq: '1', role: 'user' as const, text: 'leak', createdAt: 1_000 }], incomplete: false, failed: null, snapshotBefore: '2' };
        }),
      });
      const switchedRes = await switched(baseArgs());
      expect(switchedRes).toEqual({ ok: false, errorCode: 'HOST_NOT_READY', message: 'Account changed' });
    });

    it('deduplicates local-home companion hits returned by searchOtherRooms while keeping cloud-only hits', async () => {
      insertLocalMessage({ id: 'loc-dup', sessionId: 'bot-a-main', role: 'user', text: 'coffee local', createdAt: 1_000, clientId: 'cloud-history:m-dup' });
      insertLocalMessage({ id: 'loc-rewound', sessionId: 'bot-a-main', role: 'assistant', text: 'coffee gone', createdAt: 2_000, rewindAt: 2_500 });
      const { callbacks } = makeHarness({
        searchOtherRooms: vi.fn(async () => ({
          hits: [
            { teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'm-dup', role: 'user' as const, text: 'coffee local', createdAt: 1_000 },
            { teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'm-rewound', role: 'assistant' as const, text: 'coffee gone', createdAt: 2_000 },
            { teammateId: 'bot-a', teammateName: 'Cindy', messageId: 'm-pruned', role: 'assistant' as const, text: 'coffee from cloud archive', createdAt: 500 },
            { teammateId: 'bot-remote', teammateName: 'Remote', messageId: 'm-rem', role: 'user' as const, text: 'coffee remote', createdAt: 3_000 },
          ],
          failed: [],
          incomplete: false,
        })),
      });
      const res = await callbacks.searchCompanionRooms({
        query: 'coffee',
        localCandidateIds: ['loc-dup'],
        callerSessionId: 'ordinary',
        requestedSessionIds: null,
        scopedSessionIds: null,
        scopeUnrestricted: true,
        roles: ['user', 'assistant'],
        fromMs: null,
        toMs: null,
      });
      expect(res?.hits).toEqual([
        { teammateId: 'bot-remote', teammateName: 'Remote', messageId: 'm-rem', role: 'user', text: 'coffee remote', createdAt: 3_000 },
        { teammateId: 'bot-a', teammateName: 'Cindy', sessionId: 'bot-a-main', messageId: 'm-pruned', role: 'assistant', text: 'coffee from cloud archive', createdAt: 500 },
      ]);
    });
  });
});
