import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../../i18n.desktop', () => ({ t: (key: string) => key }));
import type { AwayGuardFailure } from '../../../shared/awayGuard';
import { AWAY_GUARD_RETRY_MS } from '../awayGuard';
import {
  findLinuxDirectLockers,
  hasLinuxLockListener,
  hasLinuxScreenLocker,
  launchLinuxDirectLocker,
  LINUX_LOCK_FALLBACK_DELAY_MS,
  LinuxAwayCoverController,
  LinuxPrivacyScreen,
  type LinuxPrivacyRuntime,
} from '../linuxPrivacy';
const owners: LinuxPrivacyScreen[] = [];
afterEach(() => {
  owners.splice(0).forEach((owner) => owner.stop());
  vi.useRealTimers();
});
function fixture(failed?: () => Promise<void>) {
  let state = 'active';
  const resume = vi.fn(async () => {});
  const pause = vi.fn(async () => resume);
  const stop = vi.fn(async () => {});
  const prepare = vi.fn(async () => {});
  const call = vi.fn(async (request: Record<string, unknown>) => {
    if (request.op === 'confirm') return (state = 'confirming');
    if (request.op === 'resume') return (state = 'active');
    if (request.op === 'stop') return 'off';
    return state;
  });
  const awake = vi.fn();
  const owner = new LinuxPrivacyScreen(stop, pause, { prepare, call, labels: () => [] }, awake, failed);
  owners.push(owner);
  return {
    owner,
    awake,
    call,
    prepare,
    pause,
    resume,
    stop,
    state: (next: string) => {
      state = next;
    },
  };
}
it('fences input before confirmation and restores it before native resume', async () => {
  vi.useFakeTimers();
  const h = fixture();
  await h.owner.set(true, () => true);
  h.state('pending');
  await vi.advanceTimersByTimeAsync(250);
  expect(h.pause).toHaveBeenCalledOnce();
  expect(h.call).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'confirm' }));
  h.state('resume');
  await vi.advanceTimersByTimeAsync(250);
  expect(h.resume).toHaveBeenCalledOnce();
  expect(h.call).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'resume' }));
  h.state('disconnect');
  await vi.advanceTimersByTimeAsync(250);
  expect(h.stop).toHaveBeenCalledOnce();
  expect(h.owner.active).toBe(false);
});
it('does not start privacy after preparation loses its lease', async () => {
  const h = fixture();
  let resolve!: () => void;
  h.prepare.mockImplementationOnce(
    () =>
      new Promise<void>((done) => {
        resolve = done;
      }),
  );
  const starting = h.owner.set(true, () => true);
  await Promise.resolve();
  h.owner.stop();
  resolve();
  await expect(starting).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  expect(h.call).not.toHaveBeenCalled();
});
it('ends only this desktop when native privacy disappears', async () => {
  vi.useFakeTimers();
  const h = fixture();
  await h.owner.set(true, () => true);
  h.state('off');
  await vi.advanceTimersByTimeAsync(250);
  expect(h.stop).toHaveBeenCalledOnce();
  expect(h.owner.active).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});
it('ends through the failure path, not the local exit, when native privacy disappears', async () => {
  vi.useFakeTimers();
  const failed = vi.fn(async () => {});
  const h = fixture(failed);
  await h.owner.set(true, () => true);
  h.state('off');
  await vi.advanceTimersByTimeAsync(250);
  expect(failed).toHaveBeenCalledOnce();
  expect(h.stop).not.toHaveBeenCalled();
  expect(h.owner.active).toBe(false);
  h.state('active');
  await h.owner.set(true, () => true);
  h.state('disconnect');
  await vi.advanceTimersByTimeAsync(250);
  expect(h.stop).toHaveBeenCalledOnce();
  expect(failed).toHaveBeenCalledOnce();
  expect(h.owner.active).toBe(false);
});
it('stopping during a local input pause cannot reopen the dialog', async () => {
  vi.useFakeTimers();
  const h = fixture();
  let resolve!: (value: typeof h.resume) => void;
  h.pause.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await h.owner.set(true, () => true);
  h.state('pending');
  await vi.advanceTimersByTimeAsync(250);
  h.owner.stop();
  resolve(h.resume);
  await vi.advanceTimersByTimeAsync(250);
  expect(h.call.mock.calls.some(([r]) => r.op === 'confirm')).toBe(false);
  expect(h.resume).not.toHaveBeenCalled();
});
it('retires a late native start after an earlier stop already returned', async () => {
  const h = fixture();
  let reply!: (state: string) => void;
  h.call.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        reply = resolve;
      }),
  );
  const starting = h.owner.set(true, () => true);
  await Promise.resolve();
  await Promise.resolve();
  const token = h.call.mock.calls[0][0].token;
  h.owner.stop();
  reply('active');
  await expect(starting).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  expect(h.call.mock.calls.filter(([r]) => r.op === 'stop' && r.token === token)).toHaveLength(2);
});
it('waits for first rendered masks instead of acknowledging the start command', async () => {
  vi.useFakeTimers();
  const h = fixture();
  h.call.mockResolvedValueOnce('starting');
  let ready = false;
  const starting = h.owner
    .set(true, () => true)
    .then(() => {
      ready = true;
    });
  await vi.advanceTimersByTimeAsync(24);
  expect(ready).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await starting;
  expect(ready).toBe(true);
});
it('releases masks even when controller teardown fails', async () => {
  vi.useFakeTimers();
  const h = fixture();
  await h.owner.set(true, () => true);
  h.stop.mockRejectedValue(new Error('shutdown'));
  h.state('off');
  await vi.advanceTimersByTimeAsync(250);
  expect(h.owner.active).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});
it('disabling privacy during a pending local pause restores input for the live lease', async () => {
  vi.useFakeTimers();
  const h = fixture();
  let resolve!: (value: typeof h.resume) => void;
  h.pause.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await h.owner.set(true, () => true);
  h.state('pending');
  await vi.advanceTimersByTimeAsync(250);
  const disabling = h.owner.set(false, () => true);
  resolve(h.resume);
  await disabling;
  expect(h.resume).toHaveBeenCalledOnce();
  expect(h.call.mock.calls.some(([r]) => r.op === 'confirm')).toBe(false);
});
it('a late input resume cannot clear the replacement owner resume callback', async () => {
  vi.useFakeTimers();
  const h = fixture();
  let finish!: () => void;
  h.resume.mockImplementationOnce(
    () =>
      new Promise<void>((done) => {
        finish = done;
      }),
  );
  await h.owner.set(true, () => true);
  h.state('pending');
  await vi.advanceTimersByTimeAsync(250);
  h.state('resume');
  await vi.advanceTimersByTimeAsync(250);
  h.owner.stop();
  h.state('active');
  await h.owner.set(true, () => true);
  const nextResume = vi.fn(async () => {});
  h.pause.mockResolvedValueOnce(nextResume);
  h.state('pending');
  await vi.advanceTimersByTimeAsync(250);
  finish();
  await Promise.resolve();
  h.state('resume');
  await vi.advanceTimersByTimeAsync(250);
  expect(nextResume).toHaveBeenCalledOnce();
});

it('retains the cover after lease cleanup and remote toggles until native lock confirmation', async () => {
  vi.useFakeTimers();
  const h = fixture();
  let current = true;
  await h.owner.set(true, () => current);
  const token = h.call.mock.calls[0][0].token;
  await h.owner.coverOnExit(() => current);
  current = false;
  h.owner.stopSession();
  await h.owner.set(false, () => true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.owner.active).toBe(true);
  expect(h.call.mock.calls.filter(([r]) => r.op === 'start')).toHaveLength(1);
  expect(h.call.mock.calls.some(([r]) => r.op === 'stop')).toBe(false);
  expect(h.call).toHaveBeenCalledWith({ op: 'away', token });
  expect(h.awake).toHaveBeenLastCalledWith(true);
  h.state('locking');
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.owner.active).toBe(true);
  expect(h.pause).not.toHaveBeenCalled();
  h.state('locked');
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.owner.active).toBe(false);
  expect(h.awake).toHaveBeenLastCalledWith(false);
  expect(h.stop).not.toHaveBeenCalled();
});

it('requests native locking on shutdown and reports unsupported adoption for fallback', async () => {
  vi.useFakeTimers();
  const h = fixture();
  await h.owner.coverOnExit(() => true);
  await h.owner.lockOnExit();
  expect(h.call).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'lock' }));
  expect(h.owner.active).toBe(true);
  const old = fixture();
  await old.owner.set(true, () => true);
  old.state('unavailable');
  await expect(old.owner.coverOnExit(() => true)).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  old.owner.stopSession();
  expect(old.owner.active).toBe(false);
  expect(old.awake).not.toHaveBeenCalledWith(true);
});

it('releases display-awake when Hyprland is locked, idle is unreadable, or cover/prepare fails with backoff', async () => {
  let now = 0;
  let enabled = true;
  let unlocked = true;
  let idle: number | null = 1_000;
  let awake = false;
  const prepare = vi.fn(async () => {});
  const cover = vi.fn(async () => {});
  const onError = vi.fn();
  const controller = new LinuxAwayCoverController({
    enabled: () => enabled,
    coverActive: () => false,
    remoteSessionActive: () => false,
    isUnlocked: async () => unlocked,
    prepare,
    readIdleMs: async () => idle,
    awayAfterMs: () => 60_000,
    cover,
    keepAwake: (next) => {
      awake = next;
    },
    now: () => now,
    onError,
  });

  prepare.mockRejectedValueOnce(new Error('DESKTOP_PRIVACY_UNAVAILABLE'));
  await controller.tick();
  expect(awake).toBe(false);
  expect(onError).toHaveBeenCalledTimes(1);
  now += AWAY_GUARD_RETRY_MS - 1;
  await controller.tick();
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(awake).toBe(false);

  now += 1;
  await controller.tick();
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(awake).toBe(true);
  expect(cover).not.toHaveBeenCalled();

  idle = null;
  await controller.tick();
  expect(awake).toBe(false);

  idle = 5_000;
  unlocked = false;
  await controller.tick();
  expect(awake).toBe(false);

  unlocked = true;
  idle = 60_000;
  cover.mockRejectedValueOnce(new Error('DESKTOP_PRIVACY_UNAVAILABLE'));
  await controller.tick();
  expect(awake).toBe(false);
  expect(onError).toHaveBeenCalledTimes(2);
  now += AWAY_GUARD_RETRY_MS;
  await controller.tick();
  expect(awake).toBe(true);
  expect(cover).toHaveBeenCalledTimes(2);

  enabled = false;
  await controller.tick();
  expect(awake).toBe(false);
});

it('locks an in-flight Linux away cover when disabled mid-adoption without dropping it unlocked', async () => {
  vi.useFakeTimers();
  let finishAway!: (state: string) => void;
  let awayReached!: () => void;
  const awayStarted = new Promise<void>((resolve) => {
    awayReached = resolve;
  });
  const h = fixture();
  const baseCall = h.call.getMockImplementation()!;
  h.call.mockImplementation(async (request) => {
    if (request.op === 'away') {
      awayReached();
      return new Promise<string>((resolve) => {
        finishAway = resolve;
      });
    }
    return baseCall(request);
  });
  const covering = h.owner.coverOnExit(() => true);
  await awayStarted;
  expect(h.owner.active).toBe(true);
  expect(h.owner.inputShielded).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.call.mock.calls.some(([request]) => request.op === 'stop')).toBe(false);
  const locking = h.owner.lockOnExit();
  finishAway('active');
  await Promise.all([covering, locking]);
  expect(h.call.mock.calls.filter(([request]) => request.op === 'lock')).toHaveLength(1);
  expect(h.owner.inputShielded).toBe(true);
  h.state('locked');
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.owner.active).toBe(false);
});

it('waits for a starting Linux away cover before locking on disable and cleans up failed fresh adoption', async () => {
  vi.useFakeTimers();
  let finishStart!: (state: string) => void;
  let startReached!: () => void;
  const startCalled = new Promise<void>((resolve) => {
    startReached = resolve;
  });
  const h = fixture();
  const baseCall = h.call.getMockImplementation()!;
  h.call.mockImplementation(async (request) => {
    if (request.op === 'start') {
      startReached();
      return new Promise<string>((resolve) => {
        finishStart = resolve;
      });
    }
    return baseCall(request);
  });
  const covering = h.owner.coverOnExit(() => true);
  await startCalled;
  const locking = h.owner.lockOnExit();
  finishStart('active');
  await Promise.all([covering, locking]);
  expect(h.call.mock.calls.filter(([request]) => request.op === 'lock')).toHaveLength(1);
  expect(h.owner.inputShielded).toBe(true);
  h.state('locked');
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.owner.active).toBe(false);

  const failing = fixture();
  const failBase = failing.call.getMockImplementation()!;
  failing.call.mockImplementation(async (request) =>
    request.op === 'away' ? 'unavailable' : failBase(request),
  );
  await expect(failing.owner.coverOnExit(() => true)).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  expect(failing.owner.active).toBe(false);
  expect(failing.call.mock.calls.some(([request]) => request.op === 'stop')).toBe(true);

  const rejecting = fixture();
  const rejectBase = rejecting.call.getMockImplementation()!;
  rejecting.call.mockImplementation(async (request) => {
    if (request.op === 'away') throw new Error('HYPRCTL_TIMEOUT');
    return rejectBase(request);
  });
  await expect(rejecting.owner.coverOnExit(() => true)).rejects.toThrow('HYPRCTL_TIMEOUT');
  expect(rejecting.owner.active).toBe(false);
  expect(rejecting.call.mock.calls.some(([request]) => request.op === 'stop')).toBe(true);

  const existing = fixture();
  let existingCurrent = true;
  let finishExistingAway!: (state: string) => void;
  let existingAwayReached!: () => void;
  const existingAwayStarted = new Promise<void>((resolve) => {
    existingAwayReached = resolve;
  });
  await existing.owner.set(true, () => existingCurrent);
  const existingBase = existing.call.getMockImplementation()!;
  existing.call.mockImplementation(async (request) => {
    if (request.op === 'away') {
      existingAwayReached();
      return new Promise<string>((resolve) => {
        finishExistingAway = resolve;
      });
    }
    return existingBase(request);
  });
  const adoptingExisting = existing.owner.coverOnExit(() => existingCurrent);
  await existingAwayStarted;
  await vi.advanceTimersByTimeAsync(1000);
  expect(existing.call.mock.calls.filter(([request]) => request.op === 'ping')).toHaveLength(0);
  finishExistingAway('unavailable');
  await expect(adoptingExisting).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  expect(existing.owner.active).toBe(true);
  await vi.advanceTimersByTimeAsync(250);
  expect(existing.call.mock.calls.filter(([request]) => request.op === 'ping')).toHaveLength(1);
  existingCurrent = false;
  existing.owner.stopSession();
  expect(existing.owner.active).toBe(false);
});

it('launches a direct locker after 10 seconds when loginctl lock-session has no listener', async () => {
  vi.useFakeTimers();
  let state = 'active';
  const call = vi.fn(async (request: Record<string, unknown>) => {
    if (request.op === 'stop') return 'off';
    return state;
  });
  const launchDirectLocker = vi.fn(async () => {
    state = 'locked';
    return true;
  });
  const awake = vi.fn();
  const native: LinuxPrivacyRuntime = {
    prepare: vi.fn(async () => {}),
    call,
    labels: () => [],
    hasLocker: async () => true,
    launchDirectLocker,
  };
  const owner = new LinuxPrivacyScreen(vi.fn(), async () => async () => {}, native, awake);
  owners.push(owner);
  await owner.coverOnExit(() => true);
  state = 'locking';
  await vi.advanceTimersByTimeAsync(LINUX_LOCK_FALLBACK_DELAY_MS);
  expect(launchDirectLocker).not.toHaveBeenCalled();
  expect(owner.active).toBe(true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(launchDirectLocker).toHaveBeenCalledTimes(1);
  expect(owner.active).toBe(true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(owner.active).toBe(false);
  expect(awake).toHaveBeenLastCalledWith(false);
});

it('does not launch a direct locker when a logind listener locks within 10 seconds', async () => {
  vi.useFakeTimers();
  let state = 'active';
  const call = vi.fn(async (request: Record<string, unknown>) => {
    if (request.op === 'stop') return 'off';
    return state;
  });
  const launchDirectLocker = vi.fn(async () => true);
  const awake = vi.fn();
  const native: LinuxPrivacyRuntime = {
    prepare: vi.fn(async () => {}),
    call,
    labels: () => [],
    hasLocker: async () => true,
    launchDirectLocker,
  };
  const owner = new LinuxPrivacyScreen(vi.fn(), async () => async () => {}, native, awake);
  owners.push(owner);
  await owner.coverOnExit(() => true);
  state = 'locking';
  await vi.advanceTimersByTimeAsync(2_000);
  state = 'locked';
  await vi.advanceTimersByTimeAsync(1_000);
  expect(launchDirectLocker).not.toHaveBeenCalled();
  expect(owner.active).toBe(false);
  expect(awake).toHaveBeenLastCalledWith(false);
});

it('keeps the cover up without repeating fallback launches when direct locker launch fails', async () => {
  vi.useFakeTimers();
  let state = 'active';
  const call = vi.fn(async (request: Record<string, unknown>) => {
    if (request.op === 'stop') return 'off';
    return state;
  });
  const launchDirectLocker = vi.fn(async () => false);
  const native: LinuxPrivacyRuntime = {
    prepare: vi.fn(async () => {}),
    call,
    labels: () => [],
    hasLocker: async () => true,
    launchDirectLocker,
  };
  const owner = new LinuxPrivacyScreen(vi.fn(), async () => async () => {}, native);
  owners.push(owner);
  await owner.coverOnExit(() => true);
  state = 'locking';
  await vi.advanceTimersByTimeAsync(LINUX_LOCK_FALLBACK_DELAY_MS + 1_000);
  expect(launchDirectLocker).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(launchDirectLocker).toHaveBeenCalledTimes(1);
  expect(owner.active).toBe(true);
  expect(owner.inputShielded).toBe(true);
  expect(call.mock.calls.some(([r]) => r.op === 'stop')).toBe(false);
});

it('refuses to cover when no Linux screen locker is available', async () => {
  const call = vi.fn(async () => 'active');
  const prepare = vi.fn(async () => {});
  const native: LinuxPrivacyRuntime = {
    prepare,
    call,
    labels: () => [],
    hasLocker: async () => false,
    launchDirectLocker: vi.fn(async () => false),
  };
  const owner = new LinuxPrivacyScreen(vi.fn(), async () => async () => {}, native);
  owners.push(owner);
  await expect(owner.coverOnExit(() => true)).rejects.toThrow('DESKTOP_LOCK_UNAVAILABLE');
  expect(prepare).not.toHaveBeenCalled();
  expect(call).not.toHaveBeenCalled();
  expect(owner.active).toBe(false);
  expect(owner.inputShielded).toBe(false);
});

it('notifies lockerUnavailable and skips covering in LinuxAwayCoverController when no locker exists', async () => {
  let now = 0;
  let lockerAvailable = false;
  let awake = false;
  const prepare = vi.fn(async () => {});
  const cover = vi.fn(async () => {});
  const onError = vi.fn();
  const notifyFailure = vi.fn<(reason: AwayGuardFailure) => void>();
  const clearFailure = vi.fn();
  const controller = new LinuxAwayCoverController({
    enabled: () => true,
    coverActive: () => false,
    remoteSessionActive: () => false,
    isUnlocked: async () => true,
    hasLocker: async () => lockerAvailable,
    prepare,
    readIdleMs: async () => 60_000,
    awayAfterMs: () => 60_000,
    cover,
    keepAwake: (next) => {
      awake = next;
    },
    now: () => now,
    onError,
    notifyFailure,
    clearFailure,
  });

  await controller.tick();
  expect(awake).toBe(false);
  expect(prepare).not.toHaveBeenCalled();
  expect(cover).not.toHaveBeenCalled();
  expect(controller.backgroundFailure).toBe('lockerUnavailable');
  expect(notifyFailure.mock.calls).toEqual([['lockerUnavailable']]);

  now += AWAY_GUARD_RETRY_MS;
  await controller.tick();
  expect(notifyFailure).toHaveBeenCalledTimes(1);
  expect(cover).not.toHaveBeenCalled();

  lockerAvailable = true;
  now += AWAY_GUARD_RETRY_MS;
  await controller.tick();
  expect(cover).toHaveBeenCalledTimes(1);
  expect(controller.backgroundFailure).toBeUndefined();
  expect(clearFailure).toHaveBeenCalled();
});

it('discovers Linux screen lockers by priority and detects running logind lock listeners', async () => {
  const present = (paths: string[]) => async (candidate: string) => paths.includes(candidate);

  expect(
    await findLinuxDirectLockers(present(['/usr/bin/swaylock', '/usr/bin/hyprlock'])),
  ).toEqual(['/usr/bin/hyprlock', '/usr/bin/swaylock']);

  const launched: string[] = [];
  const ok = await launchLinuxDirectLocker({
    isExecutable: present(['/usr/bin/hyprlock', '/usr/bin/swaylock']),
    launch: async (executable) => {
      launched.push(executable);
      return executable === '/usr/bin/swaylock';
    },
  });
  expect(ok).toBe(true);
  expect(launched).toEqual(['/usr/bin/hyprlock', '/usr/bin/swaylock']);

  expect(await hasLinuxScreenLocker({ isExecutable: present(['/usr/bin/omarchy-shell']) })).toBe(true);
  expect(await hasLinuxScreenLocker({ isExecutable: present(['/usr/bin/hyprlock']) })).toBe(true);
  expect(
    await hasLinuxScreenLocker({
      isExecutable: present(['/usr/bin/loginctl']),
      hasLockListener: async () => true,
    }),
  ).toBe(true);
  expect(
    await hasLinuxScreenLocker({
      isExecutable: present(['/usr/bin/loginctl']),
      hasLockListener: async () => false,
    }),
  ).toBe(false);
  expect(
    await hasLinuxScreenLocker({
      isExecutable: present([]),
      hasLockListener: async () => true,
    }),
  ).toBe(false);

  const procDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-linux-proc-'));
  try {
    expect(await hasLinuxLockListener(procDir, null)).toBe(false);
    await fs.mkdir(path.join(procDir, '1234'));
    await fs.writeFile(path.join(procDir, '1234', 'comm'), 'hypridle\n');
    await fs.writeFile(path.join(procDir, '1234', 'cmdline'), '/usr/bin/hypridle\0');
    expect(await hasLinuxLockListener(procDir, null)).toBe(true);

    await fs.writeFile(path.join(procDir, '1234', 'comm'), 'systemd-lock-ha\n');
    await fs.writeFile(path.join(procDir, '1234', 'cmdline'), '/usr/bin/other-daemon\0');
    expect(await hasLinuxLockListener(procDir, null)).toBe(false);

    await fs.writeFile(path.join(procDir, '1234', 'cmdline'), '/usr/lib/systemd-lock-handler\0');
    expect(await hasLinuxLockListener(procDir, null)).toBe(true);
  } finally {
    await fs.rm(procDir, { recursive: true, force: true });
  }
});

it('records a single controlled diagnostic when fallback direct locker launch fails', async () => {
  const present = (paths: string[]) => async (candidate: string) => paths.includes(candidate);
  const diagnostics: Array<{ locker: string; code: string }> = [];

  const failedWithErrno = await launchLinuxDirectLocker({
    isExecutable: present(['/usr/bin/hyprlock']),
    launch: async () => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    },
    onDiagnostic: (detail) => diagnostics.push(detail),
  });
  expect(failedWithErrno).toBe(false);
  expect(diagnostics).toEqual([{ locker: 'hyprlock', code: 'EACCES' }]);

  diagnostics.length = 0;
  const failedResult = await launchLinuxDirectLocker({
    isExecutable: present(['/usr/bin/swaylock']),
    launch: async () => ({ ok: false, code: 'ENOMEM' }),
    onDiagnostic: (detail) => diagnostics.push(detail),
  });
  expect(failedResult).toBe(false);
  expect(diagnostics).toEqual([{ locker: 'swaylock', code: 'ENOMEM' }]);

  diagnostics.length = 0;
  const failedNone = await launchLinuxDirectLocker({
    isExecutable: present([]),
    onDiagnostic: (detail) => diagnostics.push(detail),
  });
  expect(failedNone).toBe(false);
  expect(diagnostics).toEqual([{ locker: 'none', code: 'NO_DIRECT_LOCKER' }]);

  diagnostics.length = 0;
  const recovered = await launchLinuxDirectLocker({
    isExecutable: present(['/usr/bin/hyprlock', '/usr/bin/swaylock']),
    launch: async (executable) => {
      if (executable === '/usr/bin/hyprlock') {
        throw Object.assign(new Error('no memory'), { code: 'ENOMEM' });
      }
      return true;
    },
    onDiagnostic: (detail) => diagnostics.push(detail),
  });
  expect(recovered).toBe(true);
  expect(diagnostics).toEqual([]);
});

it('advances to the next direct locker when an earlier spawned locker exits before locking', async () => {
  vi.useFakeTimers();
  let state = 'active';
  const call = vi.fn(async (request: Record<string, unknown>) => {
    if (request.op === 'stop') return 'off';
    return state;
  });
  let exitFirst!: (code: string) => void;
  const launched: string[] = [];
  const diagnostics: Array<{ locker: string; code: string }> = [];
  const present = (paths: string[]) => async (candidate: string) => paths.includes(candidate);
  const native: LinuxPrivacyRuntime = {
    prepare: vi.fn(async () => {}),
    call,
    labels: () => [],
    hasLocker: async () => true,
    launchDirectLocker: (options) =>
      launchLinuxDirectLocker({
        isExecutable: present(['/usr/bin/hyprlock', '/usr/bin/swaylock']),
        launch: async (executable) => {
          launched.push(executable);
          if (executable === '/usr/bin/hyprlock') {
            return {
              ok: true,
              exited: new Promise<string>((resolve) => {
                exitFirst = resolve;
              }),
            };
          }
          state = 'locked';
          return { ok: true, exited: new Promise<string>(() => {}) };
        },
        onDiagnostic: (detail) => diagnostics.push(detail),
        ...options,
      }),
  };
  const owner = new LinuxPrivacyScreen(vi.fn(), async () => async () => {}, native);
  owners.push(owner);
  await owner.coverOnExit(() => true);
  state = 'locking';

  await vi.advanceTimersByTimeAsync(LINUX_LOCK_FALLBACK_DELAY_MS + 1_000);
  expect(launched).toEqual(['/usr/bin/hyprlock']);
  expect(owner.active).toBe(true);

  await vi.advanceTimersByTimeAsync(2_000);
  expect(launched).toEqual(['/usr/bin/hyprlock']);

  exitFirst('EXIT_1');
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(launched).toEqual(['/usr/bin/hyprlock', '/usr/bin/swaylock']);

  await vi.advanceTimersByTimeAsync(1_000);
  expect(owner.active).toBe(false);
  expect(diagnostics).toEqual([]);
});

it('keeps the cover up and logs once when every spawned direct locker exits before locking', async () => {
  vi.useFakeTimers();
  let state = 'active';
  const call = vi.fn(async (request: Record<string, unknown>) => {
    if (request.op === 'stop') return 'off';
    return state;
  });
  const launched: string[] = [];
  const diagnostics: Array<{ locker: string; code: string }> = [];
  const exits: Array<(code: string) => void> = [];
  const present = (paths: string[]) => async (candidate: string) => paths.includes(candidate);
  const native: LinuxPrivacyRuntime = {
    prepare: vi.fn(async () => {}),
    call,
    labels: () => [],
    hasLocker: async () => true,
    launchDirectLocker: (options) =>
      launchLinuxDirectLocker({
        isExecutable: present(['/usr/bin/hyprlock', '/usr/bin/swaylock']),
        launch: async (executable) => {
          launched.push(executable);
          return {
            ok: true,
            exited: new Promise<string>((resolve) => {
              exits.push(resolve);
            }),
          };
        },
        onDiagnostic: (detail) => diagnostics.push(detail),
        ...options,
      }),
  };
  const owner = new LinuxPrivacyScreen(vi.fn(), async () => async () => {}, native);
  owners.push(owner);
  await owner.coverOnExit(() => true);
  state = 'locking';

  await vi.advanceTimersByTimeAsync(LINUX_LOCK_FALLBACK_DELAY_MS + 1_000);
  expect(launched).toEqual(['/usr/bin/hyprlock']);
  exits[0]('EXIT_1');
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(launched).toEqual(['/usr/bin/hyprlock', '/usr/bin/swaylock']);
  exits[1]('EXIT_2');
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(diagnostics).toEqual([{ locker: 'swaylock', code: 'EXIT_2' }]);

  await vi.advanceTimersByTimeAsync(30_000);
  expect(launched).toEqual(['/usr/bin/hyprlock', '/usr/bin/swaylock']);
  expect(diagnostics).toHaveLength(1);
  expect(owner.active).toBe(true);
  expect(owner.inputShielded).toBe(true);
  expect(call.mock.calls.some(([r]) => r.op === 'stop')).toBe(false);
});

it('preserves failure deduplication across repeated cover() failures when already idle', async () => {
  let now = 0;
  let awake = false;
  const cover = vi.fn(async () => {});
  const onError = vi.fn();
  const notifyFailure = vi.fn<(reason: AwayGuardFailure) => void>();
  const clearFailure = vi.fn();
  const controller = new LinuxAwayCoverController({
    enabled: () => true,
    coverActive: () => false,
    remoteSessionActive: () => false,
    isUnlocked: async () => true,
    hasLocker: async () => true,
    prepare: vi.fn(async () => {}),
    readIdleMs: async () => 60_000,
    awayAfterMs: () => 60_000,
    cover,
    keepAwake: (next) => {
      awake = next;
    },
    now: () => now,
    onError,
    notifyFailure,
    clearFailure,
  });

  cover.mockRejectedValueOnce(new Error('DESKTOP_PRIVACY_UNAVAILABLE'));
  await controller.tick();
  expect(notifyFailure.mock.calls).toEqual([['unavailable']]);
  expect(clearFailure).not.toHaveBeenCalled();
  expect(awake).toBe(false);

  now += AWAY_GUARD_RETRY_MS;
  cover.mockRejectedValueOnce(new Error('DESKTOP_PRIVACY_UNAVAILABLE'));
  await controller.tick();
  expect(notifyFailure).toHaveBeenCalledTimes(1);
  expect(clearFailure).not.toHaveBeenCalled();
  expect(controller.backgroundFailure).toBe('unavailable');
  expect(awake).toBe(false);

  now += AWAY_GUARD_RETRY_MS;
  await controller.tick();
  expect(clearFailure).toHaveBeenCalledTimes(1);
  expect(controller.backgroundFailure).toBeUndefined();
  expect(awake).toBe(true);
});
