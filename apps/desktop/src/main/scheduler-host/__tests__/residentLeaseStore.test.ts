import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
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
    }) as never, async () => null);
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
    const first = new DrizzleResidentLeaseStore(() => db, async () => observed);
    const second = new DrizzleResidentLeaseStore(() => db, async () => observed);
    const lease = await first.read(historical.scheduleId);
    expect(lease?.state).toBe(recover ? 'stopped' : state);
    expect(await first.list()).toEqual([lease]);
    expect(sqlite.prepare('SELECT resident_lease FROM schedules').get()).toEqual({ resident_lease: JSON.stringify(historical) });
    const claims = await Promise.all([first.takeover(historical.scheduleId, 100), second.takeover(historical.scheduleId, 100)]);
    expect(claims.filter(Boolean)).toHaveLength(recover ? 1 : 0);
    if (recorded === undefined && observed === currentBoot) {
      expect(await second.read(historical.scheduleId)).toMatchObject({ ...historical, bootIdentity: currentBoot });
      expect(await second.takeover(historical.scheduleId, 101)).toBeNull();
      const rebooted = new DrizzleResidentLeaseStore(() => db, async () => previousBoot);
      expect(await rebooted.takeover(historical.scheduleId, 102)).toMatchObject({ generation: 6, state: 'starting' });
    }
    if (recover) {
      expect(await first.read(historical.scheduleId)).toMatchObject({ generation: 6, state: 'starting', bootIdentity: observed });
      expect(await first.update(historical.scheduleId, 5, { state: 'stopped' })).toBe(false);
    }
  } finally {
    sqlite.close();
  }
});

it('rejects even a matching same-boot receipt for an active lease', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cindy-resident-proof-'));
  const sqlite = new Database(':memory:');
  try {
    sqlite.exec('CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT)');
    const scopeNonce = 'd2719c04-7db2-44e8-8f15-1ecae7f0c751';
    const identity = { scheduleId: 'sched-lease', generation: 5, bootIdentity: currentBoot, scopeNonce };
    const historical = { ...row(5), ...identity, state: 'starting', pid: null, startedAt: null };
    const raw = JSON.stringify(historical);
    sqlite.prepare('INSERT INTO schedules VALUES (?, ?)').run(identity.scheduleId, raw);
    const store = new DrizzleResidentLeaseStore(() => drizzle(sqlite, { schema }), async () => currentBoot);
    const receiptPath = join(directory, `${scopeNonce}.json`);
    expect(await store.takeover(identity.scheduleId, 0)).toBeNull();
    for (const invalid of [
      { ...identity, scheduleId: 'other' },
      { ...identity, generation: 4 },
      { ...identity, bootIdentity: previousBoot },
      { ...identity, scopeNonce: '00000000-0000-4000-8000-000000000000' },
    ]) {
      await writeFile(receiptPath, JSON.stringify({ version: 1, identity: invalid }));
      expect(await store.takeover(identity.scheduleId, 0)).toBeNull();
      expect(sqlite.prepare('SELECT resident_lease FROM schedules').get()).toEqual({ resident_lease: raw });
    }
    await writeFile(receiptPath, JSON.stringify({ version: 1, identity }));
    const claims = await Promise.all([store.takeover(identity.scheduleId, 0), store.takeover(identity.scheduleId, 0)]);
    expect(claims).toEqual([null, null]);
    expect(sqlite.prepare('SELECT resident_lease FROM schedules').get()).toEqual({ resident_lease: raw });
  } finally {
    sqlite.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

it('binds a preallocated scope only to the requested generation and boot', async () => {
  const sqlite = new Database(':memory:');
  try {
    sqlite.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT); INSERT INTO schedules VALUES ('sched-lease', NULL)");
    const db = drizzle(sqlite, { schema });
    const store = new DrizzleResidentLeaseStore(() => db, async () => currentBoot);
    const reservation = { scopeNonce: 'd2719c04-7db2-44e8-8f15-1ecae7f0c751', generation: 1, bootIdentity: currentBoot };
    expect(await store.takeover('sched-lease', 0, { ...reservation, bootIdentity: previousBoot })).toBeNull();
    expect(await store.takeover('sched-lease', 0, { ...reservation, generation: 2 })).toBeNull();
    expect(await store.takeover('sched-lease', 0, { ...reservation, scopeNonce: 'invalid' })).toBeNull();
    expect(await store.takeover('sched-lease', 0, reservation)).toMatchObject(reservation);
    expect(await store.takeover('sched-lease', 0, reservation)).toBeNull();
  } finally {
    sqlite.close();
  }
});

it('allows only one real process to reserve a starting lease', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cindy-resident-cas-'));
  const filename = join(directory, 'leases.db');
  const sqlite = new Database(filename);
  sqlite.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT); INSERT INTO schedules VALUES ('sched-lease', NULL)");
  sqlite.close();
  const storeUrl = pathToFileURL(resolve('src/main/scheduler-host/resident-lease-store.ts')).href;
  const schemaUrl = pathToFileURL(resolve('src/main/localDb/schema.ts')).href;
  const source = `
    import Database from 'better-sqlite3';
    import { drizzle } from 'drizzle-orm/better-sqlite3';
    import * as schema from ${JSON.stringify(schemaUrl)};
    import { DrizzleResidentLeaseStore } from ${JSON.stringify(storeUrl)};
    const sqlite = new Database(process.argv[1]);
    const store = new DrizzleResidentLeaseStore(() => drizzle(sqlite, { schema }), async () => ${JSON.stringify(currentBoot)});
    process.on('message', async () => {
      const lease = await store.takeover('sched-lease', 100);
      process.send(lease, () => { sqlite.close(); process.disconnect(); });
    });
    process.send('ready');
  `;
  const children = Array.from({ length: 2 }, () => spawn(process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', source, filename],
    { cwd: process.cwd(), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }));
  try {
    const results = children.map(child => new Promise<unknown>((resolveResult, reject) => {
      let ready = false;
      let stderr = '';
      child.stderr?.on('data', chunk => { stderr += String(chunk); });
      child.on('error', reject);
      child.on('exit', code => { if (code !== 0 || !ready) reject(new Error(`child exited ${code}: ${stderr}`)); });
      child.on('message', message => {
        if (!ready && message === 'ready') { ready = true; return; }
        if (ready) resolveResult(message);
      });
    }));
    await Promise.all(children.map(child => new Promise<void>((resolveReady, reject) => {
      child.once('error', reject);
      child.once('exit', code => reject(new Error(`child exited before reservation: ${code}`)));
      child.once('message', () => resolveReady());
    })));
    children.forEach(child => child.send('reserve'));
    const claims = await Promise.all(results);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claims.find(Boolean)).toMatchObject({ generation: 1, state: 'starting', pid: null, bootIdentity: currentBoot, scopeNonce: expect.any(String) });
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise<void>(resolveExit => child.once('exit', () => resolveExit()))));
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 30_000);

it('does not replace a lease changed after it was read even when its generation is unchanged', async () => {
  const sqlite = new Database(':memory:');
  try {
    sqlite.exec('CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT)');
    const previous = { ...row(5), state: 'stopped', pid: null, startedAt: null };
    const concurrent = { ...previous, state: 'starting' };
    sqlite.prepare('INSERT INTO schedules VALUES (?, ?)').run(previous.scheduleId, JSON.stringify(previous));
    const db = drizzle(sqlite, { schema });
    let changed = false;
    const intercepted = new Proxy(db, {
      get(target, property, receiver) {
        if (property !== 'update') return Reflect.get(target, property, receiver);
        return (...args: Parameters<typeof db.update>) => {
          if (!changed) {
            changed = true;
            sqlite.prepare('UPDATE schedules SET resident_lease = ? WHERE id = ?')
              .run(JSON.stringify(concurrent), previous.scheduleId);
          }
          return target.update(...args);
        };
      },
    });
    const store = new DrizzleResidentLeaseStore(() => intercepted, async () => null);

    expect(await store.takeover(previous.scheduleId, 100)).toBeNull();
    expect(changed).toBe(true);
    expect(sqlite.prepare('SELECT resident_lease FROM schedules WHERE id = ?').get(previous.scheduleId))
      .toEqual({ resident_lease: JSON.stringify(concurrent) });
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
    const first = new DrizzleResidentLeaseStore(() => db);
    const second = new DrizzleResidentLeaseStore(() => db);
    const results = await Promise.all([first.takeover('sched-lease', 100), second.takeover('sched-lease', 200)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const firstNonce = results.find(Boolean)?.scopeNonce;
    expect(firstNonce).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(await first.read('sched-lease')).toMatchObject({ generation: 1, state: 'starting', scopeNonce: firstNonce });
    sqlite.prepare('UPDATE schedules SET resident_lease = ?').run(JSON.stringify({ ...row(1), state: 'starting', scopeNonce: firstNonce }));
    expect(await Promise.all([
      first.update('sched-lease', 1, { restartTimestamps: [100], restartCount: 1 }),
      second.update('sched-lease', 1, { state: 'ready', pid: 42, startedAt: 100 }),
    ])).toEqual([true, true]);
    expect(await second.read('sched-lease')).toEqual({ scheduleId: 'sched-lease', generation: 1, state: 'ready', startedAt: 100, restartTimestamps: [100], restartCount: 1, pid: 42, scopeNonce: firstNonce });
    expect(await second.takeover('sched-lease', 300)).toBeNull();
    expect(await first.update('sched-lease', 1, { state: 'stopped', pid: null, startedAt: null })).toBe(true);
    const resumed = await second.takeover('sched-lease', 400);
    expect(resumed).toMatchObject({ generation: 2, restartCount: 1, restartTimestamps: [100] });
    expect(resumed?.scopeNonce).toBeTruthy();
    expect(resumed?.scopeNonce).not.toBe(firstNonce);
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
