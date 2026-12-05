/**
 * interrupted-turn-resume(简化版)单测。
 * 覆盖:started/ended 时间戳写入与保序、quit freeze、owner 边界 ended 写抑制
 * (有作用域、可释放、重入安全)、「疑似中断」pending 判定
 * (ended / cleared 边界、deleted / 不可见来源排除)、ended 落库后的注入回调通知
 * (广播假阳性修复:生效值读回 / 异常不断链 / ack resolve 前发出),以及 retry
 * 续跑判定 hasAssistantProgressAfterMessage 的正负路径。
 */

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
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../client/current.js';
import * as schema from '../schema.js';
import { listErrorTailPendingRows } from '../sessionActiveTurn.js';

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

    // 极短 turn:两个 fire-and-forget 写连续入队。链保证 started 先落、ended
    // 后落 —— 否则可能留下 startedAt > endedAt 的假中断。
    markSessionTurnStarted('s-short');
    markSessionTurnEnded('s-short');
    await vi.waitFor(async () => {
      const row = await readMarks(client, 's-short');
      expect(row?.active_turn_started_at).toBeTypeOf('number');
      expect(row?.last_turn_ended_at).toBeTypeOf('number');
    });
    const row = await readMarks(client, 's-short');
    // ended >= started → 疑似中断判定不命中。
    expect(row!.last_turn_ended_at!).toBeGreaterThanOrEqual(row!.active_turn_started_at!);
  });

  // Two real owner databases with the same task id expose late getDbClient()
  // lookups. Neither a queued start nor a deferred completion may write B.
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

    // 模拟 register.ts 的延后打标:turn A 逻辑收尾时定格 endedAt,写入被推迟
    // (等 error 行 durable),期间用户已启动新 turn B。ended 必须落定格值,
    // 不能落"写入时刻",否则 B 会被伪装成已结束、B 再被中断时无提示。
    const frozenEndedAt = Date.now() - 60_000;
    markSessionTurnStarted('s-deferred'); // turn B started = now,晚于定格值
    markSessionTurnEnded('s-deferred', frozenEndedAt);
    await vi.waitFor(async () => {
      expect((await readMarks(client, 's-deferred'))?.last_turn_ended_at).toBe(frozenEndedAt);
    });
    const row = await readMarks(client, 's-deferred');
    // started(now) > ended(定格) → turn B 的中断判定仍然命中。
    expect(row!.active_turn_started_at!).toBeGreaterThan(row!.last_turn_ended_at!);
  });

  it('markSessionTurnEnded never rewinds a newer ended timestamp (MAX guard)', async () => {
    const { markSessionTurnEnded } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    const newerEndedAt = Date.now() - 1000;
    await seedSession(client, 's-max-guard', { startedAt: newerEndedAt - 500, endedAt: newerEndedAt });

    // 延后的写(定格值更旧)晚入队:不能把后续 turn 已写下的更新 ended 回退,
    // 否则已正常完成的后续 turn 重启后会误判为中断。
    markSessionTurnEnded('s-max-guard', newerEndedAt - 60_000);
    await new Promise((r) => setTimeout(r, 20));
    expect((await readMarks(client, 's-max-guard'))?.last_turn_ended_at).toBe(newerEndedAt);
  });

  it('ackSessionTurnEndedDurable resolves only after the write landed (no waitFor needed)', async () => {
    const { markSessionTurnStarted, ackSessionTurnEndedDurable } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-durable-ack');
    markSessionTurnStarted('s-durable-ack');

    // 用户显式「忽略」:IPC handler await 本函数后才广播/返回 —— resolve 时刻
    // DB 必须已可读到 ended(排在链上 started 写之后),点忽略后立刻退出也不丢。
    const endedAt = await ackSessionTurnEndedDurable('s-durable-ack');
    const row = await readMarks(client, 's-durable-ack');
    expect(row?.last_turn_ended_at).toBe(endedAt);
    expect(row!.last_turn_ended_at!).toBeGreaterThanOrEqual(row!.active_turn_started_at!);
  });

  it('ackSessionTurnEndedDurable preserves a pre-dispatch override below a newer turn start', async () => {
    const { markSessionTurnStarted, ackSessionTurnEndedDurable } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    const ackAt = Date.now() - 1_000;
    await seedSession(client, 's-pre-dispatch-ack', { startedAt: ackAt - 1_000 });

    // 模拟 vendor send 已同步发出新 turn started，随后 dispatched hook 才落旧中断 ack。
    // ack 必须保留 send 前冻结值，不能改用 hook 执行时刻盖过新 started。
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

    // done 已到(调用时刻未冻结)但 persist drain 未完成时 ⌘Q:该 ended 写必须
    // 照常落盘,否则已完成的 turn 会在重启后误报"应用退出中断"(假阳性)。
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

    // shutdown close 触发的收尾:调用时刻已冻结 → 挡住,在飞 turn 保持中断态。
    freezeSessionActiveTurnMarkers();
    markSessionTurnEndedAfterBarrier('s-barrier-frozen', Promise.resolve());
    await new Promise((r) => setTimeout(r, 20));
    expect((await readMarks(client, 's-barrier-frozen'))?.last_turn_ended_at).toBeNull();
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

    // 模拟 ⌘Q:退出编排冻结后,shutdown-maker 关 session 触发的 ended 写必须
    // no-op,否则"退出时还在飞的 turn"被伪装成正常收尾,重启后没有中断提示。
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

    // 模拟切账号:owner 边界 teardown 抑制期间,maker.shutdown 关 session 触发的
    // ended 写必须 no-op —— 否则被切换打断的在飞 turn 被伪装成正常收尾,重新打开
    // 会话时既无中断横幅也无红点(2026-08-11 实报:跨区凭证误判触发账号切换,
    // busy Codex 会话静默孤儿化)。
    const release = beginSessionTurnEndedSuppression();
    markSessionTurnEnded('s-owner-boundary');
    await new Promise((r) => setTimeout(r, 20));
    expect((await readMarks(client, 's-owner-boundary'))?.last_turn_ended_at).toBeNull();

    // 释放后(新 owner 的运行期)正常收尾写恢复 —— 抑制必须有作用域,不能像
    // quit freeze 一样永久生效,否则新 owner 每个正常完成的任务都会误报中断。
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

    // 重入:两个边界流程重叠持有(极端但登出+切号竞态可达),任一释放不解除另一个。
    const releaseA = beginSessionTurnEndedSuppression();
    const releaseB = beginSessionTurnEndedSuppression();
    releaseA();
    releaseA(); // 幂等:重复释放不把 B 的持有也计销。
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

    // shutdown close 经 barrier 版收尾同样要被挡(与 quit freeze 的对应用例同构)。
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

    // 正常收尾:落库后必须通知(→ ipc 层广播 sessions:patched),否则 renderer
    // 在飞行中/空窗期取的 startedAt > endedAt 快照永不纠正,任务正常结束后切回
    // 会话仍弹「应用退出中断」假阳性(2026-07-07 实测 bug)。
    markSessionTurnStarted('s-notify');
    markSessionTurnEnded('s-notify');
    await vi.waitFor(() => expect(notified).toHaveBeenCalledOnce());
    const row = await readMarks(client, 's-notify');
    expect(notified).toHaveBeenCalledWith('s-notify', {
      activeTurnStartedAt: row!.active_turn_started_at,
      lastTurnEndedAt: row!.last_turn_ended_at,
    }, undefined);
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
    setOnSessionTurnEndedPersisted((_sid, patch) => notified.push(patch.lastTurnEndedAt));

    // 延后定格写(值更旧)被 MAX 守卫挡下:广播必须发读回的生效值,盲播入参会把
    // renderer 快照的 ended 回退、复活假中断。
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
    // 后续写照常走链、照常通知(异常只吞不断链)。
    markSessionTurnEnded('s-notify-throw');
    await vi.waitFor(() => expect(calls).toBe(2));
  });

  it('ackSessionTurnEndedDurable fires the listener before resolving (ipc broadcast ordering)', async () => {
    const { markSessionTurnStarted, ackSessionTurnEndedDurable, setOnSessionTurnEndedPersisted } =
      await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    await seedSession(client, 's-notify-ack');
    const notified: number[] = [];
    setOnSessionTurnEndedPersisted((_sid, patch) => notified.push(patch.lastTurnEndedAt));

    // ack IPC handler 不再显式广播,完全依赖本回调:必须在 ack resolve 前发出,
    // 否则「忽略」后其它窗口的 banner / 红点收敛丢失。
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

  // L341 / standard. Execute the directly imported Desktop continuation adapter
  // and a real Session on fixture provider/DB ports. Reopening SQLite detects a
  // missing start even when the previous SDK segment already wrote its end.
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
    h.markers.freezeSessionActiveTurnMarkers(); // A real done already captured its end.
    h.releaseFinalEnd();
    await Promise.resolve();
    await h.markers.drainSessionActiveTurnWrites(h.id);
    expect((await readMarks(h.db, h.id))?.last_turn_ended_at).toBe(doneAt);
    expect(await h.reopen()).toEqual([]);
  });

  // L341 follow-up / standard. Exercise the real Desktop adapter, Session and
  // SQLite statement. A live owner's rejected marker UPDATE must not turn a
  // valid hidden continuation into a user-visible send failure.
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
    // The live clock and completion advance. The already closed durable pair
    // still belongs to the preceding segment whose start was saved.
    expect(patch).toHaveBeenCalledExactlyOnceWith(h.id, {
      activeTurnStartedAt: h.startedAt,
      lastTurnEndedAt: h.oldEndedAt,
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

  // L341 D4 / standard: provider rejection holds a real durable start while
  // the owner connection is absent. Installing the same file reconciles the
  // receipt, while an unrelated account or a replacement input cannot use it.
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
        // Simulate the observed successor generation. Session itself serializes
        // reservations. The previous test checks the real newer SQLite start.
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

    // 命中:started 无 ended(崩溃/强杀后重启)。
    await seedSession(client, 's-pending', { startedAt: now - 1000 });
    // 命中:started 晚于上次 ended(上一轮正常收尾后又启动了新 turn 才崩溃)。
    await seedSession(client, 's-pending-2', { startedAt: now - 1000, endedAt: now - 5000 });
    // 不命中:正常收尾(ended >= started)。
    await seedSession(client, 's-done', { startedAt: now - 5000, endedAt: now - 1000 });
    // 不命中:从未跑过 turn。
    await seedSession(client, 's-fresh');
    // 不命中:/clear 越过了 started(任务现场已被用户主动丢弃)。
    await seedSession(client, 's-cleared', { startedAt: now - 5000, clearedAt: now - 1000 });
    // 不命中:deleted 会话。
    await seedSession(client, 's-deleted', { status: 'deleted', startedAt: now - 1000 });
    // 命中:IM(feishu)来源已进入桌面 sidebar 白名单,应正常渲染红点。
    await seedSession(client, 's-feishu', { startedAt: now - 1000, source: 'feishu' });
    // 不命中:不在当前白名单里的旧来源,红点无处展示也无法清除。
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
    // 上一轮的工具调用不属于被中断的这一轮。
    await insert('m-old', 's-tools', 'tool_use', { toolName: 'Read', input: { file_path: '/a' } }, startedAt - 1);
    await insert('m-1', 's-tools', 'tool_use', { toolName: 'Read', input: { file_path: '/b' } }, startedAt + 100);
    await insert('m-2', 's-tools', 'tool_use', { toolName: 'Bash', input: { command: 'pnpm test' } }, startedAt + 200);
    await insert('m-3', 's-tools', 'assistant', 'running tests', startedAt + 300);
    // 被 rewind 的行既不算中断时间,也不算最后一次工具调用。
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

  it('offers interrupted companion tasks for resume but keeps hidden lanes and red dots out', async () => {
    const { listInterruptedResumeCandidateRows } = await import('../interruptedResumeCandidates.js');
    const { listInterruptedPendingSessionIds } = await import('../sessionActiveTurn.js');
    const { botSessionInputBlockReason, isShadowedCompanionSession } = await import('../../maker-ipc/botSessionInputGuard.js');
    // 与 sessions:interrupted-resume-candidates 注入的守卫同构:伙伴降级到别的电脑时 shadowed。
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
    // 伙伴未启用时继续会被 botSessionInputGuard 拒绝,不提示。
    await seedSession(client, 'bot-paused-canonical', { startedAt, source: 'bot' });
    await client.exec(
      'INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES (?, ?, ?, ?, ?)',
      ['link-paused', 'bot-paused', 'bot-paused-canonical', 'canonical', startedAt],
    );
    // 伙伴已降级到别的电脑:本机副本的主对话 / 例行发送一律被拒,不提示。
    await seedSession(client, 'bot-shadowed-canonical', { startedAt, source: 'bot' });
    await client.exec(
      'INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES (?, ?, ?, ?, ?)',
      ['link-shadowed', 'bot-shadowed', 'bot-shadowed-canonical', 'canonical', startedAt],
    );
    // 没有伙伴关联的 bot 来源会话无处打开,不提示。
    await seedSession(client, 'bot-unlinked', { startedAt, source: 'bot' });

    expect((await listInterruptedResumeCandidateRows(canResume)).map((r) => r.sessionId).sort()).toEqual([
      'bot-canonical',
      'bot-channel',
      'bot-delegation',
      'bot-routine',
      's-desktop',
    ]);
    // 侧栏红点不展示伙伴任务,口径不变。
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

  it('rechecks a releasing interruption even if the task became hidden or archived', async () => {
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
      expect(await listInterruptedPendingRows({ releasingSessionId: sessionId })).toEqual([{ sessionId, startedAt }]);
    }
    await client.exec('UPDATE sessions SET last_turn_ended_at = ? WHERE id = ?', [now, 'hidden']);
    await client.exec("UPDATE sessions SET status = 'deleted' WHERE id = ?", ['archived']);
    expect(await listInterruptedPendingRows({ releasingSessionId: 'hidden' })).toEqual([]);
    expect(await listInterruptedPendingRows({ releasingSessionId: 'archived' })).toEqual([]);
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
    // 尚无 agent 产出 → false。
    expect(await hasAssistantProgressAfterMessage('s-progress', 'c-user')).toBe(false);
    // user 行不存在 → false(重发原文是安全兜底)。
    expect(await hasAssistantProgressAfterMessage('s-progress', 'c-missing')).toBe(false);

    // 早于 user 行的历史 assistant 不算本轮进展。
    await insert('m-old-assistant', 'c-old-assistant', 'assistant', base - 5000);
    expect(await hasAssistantProgressAfterMessage('s-progress', 'c-user')).toBe(false);

    // rewind 软删的产出不算。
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

    // turn 持久化了 ask_user 交互后才失败:重发原文会重新生成已回答的问题,
    // 必须判为"有产出"走续跑。plan_review 同理。
    await insert('c-user3', 'user', base);
    expect(await hasAssistantProgressAfterMessage('s-interaction', 'c-user3')).toBe(false);
    await insert('m-ask', 'ask_user', base + 100);
    expect(await hasAssistantProgressAfterMessage('s-interaction', 'c-user3')).toBe(true);
  });

  // Regression: model dividers must neither force continuation nor displace real
  // progress from the bounded checkpoint. Exercise both production DB readers.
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

  // A syntactically valid object is not enough to authorize replay. Exercise
  // both persisted progress readers with incomplete/incorrect producer metadata.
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

    // 上一 turn 的产出行与本 turn 的 user 行同毫秒:assistant 先插入(rowid 小),
    // 不能被算作"user 行之后的产出"。
    await insert('prev-assistant', 'assistant');
    await insert('c-user2', 'user');
    expect(await hasAssistantProgressAfterMessage('s-same-ms', 'c-user2')).toBe(false);

    // 本 turn 的产出同毫秒但 rowid 更大 → 算产出。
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

    // 命中:尾行是未 dismissed 的 error。
    await seedSession(client, 's-err');
    await insert('s-err', 'e1-user', 'user', '{}', base);
    await insert('s-err', 'e1-err', 'error', '{"message":"boom"}', base + 100);

    // 命中:content 是非法 JSON —— json_extract 会抛 malformed JSON,必须被
    // json_valid 守卫挡住并按「未 dismissed」放行(fail-safe)。
    await seedSession(client, 's-err-bad-json');
    await insert('s-err-bad-json', 'e2-err', 'error', 'not json at all', base + 100);

    // 命中:数组形态 content(合法 JSON 但取不到顶层键)同样按未 dismissed 处理。
    await seedSession(client, 's-err-array');
    await insert('s-err-array', 'e6-err', 'error', '["boom"]', base + 100);

    // 不命中:用户点过「忽略」(mergeDismissedIntoErrorContent 写入顶层 dismissed)。
    await seedSession(client, 's-dismissed');
    await insert('s-dismissed', 'e3-older', 'error', '{}', base);
    await insert('s-dismissed', 'e3-err', 'error', '{"message":"boom","dismissed":true}', base + 100);

    // 不命中:error 行之后又跑了新 turn,它已不是尾行(turn 重启即自然收敛)。
    await seedSession(client, 's-resumed');
    await insert('s-resumed', 'e4-err', 'error', '{"message":"boom"}', base + 100);
    await insert('s-resumed', 'e4-user', 'user', '{}', base + 200);

    // 不命中:error 行被 rewind 软删,不算尾行。
    await seedSession(client, 's-rewound');
    await insert('s-rewound', 'e5-err', 'error', '{"message":"boom"}', base + 100, base + 150);

    // 命中:error 行与后续 rewind 行同毫秒 —— rewind 的不参与尾行比较,
    // error 仍是尾行(双键比较两侧都过滤 rewind_at IS NULL)。
    await seedSession(client, 's-same-ms-rewound');
    await insert('s-same-ms-rewound', 'e7-err', 'error', '{"message":"boom"}', base + 100);
    await insert('s-same-ms-rewound', 'e7-rewound', 'assistant', '{}', base + 100, base + 150);

    // 不命中:同毫秒但 rowid 更大的活跃行在 error 之后 → error 不是尾行。
    await seedSession(client, 's-same-ms-after');
    await insert('s-same-ms-after', 'e8-err', 'error', '{"message":"boom"}', base + 100);
    await insert('s-same-ms-after', 'e8-user', 'user', '{}', base + 100);

    // 同毫秒较早插入的非错误行不遮挡 error 尾行;不能只按 role 取尾行。
    await seedSession(client, 's-same-ms-before');
    await insert('s-same-ms-before', 'e8-before-user', 'user', '{}', base + 100);
    await insert('s-same-ms-before', 'e8-before-err', 'error', '{}', base + 100);

    // 插入顺序不能盖过 created_at:晚插入的旧 error 仍不是尾行。
    await seedSession(client, 's-out-of-order');
    await insert('s-out-of-order', 'out-newer', 'assistant', '{}', base + 200);
    await insert('s-out-of-order', 'out-older', 'error', '{}', base + 100);
    await seedSession(client, 's-empty');

    // 不命中:非 active 会话。
    await seedSession(client, 's-deleted-err', { status: 'deleted' });
    await insert('s-deleted-err', 'e9-err', 'error', '{"message":"boom"}', base + 100);

    // 不命中:不在桌面可见来源白名单里,红点无处展示。
    await seedSession(client, 's-hidden-err', { source: 'legacy-hidden' });
    await insert('s-hidden-err', 'e10-err', 'error', '{"message":"boom"}', base + 100);
    await seedSession(client, 's-feishu-err', { source: 'feishu' });
    await insert('s-feishu-err', 'feishu-err', 'error', '{}', base + 100);

    for (const source of ['cindy-make', 'cindy-make-merge']) {
      await seedSession(client, source, { source });
      await insert(source, source + '-error', 'error', '{"message":"boom"}', base + 100);
    }

    // 不命中:/clear 越过了该 error 行 —— 消息读取路径靠 cleared_at 把它挡在视图外,
    // 横幅根本不显示,红点若还挂着就永远无法处置(PR #879 review P1)。
    await seedSession(client, 's-cleared-err', { clearedAt: base + 500 });
    await insert('s-cleared-err', 'e11-err', 'error', '{"message":"boom"}', base + 100);
    await seedSession(client, 's-clear-equal', { clearedAt: base + 100 });
    await insert('s-clear-equal', 'clear-equal', 'error', '{}', base + 100);

    // 命中:error 行在 /clear 之后产生(clear 后又跑了一轮并失败)。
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

  // #6513: the old query scans non-rewound messages globally, blocking the shared
  // worker. Inspect the executed production query's SQLite plan with the real
  // message indexes; the previous index-free fixture only protected results.
  // Both the outer row lookup and the tail subquery must stay bounded; a
  // rowid lookup alone can conceal a full messages scan inside that subquery.
  // Minimal failure: one eligible session/error plus these indexes. Unit tier;
  // the 584k-row timing/worker validation stays outside the default unit suite.
  it('listErrorTailPendingRows looks up message rowids instead of scanning global candidates', async () => {
    const client = createTestDbClient();
    await seedSession(client, 's-plan');
    await client.exec(
      'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ['m-plan', 'c-plan', 's-plan', 'error', '{}', 1],
    );
    const prepare = vi.spyOn(rawDb!, 'prepare');
    expect(await listErrorTailPendingRows()).toEqual([{ sessionId: 's-plan', clientId: 'c-plan' }]);
    const executedSql = prepare.mock.calls.at(-1)![0];
    prepare.mockRestore();
    const plan = await client.query<{ detail: string }>('EXPLAIN QUERY PLAN ' + executedSql, [
      'active', ...DESKTOP_TASK_LIST_SESSION_SOURCES, 'error',
    ]);
    expect(plan.some(({ detail }) =>
      /SEARCH messages USING INTEGER PRIMARY KEY \(rowid=\?\)/.test(detail),
    )).toBe(true);
    expect(plan.some(({ detail }) =>
      /SEARCH tail USING INDEX idx_messages_session_created \(session_id=\? AND created_at>\?\)/.test(detail),
    )).toBe(true);
    expect(plan.some(({ detail }) => /SCAN (messages|tail)(\s|$)/.test(detail))).toBe(false);
  });

  // 回归(PR #879 review P1):批量处置先取快照再逐个 ack,快照之后该会话可能已启动
  // 新 turn。盲写 ended 会把刚启动的活跃 turn 记成已收尾,它真被中断时下次启动就
  // 检测不到 —— 所以带上捕获的 startedAt 做 CAS。
  it('ackSessionTurnEndedIfUnchanged skips the write when a new turn already started', async () => {
    const { ackSessionTurnEndedIfUnchanged } = await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    const captured = Date.now() - 5000;
    await seedSession(client, 's-cas', { startedAt: captured });

    // startedAt 未变 → 写入并回报成功。
    expect(await ackSessionTurnEndedIfUnchanged('s-cas', captured)).toBe(true);
    const after = await readMarks(client, 's-cas');
    expect(after?.last_turn_ended_at).toBeTypeOf('number');
    expect(after!.last_turn_ended_at!).toBeGreaterThanOrEqual(captured);

    // 模拟「快照之后又启动了新 turn」:startedAt 前进,CAS 不再命中。
    await seedSession(client, 's-cas-restarted', { startedAt: captured });
    const restarted = Date.now();
    await client.exec('UPDATE sessions SET active_turn_started_at = ? WHERE id = ?', [
      restarted,
      's-cas-restarted',
    ]);
    expect(await ackSessionTurnEndedIfUnchanged('s-cas-restarted', captured)).toBe(false);
    const untouched = await readMarks(client, 's-cas-restarted');
    // 活跃 turn 没被伪装成已收尾:ended 仍为空,中断判定对它照常成立。
    expect(untouched?.last_turn_ended_at).toBeNull();
    expect(untouched?.active_turn_started_at).toBe(restarted);
  });

  // 回归(PR #879 review P1,两个 reviewer 独立指出):「中断」必须是**开始于本进程
  // 启动之前**的未收尾 turn。只看 startedAt > endedAt 会把正在跑的 turn 也算进去 ——
  // 红点侧给运行中的会话亮红点,批量处置侧更糟:对活跃 turn 写 lastTurnEndedAt,
  // 把它伪装成已收尾,该 turn 真被中断时下次启动就检测不到了。
  it('interrupted leg only matches turns started before this process booted', async () => {
    const { listInterruptedPendingSessionIds, listErrorTailPendingSessionIds, _setBootAtMsForTests } =
      await import('../sessionActiveTurn.js');
    const client = createTestDbClient();
    const bootAt = Date.now();
    _setBootAtMsForTests(bootAt);

    // 命中:turn 开始于本进程启动之前且未收尾 —— 只能是上一个进程留下的。
    await seedSession(client, 's-prev-process', { startedAt: bootAt - 5000 });
    // 不命中:turn 开始于本进程启动之后 = 正在跑,不是中断。
    await seedSession(client, 's-live-turn', { startedAt: bootAt + 1000 });

    expect(await listInterruptedPendingSessionIds()).toEqual(['s-prev-process']);

    // 错误尾行腿与 turn 是否在跑无关(turn 一跑起来就插入 user 行,error 不再是尾行),
    // 所以它可以周期性重跑:这里飞行中的会话尾行是 user 行 → 不命中。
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
});
