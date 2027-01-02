import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { SQL } from 'drizzle-orm';
import { botSessionLinks } from '../../localDb/schema.js';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  boundaryPending: false,
  limit: vi.fn(),
  condition: undefined as SQL | undefined,
  ownerScope: 'owner-a',
  tap: vi.fn(),
  realDb: false,
  records: {} as Record<string, Record<string, unknown>>,
}));

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../device-link/broadcast-tap.js', () => ({
  getSafeDataOwnerPushStamp: () => ({ dataOwnerId: h.ownerScope, epoch: 1 }),
  tapWindowBroadcast: h.tap,
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => h.ownerScope,
  isAppSessionBoundaryPending: () => h.boundaryPending,
  ownerScopedUserDataPath: () => '/owner-a',
}));
vi.mock('../botTaskResponsibility.js', () => ({
  readTaskResponsibilities: async (_root: string, botId: string) => {
    if (botId === 'bot-damaged') throw new Error('Invalid task responsibility store');
    return h.records[botId] ?? {};
  },
}));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => (h.realDb ? { drizzle: db } : {
    drizzle: {
      select: () => ({
        from: () => ({
          where: (condition: SQL) => { h.condition = condition; return { limit: h.limit }; },
        }),
      }),
    },
  }),
}));

import {
  scheduleBotRemoteResourceChangedForFollowedSession,
  scheduleBotRemoteResourceChangedForSession,
  scheduleBotRemoteResourceChangedForTopics,
} from '../botRemoteResourceInvalidation.js';

const sqlite = new Database(':memory:');
sqlite.exec("CREATE TABLE bot_session_links (id TEXT PRIMARY KEY, bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER); INSERT INTO bot_session_links VALUES ('c', 'bot-1', 'session-1', 'canonical', NULL), ('d', 'bot-1', 'delegated', 'delegation', NULL), ('a', 'bot-1', 'archived', 'delegation', 1), ('h', 'bot-1', 'history', 'history', NULL)");
sqlite.exec("ALTER TABLE bot_session_links ADD COLUMN route_key TEXT; INSERT INTO bot_session_links VALUES ('g', 'bot-1', 'group-lane', 'group', NULL, 'group:group-1')");
sqlite.exec("CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT); INSERT INTO bot_profiles VALUES ('bot-starter', 'active'), ('bot-taker', 'active'), ('bot-other', 'active'), ('bot-damaged', 'active'), ('bot-paused', 'paused')");
sqlite.exec("CREATE TABLE bot_delegations (id TEXT PRIMARY KEY, requesting_bot_id TEXT, child_session_id TEXT); INSERT INTO bot_delegations VALUES ('d1', 'bot-starter', 'task-1')");
sqlite.exec("INSERT INTO bot_session_links VALUES ('t1', 'bot-1', 'topic-1', 'thread', NULL, NULL), ('t2', 'bot-1', 'topic-2', 'thread', NULL, NULL), ('t3', 'bot-3', 'topic-gone', 'thread', 9, NULL)");
const db = drizzle(sqlite);
afterAll(() => sqlite.close());

describe('Bot remote resource message invalidation', () => {
  beforeEach(() => {
    h.boundaryPending = false;
    h.ownerScope = 'owner-a';
    h.limit.mockReset();
    h.limit.mockImplementation(async (limit: number) => db.select({ botId: botSessionLinks.botId, role: botSessionLinks.role, routeKey: botSessionLinks.routeKey }).from(botSessionLinks).where(h.condition).limit(limit).all());
    h.tap.mockReset();
  });

  it('identifies message-only changes for the exact active canonical session', async () => {
    scheduleBotRemoteResourceChangedForSession('session-1', undefined, 'message');
    scheduleBotRemoteResourceChangedForSession('session-1', undefined, 'message');

    await vi.waitFor(() => expect(h.tap).toHaveBeenCalledOnce());
    expect(h.limit).toHaveBeenCalledWith(1);
    expect(h.tap).toHaveBeenCalledWith(
      'maker:remote-resources:changed',
      {
        collectionId: 'teammates', resourceRefs: [{ collectionId: 'teammates', kind: 'bot', id: 'bot-1' }],
        activity: { kind: 'message', sessionId: 'session-1' },
      },
      expect.objectContaining({ dataOwnerId: 'owner-a' }),
    );
  });

  it.each(['session-1', 'topic-1'].flatMap(session => [true, false].map(messageFirst => ({ session, messageFirst }))))('keeps mixed invalidations authoritative for $session (message first: $messageFirst)', async ({ session, messageFirst }) => {
    scheduleBotRemoteResourceChangedForSession(session, undefined, messageFirst ? 'message' : undefined);
    scheduleBotRemoteResourceChangedForSession(session, undefined, messageFirst ? undefined : 'message');
    await vi.waitFor(() => expect(h.tap).toHaveBeenCalledOnce());
    expect(h.tap.mock.calls[0][1]).not.toHaveProperty('activity');
  });

  it('refreshes the local profile and remote roster when a choice change coalesces with a message', async () => {
    const notifyProfile = vi.fn();
    scheduleBotRemoteResourceChangedForSession('session-1', undefined, 'message');
    scheduleBotRemoteResourceChangedForSession('session-1', undefined, notifyProfile);
    await vi.waitFor(() => expect(notifyProfile).toHaveBeenCalledWith('bot-1'));
    expect(h.limit).toHaveBeenCalledTimes(1);
    expect(h.tap).toHaveBeenCalledOnce();
    expect(h.tap.mock.calls[0][1]).not.toHaveProperty('activity');
  });

  it('refreshes a group when its lane activity changes without a new message', async () => {
    scheduleBotRemoteResourceChangedForSession('group-lane');
    await vi.waitFor(() => expect(h.tap).toHaveBeenCalledOnce());
    expect(h.tap.mock.calls[0][1]).toMatchObject({
      collectionId: 'bot-groups', resourceRefs: [{ id: 'group-1' }],
    });
  });

  it('drops the deferred lookup across an account boundary', async () => {
    scheduleBotRemoteResourceChangedForSession('session-2');
    h.ownerScope = 'owner-b';

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.limit).not.toHaveBeenCalled();
    expect(h.tap).not.toHaveBeenCalled();
  });

  it('invalidates delegation activity but excludes archival and history links', async () => {
    h.tap.mockClear();
    scheduleBotRemoteResourceChangedForSession('delegated', undefined, 'message');
    await vi.waitFor(() => expect(h.tap).toHaveBeenCalledOnce());
    expect(h.tap.mock.calls[0][1].resourceRefs[0].id).toBe('bot-1');
    expect(h.tap.mock.calls[0][1]).not.toHaveProperty('activity');
    h.tap.mockClear();
    scheduleBotRemoteResourceChangedForSession('archived');
    scheduleBotRemoteResourceChangedForSession('history');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.tap).not.toHaveBeenCalled();
  });

  it.each([['topic-1', 'bot-1'], ['topic-gone', 'bot-3']])('refreshes the companion that owns topic %s, archived or not', async (topic, botId) => {
    scheduleBotRemoteResourceChangedForSession(topic, undefined, 'message');
    scheduleBotRemoteResourceChangedForSession(topic, undefined, 'message');
    await vi.waitFor(() => expect(h.tap).toHaveBeenCalledOnce());
    expect(h.tap.mock.calls[0][1].resourceRefs).toEqual([expect.objectContaining({ id: botId })]);
    expect(h.tap.mock.calls[0][1].activity).toEqual({ kind: 'topic-message' });
  });

  it.each(['session-1', 'topic-1'])('tells the local windows about %s with one ownership lookup, but not after an account switch', async session => {
    const notify = vi.fn();
    scheduleBotRemoteResourceChangedForSession(session, 'owner-a', notify);
    await vi.waitFor(() => expect(notify.mock.calls).toEqual([['bot-1']]));
    expect(h.limit).toHaveBeenCalledOnce();
    expect(h.tap).toHaveBeenCalledOnce();
    h.ownerScope = 'owner-b';
    scheduleBotRemoteResourceChangedForSession(session, 'owner-a', notify);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(notify).toHaveBeenCalledOnce();
  });

  it('announces read topics once per companion and skips companions already announced', async () => {
    h.realDb = true;
    try {
      scheduleBotRemoteResourceChangedForTopics([], new Set());
      scheduleBotRemoteResourceChangedForTopics(['topic-1', 'topic-2', 'topic-gone', 'missing'], new Set(['bot-3']));
      await vi.waitFor(() => expect(h.tap).toHaveBeenCalled());
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(h.tap.mock.calls.map(call => call[1].resourceRefs[0].id)).toEqual(['bot-1']);
      expect(h.tap.mock.calls[0][1].activity).toEqual({ kind: 'read-position' });
    } finally {
      h.realDb = false;
    }
  });

  it('refreshes the owning companion when a topic is archived or restored', async () => {
    h.realDb = true;
    try {
      scheduleBotRemoteResourceChangedForFollowedSession('topic-gone');
      await vi.waitFor(() => expect(h.tap).toHaveBeenCalledOnce());
      expect(h.tap.mock.calls[0][1].resourceRefs[0].id).toBe('bot-3');
    } finally {
      h.realDb = false;
    }
  });

  it('refreshes the teammates that started or took over a task whose archive state changed', async () => {
    h.realDb = true;
    h.records = { 'bot-taker': { 'task-1': { responsible: true, updatedAt: '2026-10-24T00:00:00Z' } },
      'bot-paused': { 'task-1': { responsible: true, updatedAt: '2026-10-24T00:00:00Z' } } };
    try {
      scheduleBotRemoteResourceChangedForFollowedSession('task-1');
      await vi.waitFor(() => expect(h.tap).toHaveBeenCalledTimes(2));
      expect(h.tap.mock.calls.map((call) => call[1].resourceRefs[0].id).sort()).toEqual(['bot-starter', 'bot-taker']);
    } finally {
      h.realDb = false;
      h.records = {};
    }
  });
});
