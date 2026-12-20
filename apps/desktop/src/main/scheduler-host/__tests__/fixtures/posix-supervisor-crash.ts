import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ResidentScriptExecutor } from '../../resident-script-runner.js';
import { resolveResidentConfig, type Schedule } from '@cindy/maker-scheduler';
import { ResidentSupervisor } from '../../resident-supervisor.js';
import type { ResidentLease, ResidentLeaseStore } from '../../resident-lease-store.js';

let row: ResidentLease | null = null;
const store: ResidentLeaseStore = {
  read: async () => row,
  takeover: async scheduleId => row = { scheduleId, generation: 1, state: 'starting', pid: null, startedAt: null, restartCount: 0, restartTimestamps: [] },
  update: async (_id, generation, patch) => {
    if (!row || row.generation !== generation) return false;
    row = { ...row, ...patch };
    return true;
  },
  deleteForSchedule: async () => { row = null; },
};
async function main() {
const dir = process.argv[2];
const script = join(dir, 'crash-script.cjs');
const pids = join(dir, 'crash-pids');
await writeFile(script, `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(process.argv[2], JSON.stringify([process.pid, child.pid]));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  if (JSON.parse(line).type === 'start') process.stdout.write(JSON.stringify({ protocol: 'cindy-script/1', type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: 1000 }) + '\\n');
});
setInterval(() => {}, 1000);
`);
const schedule = { id: 'crash', name: 'crash', status: 'active', lifecycle: 'resident', executionMode: 'script', workingDir: dir,
  scriptConfig: { command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${JSON.stringify(pids)}`, capabilities: [], timeoutMs: 30000 },
  residentConfig: { heartbeatIntervalMs: 1000, heartbeatTimeoutMs: 30000, startTimeoutMs: 10000, eventHardCapMs: 5000, stopGraceMs: 1000 },
} as unknown as Schedule;
const owner = fileURLToPath(new URL(`../../../../../native/posix-resident-owner/dist/${process.platform}-${process.arch}/cindy-resident-owner`, import.meta.url));
const supervisor = new ResidentSupervisor({ leaseStore: store, callCapability: async () => null,
  createExecutor: options => new ResidentScriptExecutor({ ...options, posixResidentOwner: owner }) });
await supervisor.ensure({ schedule, config: resolveResidentConfig(schedule.residentConfig), signal: new AbortController().signal });
process.stdout.write('ready\n');
setInterval(() => {}, 1000);
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
