import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { httpServersForTask } from '../controller/execServerHttpServers';
import { ExecServerRelay } from '../controller/execServerRelay';
import { ExecutorWorkspace } from '../executor/workspace';

const REPO = path.resolve(__dirname, '../../../../../..');
const CODEX = path.join(REPO, 'apps', 'codex-package-bin', `${process.platform}-${process.arch}`, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
const STUBBORN = "trap '' TERM HUP INT; (trap '' TERM HUP INT; sleep 120) & echo $$ $!; wait";

interface Message { id?: number; method?: string; params?: { chunk?: string } }

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!fs.existsSync(CODEX))('stopping the native exec-server', () => {
  let root: string;
  let children: ChildProcess[];
  let commands: number[];
  const onLocalProcess = (child: ChildProcess) => { children.push(child); };

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exec-stop-')));
    children = [];
    commands = [];
  });

  afterEach(() => {
    for (const child of children) child.kill('SIGKILL');
    for (const pid of commands) if (alive(pid)) process.kill(pid, 'SIGKILL');
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('leaves no process after reading the configuration', { timeout: 30_000 }, async () => {
    const warn = vi.fn();
    for (let index = 0; index < 5; index += 1) {
      await httpServersForTask({ sessionId: randomUUID() }, { codexPath: CODEX, cwd: root, onLocalProcess, log: { warn } });
    }
    expect(warn).not.toHaveBeenCalled();
    expect(children).toHaveLength(5);
    await expect.poll(() => children.filter((child) => child.exitCode === null && child.signalCode === null).length, { timeout: 3_000 }).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('also stops commands that ignore termination', { timeout: 30_000 }, async () => {
    const messages: Message[] = [];
    let parts = '';
    const relay = new ExecServerRelay({
      codexPath: CODEX, cwd: root, workspace: new ExecutorWorkspace({ workingDir: root }), onLocalProcess,
      env: { HOME: root, CODEX_HOME: root, PATH: '/usr/bin:/bin' },
      authorize: () => ({ ok: true }),
      push: async (frames) => {
        for (const frame of frames) {
          if (frame.kind !== 'message') continue;
          parts += frame.data;
          if (!frame.more) { messages.push(JSON.parse(parts) as Message); parts = ''; }
        }
      },
    });
    const send = (message: unknown) => relay.handle({ t: 'ws', connId: 'c1', kind: 'message', data: JSON.stringify(message) });
    relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
    send({ id: 1, method: 'initialize', params: { clientName: 'cindy-test', clientVersion: '1' } });
    await expect.poll(() => messages.some(({ id }) => id === 1), { timeout: 10_000 }).toBe(true);
    send({ method: 'initialized', params: {} });
    send({ id: 2, method: 'process/start', params: {
      processId: 'p1', argv: ['/bin/sh', '-c', STUBBORN], cwd: pathToFileURL(root).href, env: {}, tty: false, pipeStdin: false, arg0: null,
    } });
    await expect.poll(() => {
      const output = messages.filter(({ method }) => method === 'process/output').map(({ params }) => Buffer.from(params?.chunk ?? '', 'base64').toString()).join('');
      commands = output.endsWith('\n') ? output.trim().split(' ').map(Number) : [];
      return commands.length;
    }, { timeout: 10_000 }).toBe(2);
    expect(commands.every(alive)).toBe(true);
    await relay.close();
    await expect.poll(() => [children[0].pid!, ...commands].filter(alive), { timeout: 3_000 }).toEqual([]);
  });
});
