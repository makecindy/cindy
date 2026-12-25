import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { RemoteHost } from '@cindy/maker-remote-ssh';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  send: vi.fn(), db: null as unknown, owner: 'me',
  remoteCmd: null as unknown as (event: unknown, input: unknown) => Promise<unknown>,
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (_channel: string, handler: typeof h.remoteCmd) => { h.remoteCmd = handler; } },
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: h.send } }],
  },
  webContents: { fromId: () => undefined },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => h.owner,
  isDataOwnerBroadcastScopeCurrent: (owner: string) => owner === h.owner,
}));
vi.mock('../../device-link/remote-workdir-guard.js', () => ({ checkRemoteWorkingDir: vi.fn() }));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => {
    if (!h.db) throw new Error('database is not open');
    return { drizzle: h.db };
  },
}));

import { invalidateFilePeerScopes } from '../../device-link/filePeerScope.js';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { registerBuiltinDesktopCommands } from '../builtins.js';
import { readCommandTask } from '../commandTask.js';
import { DesktopCommandRegistry } from '../registry.js';
import { registerRemoteCmdIpc } from '../remoteCmdIpc.js';
import type { CmdExecutionResult } from '../shellCommandExecutor.js';
import { runSshShellCommand, type SshCommandInput } from '../sshCommandExecutor.js';

class ShellChannel extends EventEmitter {
  stderr = new EventEmitter();
  private readonly child;
  constructor(command: string) {
    super();
    this.child = spawn('/bin/sh', ['-c', command], {
      detached: true,
      env: { ...process.env, ON_REMOTE: 'remote' },
    });
    this.child.stdout.on('data', (chunk) => this.emit('data', chunk));
    this.child.stderr.on('data', (chunk) => this.stderr.emit('data', chunk));
    this.child.on('close', (code, signal) => this.emit('close', code, signal));
  }
  signal(name: string) {
    process.kill(-this.child.pid!, `SIG${name}` as NodeJS.Signals);
  }
  close() {}
}

let root: string;
let sqlite: Database.Database;
let host: RemoteHost;
const connect = vi.fn(async () => {});
const sent = vi.fn();
const runSshCommand = (input: SshCommandInput, assertCurrent: () => void) =>
  runSshShellCommand(input, {
    ensureHostReady: connect,
    getHost: (id) => (id === 'box' ? host : undefined),
  }, assertCurrent);
registerRemoteCmdIpc(runSshCommand);

function addTask(workingDir: string | null, remoteHostId: string | null) {
  sqlite.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run('task', workingDir, remoteHostId);
}

async function cmd(args: string, ctx: Record<string, unknown> = {}): Promise<CmdExecutionResult> {
  const registry = new DesktopCommandRegistry();
  registerBuiltinDesktopCommands(registry, {
    getGoalController: () => null,
    getLearnController: () => null,
    isLearnEnabled: () => true,
    remoteInvoke: vi.fn(),
    readCommandTask,
    runSshCommand,
  });
  await registry.execute('cmd', { sessionId: 'task', workingDir: root, args, ...ctx });
  return h.send.mock.calls.at(-1)![1].result;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cmd-ssh-')));
  sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE sessions (id TEXT, working_dir TEXT, remote_host_id TEXT)');
  h.db = drizzle(sqlite);
  h.send.mockClear();
  connect.mockReset();
  sent.mockClear();
  h.owner = 'me';
  host = new RemoteHost(
    {
      id: 'box', hostname: '10.0.0.1', port: 22, user: 'deploy',
      authMethod: 'agent', source: 'manual', managedByCindy: false,
    },
    { logger: { debug() {}, info() {}, warn() {}, error() {} } },
  );
  Object.assign(host, {
    status: 'ready',
    client: {
      exec: (command: string, _options: unknown, done: (error: undefined, channel: ShellChannel) => void) => {
        sent(command);
        done(undefined, new ShellChannel(command));
      },
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  sqlite.close();
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('/cmd in SSH tasks', () => {
  it('runs on the remote host even when the renderer omits it', async () => {
    addTask(root, 'box');
    const result = await cmd('[ "$ON_REMOTE" ] || touch ran-locally; echo "$ON_REMOTE"; pwd; exit 3');
    expect(existsSync(path.join(root, 'ran-locally'))).toBe(false);
    expect(result).toMatchObject({ exitCode: 3, stdout: `remote\n${root}\n`, stderr: '', timedOut: false });
    expect(result.spawnError).toBeUndefined();
  });

  it('keeps quotes, dollars, backslashes and newlines in the directory and command', async () => {
    const dir = path.join(root, `it's "a" $HOME \\\\ 目录\nnext! `);
    mkdirSync(dir);
    addTask(dir, 'box');
    const result = await cmd(`printf '%s|' "it's" '"$HOME"' 'a\\\\b' '!' '中'\nprintf '%s' "$PWD"`);
    expect(result.stdout).toBe(`it's|"$HOME"|a\\\\b|!|中|${dir}`);
    expect(result.exitCode).toBe(0);
  });

  it.each([
    ['host is unknown', () => addTask(root, 'gone'), 'SSH host is not available', 'gone'],
    ['connection fails', () => {
      addTask(root, 'box');
      connect.mockRejectedValueOnce(new Error('[SSH_CONNECT_FAILED] refused'));
    }, 'refused'],
    ['remote directory is missing', () => addTask(path.join(root, 'missing'), 'box'),
      'remote working directory is not available'],
    ['task has no directory', () => addTask(null, 'box'), 'no absolute remote working directory'],
    ['task record is missing', () => {}, 'task record is unavailable'],
    ['database is closed', () => { h.db = null; }, 'task record is unavailable'],
    ['the record is a local task', () => addTask(root, null), 'does not match'],
    ['the record names another host', () => addTask(root, 'box'), 'does not match', 'other'],
  ])('does not run anything when %s', async (_name, arrange, message, remoteHostId = 'box') => {
    arrange();
    const result = await cmd(`touch '${root}/ran'`, { remoteHostId });
    expect(existsSync(path.join(root, 'ran'))).toBe(false);
    expect(result).toMatchObject({ exitCode: -1, spawnError: expect.stringContaining(message) });
  });

  it.each([
    ['the account changes', false, () => { h.owner = 'other'; }],
    ['the account changes on the controlled device', true, () => { h.owner = 'other'; }],
    ['the controlling device is revoked', true, () => invalidateFilePeerScopes('phone')],
  ])('sends nothing when %s while connecting', async (_name, controlled, change) => {
    addTask(root, 'box');
    connect.mockImplementationOnce(async () => change());
    if (controlled) {
      await expect(runDeviceLinkInvokeContext(
        { controllerDeviceId: 'phone', channel: 'desktop-cmd:run' },
        () => h.remoteCmd({}, { cmdLine: 'true', sessionId: 'task' }),
      )).rejects.toThrow('PERMISSION_DENIED');
    } else {
      expect(await cmd('true')).toMatchObject({ exitCode: -1, spawnError: expect.stringContaining('account changed') });
    }
    expect(connect).toHaveBeenCalledTimes(1);
    expect(sent).not.toHaveBeenCalled();
  });

  function respondImmediately(chunks: Buffer[]) {
    addTask(root, 'box');
    const channel = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
    Object.assign(host, {
      client: {
        exec: (_command: string, _options: unknown, done: (error: undefined, opened: unknown) => void) => {
          done(undefined, channel);
          for (const chunk of chunks) channel.emit('data', chunk);
          channel.emit('close', 0, null);
        },
      },
    });
  }

  it('keeps output that arrives together with the channel', async () => {
    respondImmediately([Buffer.from('fast')]);
    expect(await cmd('echo fast')).toMatchObject({ exitCode: 0, stdout: 'fast' });
  });

  it('does not hold on to output past the cap', async () => {
    respondImmediately(Array.from({ length: 50 }, () => Buffer.alloc(65_536, 'x')));
    const concat = vi.spyOn(Buffer, 'concat');
    expect((await cmd('yes')).stdout).toContain('truncated');
    const kept = Math.max(...concat.mock.calls.map(([chunks]) => chunks.length));
    concat.mockRestore();
    expect(kept).toBe(1);
  });

  it('reports a dropped connection', async () => {
    addTask(root, 'box');
    const running = cmd('sleep 20');
    let channel: ShellChannel | undefined;
    const { client } = host as unknown as { client: { exec: (...args: never[]) => void } };
    const exec = client.exec;
    client.exec = ((command: string, options: unknown, done: (e: undefined, c: ShellChannel) => void) =>
      exec(...([command, options, (e: undefined, c: ShellChannel) => { channel = c; done(e, c); }] as never[]))) as never;
    await vi.waitFor(() => expect(channel).toBeDefined());
    await new Promise((resolve) => setImmediate(resolve));
    channel!.emit('close', null, null);
    channel!.signal('KILL');
    expect(await running).toMatchObject({ exitCode: -1, spawnError: expect.stringContaining('connection closed') });
  });

  it('stops after 30 seconds and keeps the partial output', async () => {
    addTask(root, 'box');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const running = cmd('echo partial; touch started; sleep 60');
    while (!existsSync(path.join(root, 'started'))) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(h.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await running).toMatchObject({ exitCode: -1, stdout: 'partial\n', timedOut: true });
  });

  it('caps output without stopping the command', async () => {
    addTask(root, 'box');
    const result = await cmd(`head -c 70000 /dev/zero | tr '\\0' x; echo "end$ON_REMOTE" >&2`);
    expect(result.stdout).toBe(`${'x'.repeat(65_536)}\n... (truncated, 65536B cap)`);
    expect(result).toMatchObject({ exitCode: 0, stderr: 'endremote\n' });
  });

  it('still runs local tasks on this computer', async () => {
    addTask(root, null);
    expect(await cmd('echo "local$ON_REMOTE"')).toMatchObject({ exitCode: 0, stdout: 'local\n', cwd: root });
    expect(connect).not.toHaveBeenCalled();
  });
});
