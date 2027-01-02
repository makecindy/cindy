import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import type { GhostCardDb } from '../cardStoreDb';
import { GhostCardService } from '../cardService';
import { GhostCardActionDispatcher } from '../cardActionDispatch';
import { GHOST_CARD_REOPEN_WINDOW_MS, type InstalledGhost } from '../../../shared/ghost';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/never-used-here' },
}));

import { setCurrentDbClient, clearCurrentDbClient } from '../../localDb/client/current';
import type { DbClient } from '../../localDb/client/DbClient';
import { createOwnerEnsureCoordinator } from '../../localDb/ipc/ownerEnsureCoordinator';

const schema = await import('../../localDb/schema');
const store = await import('../cardStoreDb');

const MIGRATION_0072 = path.resolve(__dirname, '../../../../drizzle/0072_first_lightspeed.sql');

function freshDb(): GhostCardDb {
  const raw = new Database(':memory:');
  const sqlText = fs.readFileSync(MIGRATION_0072, 'utf8');
  for (const stmt of sqlText.split('--> statement-breakpoint')) {
    const trimmed = stmt.trim();
    if (trimmed) raw.exec(trimmed);
  }
  raw.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER);
    CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, content TEXT, created_at INTEGER, rewind_at INTEGER, UNIQUE(session_id, client_id));
    INSERT INTO sessions VALUES ('s', NULL), ('other', NULL);
    INSERT INTO messages VALUES ('s', 'a', 'assistant', 'done', 20, NULL), ('other', 'c', 'assistant', 'done', 30, NULL);
  `);
  return drizzle(raw, { schema }) as unknown as GhostCardDb;
}

function row(callId: string, over: Partial<Parameters<typeof store.upsertGhostCard>[0]> = {}) {
  return {
    callId,
    ghostId: 'g1',
    sessionId: null,
    html: '<p>x</p>',
    height: 240,
    v: 1,
    updatedAt: 1000,
    ...over,
  };
}

let db: GhostCardDb;

beforeEach(() => {
  db = freshDb();
});

afterEach(() => { clearCurrentDbClient(); vi.restoreAllMocks(); });

describe('cardStoreDb', () => {
  it('batches only declared task reviews and keeps the original owner on replacement and withdrawal', async () => {
    setCurrentDbClient({ drizzle: db } as DbClient, 'owner');
    const html = '<a data-ghost-task-pr="12:closed" data-ghost-link="https://review.example/12">Review</a>';
    const query = { taskPrSessionIds: ['s', 'other'] };
    await store.upsertGhostCard(row('a', { sessionId: 's', html }), db);
    await store.upsertGhostCard(row('b', { sessionId: 'foreign', html }), db);
    await store.upsertGhostCard(row('c', { sessionId: 'other', html: '<div data-cindy-superseded-by="a" hidden></div>' + html }), db);
    await store.upsertGhostCard(row('a', { sessionId: 'other', ghostId: 'g2', html: html.replace('closed', 'merged') }), db);
    expect(await store.listTaskPrCards(query)).toEqual({ taskPrs: [{
      sessionId: 's', ghostId: 'g1', callId: 'a', updatedAt: 1000, number: 12, status: 'merged', url: 'https://review.example/12',
    }] });
    const pending = store.listTaskPrCards(query);
    setCurrentDbClient({ drizzle: db } as DbClient, 'next');
    expect(await pending).toEqual({ taskPrs: [] });
    await store.upsertGhostCard(row('a', { sessionId: 's' }), db);
    expect(await store.listTaskPrCards(query)).toEqual({ taskPrs: [] });
    await expect(store.listTaskPrCards({ taskPrSessionIds: Array(101).fill('s') })).rejects.toThrow();
  });

  it('requires a visible root message or tool result in the same task even after later card updates', async () => {
    setCurrentDbClient({ drizzle: db } as DbClient, 'owner');
    const html = '<a data-ghost-task-pr="12:open" data-ghost-link="https://review.example/12">Review</a>';
    for (const id of ['a', 'a::sp1', 'tool::sp2', 'missing', 'c']) {
      await store.upsertGhostCard(row(id, { sessionId: 's', html }), db);
    }
    const raw = (db as unknown as { $client: Database.Database }).$client;
    raw.exec(`
      INSERT INTO messages VALUES ('s', 'result', 'tool_result', '{"xdt_card_id":"tool"}', 30, NULL);
      INSERT INTO messages VALUES ('s', 'pasted', 'user', '{"xdt_card_id":"missing"}', 40, NULL);
    `);
    const ids = async () => (await store.listTaskPrCards({ taskPrSessionIds: ['s', 'other'] })).taskPrs.map(c => c.callId).sort();
    expect(await ids()).toEqual(['a', 'a::sp1', 'tool::sp2']);
    raw.exec("UPDATE messages SET rewind_at = 50 WHERE session_id = 's' AND client_id IN ('a', 'result')");
    expect(await ids()).toEqual([]);
    raw.exec("UPDATE messages SET rewind_at = NULL; UPDATE sessions SET cleared_at = 20 WHERE id = 's'");
    expect(await ids()).toEqual(['tool::sp2']);
    raw.exec("UPDATE sessions SET cleared_at = 30 WHERE id = 's'");
    expect(await ids()).toEqual([]);
    expect(await store.listGhostCardsBySession('s', db)).toHaveLength(5);
  });

  it('reads recent shortcut cards in task order and forgets the marker when a card is replaced', async () => {
    const html = '<button data-ghost-action="preview" data-ghost-task-shortcut="globe">Preview</button>';
    for (const [callId, sessionId, updatedAt] of [['old', 's', 10], ['new', 's', 20], ['foreign', 'other', 30]] as const)
      await store.upsertGhostCard(row(callId, { sessionId, html, updatedAt }), db);
    const ids = async () => (await store.listTaskShortcutCards('s', db)).map(card => card.callId);
    expect(await ids()).toEqual(['new', 'old']);
    await store.upsertGhostCard(row('new', { sessionId: 's', html: '<p>Stopped</p>' }), db);
    expect(await ids()).toEqual(['old']);
  });
  it('lists child IDs by literal root, session and plugin with keyset pagination', async () => {
    for (const [callId, sessionId, ghostId] of [
      ['root_%::sp1', 's', 'g1'], ['root_%::sp2', 's', 'g1'],
      ['root_XX::sp3', 's', 'g1'], ['root_%::sp4', 'foreign', 'g1'],
      ['root_%::sp5', 's', 'g2'], ['root_%', 's', 'g1'],
    ]) await store.upsertGhostCard(row(callId, { sessionId, ghostId }), db);
    expect(await store.listGhostSpawnCallIds('s', 'root_%', 'g1', undefined, 1, db)).toEqual(['root_%::sp1']);
    expect(await store.listGhostSpawnCallIds('s', 'root_%', 'g1', 'root_%::sp1', 2, db)).toEqual(['root_%::sp2']);
    expect(await store.listGhostSpawnCallIds('s', 'root_%', 'g2', undefined, 2, db)).toEqual(['root_%::sp5']);
  });
  it('completes renamed builtin card repair after slow DB readiness without changing card contents', async () => {
    await store.upsertGhostCard(row('mivo', { ghostId: 'cindy-mivo', sessionId: 'task' }), db);
    await store.upsertGhostCard(row('feishu', { ghostId: 'cindy-feishu' }), db);
    await store.upsertGhostCard(row('other', { ghostId: 'other' }), db);
    const original = await store.getGhostCard('mivo', db);
    let release!: () => void;
    const opened = new Promise<void>(resolve => { release = resolve; });
    const ensure = createOwnerEnsureCoordinator({
      isOwnerCurrent: () => true,
      ensureReady: async () => {
        await opened;
        setCurrentDbClient({ drizzle: db } as DbClient, 'owner');
        return { ready: true };
      },
      onReady: store.reconcileRenamedBuiltinGhostCards,
      discardReadyOwner: () => clearCurrentDbClient(),
    });
    let completed = false;
    const result = ensure('owner').then(value => { completed = true; return value; });
    expect(await store.getGhostCard('mivo', db)).toEqual(original);
    expect(completed).toBe(false);
    release();
    await expect(result).resolves.toEqual({ ready: true });
    await expect(ensure('owner')).resolves.toEqual({ ready: true });
    expect(await store.getGhostCard('mivo', db)).toEqual({ ...original, ghostId: 'xd-mivo' });
    expect((await store.getGhostCard('feishu', db))?.ghostId).toBe('xd-feishu');
    expect((await store.getGhostCard('other', db))?.ghostId).toBe('other');
  });

  it('does not declare startup complete after a failed card repair and repairs it on the next ensure', async () => {
    await store.upsertGhostCard(row('old', { ghostId: 'cindy-mivo' }), db);
    const ensure = createOwnerEnsureCoordinator({
      isOwnerCurrent: () => true,
      ensureReady: async () => {
        setCurrentDbClient({ drizzle: db } as DbClient, 'owner');
        return { ready: true };
      },
      onReady: store.reconcileRenamedBuiltinGhostCards,
      discardReadyOwner: () => clearCurrentDbClient(),
    });
    vi.spyOn(db, 'update').mockImplementationOnce(() => { throw new Error('database busy'); });
    await expect(ensure('owner')).resolves.toMatchObject({ ready: false, error: { code: 'DB_INIT_FAILED' } });
    expect((await store.getGhostCard('old', db))?.ghostId).toBe('cindy-mivo');
    await expect(ensure('owner')).resolves.toEqual({ ready: true });
    expect((await store.getGhostCard('old', db))?.ghostId).toBe('xd-mivo');
  });

  it('rejects a repair for a different database owner without changing historical cards', async () => {
    await store.upsertGhostCard(row('old', { ghostId: 'cindy-mivo' }), db);
    setCurrentDbClient({ drizzle: db } as DbClient, 'new-owner');
    await expect(store.reconcileRenamedBuiltinGhostCards('old-owner')).rejects.toThrow('owner is not ready');
    expect((await store.getGhostCard('old', db))?.ghostId).toBe('cindy-mivo');
  });

  it('skips redundant builtin card updates on subsequent ensure calls for the same ready client', async () => {
    await store.upsertGhostCard(row('old', { ghostId: 'cindy-mivo' }), db);
    const updateSpy = vi.spyOn(db, 'update');
    const sharedClient = { drizzle: db } as DbClient;
    const discard = vi.fn(() => clearCurrentDbClient(sharedClient));
    const ensure = createOwnerEnsureCoordinator({
      isOwnerCurrent: () => true,
      ensureReady: async () => {
        setCurrentDbClient(sharedClient, 'owner');
        return { ready: true };
      },
      onReady: store.reconcileRenamedBuiltinGhostCards,
      discardReadyOwner: discard,
    });

    await expect(ensure('owner')).resolves.toEqual({ ready: true });
    expect(updateSpy).toHaveBeenCalledTimes(store.RENAMED_BUILTIN_GHOSTS.length);
    expect((await store.getGhostCard('old', db))?.ghostId).toBe('xd-mivo');

    updateSpy.mockImplementation(() => {
      throw new Error('db worker RPC timeout: op="run" exceeded 30s');
    });
    await expect(ensure('owner')).resolves.toEqual({ ready: true });
    expect(updateSpy).toHaveBeenCalledTimes(store.RENAMED_BUILTIN_GHOSTS.length);
    expect(discard).not.toHaveBeenCalled();

    updateSpy.mockRestore();
    const nextClient = { drizzle: db } as DbClient;
    setCurrentDbClient(nextClient, 'owner');
    const nextUpdateSpy = vi.spyOn(db, 'update');
    await store.reconcileRenamedBuiltinGhostCards('owner');
    expect(nextUpdateSpy).toHaveBeenCalledTimes(store.RENAMED_BUILTIN_GHOSTS.length);
  });

  it('retries builtin card repair on the same client after an earlier failure', async () => {
    await store.upsertGhostCard(row('old', { ghostId: 'cindy-mivo' }), db);
    const sharedClient = { drizzle: db } as DbClient;
    setCurrentDbClient(sharedClient, 'owner');
    const updateSpy = vi.spyOn(db, 'update');
    updateSpy.mockImplementationOnce(() => {
      throw new Error('db worker RPC timeout: op="run" exceeded 30s');
    });

    await expect(store.reconcileRenamedBuiltinGhostCards('owner')).rejects.toThrow('timeout');
    expect((await store.getGhostCard('old', db))?.ghostId).toBe('cindy-mivo');

    await store.reconcileRenamedBuiltinGhostCards('owner');
    expect((await store.getGhostCard('old', db))?.ghostId).toBe('xd-mivo');
  });

  it.each(['_ns__acme__helper', '_archive_helper'])('drains queued inserts before reassigning live and historical actions: %s', async (target) => {
    let releaseWrite!: () => void;
    let now = 1_000_000;
    const pending = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const svc = new GhostCardService({
      hasCardSlot: () => true,
      sanitize: (html) => ({ ok: true, html }),
      persist: async (card) => { await pending; await store.upsertGhostCard(card, db); },
      broadcast: vi.fn(),
      now: () => now,
    });
    svc.registerCall('old', { ghostId: 'helper', toolUseId: null, sessionId: 'org-session' });
    expect(svc.handleCardUpdate('helper', { type: 'card-update', callId: 'old', html: '<p>org</p>' }).accepted).toBe(true);
    svc.finalizeCall('old');

    const reassign = vi.fn(() => store.reassignGhostCards('helper', target, db));
    const relocation = svc.relocateGhost('helper', target).then(reassign);
    await Promise.resolve();
    expect(reassign).not.toHaveBeenCalled();
    releaseWrite();
    await relocation;
    expect(await store.getGhostCard('old', db)).toEqual(expect.objectContaining({ ghostId: target, sessionId: 'org-session' }));
    await svc.relocateGhost('helper', target);
    await store.reassignGhostCards('helper', target, db);

    const archived = target.startsWith('_archive');
    const sendToGhost = vi.fn();
    const issueUserActionToken = vi.fn(() => 'user-action-token');
    const dispatcher = new GhostCardActionDispatcher({
      resolveLiveInfo: (callId) => svc.callInfoOf(callId),
      resolvePersistedCard: (callId) => store.getGhostCard(callId, db),
      reopenForAction: (callId, info) => svc.reopenForAction(callId, info),
      getGhost: (ghostId) => ghostId === 'helper' || (!archived && ghostId === target)
        ? { manifest: { id: 'helper', card: {} }, namespace: ghostId === target ? 'acme' : null, enabled: true } as InstalledGhost : null,
      isRunning: () => true,
      wake: async () => {},
      sendToGhost,
      issueUserActionToken,
      now: () => now,
    });
    for (const historical of [false, true]) {
      if (historical) {
        now += GHOST_CARD_REOPEN_WINDOW_MS + 31_000;
        svc.registerCall('root', { ghostId: 'helper', toolUseId: null, sessionId: 'root-session' });
        expect(svc.callInfoOf('old')).toBeNull();
      }
      expect(await dispatcher.dispatch('old', 'retry', 'org prompt')).toEqual(
        archived ? { ok: false, reason: 'ghost-unavailable' } : { ok: true },
      );
    }
    if (archived) {
      expect(sendToGhost).not.toHaveBeenCalled();
      expect(issueUserActionToken).not.toHaveBeenCalled();
    } else {
      expect(sendToGhost.mock.calls.map(([ghostId]) => ghostId)).toEqual([target, target]);
      expect(sendToGhost).toHaveBeenCalledWith(target, expect.objectContaining({ sessionId: 'org-session', prompt: 'org prompt' }));
      expect(issueUserActionToken.mock.calls).toEqual([[target, 'org-session'], [target, 'org-session']]);
    }
    await svc.relocateGhost(target, 'helper');
    await store.reassignGhostCards(target, 'helper', db);
    expect(await store.getGhostCard('old', db)).toEqual(expect.objectContaining({ ghostId: 'helper', sessionId: 'org-session', html: '<p>org</p>' }));
  });

  it('upsert 幂等:同 callId 二次写入覆盖为最新版本', async () => {
    await store.upsertGhostCard(row('c1', { sessionId: 's', html: '<p>过程</p>' }), db);
    await store.upsertGhostCard(row('c1', { sessionId: 's', html: '<p>终版</p>', height: 400, updatedAt: 2000 }), db);
    const got = await store.getGhostCard('c1', db);
    expect(got).toEqual({ callId: 'c1', ghostId: 'g1', sessionId: 's', html: '<p>终版</p>', height: 400, v: 1, updatedAt: 2000 });
    expect(await store.listGhostCardsBySession('s', db)).toEqual([got]);
  });

  it('取件:无卡返回 null', async () => {
    expect(await store.getGhostCard('nope', db)).toBeNull();
  });

  it('GC:超上限按 updatedAt 淘汰最旧', async () => {
    const total = store.GHOST_CARDS_MAX_ROWS + 3;
    for (let i = 0; i < total; i++) {
      await store.upsertGhostCard(row(`c${i}`, { updatedAt: i }), db);
    }
    const pruned = await store.pruneGhostCards(db);
    expect(pruned).toBeGreaterThanOrEqual(0);
    expect(await store.getGhostCard('c0', db)).toBeNull();
    expect(await store.getGhostCard(`c${total - 1}`, db)).not.toBeNull();
  });
  it('权威实测高写回:已有行更新,行不存在静默不造卡', async () => {
    await store.upsertGhostCard(row('c1', { height: 500 }), db);
    await store.updateGhostCardHeight('c1', 613, db);
    expect((await store.getGhostCard('c1', db))?.height).toBe(613);
    await store.updateGhostCardHeight('ghost-town', 300, db);
    expect(await store.getGhostCard('ghost-town', db)).toBeNull();
  });
});
