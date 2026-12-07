/**
 * remoteCmdIpc.test.ts —— desktop-cmd:run 被控端 handler 单测。
 * 覆盖:参数校验(空 cmdLine / 非法类型)、cwd 过 remote-workdir-guard(fail-closed:
 * 不放行即拒绝,不落 spawn)、guard 通过后透传 runShellCommand 结果。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  checkWorkingDir: vi.fn(
    async (): Promise<
      | { allowed: true; source: 'filesystem'; workingDir?: string }
      | { allowed: false; reason: 'invalid' | 'not-found' | 'not-directory' | 'unavailable' | 'timeout' }
    > => ({ allowed: true, source: 'filesystem' }),
  ),
  runShellCommand: vi.fn(async (opts: { cmdLine: string; cwd: string }) => ({
    cmdLine: opts.cmdLine,
    cwd: opts.cwd,
    exitCode: 0,
    stdout: 'ok',
    stderr: '',
    elapsedMs: 3,
    timedOut: false,
  })),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      h.handlers.set(channel, fn);
    },
  },
  BrowserWindow: { getAllWindows: () => [] },
  webContents: { fromId: () => undefined },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../device-link/remote-workdir-guard.js', () => ({
  checkRemoteWorkingDir: h.checkWorkingDir,
}));
vi.mock('../builtins.js', () => ({
  runShellCommand: h.runShellCommand,
}));

import { registerRemoteCmdIpc, DESKTOP_CMD_RUN_CHANNEL } from '../remoteCmdIpc.js';

function invokeHandler(input: unknown): Promise<unknown> {
  const fn = h.handlers.get(DESKTOP_CMD_RUN_CHANNEL);
  if (!fn) throw new Error('handler not registered');
  return Promise.resolve(fn({}, input));
}

beforeEach(() => {
  h.checkWorkingDir.mockReset();
  h.checkWorkingDir.mockResolvedValue({ allowed: true, source: 'filesystem' });
  h.runShellCommand.mockClear();
  registerRemoteCmdIpc(); // 幂等:重复调用不重复注册
});

describe('desktop-cmd:run handler', () => {
  it('guard 通过 → 在指定 cwd 执行并透传结果', async () => {
    const result = (await invokeHandler({ cmdLine: 'ls -la', cwd: '/known/dir' })) as {
      exitCode: number;
      stdout: string;
    };
    expect(h.checkWorkingDir).toHaveBeenCalledWith('/known/dir');
    expect(h.runShellCommand).toHaveBeenCalledWith({ cmdLine: 'ls -la', cwd: '/known/dir' });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('ok');
  });

  // Unit: when checkRemoteWorkingDir expands a leading-~ cwd, remote /cmd must execute in the exact probed path.
  it('guard 展开 ~/ 路径 → 使用探测通过的绝对 workingDir 执行命令', async () => {
    h.checkWorkingDir.mockResolvedValueOnce({
      allowed: true,
      source: 'filesystem',
      workingDir: '/Users/alice/.dotfiles',
    });
    const result = (await invokeHandler({ cmdLine: 'pwd', cwd: '~/.dotfiles' })) as {
      cwd: string;
      exitCode: number;
    };
    expect(h.checkWorkingDir).toHaveBeenCalledWith('~/.dotfiles');
    expect(h.runShellCommand).toHaveBeenCalledWith({
      cmdLine: 'pwd',
      cwd: '/Users/alice/.dotfiles',
    });
    expect(result.cwd).toBe('/Users/alice/.dotfiles');
    expect(result.exitCode).toBe(0);
  });

  it('guard 拒绝 → INVALID_PARAMS,fail-closed 不落 spawn', async () => {
    h.checkWorkingDir.mockResolvedValueOnce({ allowed: false, reason: 'not-found' });
    await expect(invokeHandler({ cmdLine: 'ls', cwd: '/evil/dir' })).rejects.toThrow(
      /\[INVALID_PARAMS\]/,
    );
    expect(h.runShellCommand).not.toHaveBeenCalled();
  });

  it('空 cmdLine → INVALID_PARAMS(不触 guard 之外的任何执行)', async () => {
    await expect(invokeHandler({ cmdLine: '   ', cwd: '/known/dir' })).rejects.toThrow(
      /\[INVALID_PARAMS\]/,
    );
    expect(h.runShellCommand).not.toHaveBeenCalled();
  });

  it('非法入参形状(缺 cwd)→ INVALID_PARAMS', async () => {
    await expect(invokeHandler({ cmdLine: 'ls' })).rejects.toThrow(/\[INVALID_PARAMS\]/);
    expect(h.runShellCommand).not.toHaveBeenCalled();
  });
});
