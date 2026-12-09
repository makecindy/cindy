import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../localDb/schema';

import { DrizzleResidentLeaseStore } from '../resident-lease-store';

type Row = {
  scheduleId: string;
  generation: number;
  state: 'starting' | 'ready' | 'stopped' | 'backoff' | 'stopping' | 'failed';
  pid: number | null;
  startedAt: number | null;
  lastActiveAt: number;
  restartCount: number;
  restartTimestamps: number[];
  lastError: string | null;
  updatedAt: number;
};

function row(generation: number): Row {
  return {
    scheduleId: 'sched-lease',
    generation,
    state: 'ready',
    pid: 100 + generation,
    startedAt: 1_000,
    lastActiveAt: 2_000,
    restartCount: 1,
    restartTimestamps: [1000],
    lastError: null,
    updatedAt: 3_000,
  };
}

describe('DrizzleResidentLeaseStore takeover', () => {
  it.each([
    { ...row(5) },
    { ...row(5), state: 'starting', pid: null, startedAt: null },
    { ...row(5), state: 'stopping' },
    { ...row(5), state: 'stopped' },
    { ...row(5), state: 'failed', pid: null },
  ])('rejects an unconfirmed lease ($state, $pid)', async current => {
    const store = new DrizzleResidentLeaseStore(() => ({
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ lease: JSON.stringify(current) }] }) }) }),
      update: () => { throw new Error('must not update unresolved lease'); },
    }) as never);
    expect(await store.takeover('sched-lease', 10_000)).toBeNull();
  });

  it('returns the generation written by this CAS instead of a later reread', async () => {
    const rows = [{ ...row(5), state: 'stopped', pid: null, startedAt: null }, row(7)];
    let reads = 0;
    const written: Array<Record<string, unknown>> = [];
    const chain = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              reads += 1;
              const next = rows.shift();
              return next ? [{ lease: JSON.stringify(next) }] : [];
            },
          }),
        }),
      }),
      update: () => ({
        set: (value: Record<string, unknown>) => ({
          where: () => ({
            run: async () => {
              written.push(value);
              return { changes: 1 };
            },
          }),
        }),
      }),
    };
    const store = new DrizzleResidentLeaseStore(() => chain as never);

    const lease = await store.takeover('sched-lease', 10_000);

    expect(lease?.generation).toBe(6);
    expect(reads).toBe(1);
    expect(JSON.parse(written[0].residentLease as string)).toMatchObject({
      generation: 6,
      state: 'starting',
      pid: null,
      startedAt: null,
      lastActiveAt: 10_000,
    });
  });
});

it('preserves lease CAS, partial updates and schedule isolation in SQLite', async () => {
  const sqlite = new Database(':memory:');
  try {
    sqlite.exec(`CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_config TEXT, resident_lease TEXT);
      INSERT INTO schedules VALUES ('sched-lease', '{"heartbeatIntervalMs":2000}', NULL);`);
    const db = drizzle(sqlite, { schema });
    const first = new DrizzleResidentLeaseStore(() => db);
    const second = new DrizzleResidentLeaseStore(() => db);
    const results = await Promise.all([first.takeover('sched-lease', 100), second.takeover('sched-lease', 200)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await first.read('sched-lease')).toMatchObject({ generation: 1, state: 'starting' });
    expect(await Promise.all([
      first.update('sched-lease', 1, { restartTimestamps: [100], restartCount: 1 }),
      second.update('sched-lease', 1, { state: 'ready', pid: 42, startedAt: 100, lastError: 'test' }),
    ])).toEqual([true, true]);
    expect(await second.read('sched-lease')).toMatchObject({ restartTimestamps: [100], restartCount: 1, pid: 42, lastError: 'test' });
    expect(await second.takeover('sched-lease', 300)).toBeNull();
    expect(await first.update('sched-lease', 1, { state: 'stopped', pid: null, startedAt: null, lastError: null })).toBe(true);
    const resumed = await second.takeover('sched-lease', 400);
    expect(resumed).toMatchObject({ generation: 2, restartCount: 1, restartTimestamps: [100], lastError: null });
    expect(await first.update('sched-lease', 1, { state: 'stopped' })).toBe(false);
    expect(await first.list()).toEqual([resumed]);
    await first.deleteForSchedule('sched-lease');
    expect(await first.list()).toEqual([]);
    expect(sqlite.prepare('SELECT resident_config FROM schedules').get()).toEqual({ resident_config: '{"heartbeatIntervalMs":2000}' });
    sqlite.exec("DELETE FROM schedules WHERE id = 'sched-lease'");
    expect(await first.takeover('sched-lease', 500)).toBeNull();
    expect(await first.update('sched-lease', 2, { state: 'stopped' })).toBe(false);
  } finally {
    sqlite.close();
  }
});
