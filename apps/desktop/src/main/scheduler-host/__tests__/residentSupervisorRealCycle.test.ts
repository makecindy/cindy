import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { Schedule, ScheduleResidentConfig } from '@cindy/maker-scheduler';

import type { ResidentLease, ResidentLeaseStore } from '../resident-lease-store';
import { ResidentScriptExecutor } from '../resident-script-runner';
import { ResidentSupervisor } from '../resident-supervisor';

class MemoryLeaseStore implements ResidentLeaseStore {
  readonly rows = new Map<string, ResidentLease>();
  async read(scheduleId: string): Promise<ResidentLease | null> {
    return this.rows.get(scheduleId) ?? null;
  }
  async takeover(scheduleId: string, _now: number): Promise<ResidentLease | null> {
    const current = this.rows.get(scheduleId);
    const next: ResidentLease = {
      scheduleId,
      generation: (current?.generation ?? 0) + 1,
      state: 'starting',
      pid: null,
      startedAt: null,
      restartCount: current?.restartCount ?? 0,
      restartTimestamps: current?.restartTimestamps ?? [],
    };
    this.rows.set(scheduleId, next);
    return next;
  }
  async update(scheduleId: string, generation: number, patch: Partial<ResidentLease>): Promise<boolean> {
    const current = this.rows.get(scheduleId);
    if (!current || current.generation !== generation) return false;
    this.rows.set(scheduleId, { ...current, ...patch });
    return true;
  }
  async deleteForSchedule(scheduleId: string): Promise<void> {
    this.rows.delete(scheduleId);
  }
  async list(): Promise<ResidentLease[]> {
    return [...this.rows.values()];
  }
}

const fixture = String.raw`
const readline = require('node:readline');
const fs = require('node:fs');
const rl = readline.createInterface({ input: process.stdin });
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\n');
const marker = process.argv[2];
let heartbeat = null;
rl.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') {
    emit({ protocol: 'cindy-script/1', type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: 200 });
    heartbeat = setInterval(() => emit({ protocol: 'cindy-script/1', type: 'heartbeat', memoryBytes: 32 * 1024 * 1024 }), 200);
    if (!fs.existsSync(marker)) {
      fs.writeFileSync(marker, 'first');
      setTimeout(() => { clearInterval(heartbeat); heartbeat = null; }, 700);
    }
  } else if (frame.type === 'event') {
    setTimeout(() => emit({ protocol: 'cindy-script/1', type: 'event_result', seq: frame.seq, ok: true, summary: 'real-cycle-ok' }), 100);
  } else if (frame.type === 'stop') {
    if (heartbeat) clearInterval(heartbeat);
    emit({ protocol: 'cindy-script/1', type: 'complete', resultText: 'done' });
    setTimeout(() => process.exit(0), 20);
  }
});
rl.on('close', () => process.exit(0));
`;

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {});
});

function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    // real-wait: 轮询真实子进程的重启与收尾状态
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('timeout waiting for condition'));
      }
    }, 50);
  });
}

describe('resident real cycle', () => {
  it('starts, delivers, restarts after a heartbeat stop and shuts down', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cindy-resident-cycle-'));
    dirs.push(dir);
    const script = join(dir, 'fixture.cjs');
    const marker = join(dir, 'first-run.marker');
    await writeFile(script, fixture, 'utf8');
    const command = `"${process.execPath}" "${script}" "${marker}"`;
    const schedule: Schedule = {
      id: 'real-cycle',
      name: '真实周期',
      status: 'active',
      lifecycle: 'resident',
      executionMode: 'script',
      scriptConfig: { command, capabilities: [], timeoutMs: 30_000 },
      workingDir: dir,
      residentConfig: {
        heartbeatIntervalMs: 200,
        heartbeatTimeoutMs: 1_200,
        startTimeoutMs: 3_000,
        eventHardCapMs: 5_000,
        stopGraceMs: 1_000,
        maxRestartsPerHour: 5,
        breakerCooldownMs: 10_000,
        memoryLimitMb: 256,
      },
    } as unknown as Schedule;
    const leaseStore = new MemoryLeaseStore();
    const posixResidentOwner = process.platform === 'win32' ? undefined : join(dir, 'cindy-resident-owner');
    if (posixResidentOwner) {
      const build = fileURLToPath(new URL('../../../../native/posix-resident-owner/build.mjs', import.meta.url));
      execFileSync(process.execPath, [build, posixResidentOwner]);
    }
    const supervisor = new ResidentSupervisor({
      leaseStore, callCapability: async () => null,
      createExecutor: options => new ResidentScriptExecutor({ ...options, posixResidentOwner }),
    });
    const signal = () => new AbortController().signal;
    const input = { schedule, config: schedule.residentConfig as Required<ScheduleResidentConfig>, signal: signal() };
    await supervisor.ensure(input);
    expect(supervisor.statusFor(schedule.id).state).toBe('ready');

    await waitFor(() => (leaseStore.rows.get(schedule.id)?.restartCount ?? 0) >= 1, 8_000);
    await waitFor(() => supervisor.statusFor(schedule.id).state === 'ready', 8_000);
    const result = await supervisor.deliver(schedule, {
      runId: 'real-cycle-run',
      firedAt: Date.now(),
      timed: true,
      signal: signal(),
    });
    expect(result.resultText).toBe('real-cycle-ok');
    expect(leaseStore.rows.get(schedule.id)?.generation).toBe(2);

    await supervisor.release({ schedule, signal: signal() });
    expect(supervisor.statusFor(schedule.id).state).toBe('stopped');
  }, 30_000);
});
