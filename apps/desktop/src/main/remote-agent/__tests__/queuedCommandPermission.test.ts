import '../executor/__tests__/foregroundScopeFixture.js';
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

const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
const FAKE_EXEC_SERVER = [
  `#!${process.execPath}`,
  "const fs = require('node:fs');",
  "require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {",
  '  const message = JSON.parse(line);',
  "  if (message.id !== undefined) process.stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\\n');",
  "  if (message.method !== 'process/start') return;",
  "  fs.appendFileSync('started.txt', 'codex\\n');",
  "  for (const method of ['process/exited', 'process/closed']) {",
  "    process.stdout.write(JSON.stringify({ method, params: { processId: message.params.processId, seq: 1, exitCode: 0 } }) + '\\n');",
  '  }',
  '});',
  '',
].join('\n');

describe.skipIf(process.platform === 'win32')('permissions that change while a command is queued', () => {
  let root: string;
  let gate: CommandConcurrencyGate;
  let permissions: ExecutorGate;
  let executor: RemoteExecutor;
  let relay: ExecServerRelay;
  let revoke: () => void;
  let replies: Array<{ id?: number; error?: { message: string } }>;

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-queued-permission-')));
    const codexPath = path.join(root, 'fake-codex');
    fs.writeFileSync(codexPath, FAKE_EXEC_SERVER, { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'work.sh'), 'echo "$1" >> started.txt\n');
    fs.writeFileSync(path.join(root, '.env'), 'A=1\n');
    gate = createCommandConcurrencyGate({ readMaxConcurrent: () => 1, log });
    const workspace = new ExecutorWorkspace({ workingDir: root });
    permissions = new ExecutorGate(workspace, 'full', Date.now, { confirmCredentials: true });
    executor = new RemoteExecutor({
      workspace, gate: permissions, rgPath: 'unused', tempDir: path.join(root, 'tmp'),
      admitCommand: createCommandAdmission(gate, 'claude-task'),
      credentialGrant: { remember: () => {}, forget: () => {}, watch: (changed) => { revoke = changed; return () => {}; } },
    });
    replies = [];
    relay = new ExecServerRelay({
      codexPath, cwd: root, workspace, admitCommand: createCommandAdmission(gate, 'codex-task'),
      authorize: (action) => executor.check(action),
      permissionVersion: () => executor.permissionVersion(),
      push: async (frames) => {
        for (const frame of frames) if (frame.kind === 'message') replies.push(JSON.parse(frame.data!));
      },
    });
    relay.handle({ t: 'ws', connId: 'c', kind: 'open', path: '/ws/exec-server' });
    await gate.acquire({ toolUseId: 'busy', sessionId: 'other', heavy: true });
  });

  afterEach(async () => {
    relay.close();
    await executor.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const started = () => (fs.existsSync(path.join(root, 'started.txt'))
    ? fs.readFileSync(path.join(root, 'started.txt'), 'utf8').trim().split('\n').sort() : []);

  async function queueAll(suffix = '') {
    const claude = executor.callTool('Bash', { command: `sh work.sh claude${suffix}` })
      .then((result) => result.content.map((item) => ('text' in item ? item.text : '')).join(''));
    const pi = executor.handle('exec.run', { command: `sh work.sh pi${suffix}` }).then(() => 'started', (error: Error) => error.message);
    relay.handle({ t: 'ws', connId: 'c', kind: 'message', data: JSON.stringify({ id: 7, method: 'process/start', params: {
      processId: 'p7', argv: ['sh', '-c', `sh work.sh codex${suffix}`], cwd: pathToFileURL(root).href, env: {}, tty: false,
    } }) });
    await expect.poll(() => gate.snapshot().queued, { timeout: 5000 }).toBe(3);
    return { claude, pi, codex: () => replies.find((item) => item.id === 7)?.error?.message };
  }

  async function expectNothingStarts(queued: Awaited<ReturnType<typeof queueAll>>) {
    gate.release('busy', 'finished', 'other');
    expect(await queued.claude).toContain('permissions changed');
    expect(await queued.pi).toContain('permissions changed');
    await expect.poll(queued.codex, { timeout: 5000 }).toContain('permissions changed');
    expect(gate.snapshot()).toEqual({ running: 0, queued: 0 });
    expect(started()).toEqual([]);
  }

  it('starts nothing that the new mode would ask about', async () => {
    const queued = await queueAll();
    executor.setGateMode('plan');
    await expectNothingStarts(queued);
  });

  it('starts nothing that relied on revoked access to credentials', async () => {
    permissions.allowCredentialsForSession();
    const queued = await queueAll(' && cat .env');
    revoke();
    await expectNothingStarts(queued);
  });

  it('still starts what the new mode allows', async () => {
    const queued = await queueAll();
    executor.setGateMode('normal');
    executor.setGateMode('full');
    gate.release('busy', 'finished', 'other');
    expect(await queued.pi).toBe('started');
    await queued.claude;
    await expect.poll(started, { timeout: 5000 }).toEqual(['claude', 'codex', 'pi']);
    expect(queued.codex()).toBeUndefined();
  });
});
