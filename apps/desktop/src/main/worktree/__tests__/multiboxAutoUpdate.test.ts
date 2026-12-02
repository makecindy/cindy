import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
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

    // Within cooldown: does not even re-probe.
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

    // Next check 1h later is skipped due to 6h cooldown.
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

    // After 6h, checks again and reports up-to-date.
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

    // Still backed off after 30 minutes even though checkIntervalMs is 1s.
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

    // After 1h backoff expires, second failure backs off 2h.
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

    // Recovery after 2h resets consecutiveFailures to 0.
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

  // Regression (#14454 review): previously startupTimer (45s) and intervalTimer (6h) started
  // concurrently, so the 6h tick landed 45s before cooldown elapsed and skipped until 12h.
  // Real entry: startMultiboxAutoUpdate; unit tier with fake timers.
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

      // Startup pass at t = 45s.
      vi.advanceTimersByTime(45_000);
      expect(await nextPass()).toEqual({
        outcome: { status: 'up-to-date', version: '0.1.14' },
        nextDelayMs: 6 * 60 * 60_000,
      });
      expect(execGit).toHaveBeenCalledTimes(1);

      // Next periodic pass at t = 45s + 6h must execute instead of hitting cooldown.
      vi.advanceTimersByTime(6 * 60 * 60_000);
      expect(await nextPass()).toEqual({
        outcome: { status: 'up-to-date', version: '0.1.14' },
        nextDelayMs: 6 * 60 * 60_000,
      });
      expect(execGit).toHaveBeenCalledTimes(2);

      // Simulate restart 2h later: startup pass sees 4h remaining cooldown and reschedules for 4h.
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

      // Advance remaining 4h (minus the 45s startup delay already elapsed) -> third check fires.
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
