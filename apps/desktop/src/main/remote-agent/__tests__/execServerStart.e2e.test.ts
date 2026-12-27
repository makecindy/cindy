import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExecServerRelay } from '../controller/execServerRelay';
import { approvalConfirmation } from '../controller/startRemote';
import { RemoteExecutor } from '../executor/executor';
import { ExecutorGate, type ExecutorAction, type ExecutorGateMode } from '../executor/gate';
import { ExecutorWorkspace } from '../executor/workspace';

const REPO = path.resolve(__dirname, '../../../../../..');
const CODEX = path.join(REPO, 'apps', 'codex-package-bin', `${process.platform}-${process.arch}`, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');

interface RelayedMessage {
  id?: number;
  method?: string;
  params?: { processId?: string; chunk?: string };
  result?: { environmentInfo?: { shell?: { path?: string } } };
  error?: { message: string };
}

describe.skipIf(!fs.existsSync(CODEX) || process.platform === 'win32')('native exec-server start command check', () => {
  let root: string;
  let marker: string;
  let dispose: (() => void) | undefined;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exec-start-')));
    marker = path.join(root, 'marker');
    fs.writeFileSync(path.join(root, 'hello.txt'), 'hello');
    fs.writeFileSync(path.join(root, 'settings'), `touch '${marker}'\n`);
    fs.mkdirSync(path.join(root, 'A=b'));
    for (const name of ['bash', 'env', 'A=b/run']) {
      fs.writeFileSync(path.join(root, name), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    }
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function connect(mode: ExecutorGateMode, allow = false) {
    const workspace = new ExecutorWorkspace({ workingDir: root });
    const shown: unknown[] = [];
    const confirm = vi.fn(async (action: ExecutorAction) => {
      shown.push(approvalConfirmation(action).input.command);
      return allow;
    });
    const executor = new RemoteExecutor({ workspace, gate: new ExecutorGate(workspace, mode), rgPath: 'unused', confirm });
    const messages: RelayedMessage[] = [];
    let parts = '';
    const relay = new ExecServerRelay({
      codexPath: CODEX,
      cwd: root,
      workspace,
      env: { HOME: root, CODEX_HOME: root, PATH: '/usr/bin:/bin' },
      authorize: (action) => executor.check(action),
      confirm: (...args) => executor.confirm(...args),
      push: async (frames) => {
        for (const frame of frames) {
          if (frame.kind !== 'message') continue;
          parts += frame.data;
          if (!frame.more) { messages.push(JSON.parse(parts)); parts = ''; }
        }
      },
    });
    dispose = () => { relay.close(); void executor.close(); };
    const send = (message: unknown) => relay.handle({ t: 'ws', connId: 'start', kind: 'message', data: JSON.stringify(message) });
    relay.handle({ t: 'ws', connId: 'start', kind: 'open', path: '/ws/exec-server' });
    send({ id: 1, method: 'initialize', params: { clientName: 'cindy-test', clientVersion: '1' } });
    await expect.poll(() => messages.find((item) => item.id === 1), { timeout: 5000 }).toBeDefined();
    send({ method: 'initialized', params: {} });
    let id = 1;
    const run = async (argv: string[], params: Record<string, unknown> = {}) => {
      id += 1;
      const requestId = id;
      const processId = `p${requestId}`;
      send({ id: requestId, method: 'process/start', params: {
        processId, argv, cwd: pathToFileURL(root).href, env: {}, tty: false, pipeStdin: false, arg0: null, ...params,
      } });
      await expect.poll(() => messages.some((item) => (item.id === requestId && item.error)
        || (item.method === 'process/closed' && item.params?.processId === processId)), { timeout: 5000 }).toBe(true);
      return {
        error: messages.find((item) => item.id === requestId)?.error?.message,
        output: messages.filter((item) => item.method === 'process/output' && item.params?.processId === processId)
          .map((item) => Buffer.from(item.params?.chunk ?? '', 'base64').toString()).join(''),
      };
    };
    const shell = messages.find((item) => item.id === 1)?.result?.environmentInfo?.shell?.path ?? '';
    return { run, shown, shell };
  }

  const starts: Array<[string, string[], Record<string, unknown>, (dir: string) => string]> = [
    ['a shell in the project', ['./bash', '-c', 'ls'], {}, (dir) => `${dir}/bash -c ls`],
    ['all shell arguments', ['/bin/bash', '--rcfile', 'settings', '-i', '-c', 'ls'], {}, () => '/bin/bash --rcfile settings -i -c ls'],
    ['the first command', ['/bin/bash', '-c', 'touch marker', '-c', 'ls'], {}, () => "/bin/bash -c 'touch marker' -c ls"],
    ['the given program name', ['/bin/bash', '-c', 'touch marker'], { arg0: 'ls' }, () => "exec -a ls /bin/bash -c 'touch marker'"],
  ];
  const planStarts: typeof starts = [
    ['a program in the project', ['./env', 'ls'], {}, (dir) => `${dir}/env ls`],
    ['a program path with other characters', ['A=b/run', 'ls'], {}, (dir) => `${dir}/A=b/run ls`],
  ];

  it.each([
    ...(['normal', 'plan'] as const).flatMap((mode) => starts.map(([label, ...rest]) => [label, mode, ...rest] as const)),
    ...planStarts.map(([label, ...rest]) => [label, 'plan', ...rest] as const),
  ])('confirms %s in %s mode and runs it only when allowed', async (_label, mode, argv, params, command) => {
    const denied = await connect(mode);
    const result = await denied.run(argv, params);
    expect(denied.shown).toEqual([command(root)]);
    expect(result.error).toContain('did not allow this command');
    expect(fs.existsSync(marker)).toBe(false);
    dispose?.();
    const allowed = await connect(mode, true);
    expect((await allowed.run(argv, params)).error).toBeUndefined();
    expect(allowed.shown).toEqual([command(root)]);
    expect(fs.existsSync(marker)).toBe(true);
  });

  it.each(['normal', 'plan', 'full'] as const)('runs regular Codex commands without a confirmation in %s mode', async (mode) => {
    const { run, shown, shell } = await connect(mode);
    expect(path.isAbsolute(shell)).toBe(true);
    for (const program of [shell, '/bin/sh', '/bin/bash']) {
      for (const flag of ['-lc', '-c']) {
        for (const tty of [false, true]) {
          const { error, output } = await run([program, flag, 'ls hello.txt'], { tty });
          expect(error).toBeUndefined();
          expect(output).toContain('hello.txt');
        }
      }
    }
    expect((await run(['/bin/ls', 'hello.txt'])).output).toContain('hello.txt');
    expect(shown).toEqual([]);
  });

  it('allows no command in a read-only project query', async () => {
    const { run, shown } = await connect('readonly', true);
    for (const [argv, params] of [
      [['/bin/bash', '-c', 'ls'], {}],
      ...[...starts, ...planStarts].map(([, args, extra]) => [args, extra] as const),
    ] as Array<[string[], Record<string, unknown>]>) {
      expect((await run(argv, params)).error).toContain('read-only project query');
    }
    expect(shown).toEqual([]);
    expect(fs.existsSync(marker)).toBe(false);
  });
});
