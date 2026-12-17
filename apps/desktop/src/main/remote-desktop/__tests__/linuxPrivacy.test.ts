import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../../i18n.desktop', () => ({ t: (key: string) => key }));
import { AWAY_GUARD_RETRY_MS } from '../awayGuard';
import { LinuxAwayCoverController, LinuxPrivacyScreen } from '../linuxPrivacy';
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
