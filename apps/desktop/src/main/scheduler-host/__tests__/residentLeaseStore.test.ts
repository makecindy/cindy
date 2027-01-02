import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../localDb/schema';

import { canTakeoverLease, DrizzleResidentLeaseStore } from '../resident-lease-store';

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
  ])('rejects a lease whose live process never confirmed the stop ($state, $pid)', async current => {
    const store = new DrizzleResidentLeaseStore(() => ({
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ lease: JSON.stringify(current) }] }) }) }),
      update: () => { throw new Error('must not update unresolved lease'); },
    }) as never, undefined, () => true);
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
    });
    expect(JSON.parse(written[0].residentLease as string)).not.toHaveProperty('lastActiveAt');
    expect(lease).not.toHaveProperty('lastError');
    expect(lease).not.toHaveProperty('updatedAt');
  });
});

const machine = 'a'.repeat(64);
const previousBoot = `${machine}:win32:11111111-1111-1111-1111-111111111111`;
const currentBoot = `${machine}:win32:22222222-2222-2222-2222-222222222222`;

it.each([
  { state: 'ready', recorded: previousBoot, observed: currentBoot, recover: true },
  { state: 'starting', recorded: previousBoot, observed: currentBoot, recover: true },
  { state: 'ready', recorded: currentBoot, observed: currentBoot, recover: false },
  { state: 'starting', recorded: currentBoot, observed: currentBoot, recover: false },
  { state: 'ready', recorded: undefined, observed: currentBoot, recover: false },
  { state: 'ready', recorded: previousBoot, observed: null, recover: false },
  { state: 'ready', recorded: previousBoot.replace(machine, 'b'.repeat(64)), observed: currentBoot, recover: false },
  { state: 'ready', recorded: previousBoot.replace('win32', 'linux'), observed: currentBoot, recover: false },
  { state: 'ready', recorded: `${machine}:win32:00000000-0000-0000-0000-000000000000`, observed: currentBoot, recover: false },
])('requires positive reboot proof ($state, $recorded, $observed)', async ({ state, recorded, observed, recover }) => {
  const sqlite = new Database(':memory:');
  try {
    sqlite.exec('CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT)');
    const historical = { ...row(5), state, bootIdentity: recorded,
      ...(state === 'starting' ? { pid: null, startedAt: null } : {}) };
    sqlite.prepare('INSERT INTO schedules VALUES (?, ?)').run(historical.scheduleId, JSON.stringify(historical));
    const db = drizzle(sqlite, { schema });
    const first = new DrizzleResidentLeaseStore(() => db, async () => observed, () => true);
    const second = new DrizzleResidentLeaseStore(() => db, async () => observed, () => true);
    const lease = await first.read(historical.scheduleId);
    expect(lease?.state).toBe(recover ? 'stopped' : state);
    expect(await first.list()).toEqual([lease]);
    expect(sqlite.prepare('SELECT resident_lease FROM schedules').get()).toEqual({ resident_lease: JSON.stringify(historical) });
    const claims = await Promise.all([first.takeover(historical.scheduleId, 100), second.takeover(historical.scheduleId, 100)]);
    expect(claims.filter(Boolean)).toHaveLength(recover ? 1 : 0);
    if (recover) {
      expect(await first.read(historical.scheduleId)).toMatchObject({ generation: 6, state: 'starting', bootIdentity: observed });
      expect(await first.update(historical.scheduleId, 5, { state: 'stopped' })).toBe(false);
    }
  } finally {
    sqlite.close();
  }
});

it('preserves lease CAS, partial updates and schedule isolation in SQLite', async () => {
  const sqlite = new Database(':memory:');
  try {
    sqlite.exec(`CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_config TEXT, resident_lease TEXT);
      INSERT INTO schedules VALUES ('sched-lease', '{"heartbeatIntervalMs":2000}', NULL);`);
    const db = drizzle(sqlite, { schema });
    const first = new DrizzleResidentLeaseStore(() => db, undefined, () => true);
    const second = new DrizzleResidentLeaseStore(() => db, undefined, () => true);
    const results = await Promise.all([first.takeover('sched-lease', 100), second.takeover('sched-lease', 200)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await first.read('sched-lease')).toMatchObject({ generation: 1, state: 'starting' });
    sqlite.prepare('UPDATE schedules SET resident_lease = ?').run(JSON.stringify({ ...row(1), state: 'starting' }));
    expect(await Promise.all([
      first.update('sched-lease', 1, { restartTimestamps: [100], restartCount: 1 }),
      second.update('sched-lease', 1, { state: 'ready', pid: 42, startedAt: 100 }),
    ])).toEqual([true, true]);
    expect(await second.read('sched-lease')).toEqual({ scheduleId: 'sched-lease', generation: 1, state: 'ready', startedAt: 100, restartTimestamps: [100], restartCount: 1, pid: 42 });
    expect(await second.takeover('sched-lease', 300)).toBeNull();
    expect(await first.update('sched-lease', 1, { state: 'stopped', pid: null, startedAt: null })).toBe(true);
    const resumed = await second.takeover('sched-lease', 400);
    expect(resumed).toMatchObject({ generation: 2, restartCount: 1, restartTimestamps: [100] });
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

describe('DrizzleResidentLeaseStore process death', () => {
  const machine = 'a'.repeat(64);
  const boot = `${machine}:win32:22222222-2222-2222-2222-222222222222`;
  const sameBoot = async () => boot;

  it.each(['ready', 'starting', 'busy', 'backoff'] as const)('releases a %s lease whose recorded process died in the same boot', async state => {
    const sqlite = new Database(':memory:');
    try {
      sqlite.exec('CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT)');
      const stale = { ...row(5), state, bootIdentity: boot, pid: 4242 };
      sqlite.prepare('INSERT INTO schedules VALUES (?, ?)').run(stale.scheduleId, JSON.stringify(stale));
      const db = drizzle(sqlite, { schema });
      const store = new DrizzleResidentLeaseStore(() => db, sameBoot, () => false);
      const lease = await store.read(stale.scheduleId);
      expect(lease).toMatchObject({ generation: 5, state: 'stopped', pid: null, startedAt: null });
      expect((await store.list())[0]).toMatchObject({ state: 'stopped', pid: null });
      expect(await store.takeover(stale.scheduleId, 100)).toMatchObject({ generation: 6, state: 'starting' });
    } finally {
      sqlite.close();
    }
  });

  it('keeps a lease whose process is still alive', async () => {
    const sqlite = new Database(':memory:');
    try {
      sqlite.exec('CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT)');
      const live = { ...row(5), bootIdentity: boot, pid: 4242 };
      sqlite.prepare('INSERT INTO schedules VALUES (?, ?)').run(live.scheduleId, JSON.stringify(live));
      const db = drizzle(sqlite, { schema });
      const store = new DrizzleResidentLeaseStore(() => db, sameBoot, () => true);
      expect(await store.read(live.scheduleId)).toMatchObject({ state: 'ready', pid: 4242 });
      expect(await store.takeover(live.scheduleId, 100)).toBeNull();
    } finally {
      sqlite.close();
    }
  });


  function open(isPidAlive: (pid: number) => boolean) {
    const sqlite = new Database(':memory:');
    sqlite.exec('CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT)');
    const db = drizzle(sqlite, { schema });
    return { sqlite, store: new DrizzleResidentLeaseStore(() => db, sameBoot, isPidAlive) };
  }

  it('leaves a stopping lease to the graceful stop that owns its confirmation window', async () => {
    const { sqlite, store } = open(() => false);
    try {
      const stopping = { ...row(5), state: 'stopping', pid: 4242 };
      sqlite.prepare('INSERT INTO schedules VALUES (?, ?)').run(stopping.scheduleId, JSON.stringify(stopping));
      expect(await store.read(stopping.scheduleId)).toMatchObject({ state: 'stopping', pid: 4242 });
      expect(canTakeoverLease((await store.read(stopping.scheduleId))!)).toBe(false);
      expect(await store.takeover(stopping.scheduleId, 100)).toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it('does not release a newer generation whose live process reused the dead pid', async () => {
    const live = new Set<number>();
    const { sqlite, store } = open(pid => live.has(pid));
    try {
      const stale = { ...row(5), state: 'ready', pid: 4242 };
      sqlite.prepare('INSERT INTO schedules VALUES (?, ?)').run(stale.scheduleId, JSON.stringify(stale));
      expect(await store.read(stale.scheduleId)).toMatchObject({ state: 'stopped' });
      live.add(4242);
      expect(await store.takeover(stale.scheduleId, 100)).toMatchObject({ generation: 6, state: 'starting' });
      await store.update(stale.scheduleId, 6, { state: 'ready', pid: 4242, startedAt: 5_000 });
      expect(await store.read(stale.scheduleId)).toMatchObject({ generation: 6, state: 'ready', pid: 4242 });
      expect(canTakeoverLease((await store.read(stale.scheduleId))!)).toBe(false);
    } finally {
      sqlite.close();
    }
  });
});
