import { existsSync, readdirSync } from 'node:fs';
import { access, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { Scheduler, resolveResidentConfig, type Schedule, type ScheduleStorage } from '@cindy/maker-scheduler';
import * as schema from '../../localDb/schema';
import { DrizzleResidentLeaseStore } from '../resident-lease-store';
import { NativeResidentOwner } from '../resident-native-process';
import { ResidentSupervisor } from '../resident-supervisor';

const script = `
require('fs').writeFileSync(process.argv[2], 'started');
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') console.log(JSON.stringify({ protocol: 'cindy-script/1', type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: 1000 }));
  if (frame.type === 'stop') process.exit(0);
});
`;

type OwnerReceiver = { receive(line: string): void };

describe.skipIf(process.platform !== 'win32')('native supervisor deadline interleavings', () => {
  it.each(['expired', 'shortened', 'extended', 'deleted', 'cancelled', 'post-grant-shortened', 'scheduler-shortened', 'scheduler-timeout', 'pause', 'pause-timeout', 'delete', 'delete-timeout', 'explicit-expire', 'auto-expire', 'auto-expire-timeout'] as const)('%s', async mode => {
    const directory = await mkdtemp(join(tmpdir(), 'cindy-native-interleave-'));
    const marker = join(directory, 'marker');
    const fixture = join(directory, 'fixture.cjs');
    await writeFile(fixture, script);
    const sqlite = new Database(':memory:');
    sqlite.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT); INSERT INTO schedules VALUES ('schedule', NULL)");
    const leaseStore = new DrizzleResidentLeaseStore(() => drizzle(sqlite, { schema }));
    const supervisor = new ResidentSupervisor({ leaseStore, nativeScope: {
      executable: resolve('native/windows-process-job/dist', process.arch, 'cindy-resident-owner.exe'), receiptDirectory: directory,
    }, callCapability: async () => null });
    const schedule = {
      id: 'schedule', name: 'fixture', status: 'active', lifecycle: 'resident', executionMode: 'script', manual: true, recurring: true,
      workingDir: directory, workspaceKind: 'project', expireAt: Date.now() + 30_000,
      scriptConfig: { command: `"${process.execPath}" "${fixture}" "${marker}"`, capabilities: [], timeoutMs: 30_000 },
      residentConfig: { heartbeatIntervalMs: 1000, heartbeatTimeoutMs: 5000, startTimeoutMs: 10_000, eventHardCapMs: 5000, stopGraceMs: 1000 },
    } as unknown as Schedule;
    const controller = new AbortController();
    const prototype = NativeResidentOwner.prototype as unknown as OwnerReceiver;
    const original = prototype.receive;
    let grant: { allowed: boolean; deadline: number | null } | undefined;
    let resume!: () => void;
    let observed!: () => void;
    let sawStarted!: (pid: number) => void;
    const startedFrame = new Promise<number>(resolveStarted => { sawStarted = resolveStarted; });
    const blocked = new Promise<void>(resolveBlocked => { observed = resolveBlocked; });
    const receiver = vi.spyOn(prototype, 'receive').mockImplementation(function (this: NativeResidentOwner, line: string) {
      const frame = JSON.parse(line) as { type: string; pid?: number };
      if (frame.type === 'started' && frame.pid) sawStarted(frame.pid);
      if (frame.type !== 'authorize') return original.call(this, line);
      const stdin = this.child.stdin;
      const write = stdin.write.bind(stdin);
      const intercept = vi.spyOn(stdin, 'write').mockImplementation(((chunk: string) => {
        if (JSON.parse(String(chunk)).type !== 'authorization') return write(chunk);
        grant = JSON.parse(String(chunk)) as { allowed: boolean; deadline: number | null };
        intercept.mockRestore();
        if (mode === 'post-grant-shortened' || mode.startsWith('scheduler-') || mode.startsWith('pause') || mode.startsWith('delete') || mode.startsWith('auto-expire') || mode === 'explicit-expire') {
          resume = () => { write(chunk); };
          observed();
          return true;
        }
        return write(chunk);
      }) as typeof stdin.write);
      if (mode === 'post-grant-shortened' || mode.startsWith('scheduler-') || mode.startsWith('pause') || mode.startsWith('delete') || mode.startsWith('auto-expire') || mode === 'explicit-expire') original.call(this, line);
      else {
        resume = () => original.call(this, line);
        observed();
      }
    });
    let latest = schedule;
    try {
      const starting = supervisor.ensure({ schedule, config: resolveResidentConfig(schedule.residentConfig), signal: controller.signal });
      void starting.catch(() => {});
      await blocked;
      await expect(access(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      if (mode.startsWith('scheduler-') || mode.startsWith('pause') || mode.startsWith('delete') || mode.startsWith('auto-expire') || mode === 'explicit-expire') {
        let stored = schedule;
        let markerAtCommit = false;
        let receiptAtCommit = false;
        let deleted = false;
        const storage = {
          get: async () => ({ ...stored }),
          listActive: async () => stored.status === 'active' ? [{ ...stored }] : [],
          markRunningAsInterrupted: async () => [],
          update: async (_id: string, patch: Partial<Schedule>) => {
            markerAtCommit = existsSync(marker);
            receiptAtCommit = readdirSync(directory).some(name => name.endsWith('.json'));
            stored = { ...stored, ...patch };
            return stored;
          },
          delete: async () => { deleted = true; },
        } as unknown as ScheduleStorage;
        let notifyFence!: () => void;
        const fenceEntered = new Promise<void>(resolveFence => { notifyFence = resolveFence; });
        const scheduler = new Scheduler({ storage, clock: { now: () => mode.startsWith('auto-expire') ? schedule.expireAt! + 1 : Date.now() }, runner: {
          fire: async () => ({ sessionId: '' }),
          fenceResidentScheduleUpdate: value => { notifyFence(); return supervisor.fenceScheduleUpdate(value); },
          refreshResidentSchedule: value => supervisor.refreshSchedule(value),
          ensureResidentExecutor: value => supervisor.ensure(value),
          releaseResidentExecutor: value => supervisor.release(value),
        } });
        const expiry = Date.now() - 1;
        const update = mode.startsWith('auto-expire') ? scheduler.start() : mode.startsWith('pause') ? scheduler.pause(schedule.id) : mode.startsWith('delete') ? scheduler.delete(schedule.id) :
          scheduler.update(schedule.id, { expireAt: expiry });
        void update.catch(() => {});
        await Promise.race([fenceEntered, update.then(() => { throw new Error('Update bypassed fence'); })]);
        await expect(supervisor.restart(schedule)).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
        expect(stored.expireAt).toBe(schedule.expireAt);
        if (mode.endsWith('timeout')) {
          if (mode === 'auto-expire-timeout') await update;
          else await expect(update).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
          expect(stored.expireAt).toBe(schedule.expireAt);
          expect(stored.status).toBe('active');
          expect(deleted).toBe(false);
          resume();
          await expect(starting).rejects.toBeDefined();
          if (mode === 'auto-expire-timeout') await scheduler.stop();
          return;
        }
        resume();
        await expect(starting).rejects.toBeDefined();
        await update;
        if (mode === 'scheduler-shortened') expect(stored.expireAt).toBe(expiry);
        else expect(stored.status).toBe(mode === 'explicit-expire' || mode === 'auto-expire' ? 'expired' : 'paused');
        if (mode === 'delete') expect(deleted).toBe(true);
        expect((await leaseStore.read('schedule'))?.state).toBe('stopped');
        expect(receiptAtCommit).toBe(true);
        expect(existsSync(marker)).toBe(markerAtCommit);
        if (mode === 'auto-expire') await scheduler.stop();
        return;
      }
      if (mode === 'cancelled') controller.abort();
      else if (mode === 'deleted') {
        latest = { ...schedule, expireAt: undefined };
        supervisor.refreshSchedule(latest);
      } else if (mode === 'extended') {
        latest = { ...schedule, expireAt: Date.now() + 60_000 };
        supervisor.refreshSchedule(latest);
      } else if (mode === 'expired') {
        latest = { ...schedule, expireAt: Date.now() + 100 };
        supervisor.refreshSchedule(latest);
        // real-wait: The native deadline must expire while the real process is paused.
        await new Promise(resolveDelay => setTimeout(resolveDelay, 200));
      } else if (mode === 'shortened' || mode === 'post-grant-shortened') {
        latest = { ...schedule, expireAt: Date.now() - 1 };
        supervisor.refreshSchedule(latest);
      }
      resume();
      if (mode === 'extended' || mode === 'deleted') {
        await starting;
        expect(grant).toMatchObject({ allowed: true, deadline: mode === 'deleted' ? null : latest.expireAt });
        await access(marker);
        expect(supervisor.statusFor('schedule').state).toBe('ready');
      } else {
        await expect(starting).rejects.toBeDefined();
        if (mode !== 'post-grant-shortened') await expect.poll(() => grant?.allowed).toBe(false);
      }
      if (mode === 'post-grant-shortened') expect(await startedFrame).toBeGreaterThan(0);
      const release = supervisor.release({ schedule: latest, signal: new AbortController().signal });
      if (mode === 'post-grant-shortened') {
        try {
          await release;
          expect((await leaseStore.read('schedule'))?.state).toBe('stopped');
        } catch (error) {
          expect(error).toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
          expect((await leaseStore.read('schedule'))?.state).not.toBe('stopped');
        }
      } else {
        await release;
        expect((await leaseStore.read('schedule'))?.state).toBe('stopped');
      }
      if ((await leaseStore.read('schedule'))?.state === 'stopped') {
        expect((await readdir(directory)).some(name => name.endsWith('.json'))).toBe(true);
      }
      if (mode !== 'extended' && mode !== 'deleted' && mode !== 'post-grant-shortened') {
        await expect(access(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      }
    } finally {
      receiver.mockRestore();
      supervisor.dispose();
      sqlite.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);

  it('releases a ready native executor before automatic expiry is persisted', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cindy-native-ready-expire-'));
    const marker = join(directory, 'marker');
    const fixture = join(directory, 'fixture.cjs');
    await writeFile(fixture, script);
    const sqlite = new Database(':memory:');
    sqlite.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT); INSERT INTO schedules VALUES ('schedule', NULL)");
    const leaseStore = new DrizzleResidentLeaseStore(() => drizzle(sqlite, { schema }));
    const supervisor = new ResidentSupervisor({ leaseStore, nativeScope: {
      executable: resolve('native/windows-process-job/dist', process.arch, 'cindy-resident-owner.exe'), receiptDirectory: directory,
    }, callCapability: async () => null });
    const schedule = {
      id: 'schedule', name: 'fixture', status: 'active', lifecycle: 'resident', executionMode: 'script', manual: true, recurring: true,
      workingDir: directory, workspaceKind: 'project', expireAt: Date.now() + 30_000,
      scriptConfig: { command: `"${process.execPath}" "${fixture}" "${marker}"`, capabilities: [], timeoutMs: 30_000 },
      residentConfig: { heartbeatIntervalMs: 1000, heartbeatTimeoutMs: 5000, startTimeoutMs: 10_000, eventHardCapMs: 5000, stopGraceMs: 1000 },
    } as unknown as Schedule;
    let stored = schedule;
    let receiptAtCommit = false;
    const storage = {
      markRunningAsInterrupted: async () => [],
      listActive: async () => stored.status === 'active' ? [{ ...stored }] : [],
      get: async () => ({ ...stored }),
      update: async (_id: string, patch: Partial<Schedule>) => {
        receiptAtCommit = readdirSync(directory).some(name => name.endsWith('.json'));
        stored = { ...stored, ...patch };
        return stored;
      },
    } as unknown as ScheduleStorage;
    const scheduler = new Scheduler({ storage, clock: { now: () => schedule.expireAt! + 1 }, runner: {
      fire: async () => ({ sessionId: '' }),
      fenceResidentScheduleUpdate: value => supervisor.fenceScheduleUpdate(value),
      releaseResidentExecutor: value => supervisor.release(value),
    } });
    try {
      await supervisor.ensure({ schedule, config: resolveResidentConfig(schedule.residentConfig), signal: new AbortController().signal });
      expect(supervisor.statusFor(schedule.id).state).toBe('ready');
      await access(marker);
      await scheduler.start();
      expect(stored.status).toBe('expired');
      expect(receiptAtCommit).toBe(true);
      expect((await leaseStore.read(schedule.id))?.state).toBe('stopped');
      await scheduler.stop();
    } finally {
      supervisor.dispose();
      sqlite.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);

  it('rejects an owner that does not advertise authorization before sending start', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cindy-native-legacy-'));
    const identity = { scheduleId: 'schedule', generation: 1, bootIdentity: `${'a'.repeat(64)}:win32:22222222-2222-2222-2222-222222222222`, scopeNonce: '11111111-1111-4111-8111-111111111111' };
    const prototype = NativeResidentOwner.prototype as unknown as OwnerReceiver;
    const original = prototype.receive;
    const receiver = vi.spyOn(prototype, 'receive').mockImplementation(function (this: NativeResidentOwner, line: string) {
      const frame = JSON.parse(line) as Record<string, unknown>;
      if (frame.type === 'ready') delete frame.startAuthorization;
      original.call(this, JSON.stringify(frame));
    });
    const owner = new NativeResidentOwner(resolve('native/windows-process-job/dist', process.arch, 'cindy-resident-owner.exe'), identity, join(directory, 'receipt.json'));
    try {
      await expect(owner.prepare()).rejects.toThrow('lacks start authorization');
      await expect(owner.commit()).rejects.toThrow();
      await expect(access(join(directory, 'receipt.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      receiver.mockRestore();
      owner.child.kill();
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);
});
