import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextLoopTurn } from 'node:timers/promises';
import { registerAgentProcess, trackTaskExecutionProcess } from '../../../desktop/src/main/process-monitor/codex-process-registry.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { startHostProcessPriority } from './process-priority.js';

const IDLE = 'console.log("ready"); setInterval(() => {}, 1000)';
const PARENT = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(IDLE)}], { stdio: "inherit" })
  .on("spawn", function () { console.log("child " + this.pid); }); setInterval(() => {}, 1000)`;

function slowed(pid: number): boolean {
  if (process.platform !== 'darwin') return os.getPriority(pid) === os.constants.priority.PRIORITY_LOW;
  return Number(execFileSync('ps', ['-o', 'pri=', '-p', String(pid)], { encoding: 'utf8' })) <= 4;
}

it('applies the saved process priority to Host commands and engines, including what they start', { timeout: 90_000 }, async t => {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'host-priority-'));
  configureUserDataDir(profile);
  const save = (processPriority: string) => writeFileSync(path.join(profile, 'agent-resource-settings.json'),
    JSON.stringify({ maxConcurrentCommands: 4, processPriority, capToolchainThreads: true, saveWhenPowerIsShort: false }));
  const started: number[] = [];
  const launch = async (script: string): Promise<{ child: ChildProcess; pids: number[] }> => {
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    started.push(child.pid!);
    let text = '';
    while (!text.includes('ready') || (script === PARENT && !/child \d+\s/.test(text))) {
      text += String((await once(child.stdout!, 'data'))[0]);
    }
    const nested = /child (\d+)/.exec(text);
    if (nested) started.push(Number(nested[1]));
    return { child, pids: nested ? [child.pid!, Number(nested[1])] : [child.pid!] };
  };
  t.after(() => {
    for (const pid of started.reverse()) try { process.kill(pid, 'SIGKILL'); } catch {}
    rmSync(profile, { recursive: true, force: true });
  });

  const command = await launch(PARENT);
  trackTaskExecutionProcess(command.child, 'claude', 'task');
  const managed = [...command.pids];
  for (const kind of ['claude', 'codex', 'pi'] as const) {
    const engine = await launch(PARENT);
    t.after(registerAgentProcess(engine.child.pid!, kind, 'task-host', 'task'));
    managed.push(...engine.pids);
  }
  const unrelated = await launch(IDLE);

  save('lowest');
  const watcher = startHostProcessPriority();
  t.after(() => watcher.stop());
  const settle = async (expected: boolean) => {
    for (let sweep = 0; sweep < 3 && managed.some(pid => slowed(pid) !== expected); sweep += 1) await watcher.tickOnce();
    assert.deepEqual(managed.map(slowed), managed.map(() => expected));
  };

  await settle(true);
  assert.deepEqual([...unrelated.pids, process.pid].map(slowed), [false, false]);

  if (process.platform !== 'linux') {
    save('normal');
    await settle(false);
  }
});

it('applies the default low priority to Host commands only after the Host itself stalls', { timeout: 60_000 }, async t => {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'host-stall-'));
  configureUserDataDir(profile);
  const command = spawn(process.execPath, ['-e', IDLE], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => {
    command.kill('SIGKILL');
    rmSync(profile, { recursive: true, force: true });
  });
  await once(command.stdout!, 'data');
  if (process.platform === 'win32') os.setPriority(command.pid!, os.constants.priority.PRIORITY_NORMAL);
  trackTaskExecutionProcess(command, 'claude', 'task');
  const lowered = () => process.platform === 'darwin'
    ? slowed(command.pid!)
    : os.getPriority(command.pid!) === os.constants.priority.PRIORITY_BELOW_NORMAL;

  const watcher = startHostProcessPriority();
  t.after(() => watcher.stop());
  await watcher.tickOnce();
  assert.equal(lowered(), false);

  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_500);
  await nextLoopTurn();
  await nextLoopTurn();
  await watcher.tickOnce();
  assert.equal(lowered(), true);
});
