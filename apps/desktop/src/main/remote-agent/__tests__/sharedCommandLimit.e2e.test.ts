import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCommandAdmission } from '../../maker-host/command-admission';
import { createCommandConcurrencyGate, type CommandConcurrencyGate } from '../../maker-host/command-concurrency-gate';
import { ExecServerRelay } from '../controller/execServerRelay';
import { RemoteExecutor } from '../executor/executor';
import { ExecutorGate } from '../executor/gate';
import { ExecutorWorkspace } from '../executor/workspace';

const REPO = path.resolve(__dirname, '../../../../../..');
const CODEX = path.join(REPO, 'apps', 'codex-package-bin', `${process.platform}-${process.arch}`, 'bin', 'codex');
const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

describe.skipIf(!fs.existsSync(CODEX) || process.platform === 'win32')('shared limit for commands run for other devices', () => {
  let root: string;
  let gate: CommandConcurrencyGate;
  let executor: RemoteExecutor;
  let relay: ExecServerRelay;
  let messages: Array<{ id?: number; method?: string; params?: { processId?: string }; error?: { message: string } }>;

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-shared-limit-')));
    gate = createCommandConcurrencyGate({ readMaxConcurrent: () => 1, log });
    const workspace = new ExecutorWorkspace({ workingDir: root });
    executor = new RemoteExecutor({
      workspace, gate: new ExecutorGate(workspace, 'full'), rgPath: 'unused', tempDir: path.join(root, 'tmp'),
      admitCommand: createCommandAdmission(gate, 'claude-task'),
    });
    messages = [];
    let parts = '';
    relay = new ExecServerRelay({
      codexPath: CODEX, cwd: root, workspace, admitCommand: createCommandAdmission(gate, 'codex-task'),
      env: { HOME: root, CODEX_HOME: root, PATH: process.env.PATH },
      authorize: (action) => executor.check(action),
      push: async (frames) => {
        for (const frame of frames) {
          if (frame.kind !== 'message') continue;
          parts += frame.data;
          if (!frame.more) { messages.push(JSON.parse(parts)); parts = ''; }
        }
      },
    });
    fs.writeFileSync(path.join(root, 'work.sh'), [
      'echo "start $1" >> log.txt', 'while [ ! -f "finish-$1" ]; do sleep 0.05; done', 'echo "end $1" >> log.txt', '',
    ].join('\n'));
    relay.handle({ t: 'ws', connId: 'c', kind: 'open', path: '/ws/exec-server' });
    send({ id: 1, method: 'initialize', params: { clientName: 'cindy-test', clientVersion: '1' } });
    await expect.poll(() => messages.find((item) => item.id === 1), { timeout: 5000 }).toBeDefined();
    send({ method: 'initialized', params: {} });
  });

  afterEach(async () => {
    for (const name of ['a', 'b', 'c', 'x', 'y']) finish(name);
    relay.close();
    await executor.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const send = (message: unknown) => relay.handle({ t: 'ws', connId: 'c', kind: 'message', data: JSON.stringify(message) });
  const startCodex = (id: number, command: string) => send({ id, method: 'process/start', params: {
    processId: `p${id}`, argv: ['sh', '-c', command], cwd: pathToFileURL(root).href, env: {}, tty: false,
  } });
  const startClaude = (command: string, background = true) => executor.callTool('Bash', { command, run_in_background: background });
  const finish = (name: string) => fs.writeFileSync(path.join(root, `finish-${name}`), '');
  const lines = () => (fs.existsSync(path.join(root, 'log.txt')) ? fs.readFileSync(path.join(root, 'log.txt'), 'utf8').trim().split('\n') : []);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

  it('runs heavy Codex and Claude commands one after another, each exactly once', async () => {
    startCodex(2, 'sh work.sh a');
    await expect.poll(lines, { timeout: 5000 }).toEqual(['start a']);
    startCodex(3, 'sh work.sh b');
    const claude = startClaude('sh work.sh c');
    await settle();
    expect(lines()).toEqual(['start a']);
    expect(gate.snapshot()).toEqual({ running: 1, queued: 2 });
    finish('a');
    await expect.poll(lines, { timeout: 5000 }).toEqual(['start a', 'end a', 'start b']);
    finish('b');
    await expect.poll(lines, { timeout: 5000 }).toEqual(['start a', 'end a', 'start b', 'end b', 'start c']);
    expect((await claude).isError).toBeFalsy();
    finish('c');
    await expect.poll(() => gate.snapshot(), { timeout: 5000 }).toEqual({ running: 0, queued: 0 });
    expect(lines()).toHaveLength(6);
  });

  it('keeps light commands and long-running services out of the queue', async () => {
    startCodex(2, 'sh work.sh a');
    await expect.poll(lines, { timeout: 5000 }).toEqual(['start a']);
    startCodex(3, 'echo light >> light.txt');
    await expect.poll(() => fs.existsSync(path.join(root, 'light.txt')), { timeout: 5000 }).toBe(true);
    expect((await startClaude('echo ok', false)).content).toEqual([{ type: 'text', text: 'ok' }]);
  });

  it('counts a command with several child processes once and holds its slot until all of it ends', async () => {
    startCodex(2, 'sh work.sh a & sh work.sh b & wait');
    await expect.poll(() => lines().sort(), { timeout: 5000 }).toEqual(['start a', 'start b']);
    expect(gate.snapshot()).toEqual({ running: 1, queued: 0 });
    startCodex(3, 'sh work.sh c');
    finish('a');
    await settle();
    expect(lines()).not.toContain('start c');
    finish('b');
    await expect.poll(lines, { timeout: 5000 }).toContain('start c');
  });

  it('never starts queued commands after the task is stopped', async () => {
    startCodex(2, 'sh work.sh a');
    await expect.poll(lines, { timeout: 5000 }).toEqual(['start a']);
    startCodex(3, 'sh work.sh x');
    const claude = startClaude('sh work.sh y');
    await settle();
    relay.cancelQueuedStarts();
    executor.cancelQueuedCommands();
    await expect.poll(() => messages.find((item) => item.id === 3)?.error?.message, { timeout: 5000 }).toContain('cancelled');
    expect((await claude).isError).toBe(true);
    finish('a');
    await expect.poll(() => gate.snapshot(), { timeout: 5000 }).toEqual({ running: 0, queued: 0 });
    await settle();
    expect(lines()).toEqual(['start a', 'end a']);
    startCodex(4, 'sh work.sh b');
    await expect.poll(lines, { timeout: 5000 }).toContain('start b');
  });

  it('frees running and queued commands when the connection ends', async () => {
    startCodex(2, 'sh work.sh a');
    await expect.poll(lines, { timeout: 5000 }).toEqual(['start a']);
    startCodex(3, 'sh work.sh x');
    const claude = startClaude('sh work.sh c');
    await settle();
    relay.close();
    await expect.poll(lines, { timeout: 5000 }).toEqual(['start a', 'start c']);
    expect((await claude).isError).toBeFalsy();
    await settle();
    expect(lines()).not.toContain('start x');
  });

  it('frees the slot when a command cannot start or is stopped', async () => {
    send({ id: 2, method: 'process/start', params: {
      processId: 'p2', argv: [path.join(root, 'missing.sh')], cwd: pathToFileURL(root).href, env: {}, tty: false,
    } });
    await expect.poll(() => messages.some((item) => item.id === 2), { timeout: 5000 }).toBe(true);
    await expect.poll(() => gate.snapshot().running, { timeout: 5000 }).toBe(0);
    const started = await startClaude('sh work.sh a');
    await expect.poll(lines, { timeout: 5000 }).toEqual(['start a']);
    const id = /bash_\w+/.exec(started.content.map((item) => ('text' in item ? item.text : '')).join(''))![0];
    await executor.callTool('KillShell', { shell_id: id, bash_id: id });
    await expect.poll(() => gate.snapshot().running, { timeout: 5000 }).toBe(0);
  });
});
