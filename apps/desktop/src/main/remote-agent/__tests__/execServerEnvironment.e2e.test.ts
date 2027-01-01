import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExecServerRelay } from '../controller/execServerRelay';
import { RemoteExecutor } from '../executor/executor';
import { ExecutorGate, type ExecutorGateMode } from '../executor/gate';
import { ExecutorWorkspace } from '../executor/workspace';

const REPO = path.resolve(__dirname, '../../../../../..');
const CODEX = path.join(REPO, 'apps', 'codex-package-bin', `${process.platform}-${process.arch}`, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
const LOCAL_PATH = '/usr/bin:/bin';
const VARIABLES = {
  PAGER: 'cat', LC_ALL: 'C.UTF-8', NO_COLOR: '1', EXAMPLE_SETTING: 'from-agent-computer', PATH: '/agent-computer/bin',
};
const POLICY = { inherit: 'all', ignoreDefaultExcludes: true, exclude: [], set: {}, includeOnly: [] };
const SHOW = 'echo "$PAGER $LC_ALL $NO_COLOR"; echo "setting:$EXAMPLE_SETTING"; echo "$PATH"';

interface RelayedMessage {
  id?: number;
  method?: string;
  params?: { processId?: string; chunk?: string };
  error?: { message: string };
}

describe.skipIf(!fs.existsSync(CODEX) || process.platform === 'win32')('native exec-server start environment', () => {
  let root: string;
  let dispose: (() => void) | undefined;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exec-env-')));
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function connect(mode: ExecutorGateMode, commandLimits?: (env: NodeJS.ProcessEnv) => Record<string, string>) {
    const workspace = new ExecutorWorkspace({ workingDir: root });
    const confirm = vi.fn(async () => false as const);
    const warn = vi.fn();
    const executor = new RemoteExecutor({ workspace, gate: new ExecutorGate(workspace, mode), rgPath: 'unused', confirm });
    const messages: RelayedMessage[] = [];
    let parts = '';
    const relay = new ExecServerRelay({
      codexPath: CODEX,
      cwd: root,
      workspace,
      env: { HOME: root, CODEX_HOME: root, PATH: LOCAL_PATH },
      ...(commandLimits ? { commandLimits } : {}),
      authorize: (action) => executor.check(action),
      confirm: (...args) => executor.confirm(...args),
      log: { warn },
      push: async (frames) => {
        for (const frame of frames) {
          if (frame.kind !== 'message') continue;
          parts += frame.data;
          if (!frame.more) { messages.push(JSON.parse(parts)); parts = ''; }
        }
      },
    });
    dispose = () => { relay.close(); void executor.close(); };
    const send = (message: unknown) => relay.handle({ t: 'ws', connId: 'env', kind: 'message', data: JSON.stringify(message) });
    relay.handle({ t: 'ws', connId: 'env', kind: 'open', path: '/ws/exec-server' });
    send({ id: 1, method: 'initialize', params: { clientName: 'cindy-test', clientVersion: '1' } });
    await expect.poll(() => messages.find((item) => item.id === 1), { timeout: 5000 }).toBeDefined();
    send({ method: 'initialized', params: {} });
    let id = 1;
    const run = async (command: string, params: Record<string, unknown>) => {
      id += 1;
      const requestId = id;
      const processId = `p${requestId}`;
      send({ id: requestId, method: 'process/start', params: {
        processId, argv: ['/bin/sh', '-c', command], cwd: pathToFileURL(root).href, env: {}, tty: false, ...params,
      } });
      await expect.poll(() => messages.some((item) => (item.id === requestId && item.error)
        || (item.method === 'process/closed' && item.params?.processId === processId)), { timeout: 5000 }).toBe(true);
      return {
        error: messages.find((item) => item.id === requestId)?.error,
        output: messages.filter((item) => item.method === 'process/output' && item.params?.processId === processId)
          .map((item) => Buffer.from(item.params?.chunk ?? '', 'base64').toString()).join('').trim().split('\n'),
      };
    };
    return { run, confirm, warn };
  }

  describe.each(['normal', 'plan'] as const)('in %s mode', (mode) => {
    it.each([
      ['env', { env: VARIABLES, envPolicy: POLICY }],
      ['env without a policy', { env: VARIABLES }],
      ['policy variables', { envPolicy: { ...POLICY, set: VARIABLES } }],
      ['a policy that inherits nothing', { envPolicy: { ...POLICY, inherit: 'none', set: VARIABLES } }],
      ['a policy that excludes everything', { env: VARIABLES, envPolicy: { ...POLICY, exclude: ['*'] } }],
      ['a policy that includes other names', { env: VARIABLES, envPolicy: { ...POLICY, includeOnly: ['HOME'] } }],
    ])('runs the command with the known variables and the local PATH from %s', async (_label, params) => {
      const { run, confirm, warn } = await connect(mode);
      const { error, output } = await run(SHOW, params);
      expect(error).toBeUndefined();
      expect(output.slice(0, 2)).toEqual(['cat C.UTF-8 1', 'setting:']);
      expect(output).toHaveLength(3);
      expect(output[2].endsWith(LOCAL_PATH)).toBe(true);
      expect(confirm).not.toHaveBeenCalled();
      await run('ls', params);
      expect(warn.mock.calls.filter(([message]) => message.includes('variables not applied')))
        .toEqual([[expect.any(String), { dropped: 2 }]]);
    });
  });

  it.each([
    ['all', { envPolicy: POLICY }],
    ['core', { envPolicy: { ...POLICY, inherit: 'core' } }],
    ['nothing', { envPolicy: { ...POLICY, inherit: 'none' } }],
    ['no policy', {}],
  ])('applies the current thread limits of this computer to each command when it inherits %s', async (_label, params) => {
    let limits: Record<string, string> = { CARGO_BUILD_JOBS: '9', MAKEFLAGS: '-j9' };
    const { run } = await connect('normal', () => limits);
    const show = 'echo "jobs:$CARGO_BUILD_JOBS $MAKEFLAGS"; sh -c \'echo "child:$CARGO_BUILD_JOBS"\'';
    const remote = { ...params, env: { CARGO_BUILD_JOBS: '64', MAKEFLAGS: '-j64' } };
    expect((await run(show, remote)).output).toEqual(['jobs:9 -j9', 'child:9']);
    limits = { CARGO_BUILD_JOBS: '5', MAKEFLAGS: '-j5' };
    expect((await run(show, remote)).output).toEqual(['jobs:5 -j5', 'child:5']);
    limits = {};
    expect((await run(show, remote)).output).toEqual(['jobs: ', 'child:']);
  });

  it('still allows no command in a read-only project query', async () => {
    const { run, confirm } = await connect('readonly');
    for (const params of [{}, { env: { PAGER: 'cat' }, envPolicy: POLICY }, { envPolicy: { ...POLICY, set: VARIABLES } }]) {
      const { error, output } = await run('ls', params);
      expect(error?.message).toContain('read-only project query');
      expect(output).toEqual(['']);
    }
    expect(confirm).not.toHaveBeenCalled();
  });
});
