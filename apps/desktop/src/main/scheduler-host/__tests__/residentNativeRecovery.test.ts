import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { getTableColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it } from 'vitest';
import { Scheduler, resolveResidentConfig, type Schedule } from '@cindy/maker-scheduler';
import * as schema from '../../localDb/schema';
import { scheduleCreateToRow } from '../../localDb/mapper';
import { DrizzleScheduleStorage } from '../storage';
import { DrizzleResidentLeaseStore, readLocalBoot } from '../resident-lease-store';
import { ResidentSupervisor } from '../resident-supervisor';

const fixture = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { detached: true, stdio: 'ignore' });
const db = new (require(process.argv[4]))(process.argv[3], { readonly: true });
const lease = JSON.parse(db.prepare('SELECT resident_lease FROM schedules WHERE id = ?').get('schedule').resident_lease);
db.close();
const identity = { scheduleId: lease.scheduleId, generation: lease.generation, bootIdentity: lease.bootIdentity, scopeNonce: lease.scopeNonce };
fs.writeFileSync(require('node:path').join(process.argv[5], lease.scopeNonce + '.json'), JSON.stringify({ version: 1, identity }));
fs.writeFileSync(process.argv[2], String(child.pid));
rl.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') emit({ protocol: 'cindy-script/1', type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: 1000 });
  if (frame.type === 'stop') { emit({ protocol: 'cindy-script/1', type: 'complete', resultText: 'done' }); process.exit(0); }
});
rl.on('close', () => process.exit(0));
`;

describe.skipIf(process.platform !== 'win32')('native resident crash recovery', () => {
  it('recovers a previous boot through the native supervisor and restarts after a clean release', async () => {
    const boot = await readLocalBoot();
    expect(boot).toMatch(/^[0-9a-f]{64}:win32:/);
    const oldBoot = `${boot!.slice(0, boot!.lastIndexOf(':') + 1)}${boot!.endsWith('11111111-1111-1111-1111-111111111111') ? '22222222-2222-2222-2222-222222222222' : '11111111-1111-1111-1111-111111111111'}`;
    const directory = await mkdtemp(join(tmpdir(), 'cindy-reboot-recovery-'));
    const script = join(directory, 'fixture.cjs');
    await writeFile(script, `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', line => {
        const frame = JSON.parse(line);
        if (frame.type === 'start') console.log(JSON.stringify({ protocol: 'cindy-script/1', type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: 1000 }));
        if (frame.type === 'stop') { console.log(JSON.stringify({ protocol: 'cindy-script/1', type: 'complete', resultText: 'done' })); process.exit(0); }
      });
    `);
    const sqlite = new Database(join(directory, 'scheduler.db'));
    for (const table of [schema.schedules, schema.scheduleRuns]) {
      const columns = Object.values(getTableColumns(table));
      const name = table === schema.schedules ? 'schedules' : 'schedule_runs';
      sqlite.exec(`CREATE TABLE ${name} (${columns.map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
    }
    const oldLease = { scheduleId: 'schedule', generation: 5, bootIdentity: oldBoot, state: 'ready', pid: 12345, startedAt: 1000, restartCount: 0, restartTimestamps: [] };
    const db = drizzle(sqlite, { schema });
    const store = new DrizzleResidentLeaseStore(() => db);
    const nativeScope = { executable: resolve('native/windows-process-job/dist', process.arch, 'cindy-resident-owner.exe'), receiptDirectory: directory };
    const first = new ResidentSupervisor({ leaseStore: store, nativeScope, callCapability: async () => null });
    const second = new ResidentSupervisor({ leaseStore: store, nativeScope, callCapability: async () => null });
    const schedule = {
      id: 'schedule', name: 'fixture', prompt: '', status: 'active', lifecycle: 'resident', executionMode: 'script',
      kind: 'cron', cronExpr: '* * * * *', timezone: 'UTC', recurring: true, manual: false,
      agentKind: 'claude-code', useWorktree: false, notify: { desktop: false, feishu: false }, createdAt: 1, updatedAt: 1,
      workingDir: directory, scriptConfig: { command: `"${process.execPath}" "${script}"`, capabilities: [], timeoutMs: 30_000 },
      residentConfig: { heartbeatIntervalMs: 1000, heartbeatTimeoutMs: 60_000, startTimeoutMs: 10_000, eventHardCapMs: 5000, stopGraceMs: 1000 },
    } as unknown as Schedule;
    const input = { schedule, config: resolveResidentConfig(schedule.residentConfig), signal: new AbortController().signal };
    for (const [id, status] of [['schedule', 'active'], ['paused', 'paused'], ['expired', 'expired']] as const) {
      db.insert(schema.schedules).values({ ...scheduleCreateToRow({ ...schedule, id, status }), residentLease: JSON.stringify({ ...oldLease, scheduleId: id }) }).run();
    }
    const ensured: string[] = [];
    const scheduler = new Scheduler({
      storage: new DrizzleScheduleStorage(() => db, () => {}),
      runner: {
        fire: async () => ({ sessionId: '' }),
        ensureResidentExecutor: async args => { ensured.push(args.schedule.id); await first.ensure(args); },
        releaseResidentExecutor: args => first.release(args),
      },
      tickIntervalMs: 60_000_000,
    });
    try {
      expect(await store.read('schedule')).toMatchObject({ generation: 5, state: 'stopped', pid: null });
      await scheduler.start();
      await expect.poll(async () => (await store.read('schedule'))?.state, { timeout: 15_000 }).toBe('ready');
      expect(first.statusFor('schedule')).toMatchObject({ state: 'ready', pid: expect.any(Number) });
      expect(ensured).toEqual(['schedule']);
      expect(await store.read('schedule')).toMatchObject({ generation: 6, state: 'ready', bootIdentity: boot, pid: expect.any(Number) });
      for (const id of ['paused', 'expired']) {
        expect(JSON.parse((sqlite.prepare('SELECT resident_lease FROM schedules WHERE id = ?').get(id) as { resident_lease: string }).resident_lease))
          .toEqual({ ...oldLease, scheduleId: id });
        expect(first.statusFor(id).state).toBe('unknown');
      }
      expect(await store.update('schedule', 5, { state: 'stopped', pid: null, startedAt: null })).toBe(false);
      await expect(second.ensure(input)).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
      await scheduler.stop();
      expect(await store.read('schedule')).toMatchObject({ generation: 6, state: 'stopped', pid: null, startedAt: null });
      await first.shutdown(5000);
      await second.ensure(input);
      expect(await store.read('schedule')).toMatchObject({ generation: 7, state: 'ready', bootIdentity: boot });
      await second.release(input);
    } finally {
      await scheduler.stop();
      await first.shutdown(5000);
      await second.shutdown(5000);
      first.dispose();
      second.dispose();
      sqlite.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 60_000);

  it('rejects forged and genuine receipts from a crashed supervisor across competing processes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cindy-native-recovery-'));
    const databasePath = join(directory, 'scheduler.db');
    const script = join(directory, 'fixture.cjs');
    const marker = join(directory, 'descendant');
    await writeFile(script, fixture);
    const sqlite = new Database(databasePath);
    sqlite.pragma('journal_mode = WAL');
    sqlite.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT); INSERT INTO schedules VALUES ('schedule', NULL)");
    const store = new DrizzleResidentLeaseStore(() => drizzle(sqlite, { schema }));
    const supervisorUrl = pathToFileURL(resolve('src/main/scheduler-host/resident-supervisor.ts')).href;
    const storeUrl = pathToFileURL(resolve('src/main/scheduler-host/resident-lease-store.ts')).href;
    const schemaUrl = pathToFileURL(resolve('src/main/localDb/schema.ts')).href;
    const ownerPath = resolve('native/windows-process-job/dist', process.arch, 'cindy-resident-owner.exe');
    const schedule = {
      id: 'schedule', name: 'fixture', status: 'active', lifecycle: 'resident', executionMode: 'script',
      workingDir: directory, scriptConfig: { command: `"${process.execPath}" "${script}" "${marker}" "${databasePath}" "${createRequire(import.meta.url).resolve('better-sqlite3')}" "${directory}"`, capabilities: [], timeoutMs: 30_000 },
      residentConfig: { heartbeatIntervalMs: 1000, heartbeatTimeoutMs: 60_000, startTimeoutMs: 10_000, eventHardCapMs: 5000, stopGraceMs: 1000 },
    };
    const source = `
      import Database from 'better-sqlite3';
      import { drizzle } from 'drizzle-orm/better-sqlite3';
      import { resolveResidentConfig } from '@cindy/maker-scheduler';
      import * as schema from ${JSON.stringify(schemaUrl)};
      import { DrizzleResidentLeaseStore } from ${JSON.stringify(storeUrl)};
      import { ResidentSupervisor } from ${JSON.stringify(supervisorUrl)};
      const db = new Database(${JSON.stringify(databasePath)});
      const leaseStore = new DrizzleResidentLeaseStore(() => drizzle(db, { schema }));
      const supervisor = new ResidentSupervisor({ leaseStore, nativeScope: { executable: ${JSON.stringify(ownerPath)}, receiptDirectory: ${JSON.stringify(directory)} }, callCapability: async () => null });
      const schedule = ${JSON.stringify(schedule)};
      const signal = () => new AbortController().signal;
      process.on('message', async message => {
        if (message === 'start') {
          try { await supervisor.ensure({ schedule, config: resolveResidentConfig(schedule.residentConfig), signal: signal() }); process.send({ ok: true }); }
          catch (error) { process.send({ ok: false, code: error.code, message: error.message }); }
        }
        if (message === 'release') {
          try { await supervisor.release({ schedule, signal: signal() }); process.send({ released: true }, () => { supervisor.dispose(); db.close(); process.disconnect(); }); }
          catch (error) { process.send({ released: false, message: error.message }); }
        }
      });
      process.send('boot');
    `;
    const children: ChildProcess[] = [];
    const exits: Promise<unknown>[] = [];
    const spawnSupervisor = () => {
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source],
        { cwd: process.cwd(), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
      child.stderr?.resume();
      children.push(child);
      exits.push(once(child, 'exit'));
      return child;
    };
    const message = (child: ChildProcess) => new Promise<unknown>((resolveMessage, reject) => {
      // real-wait: Bound the wait for a message from the separate supervisor process.
      const timer = setTimeout(() => finish(new Error('supervisor message timed out')), 20_000);
      const finish = (error?: Error, value?: unknown) => {
        clearTimeout(timer);
        child.off('message', onMessage);
        child.off('exit', onExit);
        child.off('error', onError);
        if (error) reject(error); else resolveMessage(value);
      };
      const onMessage = (value: unknown) => finish(undefined, value);
      const onExit = (code: number | null) => finish(new Error(`supervisor exited before response: ${code}`));
      const onError = (error: Error) => finish(error);
      child.once('message', onMessage);
      child.once('exit', onExit);
      child.once('error', onError);
    });
    const waitFile = async (file: string) => {
      const deadline = Date.now() + 15_000;
      for (;;) {
        try { await access(file); return; } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || Date.now() >= deadline) throw error;
          // real-wait: Poll for a marker created by the separate supervisor process.
          await delay(25);
        }
      }
    };
    try {
      const host = spawnSupervisor();
      expect(await message(host)).toBe('boot');
      const started = message(host);
      host.send!('start');
      expect(await started).toEqual({ ok: true });
      await waitFile(marker);
      const original = await store.read('schedule');
      expect(original).toMatchObject({ generation: 1, state: 'ready', scopeNonce: expect.any(String) });
      expect(await store.takeover('schedule', 0)).toBeNull();
      const proof = join(directory, `${original!.scopeNonce}.json`);
      await waitFile(proof);
      const identity = { scheduleId: 'schedule', generation: 1, scopeNonce: original!.scopeNonce, bootIdentity: original!.bootIdentity };
      expect(JSON.parse(await readFile(proof, 'utf8'))).toEqual({ version: 1, identity });
      const descendantPid = Number(await readFile(marker, 'utf8'));
      process.kill(descendantPid, 0);
      const compete = async () => {
        const competitors = [spawnSupervisor(), spawnSupervisor()];
        await Promise.all(competitors.map(message));
        const replies = competitors.map(message);
        competitors.forEach(child => child.send!('start'));
        const results = await Promise.all(replies) as Array<{ ok: boolean; code?: string }>;
        expect(results).toEqual([
          expect.objectContaining({ ok: false, code: 'RESIDENT_STOP_UNCONFIRMED' }),
          expect.objectContaining({ ok: false, code: 'RESIDENT_STOP_UNCONFIRMED' }),
        ]);
        expect(await store.read('schedule')).toMatchObject({ generation: 1, state: 'ready' });
      };
      await compete();
      process.kill(descendantPid, 0);
      await unlink(proof);
      host.kill('SIGKILL');
      await exits[0];
      await waitFile(proof);
      expect(JSON.parse(await readFile(proof, 'utf8'))).toEqual({ version: 1, identity });
      await compete();
    } finally {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.all(exits);
      sqlite.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 60_000);
});
