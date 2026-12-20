import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { resolveResidentConfig, type Schedule } from '@cindy/maker-scheduler';
import * as schema from '../../localDb/schema';
import { DrizzleResidentLeaseStore } from '../resident-lease-store';
import { NativeResidentOwner } from '../resident-native-process';
import { ResidentSupervisor } from '../resident-supervisor';

const fixture = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
rl.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') emit({ protocol: 'cindy-script/1', type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: 1000 });
  if (frame.type === 'event') emit({ protocol: 'cindy-script/1', type: 'event_result', seq: frame.seq, ok: true, summary: 'native-supervisor' });
  if (frame.type === 'stop') { emit({ protocol: 'cindy-script/1', type: 'complete', resultText: 'done' }); process.exit(0); }
});
rl.on('close', () => process.exit(0));
`;

describe.skipIf(process.platform !== 'win32')('native resident supervisor', () => {
  it('reserves through the real owner, rejects a second supervisor and releases', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cindy-native-supervisor-'));
    const script = join(directory, 'fixture.cjs');
    await writeFile(script, fixture);
    const sqlite = new Database(':memory:');
    sqlite.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT); INSERT INTO schedules VALUES ('schedule', NULL)");
    const db = drizzle(sqlite, { schema });
    const leaseStore = new DrizzleResidentLeaseStore(() => db);
    const nativeScope = { executable: resolve('native/windows-process-job/dist', process.arch, 'cindy-resident-owner.exe'), receiptDirectory: directory };
    const first = new ResidentSupervisor({ leaseStore, nativeScope, callCapability: async () => null });
    const second = new ResidentSupervisor({ leaseStore, nativeScope, callCapability: async () => null });
    const schedule = {
      id: 'schedule', name: 'fixture', status: 'active', lifecycle: 'resident', executionMode: 'script',
      workingDir: directory, scriptConfig: { command: `"${process.execPath}" "${script}"`, capabilities: [], timeoutMs: 30_000 },
      residentConfig: { heartbeatIntervalMs: 1000, heartbeatTimeoutMs: 5000, startTimeoutMs: 10_000, eventHardCapMs: 5000, stopGraceMs: 1000 },
    } as unknown as Schedule;
    const signal = () => new AbortController().signal;
    const config = resolveResidentConfig(schedule.residentConfig);
    try {
      await first.ensure({ schedule, config, signal: signal() });
      expect((await leaseStore.read('schedule'))?.state).toBe('ready');
      await expect(second.ensure({ schedule, config, signal: signal() })).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
      const result = await first.deliver(schedule, { runId: 'event', firedAt: Date.now(), timed: true, signal: signal() });
      expect(result.resultText).toBe('native-supervisor');
      await first.release({ schedule, signal: signal() });
      expect((await leaseStore.read('schedule'))?.state).toBe('stopped');
    } finally {
      first.dispose();
      second.dispose();
      sqlite.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);

  it('retains the lease when its real native owner crashes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cindy-native-supervisor-owner-'));
    const script = join(directory, 'fixture.cjs');
    await writeFile(script, fixture);
    const sqlite = new Database(':memory:');
    sqlite.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT); INSERT INTO schedules VALUES ('schedule', NULL)");
    const leaseStore = new DrizzleResidentLeaseStore(() => drizzle(sqlite, { schema }));
    const nativeScope = { executable: resolve('native/windows-process-job/dist', process.arch, 'cindy-resident-owner.exe'), receiptDirectory: directory };
    const first = new ResidentSupervisor({ leaseStore, nativeScope, callCapability: async () => null });
    const second = new ResidentSupervisor({ leaseStore, nativeScope, callCapability: async () => null });
    const schedule = {
      id: 'schedule', name: 'fixture', status: 'active', lifecycle: 'resident', executionMode: 'script',
      workingDir: directory, scriptConfig: { command: `"${process.execPath}" "${script}"`, capabilities: [], timeoutMs: 30_000 },
      residentConfig: { heartbeatIntervalMs: 1000, heartbeatTimeoutMs: 5000, startTimeoutMs: 10_000, eventHardCapMs: 5000, stopGraceMs: 1000 },
    } as unknown as Schedule;
    const signal = () => new AbortController().signal;
    const config = resolveResidentConfig(schedule.residentConfig);
    const owners: NativeResidentOwner[] = [];
    const original = NativeResidentOwner.prototype.prepare;
    const observer = vi.spyOn(NativeResidentOwner.prototype, 'prepare').mockImplementation(function (this: NativeResidentOwner) {
      owners.push(this);
      return original.call(this);
    });
    try {
      await first.ensure({ schedule, config, signal: signal() });
      expect(owners).toHaveLength(1);
      owners[0].child.kill('SIGKILL');
      await expect.poll(() => first.statusFor('schedule').state, { timeout: 10_000 }).toBe('failed');
      await expect(first.release({ schedule, signal: signal() })).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
      await expect(second.ensure({ schedule, config, signal: signal() })).rejects.toMatchObject({ code: 'RESIDENT_STOP_UNCONFIRMED' });
      expect((await leaseStore.read('schedule'))?.pid).not.toBeNull();
    } finally {
      observer.mockRestore();
      first.dispose();
      second.dispose();
      sqlite.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);
});
