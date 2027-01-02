import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  closeMultiboxAutoUpdate,
  getMultiboxAutoUpdateStatePath,
  runMultiboxAutoUpdateCheck,
  startMultiboxAutoUpdate,
  stopMultiboxAutoUpdate,
} from '../multiboxAutoUpdate';

describe('multiboxAutoUpdate', () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-mb-update-'));
  });

  afterEach(async () => {
    stopMultiboxAutoUpdate();
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  it('respects opt-out environment variables and default test guard', async () => {
    const execGit = vi.fn();
    expect(
      await runMultiboxAutoUpdateCheck({
        stateDir,
        execGit,
        env: { VITEST: 'true' },
      }),
    ).toEqual({ status: 'disabled' });

    expect(
      await runMultiboxAutoUpdateCheck({
        stateDir,
        allowInTest: true,
        execGit,
        env: { CINDY_MULTIBOX_AUTO_UPDATE: '0' },
      }),
    ).toEqual({ status: 'disabled' });

    expect(
      await runMultiboxAutoUpdateCheck({
        stateDir,
        allowInTest: true,
        execGit,
        env: { MULTIBOX_NO_AUTO_UPDATE: '1' },
      }),
    ).toEqual({ status: 'disabled' });

    expect(execGit).not.toHaveBeenCalled();
  });

  it('defers update while a heavy Multibox operation is active', async () => {
    const execGit = vi.fn();
    const probeVersion = vi.fn();
    const outcome = await runMultiboxAutoUpdateCheck({
      stateDir,
      allowInTest: true,
      isBusy: () => true,
      probeVersion,
      execGit,
      env: {},
    });
    expect(outcome).toEqual({ status: 'skipped-busy' });
    expect(probeVersion).not.toHaveBeenCalled();
    expect(execGit).not.toHaveBeenCalled();
  });

  it('does not install when git-multibox is absent and honors cooldown afterwards', async () => {
    let clock = 1_000_000;
    const execGit = vi.fn();
    const probeVersion = vi.fn(async () => ({ available: false, version: null }));

    const first = await runMultiboxAutoUpdateCheck({
      stateDir,
      allowInTest: true,
      now: () => clock,
      isBusy: () => false,
      probeVersion,
      execGit,
      env: {},
    });
    expect(first).toEqual({ status: 'not-installed' });
    expect(execGit).not.toHaveBeenCalled();

    clock += 60_000;
    const second = await runMultiboxAutoUpdateCheck({
      stateDir,
      allowInTest: true,
      now: () => clock,
      isBusy: () => false,
      probeVersion,
      execGit,
      env: {},
    });
    expect(second).toEqual({ status: 'skipped-cooldown' });
    expect(probeVersion).toHaveBeenCalledTimes(1);
  });

  it('upgrades git-multibox, persists state, and enforces checkIntervalMs cooldown', async () => {
    let clock = 10_000_000;
    const execGit = vi.fn(async () => ({
      stdout: 'updated v0.1.13 -> v0.1.14\n',
      stderr: '',
    }));
    const probeVersion = vi.fn(async () => ({ available: true, version: '0.1.13' }));

    const result = await runMultiboxAutoUpdateCheck({
      stateDir,
      allowInTest: true,
      checkIntervalMs: 6 * 3600_000,
      now: () => clock,
      isBusy: () => false,
      probeVersion,
      execGit,
      env: {},
    });

    expect(result).toEqual({
      status: 'updated',
      fromVersion: '0.1.13',
      toVersion: '0.1.14',
    });
    expect(execGit).toHaveBeenCalledWith(
      ['multibox', 'update'],
      expect.any(String),
      expect.objectContaining({ repairSafeDirectory: false }),
    );

    const persisted = JSON.parse(
      await fs.readFile(getMultiboxAutoUpdateStatePath(stateDir), 'utf8'),
    );
    expect(persisted).toMatchObject({
      lastCheckedAt: clock,
      lastUpdatedAt: clock,
      lastVersion: '0.1.14',
      consecutiveFailures: 0,
    });

    clock += 3600_000;
    expect(
      await runMultiboxAutoUpdateCheck({
        stateDir,
        allowInTest: true,
        checkIntervalMs: 6 * 3600_000,
        now: () => clock,
        isBusy: () => false,
        probeVersion,
        execGit,
        env: {},
      }),
    ).toEqual({ status: 'skipped-cooldown' });
    expect(execGit).toHaveBeenCalledTimes(1);

    clock += 6 * 3600_000;
    execGit.mockResolvedValueOnce({ stdout: 'already on the latest release (v0.1.14)\n', stderr: '' });
    probeVersion.mockResolvedValueOnce({ available: true, version: '0.1.14' });
    expect(
      await runMultiboxAutoUpdateCheck({
        stateDir,
        allowInTest: true,
        checkIntervalMs: 6 * 3600_000,
        now: () => clock,
        isBusy: () => false,
        probeVersion,
        execGit,
        env: {},
      }),
    ).toEqual({ status: 'up-to-date', version: '0.1.14' });
  });

  it('applies exponential backoff on failures and resets counter on recovery', async () => {
    let clock = 50_000_000;
    const probeVersion = vi.fn(async () => ({ available: true, version: '0.1.13' }));
    const execGit = vi.fn<() => Promise<{ stdout: string; stderr: string }>>(async () => {
      throw new Error('network unreachable');
    });

    const fail1 = await runMultiboxAutoUpdateCheck({
      stateDir,
      allowInTest: true,
      checkIntervalMs: 1_000,
      now: () => clock,
      isBusy: () => false,
      probeVersion,
      execGit,
      env: {},
    });
    expect(fail1).toMatchObject({
      status: 'failed',
      backoffUntil: clock + 60 * 60_000,
    });

    clock += 30 * 60_000;
    expect(
      await runMultiboxAutoUpdateCheck({
        stateDir,
        allowInTest: true,
        checkIntervalMs: 1_000,
        now: () => clock,
        isBusy: () => false,
        probeVersion,
        execGit,
        env: {},
      }),
    ).toEqual({ status: 'skipped-cooldown' });

    clock += 31 * 60_000;
    const fail2 = await runMultiboxAutoUpdateCheck({
      stateDir,
      allowInTest: true,
      checkIntervalMs: 1_000,
      now: () => clock,
      isBusy: () => false,
      probeVersion,
      execGit,
      env: {},
    });
    expect(fail2).toMatchObject({
      status: 'failed',
      backoffUntil: clock + 2 * 60 * 60_000,
    });

    clock += 2 * 60 * 60_000 + 1_000;
    execGit.mockResolvedValueOnce({ stdout: 'already on the latest release (v0.1.13)\n', stderr: '' });
    const recovered = await runMultiboxAutoUpdateCheck({
      stateDir,
      allowInTest: true,
      checkIntervalMs: 1_000,
      now: () => clock,
      isBusy: () => false,
      probeVersion,
      execGit,
      env: {},
    });
    expect(recovered).toEqual({ status: 'up-to-date', version: '0.1.13' });
    const persisted = JSON.parse(
      await fs.readFile(getMultiboxAutoUpdateStatePath(stateDir), 'utf8'),
    );
    expect(persisted.consecutiveFailures).toBe(0);
    expect(persisted.backoffUntil).toBeUndefined();
  });

  it('closing aborts the running update, waits for it, and leaves no state behind', async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const stopped = vi.fn();
    startMultiboxAutoUpdate({
      getStateDir: () => stateDir,
      startupDelayMs: 0,
      checkOptions: {
        allowInTest: true,
        env: {},
        isBusy: () => false,
        probeVersion: async () => ({ available: true, version: '0.1.14' }),
        execGit: (_args, _cwd, opts) => new Promise((_resolve, reject) => {
          opts!.signal!.addEventListener('abort', () => setImmediate(() => { stopped(); reject(new Error('aborted')); }));
          started.resolve(opts!.signal!);
        }),
      },
    });
    await started.promise;
    await closeMultiboxAutoUpdate();
    expect(stopped).toHaveBeenCalledOnce();
    expect(await fs.readdir(stateDir)).toEqual([]);
  });

  it('closing lets a state write that already started finish, and a later start checks again', async () => {
    const check = { allowInTest: true, env: {}, isBusy: () => false, probeVersion: async () => ({ available: false, version: null }) };
    const renamed = Promise.withResolvers<void>();
    const rename = fs.rename.bind(fs);
    const renaming = vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
      await renamed.promise;
      await rename(...args);
    });
    try {
      startMultiboxAutoUpdate({ getStateDir: () => stateDir, startupDelayMs: 0, checkOptions: check });
      await vi.waitFor(() => expect(renaming).toHaveBeenCalled());
      const closed = closeMultiboxAutoUpdate().then(() => fs.readdir(stateDir));
      renamed.resolve();
      const files = [path.basename(getMultiboxAutoUpdateStatePath(stateDir))];
      expect(await closed).toEqual(files);
      await fs.rm(getMultiboxAutoUpdateStatePath(stateDir));
      const passed = Promise.withResolvers<void>();
      startMultiboxAutoUpdate({ getStateDir: () => stateDir, startupDelayMs: 0, checkOptions: check, onPassComplete: () => passed.resolve() });
      await passed.promise;
      expect(await fs.readdir(stateDir)).toEqual(files);
    } finally {
      renaming.mockRestore();
    }
  });

  it('runs the first periodic check on time after the startup check and resumes persisted cooldown accurately', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    type PassResult = { outcome?: { status: string }; nextDelayMs: number | null };
    const completedPasses: PassResult[] = [];
    const waiters: Array<(result: PassResult) => void> = [];
    const onPassComplete = (info: PassResult) => {
      const waiter = waiters.shift();
      if (waiter) waiter(info);
      else completedPasses.push(info);
    };
    const nextPass = (): Promise<PassResult> => {
      const buffered = completedPasses.shift();
      if (buffered) return Promise.resolve(buffered);
      return new Promise<PassResult>((resolve) => {
        waiters.push(resolve);
      });
    };
    try {
      const startEpoch = 100_000_000;
      vi.setSystemTime(startEpoch);
      const probeVersion = vi.fn(async () => ({ available: true, version: '0.1.14' }));
      const execGit = vi.fn(async () => ({
        stdout: 'already on the latest release (v0.1.14)\n',
        stderr: '',
      }));

      startMultiboxAutoUpdate({
        getStateDir: () => stateDir,
        startupDelayMs: 45_000,
        checkIntervalMs: 6 * 60 * 60_000,
        onPassComplete,
        checkOptions: {
          allowInTest: true,
          now: () => Date.now(),
          isBusy: () => false,
          probeVersion,
          execGit,
          env: {},
        },
      });

      vi.advanceTimersByTime(45_000);
      expect(await nextPass()).toEqual({
        outcome: { status: 'up-to-date', version: '0.1.14' },
        nextDelayMs: 6 * 60 * 60_000,
      });
      expect(execGit).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(6 * 60 * 60_000);
      expect(await nextPass()).toEqual({
        outcome: { status: 'up-to-date', version: '0.1.14' },
        nextDelayMs: 6 * 60 * 60_000,
      });
      expect(execGit).toHaveBeenCalledTimes(2);

      stopMultiboxAutoUpdate();
      vi.setSystemTime(Date.now() + 2 * 60 * 60_000);
      startMultiboxAutoUpdate({
        getStateDir: () => stateDir,
        startupDelayMs: 45_000,
        checkIntervalMs: 6 * 60 * 60_000,
        onPassComplete,
        checkOptions: {
          allowInTest: true,
          now: () => Date.now(),
          isBusy: () => false,
          probeVersion,
          execGit,
          env: {},
        },
      });

      vi.advanceTimersByTime(45_000);
      expect(await nextPass()).toEqual({
        outcome: { status: 'skipped-cooldown' },
        nextDelayMs: 4 * 60 * 60_000 - 45_000,
      });
      expect(execGit).toHaveBeenCalledTimes(2);

      vi.advanceTimersByTime(4 * 60 * 60_000 - 45_000);
      expect(await nextPass()).toEqual({
        outcome: { status: 'up-to-date', version: '0.1.14' },
        nextDelayMs: 6 * 60 * 60_000,
      });
      expect(execGit).toHaveBeenCalledTimes(3);
    } finally {
      stopMultiboxAutoUpdate();
      vi.useRealTimers();
    }
  });
});
