import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { Scheduler, resolveResidentConfig, type Schedule } from '@cindy/maker-scheduler';
import { canTakeoverLease, type ResidentLease, type ResidentLeaseStore } from '../resident-lease-store';
import { ResidentSupervisor } from '../resident-supervisor';
import { ResidentScriptExecutor } from '../resident-script-runner';

class MemoryLeaseStore implements ResidentLeaseStore {
  row: ResidentLease | null = null;
  async read() { return this.row; }
  async list() { return this.row ? [this.row] : []; }
  async takeover(scheduleId: string) {
    if (this.row && !canTakeoverLease(this.row)) return null;
    return this.row = { scheduleId, generation: (this.row?.generation ?? 0) + 1, state: 'starting', pid: null, startedAt: null, restartCount: 0, restartTimestamps: [] };
  }
  async update(_id: string, generation: number, patch: Partial<ResidentLease>) {
    if (!this.row || this.row.generation !== generation) return false;
    this.row = { ...this.row, ...patch };
    return true;
  }
  async deleteForSchedule() { this.row = null; }
}

async function alive(pid: number) {
  try { return !/^\d+ \(.*\) Z /.test(await readFile(`/proc/${pid}/stat`, 'utf8')); }
  catch (error) {
    if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

async function group(pid: number) {
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
}

async function waitDead(pids: number[]) {
  // real-wait: Poll kernel process state until the real process group exits.
  await expect.poll(async () => Promise.all(pids.map(alive)), { timeout: 8000, interval: 50 }).toEqual(pids.map(() => false));
}

const script = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.appendFileSync(process.argv[2], JSON.stringify([process.pid, child.pid]) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') process.stdout.write(JSON.stringify({ protocol: 'cindy-script/1', type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: 1000 }) + '\\n');
});
setInterval(() => {}, 1000);
`;

describe.skipIf(process.platform !== 'linux')('POSIX supervisor and scheduler lifecycle', () => {
  beforeAll(() => { execFileSync(process.execPath, [fileURLToPath(new URL('../../../../native/posix-resident-owner/build.mjs', import.meta.url))]); });
  it('stops, resumes and restarts actual script groups', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'resident-lifecycle-'));
    const path = join(dir, 'script.cjs');
    const pidsPath = join(dir, 'pids');
    await writeFile(path, script);
    let schedule = { id: 'resident', name: 'resident', status: 'active', lifecycle: 'resident', executionMode: 'script', manual: true, cronExpr: '* * * * *', timezone: 'UTC', workingDir: dir,
      scriptConfig: { command: `${JSON.stringify(process.execPath)} ${JSON.stringify(path)} ${JSON.stringify(pidsPath)}`, capabilities: [], timeoutMs: 30000 },
      residentConfig: { heartbeatIntervalMs: 1000, heartbeatTimeoutMs: 30000, startTimeoutMs: 10000, eventHardCapMs: 5000, stopGraceMs: 1000 },
    } as unknown as Schedule;
    const leaseStore = new MemoryLeaseStore();
    const owner = fileURLToPath(new URL(`../../../../native/posix-resident-owner/dist/${process.platform}-${process.arch}/cindy-resident-owner`, import.meta.url));
    const supervisor = new ResidentSupervisor({ leaseStore, callCapability: async () => null,
      createExecutor: options => new ResidentScriptExecutor({ ...options, posixResidentOwner: owner }) });
    const signal = () => new AbortController().signal;
    const ensure = () => supervisor.ensure({ schedule, config: resolveResidentConfig(schedule.residentConfig), signal: signal() });
    const storage = { get: async () => schedule, update: async (_id: string, patch: Partial<Schedule>) => schedule = { ...schedule, ...patch } };
    const scheduler = new Scheduler({ storage: storage as never, runner: {
      fire: async () => ({ sessionId: '' }),
      ensureResidentExecutor: input => supervisor.ensure(input),
      releaseResidentExecutor: input => supervisor.release(input),
      fenceResidentScheduleUpdate: value => supervisor.fenceScheduleUpdate(value),
    } });
    const generations: number[][] = [];
    const capture = async () => {
      const lines = (await readFile(pidsPath, 'utf8')).trim().split('\n');
      const pair = JSON.parse(lines[lines.length - 1]) as number[];
      expect(pair).toHaveLength(2);
      expect(await Promise.all(pair.map(alive))).toEqual([true, true]);
      const groups = await Promise.all(pair.map(group));
      expect(groups[0]).toBe(groups[1]);
      generations.push(pair);
      return pair;
    };
    try {
      await ensure();
      const first = await capture();
      await supervisor.release({ schedule, signal: signal() });
      await waitDead(first);
      await ensure();
      const second = await capture();
      await scheduler.pause(schedule.id);
      expect(schedule.status).toBe('paused');
      await waitDead(second);
      await scheduler.resume(schedule.id);
      expect(schedule.status).toBe('active');
      const third = await capture();
      await supervisor.restart(schedule);
      await waitDead(third);
      const fourth = await capture();
      expect(new Set(generations.map(pair => pair[0])).size).toBe(4);
      await supervisor.release({ schedule, signal: signal() });
      await waitDead(fourth);
    } finally {
      await supervisor.release({ schedule, signal: signal() }).catch(() => {});
      supervisor.dispose();
      for (const pair of generations) for (const pid of pair) if (await alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
      await rm(dir, { recursive: true, force: true });
    }
  }, 90000);

  it('cleans the actual supervisor script group after the host is killed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'resident-crash-'));
    const fixture = fileURLToPath(new URL('./fixtures/posix-supervisor-crash.ts', import.meta.url));
    const host = spawn(process.execPath, ['--import', 'tsx', fixture, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let errors = '';
    host.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
    let pids: number[] = [];
    try {
      await new Promise<void>((resolve, reject) => {
        // real-wait: Bound the wait for the real host startup event.
        const timer = setTimeout(() => reject(new Error(`host startup timed out: ${errors}`)), 30000);
        host.stdout.setEncoding('utf8').on('data', chunk => {
          if (String(chunk).includes('ready')) { clearTimeout(timer); resolve(); }
        });
        host.once('exit', code => { clearTimeout(timer); reject(new Error(`host exited ${code}: ${errors}`)); });
      });
      pids = JSON.parse(await readFile(join(dir, 'crash-pids'), 'utf8'));
      expect(pids).toHaveLength(2);
      expect(await Promise.all(pids.map(alive))).toEqual([true, true]);
      const groups = await Promise.all(pids.map(group));
      expect(groups[0]).toBe(groups[1]);
      host.kill('SIGKILL');
      await waitDead(pids);
    } finally {
      host.kill('SIGKILL');
      if (!pids.length) {
        try { pids = JSON.parse(await readFile(join(dir, 'crash-pids'), 'utf8')); } catch {}
      }
      for (const pid of pids) if (await alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);
});
