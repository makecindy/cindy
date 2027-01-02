import fs from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OperationBudget, SnapshotOperationDeadlineError } from '../utils/operationBudget';

const gitExecMock = vi.hoisted(() => vi.fn());

vi.mock('../worktree/gitExec', () => ({
  gitExec: (...args: unknown[]) => gitExecMock(...args),
}));

import {
  cleanupEmptyHooksDirSync,
  gitDriverIsolationArgs,
  isolatedGitExec,
  parseConfiguredFilterDrivers,
  readConfiguredFilterDrivers,
  snapshotGitIsolationArgs,
  SnapshotGitIsolationError,
  snapshotNoHooksArgs,
} from '../git-snapshot/isolatedGitExec';

describe('isolatedGitExec', () => {
  beforeEach(() => {
    gitExecMock.mockReset();
    gitExecMock.mockResolvedValue({ stdout: '', stderr: '' });
  });

  it('disables repository-local fsmonitor, hooks, and LFS filters including required', async () => {
    await isolatedGitExec(['status', '--porcelain=v1', '-z'], '/repo');

    expect(gitExecMock).toHaveBeenCalledTimes(2);
    const listArgs = gitExecMock.mock.calls[0][0] as string[];
    expect(listArgs.slice(-4)).toEqual(['config', '--null', '--name-only', '--list']);
    const [args, cwd] = gitExecMock.mock.calls[1] as [string[], string];
    expect(cwd).toBe('/repo');
    expect(args).toContain('core.fsmonitor=');
    expect(args).toContain('core.useBuiltinFSMonitor=false');
    expect(args).toContain('submodule.recurse=false');
    expect(args).toContain('filter.lfs.clean=');
    expect(args).toContain('filter.lfs.smudge=');
    expect(args).toContain('filter.lfs.process=');
    expect(args).toContain('filter.lfs.required=false');
    expect(args.some((arg) => arg.startsWith('core.hooksPath='))).toBe(true);
    expect(args[args.length - 3]).toBe('status');
    expect(args.slice(-2)).toEqual(['--porcelain=v1', '-z']);
  });

  it('overrides arbitrary discovered filter and textconv drivers', async () => {
    gitExecMock.mockImplementation(async (args: readonly string[]) => {
      if (args.includes('config')) {
        return {
          stdout: [
            'filter.evil.process',
            'filter.evil.required',
            'filter.evil.sub.process',
            'diff.evil.textconv',
            'filter.lfs.required',
            'user.name',
          ].join('\0'),
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    });

    await isolatedGitExec(['add', '-A'], '/repo');

    const commandArgs = gitExecMock.mock.calls[1][0] as string[];
    expect(commandArgs).toContain('filter.evil.process=');
    expect(commandArgs).toContain('filter.evil.required=false');
    expect(commandArgs).toContain('filter.evil.sub.process=');
    expect(commandArgs).toContain('diff.evil.textconv=');
    expect(commandArgs).toContain('filter.lfs.required=false');
    expect(commandArgs.slice(-2)).toEqual(['add', '-A']);
  });

  it('fails closed when a discovered executable driver key contains "=", line breaks, or U+FFFD', async () => {
    expect(() => gitDriverIsolationArgs('filter.evil=x.clean')).toThrow(SnapshotGitIsolationError);
    expect(() => gitDriverIsolationArgs('diff.bad\nname.textconv')).toThrow(SnapshotGitIsolationError);
    expect(() => gitDriverIsolationArgs('filter.\uFFFD.clean')).toThrow(SnapshotGitIsolationError);

    gitExecMock.mockImplementation(async (args: readonly string[]) => {
      if (args.includes('config')) {
        return { stdout: 'filter.evil=x.process\0user.name', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(isolatedGitExec(['add', '-A'], '/repo')).rejects.toBeInstanceOf(
      SnapshotGitIsolationError,
    );
    expect(gitExecMock).toHaveBeenCalledTimes(1);
    expect((gitExecMock.mock.calls[0][0] as string[]).slice(-4)).toEqual([
      'config',
      '--null',
      '--name-only',
      '--list',
    ]);
  });

  it('injects --no-textconv and --no-ext-diff for snapshot diffs', async () => {
    await isolatedGitExec(['diff', '--cached'], '/repo');
    const commandArgs = gitExecMock.mock.calls[1][0] as string[];
    expect(commandArgs).toContain('diff.external=');
    expect(commandArgs.slice(-4)).toEqual(['diff', '--no-textconv', '--no-ext-diff', '--cached']);
  });

  it('aborts when repository config cannot be listed', async () => {
    gitExecMock.mockRejectedValueOnce(new Error('maxBuffer length exceeded'));
    await expect(isolatedGitExec(['add', '-A'], '/repo')).rejects.toBeInstanceOf(
      SnapshotGitIsolationError,
    );
    expect(gitExecMock).toHaveBeenCalledTimes(1);
    expect((gitExecMock.mock.calls[0][0] as string[]).slice(-4)).toEqual([
      'config',
      '--null',
      '--name-only',
      '--list',
    ]);
  });

  it('keeps isolation args ahead of the git subcommand', () => {
    const args = snapshotGitIsolationArgs('/tmp/empty-hooks');
    expect(args.indexOf('core.fsmonitor=')).toBeLessThan(args.length);
    expect(args[1]).toBe('core.hooksPath=/tmp/empty-hooks');
    expect(args).toContain('submodule.recurse=false');
    expect(args).toContain('filter.lfs.required=false');
  });

  it('deduplicates static isolation keys while preserving case-distinct subsections', async () => {
    const stdout = [
      'filter.lfs.clean',
      'Filter.lfs.Clean',
      'filter.lfs.smudge',
      'filter.lfs.process',
      'filter.lfs.required',
      'DIFF.External',
      'filter.LFS.clean',
      'filter.evil.Process',
      'filter.evil.process',
      'filter.Evil.process',
    ].join('\0');

    expect(gitDriverIsolationArgs(stdout)).toEqual([
      '-c',
      'filter.LFS.clean=',
      '-c',
      'filter.evil.process=',
      '-c',
      'filter.Evil.process=',
    ]);

    gitExecMock.mockImplementation(async (args: readonly string[]) => {
      if (args.includes('config')) return { stdout, stderr: '' };
      return { stdout: '', stderr: '' };
    });

    await isolatedGitExec(['status', '--porcelain=v1', '-z'], '/repo');

    const commandArgs = gitExecMock.mock.calls[1][0] as string[];
    expect(commandArgs.filter((arg) => arg === 'filter.lfs.clean=')).toHaveLength(1);
    expect(commandArgs.filter((arg) => arg === 'filter.lfs.required=false')).toHaveLength(1);
    expect(commandArgs.filter((arg) => arg === 'diff.external=')).toHaveLength(1);
    expect(commandArgs).toContain('filter.LFS.clean=');
    expect(commandArgs.filter((arg) => arg === 'filter.evil.process=')).toHaveLength(1);
    expect(commandArgs).toContain('filter.Evil.process=');
  });

  it('overrides empty-subsection filter, diff, and merge driver keys', async () => {
    const stdout = [
      'filter..clean',
      'Filter..Clean',
      'filter..smudge',
      'filter..process',
      'filter..required',
      'diff..textconv',
      'diff..command',
      'merge..driver',
      'filter.clean',
    ].join('\0');

    expect(gitDriverIsolationArgs(stdout)).toEqual([
      '-c',
      'filter..clean=',
      '-c',
      'filter..smudge=',
      '-c',
      'filter..process=',
      '-c',
      'filter..required=false',
      '-c',
      'diff..textconv=',
      '-c',
      'diff..command=',
      '-c',
      'merge..driver=',
    ]);

    gitExecMock.mockImplementation(async (args: readonly string[]) => {
      if (args.includes('config')) return { stdout, stderr: '' };
      return { stdout: '', stderr: '' };
    });

    await isolatedGitExec(['add', '-A'], '/repo');

    const commandArgs = gitExecMock.mock.calls[1][0] as string[];
    expect(commandArgs).toContain('filter..clean=');
    expect(commandArgs).toContain('filter..required=false');
    expect(commandArgs).toContain('diff..textconv=');
    expect(commandArgs).toContain('diff..command=');
    expect(commandArgs).toContain('merge..driver=');
  });

  it('re-enumerates repository config on every isolatedGitExec call without cross-call caching', async () => {
    let configVersion = 1;
    gitExecMock.mockImplementation(async (args: readonly string[]) => {
      if (args.includes('config')) {
        return {
          stdout:
            configVersion === 1
              ? 'filter.v1.clean\0filter.lfs.clean'
              : 'filter.v1.clean\0filter.v2.clean\0filter.lfs.clean',
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    });

    await isolatedGitExec(['status', '--porcelain=v1', '-z'], '/repo');
    configVersion = 2;
    await isolatedGitExec(['add', '-A'], '/repo');

    const configCalls = gitExecMock.mock.calls.filter(([args]) =>
      (args as readonly string[]).includes('config'),
    );
    expect(configCalls).toHaveLength(2);
    expect(gitExecMock.mock.calls[1][0]).toContain('filter.v1.clean=');
    expect(gitExecMock.mock.calls[1][0]).not.toContain('filter.v2.clean=');
    expect(gitExecMock.mock.calls[3][0]).toContain('filter.v2.clean=');
  });

  it('propagates timeout and cancellation during config enumeration without executing the target command', async () => {
    const timeoutErr = Object.assign(new Error('git config timed out'), {
      name: 'GitExecError',
      timedOut: true,
      aborted: false,
    });
    gitExecMock.mockRejectedValueOnce(timeoutErr);

    await expect(isolatedGitExec(['read-tree', 'HEAD'], '/repo')).rejects.toBe(timeoutErr);
    expect(gitExecMock).toHaveBeenCalledTimes(1);

    gitExecMock.mockReset();
    const budget = new OperationBudget(5_000);
    const deadlineReason = new SnapshotOperationDeadlineError();
    gitExecMock.mockImplementationOnce(async () => {
      budget.cancel(deadlineReason);
      throw deadlineReason;
    });

    await expect(
      budget.run(() => isolatedGitExec(['add', '-A'], '/repo')),
    ).rejects.toBe(deadlineReason);
    expect(gitExecMock).toHaveBeenCalledTimes(1);
  });

  it('parses effective configured filter drivers while respecting later empty overrides', async () => {
    const stdout = [
      'filter.lfs.clean\ngit-lfs clean -- %f',
      'filter.lfs.smudge\ngit-lfs smudge -- %f',
      'filter.lfs.clean\n',
      'filter.lfs.smudge\n',
      'filter.b64.clean\nbase64',
      'filter..smudge\ncat',
      'filter.clean\nignored',
      'filter.My.Filter.smudge\ncat',
      'filter.reqOnly.required',
      'filter.reqFalse.required\nfalse',
      'filter.reqNo.required\nno',
      'filter.reqOff.required\noff',
      'filter.reqEmpty.required\n',
      'filter.reqZero.required\n0',
      'filter.reqSignedZero.required\n-0x0k',
      'filter.reqTwo.required\n2',
      'filter.reqNeg.required\n-1',
      'filter.reqHex.required\n0x1',
      'filter.reqUnit.required\n1k',
      'filter.reqInvalid.required\nbogus',
      'filter.reqTrailingSpace.required\nfalse ',
      'filter.reqDisabledLater.required\n2',
      'filter.reqDisabledLater.required\n0',
      'filter.reqEnabledLater.required\nfalse',
      'filter.reqEnabledLater.required\n2',
      'user.name\nTester',
    ].join('\0');

    const expectedActive = [
      '',
      'My.Filter',
      'b64',
      'reqEnabledLater',
      'reqHex',
      'reqInvalid',
      'reqNeg',
      'reqOnly',
      'reqTrailingSpace',
      'reqTwo',
      'reqUnit',
    ];

    expect([...parseConfiguredFilterDrivers(stdout)].sort()).toEqual(expectedActive);

    gitExecMock.mockResolvedValueOnce({ stdout, stderr: '' });
    const active = await readConfiguredFilterDrivers('/repo');
    expect([...active].sort()).toEqual(expectedActive);
    const args = gitExecMock.mock.calls[0][0] as string[];
    expect(args.slice(-3)).toEqual(['config', '--null', '--list']);
    expect(args).not.toContain('filter.lfs.clean=');
    expect(args).not.toContain('filter.lfs.smudge=');
    expect(gitExecMock.mock.calls[0][2]).toMatchObject({ unsetEnv: ['GIT_CONFIG'] });
  });

  it('strips command-only GIT_CONFIG for driver discovery, filter reads, and direct config queries', async () => {
    await isolatedGitExec(['status', '--porcelain=v1'], '/repo', { unsetEnv: ['CUSTOM_VAR'] });
    expect(gitExecMock.mock.calls[0][2]).toMatchObject({ unsetEnv: ['CUSTOM_VAR', 'GIT_CONFIG'] });
    expect(gitExecMock.mock.calls[1][2]).toEqual({ unsetEnv: ['CUSTOM_VAR'] });

    gitExecMock.mockClear();
    await isolatedGitExec(['config', '--includes', '--null', '--get', 'core.attributesFile'], '/repo');
    expect(gitExecMock).toHaveBeenCalledTimes(1);
    expect(gitExecMock.mock.calls[0][2]).toMatchObject({ unsetEnv: ['GIT_CONFIG'] });

    gitExecMock.mockClear();
    await readConfiguredFilterDrivers('/repo', { unsetEnv: ['GIT_CONFIG', 'OTHER_VAR'] });
    expect(gitExecMock.mock.calls[0][2]).toMatchObject({ unsetEnv: ['GIT_CONFIG', 'OTHER_VAR'] });
  });

  it('cleans up the empty hooks temp directory and recreates it if removed', async () => {
    cleanupEmptyHooksDirSync();
    const beforeListeners = process.listenerCount('exit');
    const args1 = await snapshotNoHooksArgs();
    const dir1 = args1[1].replace(/^core\.hooksPath=/, '');
    expect(fs.existsSync(dir1)).toBe(true);
    expect(process.listenerCount('exit')).toBe(beforeListeners + 1);

    fs.rmSync(dir1, { recursive: true, force: true });
    const args2 = await snapshotNoHooksArgs();
    const dir2 = args2[1].replace(/^core\.hooksPath=/, '');
    expect(dir2).not.toBe(dir1);
    expect(fs.existsSync(dir2)).toBe(true);

    cleanupEmptyHooksDirSync();
    expect(fs.existsSync(dir2)).toBe(false);
    expect(process.listenerCount('exit')).toBe(beforeListeners);
  });
});
