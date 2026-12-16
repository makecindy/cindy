import { setImmediate as nextTurn } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { SQL } from 'drizzle-orm';
import { botSessionLinks } from '../../localDb/schema.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import type { DbClient } from '../../localDb/client/DbClient.js';

const h = vi.hoisted(() => ({
  boundaryPending: false,
  limit: vi.fn(),
  condition: undefined as SQL | undefined,
  ownerScope: 'owner-a',
  tap: vi.fn(),
  warn: vi.fn(),
  records: {} as Record<string, Record<string, unknown>>,
}));

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: h.warn }) }));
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

import {
  scheduleBotRemoteResourceChangedForFollowedSession,
  scheduleBotRemoteResourceChangedForSession,
} from '../botRemoteResourceInvalidation.js';

const sqlite = new Database(':memory:');
sqlite.exec("CREATE TABLE bot_session_links (id TEXT PRIMARY KEY, bot_id TEXT, session_id TEXT, role TEXT, archived_at INTEGER); INSERT INTO bot_session_links VALUES ('c', 'bot-1', 'session-1', 'canonical', NULL), ('d', 'bot-1', 'delegated', 'delegation', NULL), ('a', 'bot-1', 'archived', 'delegation', 1), ('h', 'bot-1', 'history', 'history', NULL)");
sqlite.exec("ALTER TABLE bot_session_links ADD COLUMN route_key TEXT; INSERT INTO bot_session_links VALUES ('g', 'bot-1', 'group-lane', 'group', NULL, 'group:group-1')");
sqlite.exec("CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT); INSERT INTO bot_profiles VALUES ('bot-starter', 'active'), ('bot-taker', 'active'), ('bot-other', 'active'), ('bot-damaged', 'active'), ('bot-paused', 'paused')");
sqlite.exec("CREATE TABLE bot_delegations (id TEXT PRIMARY KEY, requesting_bot_id TEXT, child_session_id TEXT); INSERT INTO bot_delegations VALUES ('d1', 'bot-starter', 'task-1')");
const db = drizzle(sqlite);
const sqliteClient = { drizzle: db } as unknown as DbClient;
const lookupClient = {
  drizzle: {
    select: () => ({
      from: () => ({
        where: (condition: SQL) => { h.condition = condition; return { limit: h.limit }; },
      }),
    }),
  },
} as unknown as DbClient;
afterAll(() => sqlite.close());

describe('Bot remote resource message invalidation', () => {
  beforeEach(() => {
    h.boundaryPending = false;
    h.ownerScope = 'owner-a';
    setCurrentDbClient(lookupClient, h.ownerScope);
    h.warn.mockClear();
    h.limit.mockReset();
    h.limit.mockImplementation(async (limit: number) => db.select({ botId: botSessionLinks.botId, role: botSessionLinks.role, routeKey: botSessionLinks.routeKey }).from(botSessionLinks).where(h.condition).limit(limit).all());
    h.tap.mockReset();
  });

  afterEach(() => clearCurrentDbClient());

  it('skips a lookup when the same owner loses its DB before the microtask and accepts a fresh notification', async () => {
    const staleProfile = vi.fn();
    scheduleBotRemoteResourceChangedForSession('session-1', undefined, staleProfile);
    clearCurrentDbClient();
    await nextTurn();
    expect(h.limit).not.toHaveBeenCalled();
    expect(h.tap).not.toHaveBeenCalled();
    expect(h.warn).not.toHaveBeenCalled();

    setCurrentDbClient(sqliteClient, h.ownerScope);
    const freshProfile = vi.fn();
    scheduleBotRemoteResourceChangedForSession('session-1', undefined, freshProfile);
    await vi.waitFor(() => expect(freshProfile).toHaveBeenCalledWith('bot-1'));
    expect(staleProfile).not.toHaveBeenCalled();
    expect(h.tap).toHaveBeenCalledOnce();
  });

  it.each(['synchronous throw', 'rejected query'])('contains a %s and releases the coalesced lookup', async failure => {
    const error = Object.assign(new Error('lookup failed'), { code: 'ETIMEDOUT' });
    if (failure === 'synchronous throw') h.limit.mockImplementationOnce(() => { throw error; });
    else h.limit.mockRejectedValueOnce(error);
    const notifyProfile = vi.fn();
    scheduleBotRemoteResourceChangedForSession('session-1', undefined, notifyProfile);
    scheduleBotRemoteResourceChangedForSession('session-1');
    await nextTurn();
    expect(h.limit).toHaveBeenCalledOnce();
    expect(h.warn).toHaveBeenCalledOnce();
    expect(h.warn).toHaveBeenCalledWith(expect.any(String), { code: 'ETIMEDOUT' });
    expect(h.tap).not.toHaveBeenCalled();
    expect(notifyProfile).not.toHaveBeenCalled();

    scheduleBotRemoteResourceChangedForSession('session-1');
    await vi.waitFor(() => expect(h.tap).toHaveBeenCalledOnce());
    expect(notifyProfile).not.toHaveBeenCalled();
  });

  it.each(['owner', 'client'])('drops a result if the %s changes during the query', async changed => {
    h.limit.mockImplementationOnce(async () => {
      if (changed === 'owner') h.ownerScope = 'owner-b';
      else setCurrentDbClient(sqliteClient, h.ownerScope);
      return [{ botId: 'bot-1', role: 'canonical' }];
    });
    const notifyProfile = vi.fn();
    scheduleBotRemoteResourceChangedForSession('session-1', undefined, notifyProfile);
    await nextTurn();
    expect(h.limit).toHaveBeenCalledOnce();
    expect(h.tap).not.toHaveBeenCalled();
    expect(notifyProfile).not.toHaveBeenCalled();
  });

  it('coalesces canonical Session message writes into a generic collection invalidation', async () => {
    scheduleBotRemoteResourceChangedForSession('session-1');
    scheduleBotRemoteResourceChangedForSession('session-1');

    await vi.waitFor(() => expect(h.tap).toHaveBeenCalledOnce());
    expect(h.limit).toHaveBeenCalledWith(1);
    expect(h.tap).toHaveBeenCalledWith(
      'maker:remote-resources:changed',
      expect.objectContaining({ collectionId: 'teammates' }),
      expect.objectContaining({ dataOwnerId: 'owner-a' }),
    );
  });

  it('refreshes the local profile and remote roster when a choice change coalesces with a message', async () => {
    const notifyProfile = vi.fn();
    scheduleBotRemoteResourceChangedForSession('session-1');
    scheduleBotRemoteResourceChangedForSession('session-1', undefined, notifyProfile);
    await vi.waitFor(() => expect(notifyProfile).toHaveBeenCalledWith('bot-1'));
    expect(h.limit).toHaveBeenCalledTimes(1);
    expect(h.tap).toHaveBeenCalledOnce();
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
    scheduleBotRemoteResourceChangedForSession('delegated');
    await vi.waitFor(() => expect(h.tap).toHaveBeenCalledOnce());
    expect(h.tap.mock.calls[0][1].resourceRefs[0].id).toBe('bot-1');
    h.tap.mockClear();
    scheduleBotRemoteResourceChangedForSession('archived');
    scheduleBotRemoteResourceChangedForSession('history');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.tap).not.toHaveBeenCalled();
  });

  it('refreshes the teammates that started or took over a task whose archive state changed', async () => {
    setCurrentDbClient(sqliteClient, h.ownerScope);
    h.records = { 'bot-taker': { 'task-1': { responsible: true, updatedAt: '2026-10-24T00:00:00Z' } },
      'bot-paused': { 'task-1': { responsible: true, updatedAt: '2026-10-24T00:00:00Z' } } };
    try {
      scheduleBotRemoteResourceChangedForFollowedSession('task-1');
      await vi.waitFor(() => expect(h.tap).toHaveBeenCalledTimes(2));
      expect(h.tap.mock.calls.map((call) => call[1].resourceRefs[0].id).sort()).toEqual(['bot-starter', 'bot-taker']);
    } finally {
      h.records = {};
    }
  });
});
