import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { tx } from '../../localDb/worker/opHandlers/tx.js';
import type { CurrentDbClientSnapshot } from '../../localDb/client/current.js';

const state = vi.hoisted(() => ({
  snapshot: null as CurrentDbClientSnapshot | null,
  owner: 'owner-a', generation: 1, send: vi.fn(), warn: vi.fn(),
}));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => state.snapshot }));
vi.mock('../../appSessionState.js', () => ({
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: state.owner, generation: state.generation }),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../model-access/gatewayConnection.js', () => ({ resolveGatewayConnection: () => ({ baseUrl: 'https://gateway.example', apiKey: 'test-only' }) }));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ outboundFetch: state.send }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: state.warn }) }));
vi.mock('../../device-link/broadcast-tap.js', () => ({ captureDataOwnerBroadcastScope: () => ({}), isDataOwnerBroadcastScopeCurrent: () => true }));
vi.mock('../../messagePersistBroadcaster.desktop.js', () => ({ enqueueDurableWrite: (_: string, action: () => unknown) => Promise.resolve(action()) }));
vi.mock('../../turnCostBroadcaster.js', () => ({ broadcastTurnCostPayload: vi.fn() }));
vi.mock('../../sessionSpendBroadcaster.js', () => ({ broadcastSessionSpend: vi.fn() }));
vi.mock('../../usageBroadcaster.js', () => ({ rebroadcastTodaySpend: vi.fn(async () => undefined) }));
vi.mock('../../maker-ipc/schedule.js', () => ({ broadcastSchedulerChanged: vi.fn() }));
vi.mock('../mediaTurnCost.js', () => ({ refreshMediaUserTurnCost: vi.fn() }));

import { gatewayVideoSettlementObserver, startVideoSettlementRecovery, stopVideoSettlementRecovery } from '../gatewayVideoSettlementService.js';

function attach(db: Database.Database, epoch: number) {
  const client = {
    query: async (sql: string, args: unknown[] = []) => db.prepare(sql).all(...args),
    queryOne: async (sql: string, args: unknown[] = []) => db.prepare(sql).get(...args),
    exec: async (sql: string, args: unknown[] = [], preSend?: () => void) => { preSend?.(); return db.prepare(sql).run(...args); },
    tx: async (name: string, args: unknown, transfer?: unknown[], preSend?: () => void) => { void transfer; preSend?.(); return tx(db, { name, args }); },
  } as unknown as DbClient;
  state.snapshot = { client, userId: state.owner, clientEpoch: epoch };
}

afterEach(() => { stopVideoSettlementRecovery(); state.snapshot = null; vi.useRealTimers(); vi.clearAllMocks(); });

describe('video settlement owner-bound persistence and restart recovery', () => {
  it('recovers a pending task after reopening its SQLite database, observes exact zero and rejects another owner using the same ref', async ({ onTestFinished }) => {
    vi.useFakeTimers(); vi.setSystemTime(1_000_000);
    state.owner = 'owner-a'; state.generation = 1;
    const dir = mkdtempSync(join(tmpdir(), 'video-settlement-fixture-'));
    const path = join(dir, 'fixture.sqlite');
    let db = new Database(path);
    onTestFinished(() => { stopVideoSettlementRecovery(); if (db.open) db.close(); rmSync(dir, { recursive: true, force: true }); });
    db.exec(readFileSync(new URL('../../../../drizzle/0178_video_settlements.sql', import.meta.url), 'utf8'));
    attach(db, 1);
    const binding = { owner: 'owner-a', taskId: 'task', gatewayOrigin: 'https://gateway.example', pollPath: '/native/tasks/task', model: 'video', createdAt: Date.now() };
    const pending = { mode: 'final', settlement: { ref: 'ref', state: 'pending', currency: 'CNY' } } as const;
    await expect(gatewayVideoSettlementObserver.register({ ...binding, owner: 'other' }, pending)).resolves.toBe(false);
    await expect(gatewayVideoSettlementObserver.register(binding, pending)).resolves.toBe(true);
    await expect(gatewayVideoSettlementObserver.register(binding, pending)).resolves.toBe(true);
    expect(db.prepare('SELECT state FROM video_settlements').get()).toEqual({ state: 'pending' });
    await vi.advanceTimersByTimeAsync(10_000);
    await gatewayVideoSettlementObserver.observe(binding, pending);
    expect(db.prepare('SELECT next_check_at FROM video_settlements').get()).toEqual({ next_check_at: Date.now() + 30_000 });
    stopVideoSettlementRecovery(); db.close(); db = new Database(path); attach(db, 2);
    state.send.mockResolvedValueOnce(new Response(null, { status: 410, headers: {
      'X-Xindong-Billing-Mode': 'final', 'X-Xindong-Settlement-Ref': 'ref', 'X-Xindong-Settlement-State': 'complete',
      'X-Xindong-Currency': 'CNY', 'X-Xindong-Charged-Amount': '0', 'X-Xindong-Settlement-Id': 'id', 'X-Xindong-Settlement-Outcome': 'timeout',
    } }));
    startVideoSettlementRecovery();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(state.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(state.send).toHaveBeenCalledExactlyOnceWith('https://gateway.example/native/tasks/task', expect.objectContaining({ method: 'GET' }));
    expect(db.prepare('SELECT state, charged_amount, next_check_at FROM video_settlements').get()).toEqual({ state: 'complete', charged_amount: '0', next_check_at: null });
    stopVideoSettlementRecovery(); state.owner = 'owner-b'; state.generation += 1; attach(db, 3);
    await expect(gatewayVideoSettlementObserver.register({ ...binding, owner: 'owner-b' }, pending)).resolves.toBe(false);
    expect(state.warn).toHaveBeenCalledWith('Video settlement identity conflict', { reason: 'owner' });
    expect(db.prepare('SELECT owner, state FROM video_settlements').get()).toEqual({ owner: 'owner-a', state: 'complete' });
  });

  it('recovers tasks that share one query route separately, each through its own task parameter', async ({ onTestFinished }) => {
    vi.useFakeTimers(); vi.setSystemTime(1_000_000);
    state.owner = 'owner-a'; state.generation = 1;
    const db = new Database(':memory:');
    onTestFinished(() => { stopVideoSettlementRecovery(); db.close(); });
    db.exec(readFileSync(new URL('../../../../drizzle/0178_video_settlements.sql', import.meta.url), 'utf8'));
    attach(db, 1);
    state.send.mockImplementation(async (url: string) => new Response(null, { status: 200, headers: {
      'X-Xindong-Billing-Mode': 'final', 'X-Xindong-Settlement-Ref': `ref-${url.split('=')[1]}`, 'X-Xindong-Settlement-State': 'complete',
      'X-Xindong-Currency': 'CNY', 'X-Xindong-Charged-Amount': '0', 'X-Xindong-Settlement-Id': `id-${url.split('=')[1]}`, 'X-Xindong-Settlement-Outcome': 'succeeded',
    } }));
    for (const taskId of ['one', 'two']) {
      await expect(gatewayVideoSettlementObserver.register({ owner: 'owner-a', taskId, gatewayOrigin: 'https://gateway.example',
        pollPath: `/tasks?task_ids=${taskId}`, model: 'video', createdAt: Date.now() },
      { mode: 'final', settlement: { ref: `ref-${taskId}`, state: 'pending', currency: 'CNY' } })).resolves.toBe(true);
    }
    await vi.advanceTimersByTimeAsync(35_000);
    expect(state.send.mock.calls.map(([url]) => url).sort()).toEqual([
      'https://gateway.example/tasks?task_ids=one', 'https://gateway.example/tasks?task_ids=two',
    ]);
    expect(db.prepare('SELECT poll_path, state FROM video_settlements ORDER BY poll_path').all()).toEqual([
      { poll_path: '/tasks?task_ids=one', state: 'complete' }, { poll_path: '/tasks?task_ids=two', state: 'complete' },
    ]);
  });

  it('a settlement registered while recovery is idle is checked once it falls due, without another start', async ({ onTestFinished }) => {
    vi.useFakeTimers(); vi.setSystemTime(1_000_000);
    state.owner = 'owner-a'; state.generation = 1;
    const dir = mkdtempSync(join(tmpdir(), 'video-settlement-fixture-'));
    const db = new Database(join(dir, 'fixture.sqlite'));
    onTestFinished(() => { stopVideoSettlementRecovery(); if (db.open) db.close(); rmSync(dir, { recursive: true, force: true }); });
    db.exec(readFileSync(new URL('../../../../drizzle/0178_video_settlements.sql', import.meta.url), 'utf8'));
    attach(db, 1);
    startVideoSettlementRecovery();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.send).not.toHaveBeenCalled();
    const binding = { owner: 'owner-a', taskId: 'task', gatewayOrigin: 'https://gateway.example', pollPath: '/native/tasks/task', model: 'video', createdAt: Date.now() };
    state.send.mockResolvedValueOnce(new Response(null, { status: 410, headers: {
      'X-Xindong-Billing-Mode': 'final', 'X-Xindong-Settlement-Ref': 'ref', 'X-Xindong-Settlement-State': 'complete',
      'X-Xindong-Currency': 'CNY', 'X-Xindong-Charged-Amount': '0', 'X-Xindong-Settlement-Id': 'id', 'X-Xindong-Settlement-Outcome': 'timeout',
    } }));
    await expect(gatewayVideoSettlementObserver.register(binding, { mode: 'final', settlement: { ref: 'ref', state: 'pending', currency: 'CNY' } }))
      .resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(state.send).toHaveBeenCalledExactlyOnceWith('https://gateway.example/native/tasks/task', expect.objectContaining({ method: 'GET' }));
    expect(db.prepare('SELECT state, next_check_at FROM video_settlements').get()).toEqual({ state: 'complete', next_check_at: null });
  });
});
