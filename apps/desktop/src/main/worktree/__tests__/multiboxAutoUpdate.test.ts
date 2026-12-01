import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getMultiboxAutoUpdateStatePath,
  runMultiboxAutoUpdateCheck,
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
});
