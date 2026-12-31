import { slowListings } from '../test-support/slow-process-listing.js';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import type { OsProcessRow } from '../../../desktop/src/main/process-monitor/agent-scan.js';
import { registerAgentProcess } from '../../../desktop/src/main/process-monitor/codex-process-registry.js';
import { trackAgentProcesses } from './agent-process-shutdown.js';
import { limitStopListings } from './process-listing.js';

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const COMMAND = `process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000);`;
const AGENT = `
  const command = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(COMMAND)}], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  command.stdout.once('data', () => process.stdout.write(String(command.pid)));
  setInterval(() => {}, 1000);`;

async function start(context: TestContext, script: string) {
  const child: ChildProcess = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  context.after(() => { child.kill('SIGKILL'); });
  const [text] = await once(child.stdout!, 'data');
  return { child, text: String(text) };
}

test('a command that ignores the stop is ended with its agent, and nothing else is', { skip: process.platform === 'win32' }, async context => {
  for (const kind of ['claude', 'codex', 'pi'] as const) {
    const agent = await start(context, AGENT);
    const command = Number(agent.text);
    context.after(() => { if (alive(command)) process.kill(command, 'SIGKILL'); });
    const other = await start(context, COMMAND);
    context.after(registerAgentProcess(agent.child.pid!, kind, 'task-host', 'task'));
    const end = await trackAgentProcesses();
    const exited = once(agent.child, 'exit');
    agent.child.kill('SIGTERM');
    await exited;
    assert.ok(alive(command), 'the command outlives its agent');
    await end(0);
    assert.equal(alive(command), false, kind);
    assert.ok(alive(other.child.pid!), 'a program Cindy did not start for an agent keeps running');
  }
});

const row = (pid: number, ppid: number, startIdentity = 'start'): OsProcessRow =>
  ({ pid, ppid, startIdentity, state: 'S', cmdLineLower: '', memoryKb: 0, cpuPercent: 0, cpuTimeMs: null });

function processes(...scans: OsProcessRow[][]) {
  const killed: number[] = [];
  return { killed, hasAgents: () => true, isAgent: (pid: number) => pid === 10, kill: (pid: number) => { killed.push(pid); },
    scan: async () => ({ rows: scans.length > 1 ? scans.shift()! : scans[0]!, childrenByParent: new Map() }) };
}

test('an agent that leaves in time is not killed, and a reused process number is left alone', async () => {
  const leaving = processes([row(10, process.pid), row(11, 10)], [row(10, process.pid), row(11, 10)], []);
  await (await trackAgentProcesses(leaving))(1_000);
  assert.deepEqual(leaving.killed, []);

  const reused = processes([row(10, process.pid), row(11, 10)], [row(11, 1, 'later')]);
  await (await trackAgentProcesses(reused))(0);
  assert.deepEqual(reused.killed, []);
});

test('a stop without agents never looks at the running programs', async () => {
  const idle = { ...processes([]), hasAgents: () => false, scan: async () => { throw new Error('ps is gone'); } };
  await (await trackAgentProcesses(idle))(0);
});

test('an agent process that cannot be ended fails the shutdown', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  context.mock.method(performance, 'now', () => now += 1_500);
  const stuck = processes([row(10, process.pid)]);
  const ending = (await trackAgentProcesses(stuck))(0);
  const refused = assert.rejects(ending, /still running/);
  for (let turn = 0; turn < 4; turn++) { await new Promise(resolve => setImmediate(resolve)); context.mock.timers.tick(100); }
  await refused;
  assert.deepEqual(stuck.killed, [10]);
});

test('a listing that times out once is repeated, and what it finds is still ended', { skip: process.platform === 'win32' }, async context => {
  const agent = await start(context, AGENT);
  const command = Number(agent.text);
  context.after(() => { if (alive(command)) process.kill(command, 'SIGKILL'); });
  context.after(registerAgentProcess(agent.child.pid!, 'claude', 'task-host', 'task'));
  limitStopListings(30_000);
  const tracking = slowListings(1);
  const end = await trackAgentProcesses();
  assert.deepEqual(tracking, [5_000, 10_000]);
  const exited = once(agent.child, 'exit');
  agent.child.kill('SIGTERM');
  await exited;
  slowListings(1);
  await end(0);
  assert.equal(alive(command), false);
});

test('a listing that times out twice fails the shutdown instead of counting as no processes', { skip: process.platform === 'win32' }, async context => {
  const agent = await start(context, AGENT);
  const command = Number(agent.text);
  context.after(() => { if (alive(command)) process.kill(command, 'SIGKILL'); });
  context.after(registerAgentProcess(agent.child.pid!, 'claude', 'task-host', 'task'));
  limitStopListings(30_000);
  const end = await trackAgentProcesses();
  slowListings(2);
  await assert.rejects(end(0), { killed: true });
  slowListings(2);
  await assert.rejects(trackAgentProcesses(), { killed: true });
});

test('a listing slower than the whole wait still leaves time to end the agent', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  context.mock.method(performance, 'now', () => now += 6_000);
  const slow = processes([row(10, process.pid)], [row(10, process.pid)], []);
  const ending = (await trackAgentProcesses(slow))(3_000);
  for (let turn = 0; turn < 3; turn++) { await new Promise(resolve => setImmediate(resolve)); context.mock.timers.tick(100); }
  await ending;
  assert.deepEqual(slow.killed, [10]);
});
