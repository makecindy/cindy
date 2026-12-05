import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDrizzleProxy } from '../../client/drizzleProxy';
import { sessions } from '../../schema';
import {
  buildSessionGetFlightKey,
  invalidateSessionGetFlight,
  resetSessionGetSingleFlightForTests,
  runSessionGetSingleFlight,
  sqlMayAffectSessionGet,
} from '../sessionGetSingleFlight';

// Value: local-db:sessions:get single-flight coalesces burst duplicate reads on the same task
// while isolating accounts/epochs/caller scopes and refusing to join reads issued after a write.
// Gap: new main-side single-flight coordinator for sessions:get.
// Minimal input: concurrent callers with matching/differing keys and a mid-flight invalidation; tier: unit.

afterEach(() => {
  resetSessionGetSingleFlightForTests();
});

describe('buildSessionGetFlightKey', () => {
  it('separates userId, clientEpoch, callerScope, and sessionId', () => {
    const base = {
      userId: 'u1',
      clientEpoch: 1,
      callerScope: 'local' as const,
      sessionId: 's1',
    };
    expect(buildSessionGetFlightKey(base)).toBe('u1\u0000c1\u0000local\u0000s1');
    expect(buildSessionGetFlightKey({ ...base, userId: 'u2' })).not.toBe(
      buildSessionGetFlightKey(base),
    );
    expect(buildSessionGetFlightKey({ ...base, clientEpoch: 2 })).not.toBe(
      buildSessionGetFlightKey(base),
    );
    expect(buildSessionGetFlightKey({ ...base, callerScope: 'remote' })).not.toBe(
      buildSessionGetFlightKey(base),
    );
    expect(buildSessionGetFlightKey({ ...base, sessionId: 's2' })).not.toBe(
      buildSessionGetFlightKey(base),
    );
  });
});

describe('runSessionGetSingleFlight', () => {
  it('coalesces concurrent callers with the same key and reruns after settle', async () => {
    let release!: (value: { id: string }) => void;
    const gate = new Promise<{ id: string }>((resolve) => {
      release = resolve;
    });
    const run = vi.fn(() => gate);
    const key = buildSessionGetFlightKey({
      userId: 'u1',
      clientEpoch: 1,
      callerScope: 'local',
      sessionId: 's1',
    });

    const a = runSessionGetSingleFlight('s1', key, run);
    const b = runSessionGetSingleFlight('s1', key, run);
    const c = runSessionGetSingleFlight('s1', key, run);
    expect(run).toHaveBeenCalledTimes(1);

    release({ id: 's1' });
    await expect(Promise.all([a, b, c])).resolves.toEqual([
      { id: 's1' },
      { id: 's1' },
      { id: 's1' },
    ]);

    const next = vi.fn(async () => ({ id: 's1', fresh: true }));
    await expect(runSessionGetSingleFlight('s1', key, next)).resolves.toEqual({
      id: 's1',
      fresh: true,
    });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('prevents post-write reads from joining a pre-write flight after invalidation', async () => {
    let releaseOld!: (value: { title: string }) => void;
    const oldGate = new Promise<{ title: string }>((resolve) => {
      releaseOld = resolve;
    });
    const key = buildSessionGetFlightKey({
      userId: 'u1',
      clientEpoch: 1,
      callerScope: 'local',
      sessionId: 's1',
    });
    const preWriteRun = vi.fn(() => oldGate);
    const preWriteRead = runSessionGetSingleFlight('s1', key, preWriteRun);

    // A write occurs on s1 while preWriteRead is still in flight.
    invalidateSessionGetFlight('s1');

    const postWriteRun = vi.fn(async () => ({ title: 'updated' }));
    const postWriteRead = runSessionGetSingleFlight('s1', key, postWriteRun);
    await expect(postWriteRead).resolves.toEqual({ title: 'updated' });
    expect(postWriteRun).toHaveBeenCalledTimes(1);

    releaseOld({ title: 'before-write' });
    await expect(preWriteRead).resolves.toEqual({ title: 'before-write' });
  });

  it('rejects joiners on error and allows subsequent retries to recover', async () => {
    const boom = new Error('[INTERNAL] db busy');
    const failing = vi.fn(async () => {
      throw boom;
    });
    const key = buildSessionGetFlightKey({
      userId: 'u1',
      clientEpoch: 1,
      callerScope: 'local',
      sessionId: 's1',
    });

    const first = runSessionGetSingleFlight('s1', key, failing);
    const second = runSessionGetSingleFlight('s1', key, failing);
    await expect(first).rejects.toBe(boom);
    await expect(second).rejects.toBe(boom);
    expect(failing).toHaveBeenCalledTimes(1);

    const recovering = vi.fn(async () => ({ id: 's1' }));
    await expect(runSessionGetSingleFlight('s1', key, recovering)).resolves.toEqual({ id: 's1' });
  });

  it('rejects cleanly without leaking a flight when run throws synchronously', async () => {
    const syncErr = new Error('sync boom');
    const key = buildSessionGetFlightKey({
      userId: 'u1',
      clientEpoch: 1,
      callerScope: 'local',
      sessionId: 's-sync',
    });
    const throwing = vi.fn(() => {
      throw syncErr;
    });

    await expect(runSessionGetSingleFlight('s-sync', key, throwing)).rejects.toBe(syncErr);
    const recovering = vi.fn(async () => ({ id: 's-sync' }));
    await expect(runSessionGetSingleFlight('s-sync', key, recovering)).resolves.toEqual({
      id: 's-sync',
    });
    expect(recovering).toHaveBeenCalledTimes(1);
  });

  // Value: central DB write boundary (drizzleProxy) invalidates in-flight sessions:get
  // for any direct sessions/messages/tags/IM-binding write (such as context snapshot or
  // pendingModelChoice updates) without disturbing pure SELECT reads.
  // Gap: verifies the write-boundary barrier covers direct Drizzle session writers.
  // Minimal input: drizzleProxy mock transport with concurrent in-flight sessions:get; tier: unit.
  it('invalidates in-flight sessions:get on direct Drizzle session writes but not on SELECTs', async () => {
    expect(sqlMayAffectSessionGet('update "sessions" set "context_tokens" = ? where "id" = ?')).toBe(true);
    expect(sqlMayAffectSessionGet('insert into "messages" ("id") values (?)')).toBe(true);
    expect(sqlMayAffectSessionGet('delete from "session_task_tags" where "session_id" = ?')).toBe(true);
    expect(sqlMayAffectSessionGet('select "id", "updated_at" from "sessions" where "id" = ?')).toBe(false);
    expect(sqlMayAffectSessionGet('update "kv" set "value" = ? where "key" = ?')).toBe(false);

    const db = createDrizzleProxy({
      send: async <R = unknown>(op: string): Promise<R> =>
        (op === 'run' ? { changes: 1, lastInsertRowid: 0 } : []) as R,
    });
    const key = buildSessionGetFlightKey({
      userId: 'u1',
      clientEpoch: 1,
      callerScope: 'local',
      sessionId: 's1',
    });
    let releaseOld!: (value: { contextTokens: number }) => void;
    const oldGate = new Promise<{ contextTokens: number }>((resolve) => {
      releaseOld = resolve;
    });
    const preWriteRun = vi.fn(() => oldGate);
    const preWriteRead = runSessionGetSingleFlight('s1', key, preWriteRun);

    // Pure SELECT on sessions must not break in-flight coalescing.
    await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, 's1'));
    const joined = runSessionGetSingleFlight('s1', key, vi.fn(async () => ({ contextTokens: 999 })));
    expect(joined).toBe(preWriteRead);

    // Direct Drizzle write (e.g. context snapshot / pendingModelChoice) must fence the old flight.
    await db.update(sessions).set({ contextTokens: 1234 }).where(eq(sessions.id, 's1')).run();
    const freshRun = vi.fn(async () => ({ contextTokens: 1234 }));
    const postWriteRead = runSessionGetSingleFlight('s1', key, freshRun);
    await expect(postWriteRead).resolves.toEqual({ contextTokens: 1234 });
    expect(freshRun).toHaveBeenCalledTimes(1);

    releaseOld({ contextTokens: 0 });
    await expect(preWriteRead).resolves.toEqual({ contextTokens: 0 });
  });
});
