import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Session, TurnDispatchRejectedError, TurnDispatchUnconfirmedError, type AgentEvent, type AgentSessionHandle } from '@cindy/maker-core';
import { beginAppSessionBoundary, commitVolatileAppSession, getActiveAppSession } from '../../appSessionState.js';
import { handleDesktopSilentStopTurnEnd } from '../../maker-ipc/silentStopTurnEnd.desktop.js';
import { ProductTurnWallClockTracker } from '../../maker-ipc/turnWallClock.js';
import { SILENT_STOP_RESUME_BUDGET, SilentStopAutoResumeGuard } from '../../maker-ipc/silentStopAutoResume.js';
import { SilentStopTurnLeaseGate } from '../../maker-ipc/sessionTurnLease.js';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { DESKTOP_TASK_LIST_SESSION_SOURCES } from '../../../shared/sessionSource.js';

import type { DbClient } from '../client/DbClient.js';
import type { DbTransport } from '../client/DbTransport.js';
import { createDrizzleProxy } from '../client/drizzleProxy.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../client/current.js';
import * as schema from '../schema.js';
import { listErrorTailPendingRows } from '../sessionActiveTurn.js';
import { createMessagePersistence } from '../../messagePersistBroadcaster.js';
import { AutoResumeBookkeeping } from '../../maker-ipc/autoResumeBookkeeping.js';
import { latestMessageText } from '../latestMessageText.js';

type SilentStopTestPorts = Parameters<typeof handleDesktopSilentStopTurnEnd>[4];

const feature = vi.hoisted(() => ({ enabled: false }));
vi.mock('@cindy/maker-shared/cindy-make-feature', async (importOriginal) => ({
  ...await importOriginal<typeof import('@cindy/maker-shared/cindy-make-feature')>(),
  get CINDY_MAKE_ENABLED() { return feature.enabled; },
}));

describe('sessionActiveTurn', () => {
  let currentClient: DbClient | null = null;
  let rawDb: Database.Database | null = null;

  afterEach(async () => {
    feature.enabled = false;
    const { _resetSessionActiveTurnStateForTests } = await import('../sessionActiveTurn.js');
    _resetSessionActiveTurnStateForTests();
    vi.restoreAllMocks();
    if (currentClient) {
      clearCurrentDbClient(currentClient);
      currentClient = null;
    }
    rawDb?.close();
    rawDb = null;
  });

  function createTestDbClient(filename = ':memory:', reopen = false, userId = 'test-user'): DbClient {
    const dbHandle = new Database(filename);
    rawDb = dbHandle;
    if (!reopen) dbHandle.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT 'New Maker',
        status TEXT NOT NULL DEFAULT 'active',
        source TEXT NOT NULL DEFAULT 'desktop',
        cleared_at INTEGER,
        hidden_at INTEGER,
        active_turn_started_at INTEGER,
        active_turn_pid INTEGER,
        last_turn_ended_at INTEGER,
        last_turn_inbox_policy TEXT,
        last_activity_at INTEGER,
        inbox_handled_at INTEGER,
        list_preview TEXT,
        list_preview_role TEXT,
        list_message_count INTEGER,
        context_tokens INTEGER DEFAULT 0,
        context_window INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_use_id TEXT,
        agent_meta TEXT,
        created_at INTEGER NOT NULL,
        rewind_at INTEGER
      );
      CREATE UNIQUE INDEX uniq_messages_session_client ON messages (session_id, client_id);
      CREATE INDEX idx_messages_session_created ON messages (session_id, created_at);
      CREATE INDEX idx_messages_created_at ON messages (created_at, id);
      CREATE INDEX idx_messages_rewind_at ON messages (rewind_at);
      CREATE INDEX idx_messages_active_error_tail ON messages (session_id, created_at)
        WHERE role = 'error' AND rewind_at IS NULL;

      CREATE TABLE bot_profiles (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'active'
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
    `);
    const db = drizzle(dbHandle, { schema });
    const client: DbClient = {
      query: async <T = unknown>(sql: string, params: unknown[] = []) =>
        dbHandle.prepare(sql).all(...params) as T[],
      queryOne: async <T = unknown>(sql: string, params: unknown[] = []) =>
        dbHandle.prepare(sql).get(...params) as T | undefined,
      exec: async (sql, params = []) => dbHandle.prepare(sql).run(...params),
      tx: async () => {
        throw new Error('tx is not used by this test');
      },
      drizzle: db,
      vecAvailable: false,
      dispose: async () => {},
    };
    currentClient = client;
    setCurrentDbClient(client, userId);
    return client;
  }

  async function seedSession(
    client: DbClient,
    id: string,
    patch: {
      status?: string;
      startedAt?: number | null;
      endedAt?: number | null;
      clearedAt?: number | null;
      source?: string;
    } = {},
  ): Promise<void> {
    const now = Date.now();
    await client.exec(
      'INSERT INTO sessions (id, title, status, source, active_turn_started_at, last_turn_ended_at, cleared_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        id,
        id,
        patch.status ?? 'active',
        patch.source ?? 'desktop',
        patch.startedAt ?? null,
        patch.endedAt ?? null,
        patch.clearedAt ?? null,
        now,
        now,
      ],
    );
  }

  async function readMarks(client: DbClient, id: string) {
    return client.queryOne<{ active_turn_started_at: number | null; last_turn_ended_at: number | null }>(
      'SELECT active_turn_started_at, last_turn_ended_at FROM sessions WHERE id = ?',
      [id],
    );
  }

  it('markSessionTurnStarted / markSessionTurnEnded write the two timestamps', async () => {
    const { markSessionTurnStarted, markSessionTurnEnded, getSessionNotificationTurnSignal, drainSessionActiveTurnWrites } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-1');

    markSessionTurnStarted('s-1');
    const firstSignal = getSessionNotificationTurnSignal('s-1');
    expect(firstSignal?.id).toMatch(/^signal:\d+$/);
    expect(firstSignal?.ended).toBe(false);
    await vi.waitFor(async () => {
      expect((await readMarks(client, 's-1'))?.active_turn_started_at).toBeTypeOf('number');
    });

    markSessionTurnEnded('s-1');
    expect(getSessionNotificationTurnSignal('s-1')?.id).toBe(firstSignal?.id);
    expect(getSessionNotificationTurnSignal('s-1')?.ended).toBe(true);
    expect(getSessionNotificationTurnSignal('s-1')?.fallbackEventId).toMatch(/^turn:\d+:\d+:signal-\d+$/);
    await vi.waitFor(async () => {
      const row = await readMarks(client, 's-1');
      expect(row?.last_turn_ended_at).toBeTypeOf('number');
      expect(row!.last_turn_ended_at!).toBeGreaterThanOrEqual(row!.active_turn_started_at!);
    });
    markSessionTurnStarted('s-1');
    expect(getSessionNotificationTurnSignal('s-1')?.id).not.toBe(firstSignal?.id);
    expect(getSessionNotificationTurnSignal('s-1')?.ended).toBe(false);
    await drainSessionActiveTurnWrites('s-1');
  });

  it('per-session write chain keeps started/ended landing order for very short turns', async () => {
    const { markSessionTurnStarted, markSessionTurnEnded } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-short');

    markSessionTurnStarted('s-short');
    markSessionTurnEnded('s-short');
    await vi.waitFor(async () => {
      const row = await readMarks(client, 's-short');
      expect(row?.active_turn_started_at).toBeTypeOf('number');
      expect(row?.last_turn_ended_at).toBeTypeOf('number');
    });
    const row = await readMarks(client, 's-short');
    expect(row!.last_turn_ended_at!).toBeGreaterThanOrEqual(row!.active_turn_started_at!);
  });

  it('queued turn markers retain their database across an owner switch', async () => {
    const { markSessionTurnStarted, markSessionTurnEndedAfterBarrier, drainSessionActiveTurnWrites } =
      await import('../sessionActiveTurn.js');
    const first = createTestDbClient();
    const firstHandle = rawDb!;
    await seedSession(first, 'same-id');
    const second = createTestDbClient();
    await seedSession(second, 'same-id');
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    try {
      setCurrentDbClient(first, 'first-user');
      markSessionTurnStarted('same-id');
      markSessionTurnEndedAfterBarrier('same-id', barrier);
      setCurrentDbClient(second, 'second-user');
      release();
      await barrier;
      await drainSessionActiveTurnWrites('same-id');
      const other = await readMarks(second, 'same-id');
      expect(other?.active_turn_started_at).toBeNull();
      expect(other?.last_turn_ended_at).toBeNull();
      expect((await readMarks(first, 'same-id'))?.active_turn_started_at).toBeTypeOf('number');
      expect((await readMarks(first, 'same-id'))?.last_turn_ended_at).toBeTypeOf('number');
    } finally { firstHandle.close(); }
  });

  it('drains the queued turn markers before a completion reader uses them', async () => {
    const { markSessionTurnStarted, markSessionTurnEnded, drainSessionActiveTurnWrites } =
      await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-notification');

    markSessionTurnStarted('s-notification');
    markSessionTurnEnded('s-notification');
    await drainSessionActiveTurnWrites('s-notification');

    const row = await readMarks(client, 's-notification');
    expect(row?.active_turn_started_at).toBeTypeOf('number');
    expect(row?.last_turn_ended_at).toBeGreaterThanOrEqual(row!.active_turn_started_at!);
  });

  it('keeps the first completion through duplicate terminal and idle close writes, then completes a new turn', async () => {
    const { markSessionTurnStarted, markSessionTurnEnded, markSessionTurnEndedAfterBarrier,
      drainSessionActiveTurnWrites } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    const firstEnd = Date.now() - 10000;
    await seedSession(client, 's-idle-close', { startedAt: firstEnd - 2000, endedAt: firstEnd });
    markSessionTurnEnded('s-idle-close');
    markSessionTurnEndedAfterBarrier('s-idle-close', Promise.resolve());
    await Promise.resolve();
    await drainSessionActiveTurnWrites('s-idle-close');
    expect((await readMarks(client, 's-idle-close'))?.last_turn_ended_at).toBe(firstEnd);
    markSessionTurnStarted('s-idle-close');
    markSessionTurnEnded('s-idle-close');
    await drainSessionActiveTurnWrites('s-idle-close');
    const next = await readMarks(client, 's-idle-close');
    expect(next?.last_turn_ended_at).toBeGreaterThan(firstEnd);
    expect(next?.last_turn_ended_at).toBeGreaterThanOrEqual(next!.active_turn_started_at!);
  });

  it('keeps a completion captured before a pending barrier when idle close overtakes it', async () => {
    const { markSessionTurnStarted, markSessionTurnEnded, markSessionTurnEndedAfterBarrier,
      drainSessionActiveTurnWrites } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-barrier-close');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10000);
    markSessionTurnStarted('s-barrier-close');
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    clock.mockReturnValue(12000);
    markSessionTurnEndedAfterBarrier('s-barrier-close', barrier);
    clock.mockReturnValue(20000);
    markSessionTurnEnded('s-barrier-close');
    await drainSessionActiveTurnWrites('s-barrier-close');
    expect((await readMarks(client, 's-barrier-close'))?.last_turn_ended_at).toBe(12000);
    release();
    await barrier;
    await drainSessionActiveTurnWrites('s-barrier-close');
    expect((await readMarks(client, 's-barrier-close'))?.last_turn_ended_at).toBe(12000);
  });

  it('markSessionTurnEnded honors endedAtOverride so deferred writes keep the frozen timestamp', async () => {
    const { markSessionTurnStarted, markSessionTurnEnded } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-deferred');

    const frozenEndedAt = Date.now() - 60_000;
    markSessionTurnStarted('s-deferred');
    markSessionTurnEnded('s-deferred', frozenEndedAt);
    await vi.waitFor(async () => {
      expect((await readMarks(client, 's-deferred'))?.last_turn_ended_at).toBe(frozenEndedAt);
    });
    const row = await readMarks(client, 's-deferred');
    expect(row!.active_turn_started_at!).toBeGreaterThan(row!.last_turn_ended_at!);
  });

  it('markSessionTurnEnded never rewinds a newer ended timestamp (MAX guard)', async () => {
    const { markSessionTurnEnded } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    const newerEndedAt = Date.now() - 1000;
    await seedSession(client, 's-max-guard', { startedAt: newerEndedAt - 500, endedAt: newerEndedAt });

    markSessionTurnEnded('s-max-guard', newerEndedAt - 60_000);
    await new Promise((r) => setTimeout(r, 20));
    expect((await readMarks(client, 's-max-guard'))?.last_turn_ended_at).toBe(newerEndedAt);
  });

  it('ackSessionTurnEndedDurable resolves only after the write landed (no waitFor needed)', async () => {
    const { markSessionTurnStarted, ackSessionTurnEndedDurable } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-durable-ack');
    markSessionTurnStarted('s-durable-ack');

    const endedAt = await ackSessionTurnEndedDurable('s-durable-ack');
    const row = await readMarks(client, 's-durable-ack');
    expect(row?.last_turn_ended_at).toBe(endedAt);
    expect(row!.last_turn_ended_at!).toBeGreaterThanOrEqual(row!.active_turn_started_at!);
  });

  it('markSessionTurnEndedDurable confirms the write through the worker-backed drizzle proxy', async () => {
    const { markSessionTurnStarted, markSessionTurnEndedDurable } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    const transport: Pick<DbTransport, 'send'> = {
      async send<R>(op: string, args: unknown): Promise<R> {
        const { sql, params } = args as { sql: string; params: unknown[] };
        const statement = rawDb!.prepare(sql);
        if (op === 'run') return statement.run(...params) as R;
        if (op === 'rawAll') return statement.raw().all(...params) as R;
        if (op === 'rawGet') return statement.raw().get(...params) as R;
        throw new Error(`unexpected op ${op}`);
      },
    };
    client.drizzle = createDrizzleProxy(transport) as DbClient['drizzle'];
    await seedSession(client, 's-proxy-durable');
    markSessionTurnStarted('s-proxy-durable');

    await expect(markSessionTurnEndedDurable('s-proxy-durable', Date.now(), () => undefined)).resolves.toBe(true);
    const row = await readMarks(client, 's-proxy-durable');
    expect(row?.last_turn_ended_at).not.toBeNull();
    expect(row!.last_turn_ended_at!).toBeGreaterThanOrEqual(row!.active_turn_started_at!);
  });

  it('ackSessionTurnEndedDurable preserves a pre-dispatch override below a newer turn start', async () => {
    const { markSessionTurnStarted, ackSessionTurnEndedDurable } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    const ackAt = Date.now() - 1_000;
    await seedSession(client, 's-pre-dispatch-ack', { startedAt: ackAt - 1_000 });

    markSessionTurnStarted('s-pre-dispatch-ack');
    const endedAt = await ackSessionTurnEndedDurable('s-pre-dispatch-ack', ackAt);
    const row = await readMarks(client, 's-pre-dispatch-ack');

    expect(endedAt).toBe(ackAt);
    expect(row?.last_turn_ended_at).toBe(ackAt);
    expect(row!.active_turn_started_at!).toBeGreaterThan(row!.last_turn_ended_at!);
  });

  it('markSessionTurnEndedAfterBarrier survives a freeze raised while the barrier is pending', async () => {
    const { markSessionTurnStarted, markSessionTurnEndedAfterBarrier, freezeSessionActiveTurnMarkers } =
      await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-barrier-freeze');
    markSessionTurnStarted('s-barrier-freeze');

    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((r) => { releaseBarrier = r; });
    markSessionTurnEndedAfterBarrier('s-barrier-freeze', barrier);
    freezeSessionActiveTurnMarkers();
    releaseBarrier();
    await vi.waitFor(async () => {
      const row = await readMarks(client, 's-barrier-freeze');
      expect(row?.last_turn_ended_at).toBeTypeOf('number');
      expect(row!.last_turn_ended_at!).toBeGreaterThanOrEqual(row!.active_turn_started_at!);
    });
  });

  it('markSessionTurnEndedAfterBarrier is a no-op when already frozen at call time', async () => {
    const { markSessionTurnStarted, markSessionTurnEndedAfterBarrier, freezeSessionActiveTurnMarkers } =
      await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-barrier-frozen');
    markSessionTurnStarted('s-barrier-frozen');
    await vi.waitFor(async () => {
      expect((await readMarks(client, 's-barrier-frozen'))?.active_turn_started_at).toBeTypeOf('number');
    });

    freezeSessionActiveTurnMarkers();
    markSessionTurnEndedAfterBarrier('s-barrier-frozen', Promise.resolve());
    await new Promise((r) => setTimeout(r, 20));
    expect((await readMarks(client, 's-barrier-frozen'))?.last_turn_ended_at).toBeNull();
  });

  it('markSessionTurnEndedAfterBarrier ignores a stale barrier when a newer turn starts before it resolves', async () => {
    const {
      markSessionTurnStarted,
      markSessionTurnEndedAfterBarrier,
      drainSessionActiveTurnWrites,
    } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-barrier-superseded');
    await seedSession(client, 's-barrier-restored', { startedAt: 40_000 });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(50_000);
    try {
      markSessionTurnStarted('s-barrier-superseded');
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });
      markSessionTurnEndedAfterBarrier('s-barrier-superseded', barrier);
      markSessionTurnStarted('s-barrier-superseded');
      releaseBarrier();
      await barrier;
      await drainSessionActiveTurnWrites('s-barrier-superseded');
      const row = await readMarks(client, 's-barrier-superseded');
      expect(row?.active_turn_started_at).toBe(50_000);
      expect(row?.last_turn_ended_at).toBeNull();

      let releaseRestoredBarrier!: () => void;
      const restoredBarrier = new Promise<void>((resolve) => { releaseRestoredBarrier = resolve; });
      markSessionTurnEndedAfterBarrier('s-barrier-restored', restoredBarrier);
      markSessionTurnStarted('s-barrier-restored');
      releaseRestoredBarrier();
      await restoredBarrier;
      await drainSessionActiveTurnWrites('s-barrier-restored');
      const restoredRow = await readMarks(client, 's-barrier-restored');
      expect(restoredRow?.active_turn_started_at).toBe(50_000);
      expect(restoredRow?.last_turn_ended_at).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it('quit freeze blocks new ended writes so a graceful quit mid-turn still counts as interrupted', async () => {
    const { markSessionTurnStarted, markSessionTurnEnded, freezeSessionActiveTurnMarkers } =
      await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-quit');

    markSessionTurnStarted('s-quit');
    await vi.waitFor(async () => {
      expect((await readMarks(client, 's-quit'))?.active_turn_started_at).toBeTypeOf('number');
    });

    freezeSessionActiveTurnMarkers();
    markSessionTurnEnded('s-quit');
    await new Promise((r) => setTimeout(r, 20));

    const row = await readMarks(client, 's-quit');
    expect(row?.last_turn_ended_at).toBeNull();
    expect(row!.active_turn_started_at!).toBeGreaterThan(0);
  });

  it('owner-boundary suppression blocks ended writes while held and restores them after release', async () => {
    const { markSessionTurnStarted, markSessionTurnEnded, beginSessionTurnEndedSuppression } =
      await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-owner-boundary');

    markSessionTurnStarted('s-owner-boundary');
    await vi.waitFor(async () => {
      expect((await readMarks(client, 's-owner-boundary'))?.active_turn_started_at).toBeTypeOf(
        'number',
      );
    });

    const release = beginSessionTurnEndedSuppression();
    markSessionTurnEnded('s-owner-boundary');
    await new Promise((r) => setTimeout(r, 20));
    expect((await readMarks(client, 's-owner-boundary'))?.last_turn_ended_at).toBeNull();

    release();
    markSessionTurnEnded('s-owner-boundary');
    await vi.waitFor(async () => {
      const row = await readMarks(client, 's-owner-boundary');
      expect(row?.last_turn_ended_at).toBeTypeOf('number');
      expect(row!.last_turn_ended_at!).toBeGreaterThanOrEqual(row!.active_turn_started_at!);
    });
  });

  it('owner-boundary suppression release is idempotent and reentrant holds stack', async () => {
    const { markSessionTurnEnded, beginSessionTurnEndedSuppression } =
      await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    const startedAt = Date.now() - 1_000;
    await seedSession(client, 's-owner-reentrant', { startedAt });

    const releaseA = beginSessionTurnEndedSuppression();
    const releaseB = beginSessionTurnEndedSuppression();
    releaseA();
    releaseA();
    markSessionTurnEnded('s-owner-reentrant');
    await new Promise((r) => setTimeout(r, 20));
    expect((await readMarks(client, 's-owner-reentrant'))?.last_turn_ended_at).toBeNull();

    releaseB();
    markSessionTurnEnded('s-owner-reentrant');
    await vi.waitFor(async () => {
      expect((await readMarks(client, 's-owner-reentrant'))?.last_turn_ended_at).toBeTypeOf('number');
    });
  });

  it('owner-boundary suppression also blocks barrier ended writes at call time', async () => {
    const {
      markSessionTurnStarted,
      markSessionTurnEndedAfterBarrier,
      beginSessionTurnEndedSuppression,
    } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-owner-barrier');
    markSessionTurnStarted('s-owner-barrier');
    await vi.waitFor(async () => {
      expect((await readMarks(client, 's-owner-barrier'))?.active_turn_started_at).toBeTypeOf('number');
    });

    const release = beginSessionTurnEndedSuppression();
    markSessionTurnEndedAfterBarrier('s-owner-barrier', Promise.resolve());
    await new Promise((r) => setTimeout(r, 20));
    expect((await readMarks(client, 's-owner-barrier'))?.last_turn_ended_at).toBeNull();
    release();
  });

  it('ended write notifies the injected listener with the effective DB value', async () => {
    const { markSessionTurnStarted, markSessionTurnEnded, setOnSessionTurnEndedPersisted } =
      await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-notify');
    const notified = vi.fn();
    setOnSessionTurnEndedPersisted(notified);

    markSessionTurnStarted('s-notify');
    markSessionTurnEnded('s-notify');
    await vi.waitFor(() => expect(notified).toHaveBeenCalledOnce());
    const row = await readMarks(client, 's-notify');
    expect(notified).toHaveBeenCalledWith('s-notify', {
      activeTurnStartedAt: row!.active_turn_started_at,
      lastTurnEndedAt: row!.last_turn_ended_at,
      lastTurnInboxPolicy: null,
    }, undefined);
  });

  it('persists the last turn inbox policy, notifies only on change, and carries it on the turn-ended patch', async () => {
    const {
      drainSessionActiveTurnWrites, markSessionTurnEnded, markSessionTurnStarted, recordSessionTurnInboxPolicy,
      setOnSessionTurnEndedPersisted,
    } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-policy');
    const patches: unknown[] = [];
    setOnSessionTurnEndedPersisted((_sid, patch) => patches.push(patch));

    markSessionTurnStarted('s-policy');
    void recordSessionTurnInboxPolicy('s-policy', 'silent');
    markSessionTurnEnded('s-policy');
    await drainSessionActiveTurnWrites('s-policy');
    await recordSessionTurnInboxPolicy('s-policy', 'silent');
    const row = await client.queryOne<{ last_turn_inbox_policy: string | null; last_turn_ended_at: number }>(
      'SELECT last_turn_inbox_policy, last_turn_ended_at FROM sessions WHERE id = ?', ['s-policy'],
    );
    expect(row?.last_turn_inbox_policy).toBe('silent');
    expect(patches).toEqual([
      { lastTurnInboxPolicy: 'silent' },
      { activeTurnStartedAt: expect.any(Number), lastTurnEndedAt: row!.last_turn_ended_at, lastTurnInboxPolicy: 'silent' },
    ]);

    await recordSessionTurnInboxPolicy('s-policy', null);
    expect(patches).toHaveLength(3);
    expect(patches[2]).toEqual({ lastTurnInboxPolicy: null });
    expect((await client.queryOne<{ p: string | null }>(
      'SELECT last_turn_inbox_policy AS p FROM sessions WHERE id = ?', ['s-policy'],
    ))?.p).toBeNull();
  });

  it('marks a reply already delivered elsewhere as handled so it stays out of Pending until new activity', async () => {
    const { recordSessionTurnDeliveredElsewhere, recordSessionTurnInboxPolicy, setOnSessionTurnEndedPersisted } =
      await import('../sessionActiveTurn.js');
    const { parseTurnInboxPolicy, taskInboxSection } = await import('@cindy/maker-shared/live-task-priority');
    const client = createTestDbClient();
    await seedSession(client, 's-group-reply');
    const deliveredAt = Date.now() - 1_000;
    const section = async () => {
      const row = await client.queryOne<{ p: string | null; h: number | null; a: number | null }>(
        'SELECT last_turn_inbox_policy AS p, inbox_handled_at AS h, last_activity_at AS a FROM sessions WHERE id = ?',
        ['s-group-reply'],
      );
      const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());
      return taskInboxSection({
        status: 'active', inboxHandledAt: iso(row!.h), lastActivityAt: iso(row!.a),
        lastTurnInboxPolicy: parseTurnInboxPolicy(row!.p),
      }, { running: false, waiting: false }, Date.now());
    };
    await client.exec('UPDATE sessions SET last_activity_at = ? WHERE id = ?', [deliveredAt, 's-group-reply']);
    const patches: unknown[] = [];
    setOnSessionTurnEndedPersisted((_sid, patch) => patches.push(patch));

    await recordSessionTurnInboxPolicy('s-group-reply', 'silent');
    expect(await section()).toBe('inbox');
    await recordSessionTurnDeliveredElsewhere('s-group-reply', deliveredAt + 1);
    expect(await section()).toBeNull();
    expect(patches.at(-1)).toEqual({
      lastTurnInboxPolicy: 'silent', inboxHandledAt: new Date(deliveredAt + 1).toISOString(),
    });

    await client.exec('UPDATE sessions SET last_activity_at = ? WHERE id = ?', [deliveredAt + 2, 's-group-reply']);
    expect(await section()).toBe('inbox');
  });

  it('does not silence a newer completed turn when an older group reply finishes settling late', async () => {
    const { recordSessionTurnDeliveredElsewhere, setOnSessionTurnEndedPersisted } =
      await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-stale-group-reply');
    const t1 = Date.now() - 2_000;
    const t2 = t1 + 500;
    await client.exec(
      `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
       VALUES (?, ?, ?, 'user', 'turn 1', ?),
              (?, ?, ?, 'assistant', 'reply 1', ?),
              (?, ?, ?, 'user', 'turn 2', ?),
              (?, ?, ?, 'assistant', 'reply 2', ?)`,
      [
        'm-u1', 'cid-u1', 's-stale-group-reply', t1,
        'm-a1', 'cid-a1', 's-stale-group-reply', t1 + 10,
        'm-u2', 'cid-u2', 's-stale-group-reply', t2,
        'm-a2', 'cid-a2', 's-stale-group-reply', t2 + 10,
      ],
    );
    await client.exec(
      'UPDATE sessions SET last_turn_inbox_policy = NULL, inbox_handled_at = NULL, last_activity_at = ? WHERE id = ?',
      [t2 + 10, 's-stale-group-reply'],
    );
    const patches: unknown[] = [];
    setOnSessionTurnEndedPersisted((_sid, patch) => patches.push(patch));

    const staleRecorded = await recordSessionTurnDeliveredElsewhere('s-stale-group-reply', t2 + 100, {
      clientIds: ['cid-u1'],
      resultMessageClientId: 'cid-a1',
      settledAt: t1 + 20,
    });
    expect(staleRecorded).toBe(false);
    expect(patches).toHaveLength(0);
    const afterStale = await client.queryOne<{ p: string | null; h: number | null }>(
      'SELECT last_turn_inbox_policy AS p, inbox_handled_at AS h FROM sessions WHERE id = ?',
      ['s-stale-group-reply'],
    );
    expect(afterStale).toEqual({ p: null, h: null });

    const latestRecorded = await recordSessionTurnDeliveredElsewhere('s-stale-group-reply', t2 + 200, {
      clientIds: ['cid-u2'],
      resultMessageClientId: 'cid-a2',
      settledAt: t2 + 20,
    });
    expect(latestRecorded).toBe(true);
    expect(patches).toHaveLength(1);
    const afterLatest = await client.queryOne<{ p: string | null; h: number | null }>(
      'SELECT last_turn_inbox_policy AS p, inbox_handled_at AS h FROM sessions WHERE id = ?',
      ['s-stale-group-reply'],
    );
    expect(afterLatest).toEqual({ p: 'silent', h: t2 + 200 });
  });

  it('records delivery for a finished turn with retained activeTurnStartedAt and interleaved subagent messages, while rejecting active turns', async () => {
    const { recordSessionTurnDeliveredElsewhere } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-interleaved-group');
    const t1 = Date.now() - 2_000;
    await client.exec(
      `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
       VALUES (?, ?, ?, 'user', 'turn 1', ?),
              (?, ?, ?, 'assistant', 'main stream', ?),
              (?, ?, ?, 'assistant', 'subagent stream', ?)`,
      [
        'm-u1', 'cid-u1', 's-interleaved-group', t1,
        'm-main', 'cid-main', 's-interleaved-group', t1 + 10,
        'm-sub', 'cid-sub', 's-interleaved-group', t1 + 15,
      ],
    );
    await client.exec(
      'UPDATE sessions SET active_turn_started_at = ?, last_turn_ended_at = ?, last_turn_inbox_policy = NULL, inbox_handled_at = NULL WHERE id = ?',
      [t1 + 50, t1 + 20, 's-interleaved-group'],
    );

    const whileRunning = await recordSessionTurnDeliveredElsewhere('s-interleaved-group', t1 + 60, {
      clientIds: ['cid-u1'],
      resultMessageClientId: 'cid-main',
      settledAt: t1 + 20,
    });
    expect(whileRunning).toBe(false);

    await client.exec(
      'UPDATE sessions SET active_turn_started_at = ?, last_turn_ended_at = ? WHERE id = ?',
      [t1, t1 + 20, 's-interleaved-group'],
    );
    const afterFinished = await recordSessionTurnDeliveredElsewhere('s-interleaved-group', t1 + 100, {
      clientIds: ['cid-u1'],
      resultMessageClientId: 'cid-main',
      settledAt: t1 + 20,
    });
    expect(afterFinished).toBe(true);
    const row = await client.queryOne<{ p: string | null; h: number | null }>(
      'SELECT last_turn_inbox_policy AS p, inbox_handled_at AS h FROM sessions WHERE id = ?',
      ['s-interleaved-group'],
    );
    expect(row).toEqual({ p: 'silent', h: t1 + 100 });
  });

  it('accepts same-turn steering inputs and late subagent rows, while rejecting a just-started same-millisecond turn', async () => {
    const {
      markSessionTurnStarted,
      markSessionTurnEnded,
      drainSessionActiveTurnWrites,
      recordSessionTurnDeliveredElsewhere,
    } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-steer-and-samems');
    const t1 = Date.now() - 2_000;
    await client.exec(
      `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
       VALUES (?, ?, ?, 'user', 'initial', ?),
              (?, ?, ?, 'assistant', 'streamed reply', ?),
              (?, ?, ?, 'user', 'steer mid-stream', ?),
              (?, ?, ?, 'assistant', 'late background subagent', ?)`,
      [
        'm-u1', 'cid-u1', 's-steer-and-samems', t1,
        'm-main', 'cid-main', 's-steer-and-samems', t1 + 5,
        'm-steer', 'cid-steer', 's-steer-and-samems', t1 + 10,
        'm-bg', 'cid-bg', 's-steer-and-samems', t1 + 30,
      ],
    );
    await client.exec(
      'UPDATE sessions SET active_turn_started_at = ?, last_turn_ended_at = ?, last_turn_inbox_policy = NULL, inbox_handled_at = NULL WHERE id = ?',
      [t1, t1 + 20, 's-steer-and-samems'],
    );

    const accepted = await recordSessionTurnDeliveredElsewhere('s-steer-and-samems', t1 + 40, {
      clientIds: ['cid-u1', 'cid-steer'],
      resultMessageClientId: 'cid-main',
      settledAt: t1 + 20,
    });
    expect(accepted).toBe(true);

    await client.exec(
      'UPDATE sessions SET last_turn_inbox_policy = NULL, inbox_handled_at = NULL WHERE id = ?',
      ['s-steer-and-samems'],
    );
    const sameMs = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(sameMs);
    try {
      markSessionTurnStarted('s-steer-and-samems');
      markSessionTurnEnded('s-steer-and-samems');
      await drainSessionActiveTurnWrites('s-steer-and-samems');
      markSessionTurnStarted('s-steer-and-samems');
      await drainSessionActiveTurnWrites('s-steer-and-samems');
      const rejected = await recordSessionTurnDeliveredElsewhere('s-steer-and-samems', sameMs + 10, {
        clientIds: ['cid-u1', 'cid-steer'],
        resultMessageClientId: 'cid-main',
        settledAt: sameMs,
      });
      expect(rejected).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }

    const { ackSessionTurnEndedDurable } = await import('../sessionActiveTurn.js');
    const ackedAt = await ackSessionTurnEndedDurable('s-steer-and-samems');
    const afterAck = await recordSessionTurnDeliveredElsewhere('s-steer-and-samems', ackedAt + 10, {
      clientIds: ['cid-u1', 'cid-steer'],
      resultMessageClientId: 'cid-main',
      settledAt: ackedAt,
    });
    expect(afterAck).toBe(true);
  });

  it('rolls back the in-process active turn mark when start admission throws so the previous turn delivery still persists', async () => {
    const {
      markSessionTurnStartedDurable,
      recordSessionTurnDeliveredElsewhere,
    } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-admission-rollback');
    const t1 = Date.now() - 2_000;
    await client.exec(
      `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
       VALUES (?, ?, ?, 'user', 'initial', ?),
              (?, ?, ?, 'assistant', 'reply', ?)`,
      [
        'm-u1', 'cid-u1', 's-admission-rollback', t1,
        'm-main', 'cid-main', 's-admission-rollback', t1 + 5,
      ],
    );
    await client.exec(
      'UPDATE sessions SET active_turn_started_at = ?, last_turn_ended_at = ?, last_turn_inbox_policy = NULL, inbox_handled_at = NULL WHERE id = ?',
      [t1, t1 + 20, 's-admission-rollback'],
    );

    await expect(
      markSessionTurnStartedDurable('s-admission-rollback', () => {
        throw new Error('ADMISSION_REJECTED');
      }),
    ).rejects.toThrow('ADMISSION_REJECTED');

    const persisted = await recordSessionTurnDeliveredElsewhere('s-admission-rollback', t1 + 40, {
      clientIds: ['cid-u1'],
      resultMessageClientId: 'cid-main',
      settledAt: t1 + 20,
    });
    expect(persisted).toBe(true);
  });

  it('keeps a newer same-millisecond turn active when an older in-flight ackSessionTurnEndedIfUnchanged lands', async () => {
    const {
      markSessionTurnStarted,
      ackSessionTurnEndedIfUnchanged,
      drainSessionActiveTurnWrites,
      recordSessionTurnDeliveredElsewhere,
    } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-ack-interleave');
    const sameMs = Date.now();
    await client.exec(
      `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
       VALUES (?, ?, ?, 'user', 'turn-1', ?),
              (?, ?, ?, 'assistant', 'reply-1', ?)`,
      [
        'm-u1', 'cid-u1', 's-ack-interleave', sameMs - 10,
        'm-main', 'cid-main', 's-ack-interleave', sameMs - 5,
      ],
    );
    vi.spyOn(Date, 'now').mockReturnValue(sameMs);
    try {
      markSessionTurnStarted('s-ack-interleave');
      await drainSessionActiveTurnWrites('s-ack-interleave');

      const oldAck = ackSessionTurnEndedIfUnchanged('s-ack-interleave', sameMs);
      markSessionTurnStarted('s-ack-interleave');
      expect(await oldAck).toBe(true);
      await drainSessionActiveTurnWrites('s-ack-interleave');

      const miswritten = await recordSessionTurnDeliveredElsewhere('s-ack-interleave', sameMs, {
        clientIds: ['cid-u1'],
        resultMessageClientId: 'cid-main',
        settledAt: sameMs,
      });
      expect(miswritten).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('freezes the notify context before an async barrier settles', async () => {
    const { markSessionTurnEndedAfterBarrier, setOnSessionTurnEndedPersisted } =
      await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-notify-owner');
    let currentOwner = 'owner-a';
    const notifiedOwners: unknown[] = [];
    setOnSessionTurnEndedPersisted(
      (_sid, _patch, context) => notifiedOwners.push(context),
      () => currentOwner,
    );

    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    markSessionTurnEndedAfterBarrier('s-notify-owner', barrier);
    currentOwner = 'owner-b';
    releaseBarrier();

    await vi.waitFor(() => expect(notifiedOwners).toEqual(['owner-a']));
  });

  it('notify carries the read-back MAX-guarded value, never a stale rewind', async () => {
    const { markSessionTurnEnded, setOnSessionTurnEndedPersisted } =
      await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    const newerEndedAt = Date.now() - 1000;
    await seedSession(client, 's-notify-max', { startedAt: newerEndedAt - 500, endedAt: newerEndedAt });
    const notified: number[] = [];
    setOnSessionTurnEndedPersisted((_sid, patch) => { if ('lastTurnEndedAt' in patch) notified.push(patch.lastTurnEndedAt); });

    markSessionTurnEnded('s-notify-max', newerEndedAt - 60_000);
    await vi.waitFor(() => expect(notified.length).toBe(1));
    expect(notified[0]).toBe(newerEndedAt);
  });

  it('a throwing listener does not break the write chain or the DB write', async () => {
    const { markSessionTurnEnded, setOnSessionTurnEndedPersisted } =
      await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-notify-throw');
    let calls = 0;
    setOnSessionTurnEndedPersisted(() => {
      calls += 1;
      throw new Error('listener boom');
    });

    markSessionTurnEnded('s-notify-throw');
    await vi.waitFor(async () => {
      expect((await readMarks(client, 's-notify-throw'))?.last_turn_ended_at).toBeTypeOf('number');
    });
    markSessionTurnEnded('s-notify-throw');
    await vi.waitFor(() => expect(calls).toBe(2));
  });

  it('ackSessionTurnEndedDurable fires the listener before resolving (ipc broadcast ordering)', async () => {
    const { markSessionTurnStarted, ackSessionTurnEndedDurable, setOnSessionTurnEndedPersisted } =
      await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-notify-ack');
    const notified: number[] = [];
    setOnSessionTurnEndedPersisted((_sid, patch) => { if ('lastTurnEndedAt' in patch) notified.push(patch.lastTurnEndedAt); });

    markSessionTurnStarted('s-notify-ack');
    const endedAt = await ackSessionTurnEndedDurable('s-notify-ack');
    expect(notified).toEqual([endedAt]);
  });

  async function silentContinuation({
    deferPreviousEnd = false, reject = false,
  } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'cindy-l341-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'sessions.sqlite');
    const markers = await import('../sessionActiveTurn.js');
    const id = 'continued';
    const initialOwner = getActiveAppSession();
    const owner = commitVolatileAppSession('cloud', 'test-user');
    onTestFinished(() => { commitVolatileAppSession(initialOwner.mode, initialOwner.dataOwnerId); });
    const db = createTestDbClient(file);
    await seedSession(db, id);
    const startedAt = Date.now();
    let now = startedAt;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    markers.markSessionTurnStarted(id);
    await markers.drainSessionActiveTurnWrites(id);
    now += 100;
    const oldEndedAt = now;
    let releasePreviousEnd!: () => void;
    const previousBarrier = deferPreviousEnd ? new Promise<void>((resolve) => { releasePreviousEnd = resolve; }) : Promise.resolve();
    markers.markSessionTurnEndedAfterBarrier(id, previousBarrier);
    await Promise.resolve();
    await markers.drainSessionActiveTurnWrites(id);
    now += 1500;
    const resumedAt = now;

    const gate = new SilentStopTurnLeaseGate();
    const log = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => log };
    const productClock = new ProductTurnWallClockTracker();
    productClock.start(id, startedAt);
    const settle = vi.fn(async () => {});
    const surface = vi.fn(async () => {});
    const hiddenMessage = vi.fn<SilentStopTestPorts['createDbMessage']>(async (sessionId, row) => {
      await getCurrentDbClientSnapshot()!.client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [row.clientId, row.clientId, sessionId, row.role, JSON.stringify(row.content), JSON.stringify(row.agentMeta), now],
      );
      return {} as never;
    });
    const events: AgentEvent[] = [];
    let wake: (() => void) | undefined;
    let closed = false;
    let clockResult: number | undefined;
    let sentStartedAt: number | null | undefined;
    let releaseFinalEnd!: () => void;
    const finalBarrier = new Promise<void>((resolve) => { releaseFinalEnd = resolve; });
    const send = vi.fn(async () => {
      expect(hiddenMessage.mock.calls.length).toBeGreaterThan(0);
      const row = await readMarks(getCurrentDbClientSnapshot()!.client, id);
      sentStartedAt = row?.active_turn_started_at;
      if (reject) throw new TurnDispatchRejectedError('fixture rejects without sending');
    });
    const createRuntime = () => new Session({ id, workDir: dir, agentKind: 'claude-code', capabilities: {} as never,
      handle: {
        agentKind: 'claude-code', send,
        close: async () => { closed = true; wake?.(); },
        abort: async () => {},
        setInteractionResolver: vi.fn(),
        async *events() {
          while (!closed) {
            if (events.length) yield events.shift()!;
            else await new Promise<void>((resolve) => { wake = resolve; });
          }
        },
      } as unknown as AgentSessionHandle, logger: log, turnStallMs: 0 });
    const session = createRuntime();
    onTestFinished(() => session.close());
    const emit = (event: AgentEvent) => { events.push(event); wake?.(); };
    const done = vi.fn((event: AgentEvent) => {
      clockResult = productClock.finish(id);
      markers.markSessionTurnEndedAfterBarrier(id, finalBarrier, event);
    });
    const silentDone = Promise.withResolvers<AgentEvent>();
    session.onEvent((event) => {
      if (event.type !== 'done') return;
      if ((event.data as { silentStop?: boolean })?.silentStop) {
        markers.markSessionTurnEndedAfterBarrier(id, Promise.resolve(), event);
        silentDone.resolve(event);
      } else {
        done(event);
      }
    });
    const guard = new SilentStopAutoResumeGuard({ isEnabled: () => true, now: () => now, log });
    now = startedAt;
    guard.noteUserSend(id);
    now = resumedAt;
    gate.schedule(id, session, 'lease');
    let boundSession: Session | undefined = session;
    const run = (doneAt = oldEndedAt, lease = 'lease') => handleDesktopSilentStopTurnEnd(session, doneAt, lease, undefined, {
      owner, getBoundSession: () => boundSession,
      silentStopTurnLeaseGate: gate, agentInputCoordinatorHolder: null, silentStopAutoResumeGuard: guard,
      sessionListActivityTracker: { captureContinuation: () => () => {} },
      productTurnWallClockTracker: productClock, advanceRuntimeRecoveryNotice: () => {},
      createDbMessage: hiddenMessage, settleSilentStopDone: settle, surfaceSilentStopExhaustedBanner: surface, log,
    });
    const reopen = () => {
      clearCurrentDbClient(db);
      rawDb!.close();
      markers._resetSessionActiveTurnStateForTests();
      createTestDbClient(file, true);
      markers._setBootAtMsForTests(now + 100);
      return markers.listInterruptedPendingSessionIds();
    };
    return {
      db, file, id, markers, run, reopen, hiddenMessage, settle, surface, send, productClock, log,
      hiddenRows: () => db.query("SELECT role, content, json_extract(agent_meta, '$.autoResume') AS autoResume FROM messages WHERE session_id = ?", [id]),
      failStartWrite(onWrite = () => {}) {
        const sqlite = rawDb!;
        sqlite.function('on_continuation_marker_write', () => { onWrite(); return null; });
        sqlite.exec(`
          CREATE TEMP TRIGGER reject_continuation_start BEFORE UPDATE OF active_turn_started_at ON sessions
          BEGIN
            SELECT on_continuation_marker_write();
            SELECT RAISE(ABORT, 'fixture continuation marker write failed');
          END;
        `);
      },
      reopenCurrentConnection() {
        rawDb!.close();
        return createTestDbClient(file, true);
      },
      sentStartedAt: () => sentStartedAt,
      done, silentDone, releaseFinalEnd, releasePreviousEnd,
      startedAt, oldEndedAt, resumedAt, tick: () => (now += 100),
      advance: (ms: number) => (now += ms), clockResult: () => clockResult, emit, session, guard, gate,
      unbindSession: () => { boundSession = undefined; },
      replaceBoundSession() {
        const replacement = createRuntime();
        boundSession = replacement;
        onTestFinished(() => replacement.close());
      },
    };
  }

  it.each(['quit', 'logout', 'crash'] as const)('recovers a silent continuation across %s', async (boundary) => {
    const h = await silentContinuation();
    await h.run();
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.sentStartedAt()).toBe(h.resumedAt);
    expect(h.surface).not.toHaveBeenCalled();
    h.tick();
    if (boundary === 'quit') h.markers.freezeSessionActiveTurnMarkers();
    const release = boundary === 'logout' ? h.markers.beginSessionTurnEndedSuppression() : undefined;
    if (boundary !== 'crash') h.markers.markSessionTurnEndedAfterBarrier(h.id, Promise.resolve());
    await Promise.resolve();
    await h.markers.drainSessionActiveTurnWrites(h.id);
    release?.();
    expect(await h.reopen()).toEqual([h.id]);
    if (boundary === 'logout') {
      rawDb!.close();
      commitVolatileAppSession('cloud', 'next-user');
      const other = createTestDbClient(h.file + '.other', false, 'next-user');
      await seedSession(other, h.id, { startedAt: h.startedAt, endedAt: h.oldEndedAt });
      await seedSession(other, 'next-user-interrupted', { startedAt: h.startedAt });
      expect(await h.markers.listInterruptedPendingSessionIds()).toEqual(['next-user-interrupted']);
      commitVolatileAppSession('cloud', 'test-user');
      expect(await h.reopen()).toEqual([h.id]);
    }
  });

  it('keeps the product clock and notification identity across a silent continuation and its real done', async () => {
    const h = await silentContinuation({ deferPreviousEnd: true });
    const signal = h.markers.getSessionNotificationTurnSignal(h.id);
    expect(signal?.ended).toBe(true);
    const inProvider = Promise.withResolvers<void>();
    const emitDone = Promise.withResolvers<void>();
    const recordSend = h.send.getMockImplementation()!;
    h.send.mockImplementationOnce(async () => {
      await recordSend();
      inProvider.resolve();
      await emitDone.promise;
      h.emit({ type: 'done', source: 'claude-code', data: {} } as AgentEvent);
      await vi.waitFor(() => expect(h.done).toHaveBeenCalledOnce());
    });
    const continuation = h.run();
    await Promise.race([inProvider.promise, continuation]);
    try {
      expect(h.send).toHaveBeenCalledOnce();
      expect(h.markers.getSessionNotificationTurnSignal(h.id)).toEqual(signal);
      h.releasePreviousEnd();
      await Promise.resolve();
      await h.markers.drainSessionActiveTurnWrites(h.id);
      expect((await readMarks(h.db, h.id))?.last_turn_ended_at).toBe(h.oldEndedAt);
      expect(h.markers.getSilentContinuationTiming(h.id, h.resumedAt, h.db)).toEqual({
        startedAt: h.startedAt, endedAt: h.oldEndedAt,
      });
      h.markers._setBootAtMsForTests(h.resumedAt + 1);
      expect(await h.markers.listInterruptedPendingSessionIds()).toEqual([h.id]);
      expect(h.productClock.start(h.id)).toBe(false);
      h.tick();
    } finally {
      emitDone.resolve();
      await continuation;
    }
    const doneAt = Date.now();
    expect(h.clockResult()).toBe(doneAt - h.startedAt);
    expect(h.markers.getSessionNotificationTurnSignal(h.id)).toEqual(signal);
    expect((await readMarks(h.db, h.id))?.last_turn_ended_at).toBe(h.oldEndedAt);
    h.markers.freezeSessionActiveTurnMarkers();
    h.releaseFinalEnd();
    await Promise.resolve();
    await h.markers.drainSessionActiveTurnWrites(h.id);
    expect((await readMarks(h.db, h.id))?.last_turn_ended_at).toBe(doneAt);
    expect(await h.reopen()).toEqual([]);
  });

  it('dispatches a silent continuation once when only its SQLite start marker fails', async () => {
    const h = await silentContinuation();
    const statement = vi.fn();
    h.failStartWrite(statement);
    const before = h.markers.getSessionNotificationTurnSignal(h.id);
    const patch = vi.fn();
    h.markers.setOnSessionTurnEndedPersisted(patch);
    await h.run();
    expect(statement).toHaveBeenCalledOnce();
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.sentStartedAt()).toBe(h.startedAt);
    expect(h.surface).not.toHaveBeenCalled();
    expect(h.settle).not.toHaveBeenCalled();
    expect(h.log.warn).toHaveBeenCalledExactlyOnceWith('silent-stop continuation start marker write failed', {
      sessionId: h.id, error: 'fixture continuation marker write failed',
    });
    expect(h.log.debug.mock.calls.filter(([message]) => message === 'silent-stop auto-resume granted')).toEqual([
      ['silent-stop auto-resume granted', { sessionId: h.id, budgetLeft: SILENT_STOP_RESUME_BUDGET - 1, resumeCount: 1 }],
    ]);
    expect(await h.hiddenRows()).toEqual([{ role: 'user', content: JSON.stringify('继续'), autoResume: 1 }]);
    expect(h.productClock.start(h.id)).toBe(false);
    expect(h.markers.getSessionNotificationTurnSignal(h.id)).toEqual(before);
    expect(patch).not.toHaveBeenCalled();
    h.markers._setBootAtMsForTests(h.resumedAt + 1);
    expect(await h.markers.listInterruptedPendingSessionIds()).toEqual([]);

    const doneAt = h.tick();
    h.emit({ type: 'done', source: 'claude-code', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(h.done).toHaveBeenCalledOnce());
    expect(h.clockResult()).toBe(doneAt - h.startedAt);
    expect(h.markers.getSessionNotificationTurnSignal(h.id)).toEqual(before);
    h.releaseFinalEnd();
    await Promise.resolve();
    await h.markers.drainSessionActiveTurnWrites(h.id);
    expect(patch).toHaveBeenCalledExactlyOnceWith(h.id, {
      activeTurnStartedAt: h.startedAt,
      lastTurnEndedAt: h.oldEndedAt,
      lastTurnInboxPolicy: null,
    }, undefined);
    expect(await readMarks(h.db, h.id)).toEqual({
      active_turn_started_at: h.startedAt, last_turn_ended_at: h.oldEndedAt,
    });
    expect(await h.reopen()).toEqual([]);
  });

  it.each(['quit freeze', 'logout suppression'] as const)(
    'keeps the old pair when a hidden continuation reaches the marker after %s',
    async (boundary) => {
      const h = await silentContinuation();
      const persistHidden = h.hiddenMessage.getMockImplementation()!;
      let release: (() => void) | undefined;
      h.hiddenMessage.mockImplementationOnce(async (...args) => {
        const row = await persistHidden(...args);
        if (boundary === 'quit freeze') h.markers.freezeSessionActiveTurnMarkers();
        else release = h.markers.beginSessionTurnEndedSuppression();
        return row;
      });
      try {
        await h.run();
        expect(await readMarks(h.db, h.id)).toEqual({
          active_turn_started_at: h.startedAt, last_turn_ended_at: h.oldEndedAt,
        });
        expect(h.surface).not.toHaveBeenCalled();
        expect(h.send).toHaveBeenCalledOnce();
      } finally {
        release?.();
      }
    },
  );

  it('settles an already observed real done on the admitted file while another account is installed', async () => {
    const h = await silentContinuation();
    await h.run();
    const endedAt = h.tick();
    h.emit({ type: 'done', source: 'claude-code', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(h.done).toHaveBeenCalledOnce());
    const originalHandle = rawDb!;
    onTestFinished(() => { originalHandle.close(); });
    const other = createTestDbClient(h.file + '.other', false, 'next-user');
    await seedSession(other, h.id, { startedAt: h.resumedAt, endedAt: h.oldEndedAt });
    const release = h.markers.beginSessionTurnEndedSuppression();
    commitVolatileAppSession('cloud', 'next-user');
    try {
      h.releaseFinalEnd();
      await h.markers.drainSessionActiveTurnWrites(h.id);
      expect(await readMarks(h.db, h.id)).toEqual({
        active_turn_started_at: h.resumedAt, last_turn_ended_at: endedAt,
      });
      expect(await readMarks(other, h.id)).toEqual({
        active_turn_started_at: h.resumedAt, last_turn_ended_at: h.oldEndedAt,
      });
      h.markers._setBootAtMsForTests(endedAt + 100);
      expect(await h.markers.listInterruptedPendingSessionIds()).toEqual([h.id]);
      setCurrentDbClient(h.db, 'test-user');
      commitVolatileAppSession('cloud', 'test-user');
      expect(await h.markers.listInterruptedPendingSessionIds()).toEqual([]);
    } finally {
      setCurrentDbClient(other, 'next-user');
      release();
    }
  });

  it('keeps the original dispatch during a pending account boundary', async () => {
    const h = await silentContinuation();
    const release = beginAppSessionBoundary();
    try {
      await h.run();
      expect(h.send).toHaveBeenCalledOnce();
      expect(h.surface).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });

  it('keeps the original settlement during a pending account boundary', async () => {
    const h = await silentContinuation();
    h.guard.noteSessionReset(h.id);
    const release = beginAppSessionBoundary();
    try {
      await h.run();
      expect(h.send).not.toHaveBeenCalled();
      expect(h.settle).toHaveBeenCalledExactlyOnceWith(h.id, 'skip', 'lease', h.session, 0);
      expect(await readMarks(h.db, h.id)).toEqual({
        active_turn_started_at: h.startedAt, last_turn_ended_at: h.oldEndedAt,
      });
    } finally {
      release();
    }
  });

  it('marks the replacement connection to the same account file', async () => {
    const h = await silentContinuation();
    const replacement = h.reopenCurrentConnection();
    commitVolatileAppSession('cloud', 'test-user', true);
    await h.run();
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.sentStartedAt()).toBe(h.resumedAt);
    expect(await readMarks(replacement, h.id)).toEqual({
      active_turn_started_at: h.resumedAt, last_turn_ended_at: h.oldEndedAt,
    });
    expect(await h.reopen()).toEqual([h.id]);
  });

  it('retires the projection on close only for the matching Session instance', async () => {
    const h = await silentContinuation();
    await h.run();
    h.markers.forgetSilentContinuationProjection(h.id, 'old-instance');
    expect(h.markers.getSilentContinuationTiming(h.id, h.resumedAt, h.db)).toBeDefined();
    await h.session.close();
    h.markers.forgetSilentContinuationProjection(h.id, h.session.instanceId);
    expect(h.markers.getSilentContinuationTiming(h.id, h.resumedAt, h.db)).toBeUndefined();
  });

  it('keeps the original product timing through two continuations and retires it on a new input', async () => {
    const h = await silentContinuation();
    const originalSignal = h.markers.getSessionNotificationTurnSignal(h.id);
    await h.run();
    h.guard.noteTurnStarted(h.id);
    expect(h.productClock.start(h.id)).toBe(false);
    const firstDone = h.tick();
    h.emit({ type: 'done', source: 'claude-code', data: { silentStop: true } } as AgentEvent);
    const observed = await h.silentDone.promise;
    await h.markers.drainSessionActiveTurnWrites(h.id);
    expect(await readMarks(h.db, h.id)).toEqual({
      active_turn_started_at: h.resumedAt, last_turn_ended_at: firstDone,
    });

    expect(h.gate.schedule(h.id, observed, 'lease-2')).toBe(true);
    const secondStart = h.advance(6000);
    await h.run(firstDone, 'lease-2');
    expect(h.send).toHaveBeenCalledTimes(2);
    expect((await h.hiddenRows())).toHaveLength(2);
    expect(h.markers.getSilentContinuationTiming(h.id, secondStart, h.db)).toEqual({
      startedAt: h.startedAt, endedAt: h.oldEndedAt,
    });
    expect(h.productClock.start(h.id)).toBe(false);
    const doneAt = h.tick();
    h.emit({ type: 'done', source: 'claude-code', data: {} } as AgentEvent);
    await vi.waitFor(() => expect(h.done).toHaveBeenCalledOnce());
    h.releaseFinalEnd();
    await h.markers.drainSessionActiveTurnWrites(h.id);
    expect(h.clockResult()).toBe(doneAt - h.startedAt);
    expect(h.markers.getSessionNotificationTurnSignal(h.id)).toEqual(originalSignal);

    const nextStart = h.tick();
    await h.session.send('new user input');
    h.markers.markSessionTurnStarted(h.id);
    await h.markers.drainSessionActiveTurnWrites(h.id);
    expect(h.markers.getSilentContinuationTiming(h.id, secondStart, h.db)).toBeUndefined();
    expect(h.markers.getSessionNotificationTurnSignal(h.id)?.id).not.toBe(originalSignal?.id);
    expect((await readMarks(h.db, h.id))?.active_turn_started_at).toBe(nextStart);
  });

  it('restores both original DB timestamps after a normal provider send error', async () => {
    const h = await silentContinuation();
    h.send.mockRejectedValueOnce(new Error('fixture send error after onDispatching'));
    await h.run();
    await h.markers.drainSessionActiveTurnWrites(h.id);
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.surface).toHaveBeenCalledExactlyOnceWith(h.id, 'dispatch-error');
    expect(h.settle).toHaveBeenCalledOnce();
    expect(await readMarks(h.db, h.id)).toEqual({
      active_turn_started_at: h.startedAt, last_turn_ended_at: h.oldEndedAt,
    });
  });

  it.each([
    ['started', 1], ['started', 0], ['ended', 1], ['ended', 0],
  ] as const)('keeps dispatch when a clock rollback prevents advancing past %s (+%s)', async (field, ahead) => {
    const h = await silentContinuation();
    const value = Date.now() + ahead;
    const startedAt = field === 'started' ? value : h.startedAt;
    const endedAt = field === 'ended' ? value : h.oldEndedAt;
    await h.db.exec('UPDATE sessions SET active_turn_started_at = ?, last_turn_ended_at = ? WHERE id = ?', [startedAt, endedAt, h.id]);
    await h.run();
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.surface).not.toHaveBeenCalled();
    expect(h.log.warn).toHaveBeenCalledExactlyOnceWith('silent-stop continuation start marker write failed', {
      sessionId: h.id, error: 'marker row did not advance',
    });
    expect(await readMarks(h.db, h.id)).toEqual({
      active_turn_started_at: startedAt, last_turn_ended_at: endedAt,
    });
  });

  it('settles the marker on an explicit provider rejection and keeps the failure outcome', async () => {
    const h = await silentContinuation({ reject: true });
    await h.run();
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.surface).toHaveBeenCalledWith(h.id, 'dispatch-not-accepted');
    expect(h.settle).toHaveBeenCalledOnce();
    await h.markers.drainSessionActiveTurnWrites(h.id);
    expect(await readMarks(h.db, h.id)).toEqual({
      active_turn_started_at: h.startedAt, last_turn_ended_at: h.oldEndedAt,
    });
    expect(await h.reopen()).toEqual([]);
  });

  it.each(['same product', 'new user turn'] as const)('retries an undispatched start after reconnect for %s', async (scenario) => {
    const h = await silentContinuation();
    const originalHandle = rawDb!;
    const send = h.send.getMockImplementation()!;
    h.send.mockImplementationOnce(async () => {
      await send();
      clearCurrentDbClient(h.db);
      throw new TurnDispatchRejectedError('fixture rejects during connection replacement');
    });
    await h.run();
    await h.markers.drainSessionActiveTurnWrites(h.id);
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.settle).toHaveBeenCalledOnce();
    expect(await readMarks(h.db, h.id)).toEqual({
      active_turn_started_at: h.resumedAt, last_turn_ended_at: h.oldEndedAt,
    });

    const other = createTestDbClient(h.file + '.other', false, 'next-user');
    await seedSession(other, h.id, { startedAt: h.resumedAt, endedAt: h.oldEndedAt });
    await h.markers.drainSessionActiveTurnWrites(h.id);
    expect(await readMarks(other, h.id)).toEqual({
      active_turn_started_at: h.resumedAt, last_turn_ended_at: h.oldEndedAt,
    });
    originalHandle.close();

    const replacement = h.reopenCurrentConnection();
    const expectedStart = scenario === 'same product' ? h.startedAt : h.tick();
    if (scenario === 'new user turn') {
      h.send.mockResolvedValueOnce(undefined);
      const send = h.session.send('next input');
      h.markers.markSessionTurnStarted(h.id);
      await send;
    }
    await h.markers.drainSessionActiveTurnWrites(h.id);
    expect(await readMarks(replacement, h.id)).toEqual({
      active_turn_started_at: expectedStart, last_turn_ended_at: h.oldEndedAt,
    });
  });

  it('does not end a new turn if a previous continuation is definitively rejected late', async () => {
    const h = await silentContinuation();
    h.send.mockImplementationOnce(async () => {
      h.tick();
      h.markers.markSessionTurnStarted(h.id);
      await h.markers.drainSessionActiveTurnWrites(h.id);
      throw new TurnDispatchRejectedError('fixture rejects after replacement start');
    });
    await h.run();
    expect(h.send).toHaveBeenCalledOnce();
    const marks = await readMarks(h.db, h.id);
    expect(marks?.active_turn_started_at).toBeGreaterThan(h.resumedAt);
    expect(marks?.last_turn_ended_at).toBe(h.oldEndedAt);
  });

  it('leaves unconfirmed dispatch to Session fencing and retains the failure outcome', async () => {
    const h = await silentContinuation();
    h.session.onStatusChange((status) => { if (status === 'closed') h.unbindSession(); });
    h.send.mockImplementationOnce(async () => { throw new TurnDispatchUnconfirmedError('fixture acceptance unknown'); });
    await h.run();
    expect(h.session.getStatus()).toBe('closed');
    expect(h.surface).toHaveBeenCalledWith(h.id, 'dispatch-error');
    expect((await readMarks(h.db, h.id))?.last_turn_ended_at).toBe(h.oldEndedAt);
  });

  it.each(['removed task', 'newer start'] as const)('leaves the product dispatch in place when the marker matches no row: %s', async (target) => {
    const h = await silentContinuation();
    const storeHidden = h.hiddenMessage.getMockImplementation()!;
    h.hiddenMessage.mockImplementationOnce(async (...args) => {
      const row = await storeHidden(...args);
      if (target === 'removed task') await h.db.exec('DELETE FROM sessions WHERE id = ?', [h.id]);
      else await h.db.exec('UPDATE sessions SET active_turn_started_at = ? WHERE id = ?', [h.resumedAt + 1, h.id]);
      return row;
    });
    await h.run();
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.surface).not.toHaveBeenCalled();
    expect(h.log.warn).toHaveBeenCalledExactlyOnceWith('silent-stop continuation start marker write failed', {
      sessionId: h.id, error: target === 'removed task' ? 'marker row not available' : 'marker row did not advance',
    });
    expect(await readMarks(h.db, h.id)).toEqual(target === 'removed task'
      ? undefined
      : { active_turn_started_at: h.resumedAt + 1, last_turn_ended_at: h.oldEndedAt });
  });

  it.each(['cancelled', 'new owner', 'new instance', 'new generation'] as const)(
    'keeps the original Session outcome if the marker write fails after %s',
    async (boundary) => {
      const h = await silentContinuation();
      const oldHandle = rawDb!;
      const originalSignal = h.markers.getSessionNotificationTurnSignal(h.id);
      let other: DbClient | undefined;
      const statement = vi.fn(() => {
        if (boundary === 'cancelled') expect(h.session.cancelPendingSend()).toBe(true);
        if (boundary === 'new owner') {
          other = createTestDbClient(':memory:', false, 'next-user');
          rawDb!.prepare("INSERT INTO sessions (id, active_turn_started_at, last_turn_ended_at, created_at, updated_at) VALUES (?, ?, ?, 0, 0)")
            .run(h.id, h.startedAt, h.oldEndedAt);
          onTestFinished(() => { oldHandle.close(); });
        }
        if (boundary === 'new instance') h.replaceBoundSession();
        if (boundary === 'new generation') {
          vi.spyOn(h.session, 'getTurnGeneration').mockReturnValue(h.session.getTurnGeneration() + 1);
        }
      });
      h.failStartWrite(statement);
      await h.run();
      expect(statement).toHaveBeenCalledOnce();
      expect(h.send).toHaveBeenCalledTimes(boundary === 'cancelled' ? 0 : 1);
      expect(h.log.warn).toHaveBeenCalledWith('silent-stop continuation start marker write failed', expect.anything());
      expect(h.markers.getSessionNotificationTurnSignal(h.id)).toEqual(originalSignal);
      expect(await readMarks(h.db, h.id)).toEqual({
        active_turn_started_at: h.startedAt, last_turn_ended_at: h.oldEndedAt,
      });
      if (other) {
        expect(await readMarks(other, h.id)).toEqual({
          active_turn_started_at: h.startedAt, last_turn_ended_at: h.oldEndedAt,
        });
      }
      if (boundary === 'cancelled') {
        expect(h.surface).toHaveBeenCalledExactlyOnceWith(h.id, 'dispatch-not-accepted');
        expect(h.settle).toHaveBeenCalledOnce();
      }
    },
  );

  it.each(['owner', 'runtime'])('skips marking when hidden-message persistence sees a replacement %s', async (replacement) => {
    const h = await silentContinuation();
    const replacementDb = new Database(':memory:');
    try {
      replacementDb.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, active_turn_started_at INTEGER, last_turn_ended_at INTEGER);
        INSERT INTO sessions VALUES ('continued', 9, 8)`);
      const other = { ...h.db, drizzle: drizzle(replacementDb, { schema }) };
      h.hiddenMessage.mockImplementationOnce(async () => {
        if (replacement === 'owner') setCurrentDbClient(other, 'next-user');
        else h.unbindSession();
        return {} as never;
      });
      await h.run();
      if (replacement === 'owner') {
        expect(getActiveAppSession().dataOwnerId).toBe('test-user');
        expect(getCurrentDbClientSnapshot()?.userId).toBe('next-user');
      }
      expect(h.send).toHaveBeenCalledOnce();
      expect(h.surface).not.toHaveBeenCalled();
      expect(h.settle).not.toHaveBeenCalled();
      expect((await readMarks(h.db, h.id))?.active_turn_started_at).toBe(h.startedAt);
      expect(replacementDb.prepare('SELECT active_turn_started_at, last_turn_ended_at FROM sessions').get())
        .toEqual({ active_turn_started_at: 9, last_turn_ended_at: 8 });
    } finally {
      clearCurrentDbClient();
      replacementDb.close();
    }
  });

  it('listInterruptedPendingSessionIds matches startedAt > endedAt on visible active sessions only', async () => {
    const { listInterruptedPendingSessionIds } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    const now = Date.now();

    await seedSession(client, 's-pending', { startedAt: now - 1000 });
    await seedSession(client, 's-pending-2', { startedAt: now - 1000, endedAt: now - 5000 });
    await seedSession(client, 's-done', { startedAt: now - 5000, endedAt: now - 1000 });
    await seedSession(client, 's-fresh');
    await seedSession(client, 's-cleared', { startedAt: now - 5000, clearedAt: now - 1000 });
    await seedSession(client, 's-deleted', { status: 'deleted', startedAt: now - 1000 });
    await seedSession(client, 's-feishu', { startedAt: now - 1000, source: 'feishu' });
    await seedSession(client, 's-hidden-source', {
      startedAt: now - 1000,
      source: 'legacy-hidden',
    });

    expect((await listInterruptedPendingSessionIds()).sort()).toEqual([
      's-feishu',
      's-pending',
      's-pending-2',
    ]);
  });

  it('listInterruptedResumeCandidateRows reads the interrupted turn time and last tool use', async () => {
    const { listInterruptedResumeCandidateRows } = await import('../interruptedResumeCandidates.js');
    const client = createTestDbClient();
    const startedAt = Date.now() - 10_000;
    await seedSession(client, 's-tools', { startedAt });
    await seedSession(client, 's-silent', { startedAt });
    const insert = (id: string, sid: string, role: string, content: unknown, createdAt: number, rewindAt?: number) =>
      client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, id, sid, role, JSON.stringify(content), createdAt, rewindAt ?? null],
      );
    await insert('m-old', 's-tools', 'tool_use', { toolName: 'Read', input: { file_path: '/a' } }, startedAt - 1);
    await insert('m-1', 's-tools', 'tool_use', { toolName: 'Read', input: { file_path: '/b' } }, startedAt + 100);
    await insert('m-2', 's-tools', 'tool_use', { toolName: 'Bash', input: { command: 'pnpm test' } }, startedAt + 200);
    await insert('m-3', 's-tools', 'assistant', 'running tests', startedAt + 300);
    await insert('m-4', 's-tools', 'tool_use', { toolName: 'Write', input: {} }, startedAt + 400, startedAt + 500);
    await insert('m-5', 's-silent', 'tool_use', { toolName: 'Read', input: {} }, startedAt - 1);

    const rows = await listInterruptedResumeCandidateRows(() => true);
    expect(rows.sort((a, b) => a.sessionId.localeCompare(b.sessionId))).toEqual([
      { sessionId: 's-silent', interruptedAt: startedAt, lastToolUse: null },
      {
        sessionId: 's-tools',
        interruptedAt: startedAt + 300,
        lastToolUse: { toolName: 'Bash', input: { command: 'pnpm test' } },
      },
    ]);
  });

  it('leaves turns interrupted on an unanswered question out of resume candidates', async () => {
    const { findInterruptedAwaitingAnswerCards, listInterruptedResumeCandidateRows } =
      await import('../interruptedResumeCandidates.js');
    const client = createTestDbClient();
    const startedAt = Date.now() - 10_000;
    const insert = (
      id: string, sid: string, role: string, content: unknown, createdAt: number,
      extra: { rewindAt?: number; resolvedAt?: number } = {},
    ) =>
      client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [
          id, id, sid, role, JSON.stringify(content),
          extra.resolvedAt === undefined ? null : JSON.stringify({ autoReviewUserText: { acceptedAt: extra.resolvedAt, text: '' } }),
          createdAt, extra.rewindAt ?? null,
        ],
      );
    const ask = (status: string, withdrawalReason?: string) =>
      ({ requestId: 'r', questions: [{ question: 'a or b?' }], status, answers: null, ...(withdrawalReason ? { withdrawalReason } : {}) });
    const askTool = { toolName: 'dynamic:cindy__ask_user_question', input: {} };
    const ids = [
      's-pending', 's-waiting-line', 's-closed-by-exit', 's-closed-by-user', 's-answered',
      's-withdrawn', 's-old-question', 's-no-question', 's-async-pending', 's-async-closed',
      's-legacy-async', 's-legacy-codex-async', 's-blocking-with-async',
    ];
    for (const id of ids) await seedSession(client, id, { startedAt });
    await insert('p-1', 's-pending', 'ask_user', ask('pending'), startedAt + 100);
    await insert('p-2', 's-pending', 'tool_use', askTool, startedAt + 100);
    await insert('w-1', 's-waiting-line', 'ask_user', ask('pending'), startedAt + 100);
    await insert('w-2', 's-waiting-line', 'assistant', 'sent the question, waiting for your choice', startedAt + 200);
    await insert('e-1', 's-closed-by-exit', 'ask_user', ask('cancelled'), startedAt + 100, { resolvedAt: startedAt + 500 });
    await insert('e-2', 's-closed-by-exit', 'assistant', 'waiting for your choice', startedAt + 200);
    await insert('u-1', 's-closed-by-user', 'ask_user', ask('cancelled'), startedAt + 100, { resolvedAt: startedAt + 500 });
    await insert('u-2', 's-closed-by-user', 'tool_use', { toolName: 'Bash', input: {} }, startedAt + 600);
    await insert('a-1', 's-answered', 'ask_user', ask('answered'), startedAt + 100);
    await insert('x-1', 's-withdrawn', 'ask_user', ask('cancelled', 'superseded'), startedAt + 100);
    await insert('o-1', 's-old-question', 'ask_user', ask('pending'), startedAt - 1);
    await insert('n-1', 's-no-question', 'tool_use', { toolName: 'Bash', input: {} }, startedAt + 100);
    await insert('ap-1', 's-async-pending', 'ask_user', { ...ask('pending'), delivery: 'async' }, startedAt + 100);
    await insert('ap-2', 's-async-pending', 'tool_use', { toolName: 'Bash', input: {} }, startedAt + 200);
    await insert('ac-1', 's-async-closed', 'ask_user', { ...ask('cancelled'), delivery: 'async' }, startedAt + 100, { resolvedAt: startedAt + 500 });
    await insert('la-1', 's-legacy-async', 'ask_user', { ...ask('pending'), requestId: 'async-question:id' }, startedAt + 100);
    await insert('lc-1', 's-legacy-codex-async', 'ask_user', { ...ask('pending'), requestId: 'codex:connection:async:turn:item' }, startedAt + 100);
    await insert('ba-1', 's-blocking-with-async', 'ask_user', ask('pending'), startedAt + 100);
    await insert('ba-2', 's-blocking-with-async', 'ask_user', { ...ask('pending'), delivery: 'async' }, startedAt + 200);

    expect(await findInterruptedAwaitingAnswerCards(ids.map((sessionId) => ({ sessionId, startedAt })))).toEqual(new Map([
      ['s-pending', 'p-1'], ['s-waiting-line', 'w-1'], ['s-closed-by-exit', 'e-1'], ['s-blocking-with-async', 'ba-1'],
    ]));
    expect((await listInterruptedResumeCandidateRows(() => true)).map((row) => row.sessionId).sort()).toEqual([
      's-answered',
      's-async-closed',
      's-async-pending',
      's-closed-by-user',
      's-legacy-async',
      's-legacy-codex-async',
      's-no-question',
      's-old-question',
      's-withdrawn',
    ]);
  });

  it('projects the same blocking turn onto authorized remote pages, batches and details after restart', async () => {
    const { projectRemoteSessionResult, setRemoteBotSessionLookup } = await import('../../device-link/remoteBotSessionBoundary.js');
    const { sharedTaskGuestPeer, providerShareGuestPeer } = await import('@cindy/device-link');
    const { getHostInterruptedTurnStartedAt } = await import('../sessionInterruptionBoot.js');
    const dir = mkdtempSync(join(tmpdir(), 'interrupted-questions-'));
    onTestFinished(() => {
      setRemoteBotSessionLookup(null);
      rawDb?.close();
      rawDb = null;
      rmSync(dir, { recursive: true, force: true });
    });
    const file = join(dir, 'restart.db');
    const initial = createTestDbClient(file);
    const startedAt = Date.now() - 10_000;
    const ids = ['asking', 'pending', 'async', 'answered', 'withdrawn', 'rewound', 'hidden'];
    for (const id of ids) {
      await seedSession(initial, id, { startedAt });
      await initial.exec(
        'INSERT INTO messages (id, session_id, client_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, id, 'private-' + id, 'ask_user', JSON.stringify({
          status: id === 'answered' ? 'answered' : id === 'pending' ? 'pending' : 'cancelled',
          delivery: id === 'async' ? 'async' : undefined,
          withdrawalReason: id === 'withdrawn' ? 'withdrawn' : undefined,
        }), startedAt + 1, id === 'rewound' ? startedAt + 2 : null],
      );
    }
    clearCurrentDbClient(initial);
    rawDb?.close();
    const client = createTestDbClient(file, true);
    setRemoteBotSessionLookup(async id => id === 'hidden' ? 'hidden' : 'ordinary');
    const rows = ids.map(id => {
      const state = { status: 'active', activeTurnStartedAt: startedAt, lastTurnEndedAt: null };
      return { id, ...state, interruptedTurnStartedAt: getHostInterruptedTurnStartedAt('desktop', state, id) };
    });
    const expected = rows.slice(0, -1).map((row, i) => ({ ...row, interruptedAwaitingAnswerAt: i < 2 ? startedAt : null }));
    const read = vi.spyOn(client, 'query');
    const page = { sessions: rows, nextCursor: { id: 'rewound', updatedAt: 123 } };
    expect(await projectRemoteSessionResult('local-db:sessions:list', page, 'phone')).toEqual({ ...page, sessions: expected });
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[1]?.[0]).not.toContain('hidden');
    expect(await projectRemoteSessionResult('local-db:sessions:list', rows, 'phone')).toEqual(expected);
    expect(await projectRemoteSessionResult('local-db:sessions:get-many', rows, 'phone')).toEqual(expected);
    const detail = (peer: string) => projectRemoteSessionResult('local-db:sessions:get', rows[0], peer);
    expect(await detail('phone')).toEqual(expected[0]);
    read.mockClear();
    for (const peer of [sharedTaskGuestPeer('task', 'member', 'phone'), providerShareGuestPeer('share', 'member', 'phone')]) {
      expect(await detail(peer)).toEqual(rows[0]);
    }
    expect(read).not.toHaveBeenCalled();
    await client.exec('UPDATE sessions SET active_turn_started_at = ? WHERE id = ?', [startedAt + 5, 'asking']);
    expect(await detail('phone')).toEqual({ ...rows[0], interruptedAwaitingAnswerAt: null });
    setRemoteBotSessionLookup(async () => {
      setCurrentDbClient(client, 'different-owner');
      return 'ordinary';
    });
    await expect(detail('phone')).rejects.toThrow('Session owner changed');
  });

  it('offers interrupted companion tasks for resume but keeps hidden lanes and red dots out', async () => {
    const { listInterruptedAwaitingAnswer, listInterruptedResumeCandidateRows } =
      await import('../interruptedResumeCandidates.js');
    const { listInterruptedPendingSessionIds } = await import('../sessionActiveTurn.js');
    const { botSessionInputBlockReason, isShadowedCompanionSession } = await import('../../maker-ipc/botSessionInputGuard.js');
    const canResume = ({ botId, role, profileStatus }: { botId: string; role: string; profileStatus: string }) =>
      botSessionInputBlockReason({ source: 'bot', role, profileStatus }) === null
      && !isShadowedCompanionSession({ role, botId }, (id) => id === 'bot-shadowed');
    const client = createTestDbClient();
    const startedAt = Date.now() - 10_000;
    await client.exec("INSERT INTO bot_profiles (id, status) VALUES ('bot-1', 'active'), ('bot-paused', 'paused'), ('bot-shadowed', 'active')");
    await seedSession(client, 's-desktop', { startedAt });
    for (const role of ['canonical', 'delegation', 'routine', 'channel', 'history', 'group', 'thread']) {
      await seedSession(client, `bot-${role}`, { startedAt, source: 'bot' });
      await client.exec(
        'INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES (?, ?, ?, ?, ?)',
        [`link-${role}`, 'bot-1', `bot-${role}`, role, startedAt],
      );
    }
    await seedSession(client, 'bot-paused-canonical', { startedAt, source: 'bot' });
    await client.exec(
      'INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES (?, ?, ?, ?, ?)',
      ['link-paused', 'bot-paused', 'bot-paused-canonical', 'canonical', startedAt],
    );
    await seedSession(client, 'bot-shadowed-canonical', { startedAt, source: 'bot' });
    await client.exec(
      'INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES (?, ?, ?, ?, ?)',
      ['link-shadowed', 'bot-shadowed', 'bot-shadowed-canonical', 'canonical', startedAt],
    );
    await seedSession(client, 'bot-unlinked', { startedAt, source: 'bot' });
    await seedSession(client, 'bot-hidden', { startedAt, source: 'bot' });
    await client.exec("INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES ('link-hidden', 'bot-1', 'bot-hidden', 'routine', ?)", [startedAt]);
    await client.exec("UPDATE sessions SET hidden_at = ? WHERE id = 'bot-hidden'", [startedAt + 1]);
    for (const sessionId of ['bot-channel', 'bot-history', 'bot-hidden', 'bot-unlinked']) {
      await client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [`card-${sessionId}`, `card-${sessionId}`, sessionId, 'ask_user', '{"status":"pending"}', startedAt + 100],
      );
    }

    expect((await listInterruptedResumeCandidateRows(canResume)).map((r) => r.sessionId).sort()).toEqual([
      'bot-canonical',
      'bot-delegation',
      'bot-routine',
      's-desktop',
    ]);
    expect(await listInterruptedAwaitingAnswer(client)).toEqual([
      { sessionId: 'bot-channel', askClientId: 'card-bot-channel' },
    ]);
    expect(await listInterruptedPendingSessionIds()).toEqual(['s-desktop']);
  });

  it('excludes plugin background tasks from both red-dot legs', async () => {
    const { listInterruptedPendingSessionIds, listErrorTailPendingSessionIds } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    const now = Date.now();
    await seedSession(client, 's-visible', { startedAt: now - 1000, source: 'plugin' });
    await seedSession(client, 's-background', { startedAt: now - 1000, source: 'plugin' });
    for (const id of ['s-visible', 's-background']) {
      await client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [`${id}-err`, `${id}-err`, id, 'error', '{"message":"boom"}', now - 500, null],
      );
    }
    await client.exec('UPDATE sessions SET hidden_at = ? WHERE id = ?', [now, 's-background']);
    expect(await listInterruptedPendingSessionIds()).toEqual(['s-visible']);
    expect(await listErrorTailPendingSessionIds()).toEqual(['s-visible']);
  });

  it('applies the same visibility rule to the bulk alert query and a targeted release', async () => {
    const { listInterruptedPendingRows } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    const now = Date.now();
    const startedAt = now - 1000;
    await seedSession(client, 'hidden', { startedAt, source: 'desktop' });
    await seedSession(client, 'archived', { startedAt, source: 'desktop' });
    await seedSession(client, 'visible', { startedAt, source: 'desktop' });
    await client.exec('UPDATE sessions SET hidden_at = ? WHERE id = ?', [now, 'hidden']);
    await client.exec("UPDATE sessions SET status = 'archived' WHERE id = ?", ['archived']);
    expect(await listInterruptedPendingRows()).toEqual([{ sessionId: 'visible', startedAt }]);
    for (const sessionId of ['hidden', 'archived']) {
      expect(await listInterruptedPendingRows({ sessionId })).toEqual([]);
    }
    await client.exec("UPDATE sessions SET status = 'active' WHERE id = ?", ['archived']);
    expect(await listInterruptedPendingRows({ sessionId: 'archived' })).toEqual([{ sessionId: 'archived', startedAt }]);
  });

  it.each([false, true])('keeps a model-group stop out of the recovery snapshot (partial reply %s)', async partial => {
    const { hasAssistantProgressAfterMessage, getRecoveryContextSnapshot } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    const id = 's-group-stop';
    await seedSession(client, id);
    const insert = (key: string, role: string, content: unknown, at: number) => client.exec(
      'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [key, key, id, role, JSON.stringify(content), at],
    );
    await insert('previous', 'assistant', 'previous reply', 100);
    await insert('next', 'user', 'summarize this request', 200);
    if (partial) await insert('partial', 'assistant', 'partial findings', 250);
    const writes = vi.fn(async (_sessionId: string, row: { clientId: string; role: string; content: unknown }) => {
      await insert(row.clientId, row.role, row.content, 310);
    });
    const persistence = createMessagePersistence({
      broadcastTap: {}, createDbMessage: writes, onErrorPersisted: vi.fn(),
    } as never);
    const book = new AutoResumeBookkeeping({
      persistSuppressedError: persistence.onTurnErrorEvent, markOutcome: vi.fn(),
      rollbackGuardPendingResume: vi.fn(), abandonTakeover: vi.fn(),
    });
    const error = { reason: 'acp-usage-limit', message: 'Quota exceeded: 429 个人额度已耗尽' };
    const modelGroupRecoveryStop = { stop: 'candidates-exhausted', candidates: [{ modelName: 'Model', reason: 'limited' }] } as const;
    book.beginAttempt(id, 1);
    book.stashSuppressedError(id, error, 1);
    await insert('later', 'user', 'another request', 310);
    book.finalizeSuppressedError(id, 1, { surfaceBanner: true, modelGroupRecoveryStop });
    await persistence.drainPersistQueue();
    expect(await hasAssistantProgressAfterMessage(id, 'next')).toBe(partial);
    expect(await getRecoveryContextSnapshot(id, 'next')).toMatchObject({
      progressCount: partial ? 1 : 0, recentProgress: partial ? [{ role: 'assistant', summary: 'partial findings' }] : [],
    });
    expect(await hasAssistantProgressAfterMessage(id, 'later')).toBe(false);
    expect(await latestMessageText(id, 'assistant')).toBe(partial ? 'partial findings' : 'previous reply');
    expect(writes).toHaveBeenCalledOnce();
    expect(writes.mock.calls[0][1]).toMatchObject({ role: 'error', content: { ...error, modelGroupRecoveryStop } });
  });

  it('hasAssistantProgressAfterMessage detects agent output after the user row', async () => {
    const { hasAssistantProgressAfterMessage } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-progress');
    const base = Date.now();
    const insert = (id: string, clientId: string, role: string, createdAt: number, rewindAt: number | null = null) =>
      client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, clientId, 's-progress', role, '{}', createdAt, rewindAt],
      );

    await insert('m-user', 'c-user', 'user', base);
    expect(await hasAssistantProgressAfterMessage('s-progress', 'c-user')).toBe(false);
    expect(await hasAssistantProgressAfterMessage('s-progress', 'c-missing')).toBe(false);

    await insert('m-old-assistant', 'c-old-assistant', 'assistant', base - 5000);
    expect(await hasAssistantProgressAfterMessage('s-progress', 'c-user')).toBe(false);

    await insert('m-rewound', 'c-rewound', 'tool_use', base + 100, base + 200);
    expect(await hasAssistantProgressAfterMessage('s-progress', 'c-user')).toBe(false);

    await insert('m-tool', 'c-tool', 'tool_use', base + 300);
    expect(await hasAssistantProgressAfterMessage('s-progress', 'c-user')).toBe(true);
  });

  it('hasAssistantProgressAfterMessage counts persisted interaction rows as progress', async () => {
    const { hasAssistantProgressAfterMessage } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-interaction');
    const base = Date.now();
    const insert = (id: string, role: string, createdAt: number) =>
      client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [id, id, 's-interaction', role, '{}', createdAt],
      );

    await insert('c-user3', 'user', base);
    expect(await hasAssistantProgressAfterMessage('s-interaction', 'c-user3')).toBe(false);
    await insert('m-ask', 'ask_user', base + 100);
    expect(await hasAssistantProgressAfterMessage('s-interaction', 'c-user3')).toBe(true);
  });

  it('excludes empty model dividers from retry progress and checkpoint counts', async () => {
    const { hasAssistantProgressAfterMessage, getRecoveryContextSnapshot } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-markers');
    const insert = (id: string, role: string, content: string, meta: string | null) => client.exec(
      'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, id, 's-markers', role, JSON.stringify(content), meta, 1000],
    );
    const meta = JSON.stringify({ modelChange: { fromModel: 'gpt-6-sol', toModel: 'gpt-6-astra', modelOnly: true } });
    await insert('user', 'user', 'Continue', null);
    await insert('switch', 'assistant', '', meta);
    expect(await hasAssistantProgressAfterMessage('s-markers', 'user')).toBe(false);
    expect(await getRecoveryContextSnapshot('s-markers', 'user')).toMatchObject({ progressCount: 0, recentProgress: [] });
    await insert('real', 'assistant', 'Saved the file', meta);
    for (let i = 0; i < 7; i += 1) await insert('switch-' + i, 'assistant', '', meta);
    expect(await hasAssistantProgressAfterMessage('s-markers', 'user')).toBe(true);
    expect(await getRecoveryContextSnapshot('s-markers', 'user')).toMatchObject({
      progressCount: 1, recentProgress: [{ role: 'assistant', summary: 'Saved the file' }],
    });
    await insert('unknown', 'assistant', '', '{broken');
    expect((await getRecoveryContextSnapshot('s-markers', 'user')).progressCount).toBe(2);
  });

  it.each([
    {},
    { toModel: 'next', modelOnly: true },
    { fromModel: 'previous', modelOnly: true },
    { fromModel: 'previous', toModel: 'next' },
    { fromModel: 1, toModel: 'next', modelOnly: true },
    { fromModel: 'previous', toModel: null, modelOnly: true },
    { fromModel: 'previous', toModel: 'next', modelOnly: false },
    { fromModel: 'previous', toModel: 'next', modelOnly: 1 },
    { fromModel: 'previous', toModel: 'next', modelOnly: 'true' },
    [],
  ])('retains an unknown model-change shape as durable progress (%j)', async (modelChange) => {
    const { hasAssistantProgressAfterMessage, getRecoveryContextSnapshot } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-unknown-marker');
    await client.exec(
      'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)',
      ['user', 'user', 's-unknown-marker', 'user', JSON.stringify('Continue'), null, 1000,
        'unknown', 'unknown', 's-unknown-marker', 'assistant', JSON.stringify(''), JSON.stringify({ modelChange }), 1001],
    );
    expect(await hasAssistantProgressAfterMessage('s-unknown-marker', 'user')).toBe(true);
    expect(await getRecoveryContextSnapshot('s-unknown-marker', 'user')).toMatchObject({
      progressCount: 1, recentProgress: [{ role: 'assistant', summary: '' }],
    });
  });

  it('hasAssistantProgressAfterMessage uses rowid ordering for same-millisecond neighbors', async () => {
    const { hasAssistantProgressAfterMessage } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-same-ms');
    const ts = Date.now();
    const insert = (id: string, role: string) =>
      client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [id, id, 's-same-ms', role, '{}', ts],
      );

    await insert('prev-assistant', 'assistant');
    await insert('c-user2', 'user');
    expect(await hasAssistantProgressAfterMessage('s-same-ms', 'c-user2')).toBe(false);

    await insert('this-turn-tool', 'tool_use');
    expect(await hasAssistantProgressAfterMessage('s-same-ms', 'c-user2')).toBe(true);
  });

  it('restores native Make failures only while enabled and preserves hidden failure history', async () => {
    const { listErrorTailPendingSessionIds } = await import('../sessionActiveTurn.js');
    feature.enabled = true;
    const client = createTestDbClient();
    const at = Date.now();
    const insert = async (id: string, completion: unknown, options: {
      source?: string; status?: string; clearedAt?: number; rewindAt?: number; content?: unknown;
    } = {}) => {
      await seedSession(client, id, { source: options.source ?? 'cindy-make', ...options });
      await client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [id, id, id, 'assistant', JSON.stringify(options.content ?? ''),
          JSON.stringify({ cindyMakeCompletion: completion }), at, options.rewindAt ?? null],
      );
    };
    const failed = { reportedAt: at, lastAction: 'build', personal: { status: 'failed', error: 'buildFailed' } };
    await insert('make-failed', failed);
    await insert('make-test-failed', { reportedAt: at, lastAction: 'test', test: { status: 'failed' } });
    await insert('make-interrupted', { reportedAt: at, lastAction: 'test', test: { status: 'stopped', error: 'interrupted' } });
    await insert('make-preparation', null, { content: { __cindyMakeCard: { type: 'cindy-make',
      data: { report: { runId: 'run', status: 'failed' } } } } });
    await insert('make-continued', { ...failed, continuedAt: at + 1 });
    await insert('make-cancelled', { ...failed, personal: { status: 'failed', error: 'cancelled' } });
    await insert('make-retried', { ...failed, personal: { status: 'checking' } });
    await insert('make-new-test', { ...failed, lastAction: 'test', test: { status: 'ready' } });
    await insert('make-rewound', failed, { rewindAt: at + 1 });
    await insert('make-cleared', failed, { clearedAt: at });
    await insert('make-archived', failed, { status: 'archived' });
    await insert('ordinary-task', failed, { source: 'desktop' });
    await insert('make-merge-failed', failed, { source: 'cindy-make-merge' });
    await insert('make-later-user', failed);
    await client.exec('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ['later', 'later', 'make-later-user', 'user', '{}', at]);
    expect((await listErrorTailPendingSessionIds()).sort()).toEqual([
      'make-failed', 'make-interrupted', 'make-preparation', 'make-test-failed',
    ]);
    feature.enabled = false;
    expect(await listErrorTailPendingSessionIds()).toEqual([]);
    expect(await client.queryOne('SELECT agent_meta FROM messages WHERE id = ?', ['make-failed'])).toEqual({
      agent_meta: JSON.stringify({ cindyMakeCompletion: failed }),
    });
    feature.enabled = true;
    await client.exec('UPDATE messages SET agent_meta = ? WHERE id = ?', [
      JSON.stringify({ cindyMakeCompletion: { ...failed, personal: { status: 'waiting' } } }), 'make-failed',
    ]);
    expect(await listErrorTailPendingSessionIds()).not.toContain('make-failed');
  });

  it('listErrorTailPendingRows preserves visible tail identities for alert dismissal', async () => {
    const client = createTestDbClient();
    const base = Date.now();
    const insert = (
      sessionId: string,
      id: string,
      role: string,
      content: string,
      createdAt: number,
      rewindAt: number | null = null,
    ) =>
      client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, `client-${id}`, sessionId, role, content, createdAt, rewindAt],
      );

    await seedSession(client, 's-err');
    await insert('s-err', 'e1-user', 'user', '{}', base);
    await insert('s-err', 'e1-err', 'error', '{"message":"boom"}', base + 100);

    await seedSession(client, 's-err-bad-json');
    await insert('s-err-bad-json', 'e2-err', 'error', 'not json at all', base + 100);

    await seedSession(client, 's-err-array');
    await insert('s-err-array', 'e6-err', 'error', '["boom"]', base + 100);

    await seedSession(client, 's-dismissed');
    await insert('s-dismissed', 'e3-older', 'error', '{}', base);
    await insert('s-dismissed', 'e3-err', 'error', '{"message":"boom","dismissed":true}', base + 100);

    await seedSession(client, 's-resumed');
    await insert('s-resumed', 'e4-err', 'error', '{"message":"boom"}', base + 100);
    await insert('s-resumed', 'e4-user', 'user', '{}', base + 200);

    await seedSession(client, 's-rewound');
    await insert('s-rewound', 'e5-err', 'error', '{"message":"boom"}', base + 100, base + 150);

    await seedSession(client, 's-same-ms-rewound');
    await insert('s-same-ms-rewound', 'e7-err', 'error', '{"message":"boom"}', base + 100);
    await insert('s-same-ms-rewound', 'e7-rewound', 'assistant', '{}', base + 100, base + 150);

    await seedSession(client, 's-same-ms-after');
    await insert('s-same-ms-after', 'e8-err', 'error', '{"message":"boom"}', base + 100);
    await insert('s-same-ms-after', 'e8-user', 'user', '{}', base + 100);

    await seedSession(client, 's-same-ms-before');
    await insert('s-same-ms-before', 'e8-before-user', 'user', '{}', base + 100);
    await insert('s-same-ms-before', 'e8-before-err', 'error', '{}', base + 100);

    await seedSession(client, 's-out-of-order');
    await insert('s-out-of-order', 'out-newer', 'assistant', '{}', base + 200);
    await insert('s-out-of-order', 'out-older', 'error', '{}', base + 100);
    await seedSession(client, 's-empty');

    await seedSession(client, 's-deleted-err', { status: 'deleted' });
    await insert('s-deleted-err', 'e9-err', 'error', '{"message":"boom"}', base + 100);

    await seedSession(client, 's-hidden-err', { source: 'legacy-hidden' });
    await insert('s-hidden-err', 'e10-err', 'error', '{"message":"boom"}', base + 100);
    await seedSession(client, 's-feishu-err', { source: 'feishu' });
    await insert('s-feishu-err', 'feishu-err', 'error', '{}', base + 100);

    for (const source of ['cindy-make', 'cindy-make-merge']) {
      await seedSession(client, source, { source });
      await insert(source, source + '-error', 'error', '{"message":"boom"}', base + 100);
    }

    await seedSession(client, 's-cleared-err', { clearedAt: base + 500 });
    await insert('s-cleared-err', 'e11-err', 'error', '{"message":"boom"}', base + 100);
    await seedSession(client, 's-clear-equal', { clearedAt: base + 100 });
    await insert('s-clear-equal', 'clear-equal', 'error', '{}', base + 100);

    await seedSession(client, 's-cleared-then-err', { clearedAt: base + 100 });
    await insert('s-cleared-then-err', 'e12-err', 'error', '{"message":"boom"}', base + 500);

    expect((await listErrorTailPendingRows()).sort((a, b) => a.sessionId.localeCompare(b.sessionId))).toEqual([
      { sessionId: 's-cleared-then-err', clientId: 'client-e12-err' },
      { sessionId: 's-err', clientId: 'client-e1-err' },
      { sessionId: 's-err-array', clientId: 'client-e6-err' },
      { sessionId: 's-err-bad-json', clientId: 'client-e2-err' },
      { sessionId: 's-feishu-err', clientId: 'client-feishu-err' },
      { sessionId: 's-same-ms-before', clientId: 'client-e8-before-err' },
      { sessionId: 's-same-ms-rewound', clientId: 'client-e7-err' },
    ]);
  });

  it('listErrorTailPendingRows looks up message rowids instead of scanning global candidates', async () => {
    const client = createTestDbClient();
    const now = Date.now();
    await seedSession(client, 's-plan');
    await client.exec(
      'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ['m-plan', 'c-plan', 's-plan', 'error', '{}', now],
    );
    const prepare = vi.spyOn(rawDb!, 'prepare');
    expect(await listErrorTailPendingRows(now)).toEqual([{ sessionId: 's-plan', clientId: 'c-plan' }]);
    const executedSql = prepare.mock.calls.at(-1)![0];
    prepare.mockRestore();
    const plan = await client.query<{ detail: string }>('EXPLAIN QUERY PLAN ' + executedSql, [
      'active', ...DESKTOP_TASK_LIST_SESSION_SOURCES, 'error', now - 4 * 60 * 60 * 1_000,
    ]);
    expect(plan.some(({ detail }) =>
      /SEARCH messages USING INTEGER PRIMARY KEY \(rowid=\?\)/.test(detail),
    )).toBe(true);
    expect(plan.some(({ detail }) =>
      /SEARCH tail USING INDEX idx_messages_session_created \(session_id=\? AND created_at>\?\)/.test(detail),
    )).toBe(true);
    expect(plan.some(({ detail }) => /SCAN (messages|tail)(\s|$)/.test(detail))).toBe(false);
  });

  it('expires persisted ordinary and Make error tails once they reach the 4-hour TTL', async () => {
    const { listErrorTailPendingSessionIds } = await import('../sessionActiveTurn.js');
    const { SESSION_ERROR_ATTENTION_TTL_MS } = await import('@cindy/maker-shared/session-activity');
    feature.enabled = true;
    const client = createTestDbClient();
    const now = Date.now();
    const insert = (sessionId: string, id: string, role: string, content: string, createdAt: number, agentMeta: string | null = null) =>
      client.exec(
        'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, `c-${id}`, sessionId, role, content, agentMeta, createdAt],
      );

    await seedSession(client, 's-fresh');
    await insert('s-fresh', 'm-fresh', 'error', '{"message":"boom"}', now - SESSION_ERROR_ATTENTION_TTL_MS + 1);

    await seedSession(client, 's-at-boundary');
    await insert('s-at-boundary', 'm-boundary', 'error', '{"message":"boom"}', now - SESSION_ERROR_ATTENTION_TTL_MS);

    await seedSession(client, 's-expired');
    await insert('s-expired', 'm-expired', 'error', '{"message":"boom"}', now - SESSION_ERROR_ATTENTION_TTL_MS - 60_000);

    await seedSession(client, 's-fresh-old-tail');
    await insert('s-fresh-old-tail', 'm-fresh-old-tail', 'error',
      JSON.stringify({ message: 'boom', occurredAtMs: now - SESSION_ERROR_ATTENTION_TTL_MS + 1 }),
      now - SESSION_ERROR_ATTENTION_TTL_MS - 60_000);

    const freshMakeMeta = JSON.stringify({
      cindyMakeCompletion: { reportedAt: now - SESSION_ERROR_ATTENTION_TTL_MS + 1, lastAction: 'build', personal: { status: 'failed', error: 'buildFailed' } },
    });
    const expiredMakeMeta = JSON.stringify({
      cindyMakeCompletion: { reportedAt: now - SESSION_ERROR_ATTENTION_TTL_MS, lastAction: 'build', personal: { status: 'failed', error: 'buildFailed' } },
    });
    await seedSession(client, 'make-fresh', { source: 'cindy-make' });
    await insert('make-fresh', 'mm-fresh', 'assistant', '""', now - SESSION_ERROR_ATTENTION_TTL_MS + 1, freshMakeMeta);

    await seedSession(client, 'make-updated-in-place', { source: 'cindy-make' });
    await insert('make-updated-in-place', 'mm-updated', 'assistant', '""', now - SESSION_ERROR_ATTENTION_TTL_MS - 60_000, freshMakeMeta);

    await seedSession(client, 'make-expired', { source: 'cindy-make' });
    await insert('make-expired', 'mm-expired', 'assistant', '""', now - SESSION_ERROR_ATTENTION_TTL_MS, expiredMakeMeta);

    expect((await listErrorTailPendingRows(now)).map((r) => r.sessionId).sort()).toEqual(['s-fresh', 's-fresh-old-tail']);
    expect((await listErrorTailPendingSessionIds(now)).sort()).toEqual(['make-fresh', 'make-updated-in-place', 's-fresh', 's-fresh-old-tail']);
    expect(await listErrorTailPendingSessionIds(now + 1)).toEqual([]);
  });

  it('ackSessionTurnEndedIfUnchanged skips the write when a new turn already started', async () => {
    const { ackSessionTurnEndedIfUnchanged } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    const captured = Date.now() - 5000;
    await seedSession(client, 's-cas', { startedAt: captured });

    expect(await ackSessionTurnEndedIfUnchanged('s-cas', captured)).toBe(true);
    const after = await readMarks(client, 's-cas');
    expect(after?.last_turn_ended_at).toBeTypeOf('number');
    expect(after!.last_turn_ended_at!).toBeGreaterThanOrEqual(captured);

    await seedSession(client, 's-cas-restarted', { startedAt: captured });
    const restarted = Date.now();
    await client.exec('UPDATE sessions SET active_turn_started_at = ? WHERE id = ?', [
      restarted,
      's-cas-restarted',
    ]);
    expect(await ackSessionTurnEndedIfUnchanged('s-cas-restarted', captured)).toBe(false);
    const untouched = await readMarks(client, 's-cas-restarted');
    expect(untouched?.last_turn_ended_at).toBeNull();
    expect(untouched?.active_turn_started_at).toBe(restarted);
  });

  it('interrupted leg only matches turns started before this process booted', async () => {
    const { listInterruptedPendingSessionIds, listErrorTailPendingSessionIds, _setBootAtMsForTests } =
      await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    const bootAt = Date.now();
    _setBootAtMsForTests(bootAt);

    await seedSession(client, 's-prev-process', { startedAt: bootAt - 5000 });
    await seedSession(client, 's-live-turn', { startedAt: bootAt + 1000 });

    expect(await listInterruptedPendingSessionIds()).toEqual(['s-prev-process']);

    await client.exec(
      'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ['live-1', 'live-1', 's-live-turn', 'user', '{}', bootAt + 1000],
    );
    await seedSession(client, 's-error-tail', { startedAt: bootAt - 5000, endedAt: bootAt - 1000 });
    await client.exec(
      'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ['tail-1', 'tail-1', 's-error-tail', 'error', '{"message":"boom"}', bootAt],
    );
    expect(await listErrorTailPendingSessionIds()).toEqual(['s-error-tail']);
  });

  it('markSessionTurnEndedIfStarted leaves never-started sessions unstamped while still closing started turns', async () => {
    const {
      markSessionTurnStarted,
      markSessionTurnEndedIfStarted,
      drainSessionActiveTurnWrites,
    } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-never-started');
    markSessionTurnEndedIfStarted('s-never-started');
    await drainSessionActiveTurnWrites('s-never-started');
    expect(await readMarks(client, 's-never-started')).toEqual({
      active_turn_started_at: null,
      last_turn_ended_at: null,
    });

    await seedSession(client, 's-started-close');
    markSessionTurnStarted('s-started-close');
    markSessionTurnEndedIfStarted('s-started-close');
    await drainSessionActiveTurnWrites('s-started-close');
    const startedRow = await readMarks(client, 's-started-close');
    expect(startedRow?.active_turn_started_at).toBeTypeOf('number');
    expect(startedRow?.last_turn_ended_at).toBeGreaterThanOrEqual(startedRow!.active_turn_started_at!);
  });
});
