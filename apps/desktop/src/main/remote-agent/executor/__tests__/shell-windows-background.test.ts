import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn: spawnMock }));

import { ShellSession, type ShellSessionOptions } from '../shell';

const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
const MSYS_PGID = 1894;
const LEADER_WINPID = 5555;
const DESCENDANT_WINPID = 77777;

class FakeChild extends EventEmitter {
  pid: number | undefined = 9001;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdout: PassThrough | null = null;
  stderr: PassThrough | null = null;
}

describe('Windows background shell cleanup', () => {
  let root: string;
  let project: string;
  let shellChild: FakeChild;
  let calls: Array<{ file: string; args: string[] }>;
  let originalPlatform: PropertyDescriptor | undefined;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-win-bg-')));
    project = path.join(root, 'project');
    fs.mkdirSync(project);
    calls = [];
    shellChild = new FakeChild();
    originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.stubEnv('CLAUDE_CODE_GIT_BASH_PATH', GIT_BASH);
    const realExists = fs.existsSync.bind(fs);
    vi.spyOn(fs, 'existsSync').mockImplementation((candidate) => {
      const value = String(candidate);
      if (value === GIT_BASH) return true;
      if (value.endsWith('ps.exe') || value.endsWith('kill.exe')) return true;
      return realExists(candidate);
    });
    spawnMock.mockReset();
    spawnMock.mockImplementation((file: string, args: string[], opts: { cwd?: string } = {}) => {
      calls.push({ file, args: [...args] });
      if (file === GIT_BASH) {
        const script = opts.cwd ? fs.readFileSync(path.join(opts.cwd, args[0] ?? ''), 'utf8') : '';
        if (opts.cwd && script.includes('> .cindy-pgid')) {
          fs.writeFileSync(path.join(opts.cwd, '.cindy-pgid'), `${MSYS_PGID} ${LEADER_WINPID}\n`);
        }
        return shellChild;
      }
      const tool = new FakeChild();
      tool.pid = undefined;
      tool.stdout = new PassThrough();
      queueMicrotask(() => {
        if (file.endsWith('ps.exe')) {
          tool.stdout?.write([
            '        PID    PPID    PGID     WINPID   TTY        UID    STIME COMMAND',
            `       1894       1    1894       ${LEADER_WINPID}  pty0         1 00:00:00 /usr/bin/bash`,
            `       2000       1    1894      ${DESCENDANT_WINPID}  pty0         1 00:00:00 worker`,
            '',
          ].join('\n'));
        }
        tool.emit('close', 0);
      });
      return tool;
    });
  });

  afterEach(() => {
    if (shellChild.exitCode === null && shellChild.signalCode === null) {
      shellChild.exitCode = 0;
      shellChild.emit('exit', 0);
    }
    vi.restoreAllMocks();
    spawnMock.mockReset();
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeSession(options: Partial<ShellSessionOptions> = {}): ShellSession {
    return new ShellSession({
      workingDir: project,
      tempDir: path.join(root, 'tmp'),
      isAllowedCwd: () => true,
      ...options,
    });
  }

  function backgroundId(result: { text: string; isError: boolean }): string {
    expect(result.isError).toBe(false);
    const id = /ID: (bash_[0-9a-f]+)/.exec(result.text)?.[1];
    expect(id).toBeTruthy();
    return id!;
  }

  function groupKillCalls(): Array<{ file: string; args: string[] }> {
    return calls.filter((call) => call.file.endsWith('kill.exe'));
  }

  function groupTaskkill(): { file: string; args: string[] } | undefined {
    return calls.find((call) => call.file === 'taskkill' && call.args.includes(String(DESCENDANT_WINPID)));
  }

  it('terminates the validated MSYS group when a background work command times out', async () => {
    const session = makeSession({ backgroundWorkTimeoutMs: 20 });
    try {
      const id = backgroundId(await session.startBackground('echo work', project));
      await vi.waitFor(() => {
        expect(groupKillCalls()).toHaveLength(1);
      }, { timeout: 1_500 });
      shellChild.emit('exit', null);
      await vi.waitFor(async () => {
        expect((await session.readBackground(id)).text).toContain('<status>timed_out</status>');
      });
      expect(groupTaskkill()?.args).toEqual(['/T', '/F', '/pid', '9001', '/pid', String(LEADER_WINPID), '/pid', String(DESCENDANT_WINPID)]);
      expect(groupKillCalls()[0].args).toEqual(['-9', '--', `-${MSYS_PGID}`]);
    } finally {
      await session.close();
    }
  });

  it('terminates the validated MSYS group when a background command is killed', async () => {
    const session = makeSession();
    try {
      const id = backgroundId(await session.startBackground('echo work', project));
      expect(session.killBackground(id).isError).toBe(false);
      await vi.waitFor(() => {
        expect(groupKillCalls()).toHaveLength(1);
      }, { timeout: 1_500 });
      shellChild.emit('exit', null);
      await vi.waitFor(async () => {
        expect((await session.readBackground(id)).text).toContain('<status>killed</status>');
      });
      expect(groupTaskkill()?.args).toEqual(['/T', '/F', '/pid', '9001', '/pid', String(LEADER_WINPID), '/pid', String(DESCENDANT_WINPID)]);
      expect(groupKillCalls()[0].args).toEqual(['-9', '--', `-${MSYS_PGID}`]);
    } finally {
      await session.close();
    }
  });

  it('retries termination on repeated KillShell after group cleanup finishes', async () => {
    const session = makeSession();
    const directKills = () => calls.filter((call) => call.file === 'taskkill' && call.args[0] === '/pid');
    try {
      const id = backgroundId(await session.startBackground('echo work', project));
      expect(session.killBackground(id).isError).toBe(false);
      await vi.waitFor(() => expect(directKills().length).toBeGreaterThan(0));
      const beforeRetry = directKills().length;
      expect(session.killBackground(id).isError).toBe(false);
      expect(directKills()).toHaveLength(beforeRetry + 1);
      expect(groupKillCalls()).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  it('terminates the validated MSYS group when the shell session closes', async () => {
    const session = makeSession();
    backgroundId(await session.startBackground('echo work', project));
    await session.close();
    shellChild.exitCode = 0;
    shellChild.emit('exit', 0);
    expect(groupKillCalls()).toHaveLength(1);
    expect(groupTaskkill()?.args).toEqual(['/T', '/F', '/pid', '9001', '/pid', String(LEADER_WINPID), '/pid', String(DESCENDANT_WINPID)]);
    expect(groupKillCalls()[0].args).toEqual(['-9', '--', `-${MSYS_PGID}`]);
  });

  it('re-terminates an unexited background child on close after timeout cleanup has finished', async () => {
    const session = makeSession({ backgroundWorkTimeoutMs: 20 });
    const id = backgroundId(await session.startBackground('echo work', project));
    await vi.waitFor(() => {
      expect(groupKillCalls()).toHaveLength(1);
    }, { timeout: 1_500 });
    await vi.waitFor(async () => {
      expect((await session.readBackground(id)).text).toContain('<status>timed_out</status>');
    }, { timeout: 4_000 });
    const taskkillsBeforeClose = calls.filter((call) => call.file === 'taskkill').length;
    await session.close();
    expect(calls.filter((call) => call.file === 'taskkill').length).toBeGreaterThan(taskkillsBeforeClose);
    expect(groupKillCalls()).toHaveLength(1);
  });
});
