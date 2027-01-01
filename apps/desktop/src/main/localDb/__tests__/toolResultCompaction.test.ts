import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DbClient } from '../client/DbClient.js';
import { compactSessionToolResultsBestEffort } from '../toolResultCompaction.js';
import { TOOL_RESULT_COMPACTION_BATCH_ROWS } from '../toolResultCompactionCore.js';

const h = vi.hoisted(() => ({
  warn: vi.fn(),
  drainPersistQueue: vi.fn(async (): Promise<void> => undefined),
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: h.warn }),
}));

vi.mock('../../messagePersistBroadcaster.desktop.js', () => ({
  drainPersistQueue: h.drainPersistQueue,
}));

function createClient(tx: ReturnType<typeof vi.fn>): DbClient {
  return { tx } as unknown as DbClient;
}

const FIRST_BATCH = {
  afterCreatedAt: -Number.MAX_VALUE,
  afterRowid: 0,
  maxScanRows: TOOL_RESULT_COMPACTION_BATCH_ROWS,
  maxCompactRows: TOOL_RESULT_COMPACTION_BATCH_ROWS,
};

describe('tool result compaction trigger', () => {
  beforeEach(() => {
    h.warn.mockReset();
    h.drainPersistQueue.mockReset();
    h.drainPersistQueue.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('runs one explicit-session compaction without a size threshold', async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 7, 26, 8);
    vi.setSystemTime(now);
    const tx = vi.fn(async () => ({ compactedRows: 1, originalBytes: 70_000 }));

    await compactSessionToolResultsBestEffort({
      client: createClient(tx),
      sessionId: 'session-1',
    });

    expect(tx).toHaveBeenCalledTimes(1);
    expect(h.drainPersistQueue).toHaveBeenCalledTimes(1);
    expect(tx).toHaveBeenCalledWith('toolResults.compactSession', {
      sessionId: 'session-1',
      now,
      ...FIRST_BATCH,
    });
  });

  it('waits for already queued message writes before its single attempt', async () => {
    let releaseDrain!: () => void;
    h.drainPersistQueue.mockReturnValue(
      new Promise<void>((resolve) => {
        releaseDrain = resolve;
      }),
    );
    const tx = vi.fn(async () => ({ compactedRows: 1, originalBytes: 10 }));

    const pending = compactSessionToolResultsBestEffort({
      client: createClient(tx),
      sessionId: 'session-1',
    });
    await Promise.resolve();

    expect(tx).not.toHaveBeenCalled();
    releaseDrain();
    await pending;
    expect(tx).toHaveBeenCalledTimes(1);
  });

  it('swallows a failed attempt without scheduling a retry', async () => {
    const tx = vi.fn(async () => {
      throw new Error('database closed');
    });

    await expect(
      compactSessionToolResultsBestEffort({
        client: createClient(tx),
        sessionId: 'session-1',
      }),
    ).resolves.toBeUndefined();
    expect(tx).toHaveBeenCalledTimes(1);
  });

  it('skips the compaction transaction when assertCurrent fails during drainWrites and forwards it as preSend', async () => {
    let releaseDrain!: () => void;
    h.drainPersistQueue.mockReturnValue(
      new Promise<void>((resolve) => {
        releaseDrain = resolve;
      }),
    );
    let allowed = true;
    const assertCurrent = () => {
      if (!allowed) throw new Error('Lease revoked');
    };
    const tx = vi.fn(async () => ({ compactedRows: 1, originalBytes: 10 }));

    const blocked = compactSessionToolResultsBestEffort({
      client: createClient(tx),
      sessionId: 'session-1',
      assertCurrent,
    });
    await Promise.resolve();
    allowed = false;
    releaseDrain();
    await blocked;
    expect(tx).not.toHaveBeenCalled();

    allowed = true;
    h.drainPersistQueue.mockResolvedValue(undefined);
    await compactSessionToolResultsBestEffort({
      client: createClient(tx),
      sessionId: 'session-1',
      assertCurrent,
    });
    expect(tx).toHaveBeenCalledWith(
      'toolResults.compactSession',
      { sessionId: 'session-1', now: expect.any(Number), ...FIRST_BATCH },
      [],
      assertCurrent,
    );
  });

  it('follows the batch cursor and stops when no rows remain', async () => {
    const tx = vi.fn()
      .mockResolvedValueOnce({ compactedRows: 3, originalBytes: 30, hasMore: true, nextAfterCreatedAt: 9, nextAfterRowid: 4 })
      .mockResolvedValueOnce({ compactedRows: 0, originalBytes: 0, hasMore: true, nextAfterCreatedAt: 9, nextAfterRowid: 8 })
      .mockResolvedValueOnce({ compactedRows: 1, originalBytes: 10, hasMore: false });

    await compactSessionToolResultsBestEffort({ client: createClient(tx), sessionId: 'session-1' });

    expect(tx.mock.calls.map(([, args]) => [args.afterCreatedAt, args.afterRowid])).toEqual([
      [-Number.MAX_VALUE, 0], [9, 4], [9, 8],
    ]);
    expect(new Set(tx.mock.calls.map(([, args]) => args.now)).size).toBe(1);
  });

  it('keeps one batch in flight when many tasks are archived together', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const order: string[] = [];
    const seen = new Map<string, number>();
    const tx = vi.fn(async (_name: string, args: { sessionId: string }) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      order.push(args.sessionId);
      await new Promise<void>((resolve) => setImmediate(resolve));
      inFlight -= 1;
      const batch = (seen.get(args.sessionId) ?? 0) + 1;
      seen.set(args.sessionId, batch);
      if (args.sessionId === 'broken') throw new Error('disk I/O error');
      return batch < 3
        ? { compactedRows: 1, originalBytes: 1, hasMore: true, nextAfterCreatedAt: batch, nextAfterRowid: batch }
        : { compactedRows: 1, originalBytes: 1, hasMore: false };
    });
    const client = createClient(tx);

    await Promise.all(['broken', 'a', 'b', 'c'].map((sessionId) =>
      compactSessionToolResultsBestEffort({ client, sessionId })));

    expect(maxInFlight).toBe(1);
    expect(Object.fromEntries(seen)).toEqual({ broken: 1, a: 3, b: 3, c: 3 });
    expect(order.slice(0, 4)).toEqual(['broken', 'a', 'b', 'c']);
  });

  it('lets other work run between tasks when the client finishes each batch synchronously', async () => {
    const order: string[] = [];
    const client = createClient(vi.fn((_name: string, args: { sessionId: string }) => {
      if (order.length === 0) setImmediate(() => order.push('other work'));
      order.push(args.sessionId);
      return Promise.resolve({ compactedRows: 1, originalBytes: 1, hasMore: false });
    }));

    await Promise.all(['a', 'b', 'c'].map((sessionId) =>
      compactSessionToolResultsBestEffort({ client, sessionId })));

    expect(order).toEqual(['a', 'other work', 'b', 'c']);
  });

  it('records the failed stage and a controlled code without the raw message', async () => {
    const batch = { compactedRows: 7, originalBytes: 70, hasMore: true, nextAfterCreatedAt: 9, nextAfterRowid: 4 };
    const timeout = Object.assign(new Error('secret tool output'), { code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' });
    const tx = vi.fn().mockResolvedValueOnce(batch).mockRejectedValueOnce(timeout);
    await compactSessionToolResultsBestEffort({ client: createClient(tx), sessionId: 'late' });

    h.drainPersistQueue.mockRejectedValueOnce('secret tool output');
    await compactSessionToolResultsBestEffort({ client: createClient(vi.fn()), sessionId: 'undrained' });

    await compactSessionToolResultsBestEffort({
      client: createClient(vi.fn()),
      sessionId: 'revoked',
      assertCurrent: () => { throw new Error('secret tool output'); },
    });

    expect(tx).toHaveBeenCalledTimes(2);
    expect(h.warn.mock.calls.map(([, fields]) => fields)).toEqual([
      { sessionId: 'late', rows: 7, stage: 'batch', code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' },
      { sessionId: 'undrained', rows: 0, stage: 'drain', code: 'UNKNOWN' },
      { sessionId: 'revoked', rows: 0, stage: 'authorize', code: 'UNKNOWN' },
    ]);
  });

  it('stops before the next batch once access is revoked and lets the next task run', async () => {
    let allowed = true;
    const tx = vi.fn(async (_name: string, args: { sessionId: string }) => {
      if (args.sessionId !== 'revoked') return { compactedRows: 1, originalBytes: 1, hasMore: false };
      allowed = false;
      return { compactedRows: 1, originalBytes: 1, hasMore: true, nextAfterCreatedAt: 1, nextAfterRowid: 1 };
    });
    const client = createClient(tx);

    await Promise.all([
      compactSessionToolResultsBestEffort({
        client,
        sessionId: 'revoked',
        assertCurrent: () => { if (!allowed) throw new Error('Lease revoked'); },
      }),
      compactSessionToolResultsBestEffort({ client, sessionId: 'next' }),
    ]);

    expect(tx.mock.calls.map(([, args]) => args.sessionId)).toEqual(['revoked', 'next']);
  });

  it('stops with a controlled code when the cursor does not advance', async () => {
    const tx = vi.fn(async () => ({
      compactedRows: 0, originalBytes: 0, hasMore: true, nextAfterCreatedAt: 5, nextAfterRowid: 5,
    }));

    await compactSessionToolResultsBestEffort({ client: createClient(tx), sessionId: 'stalled' });

    expect(tx).toHaveBeenCalledTimes(2);
    expect(h.warn.mock.calls[0]?.[1]).toMatchObject({ stage: 'batch', code: 'COMPACTION_CURSOR_STALLED' });
  });
});
