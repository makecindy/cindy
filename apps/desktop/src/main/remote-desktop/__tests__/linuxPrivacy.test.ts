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
// User decision 2026-12-05 (docs/product-rules/privacy-screen.md): masks that stop
// answering are not someone here choosing to disconnect. The session ends through the
// failure path (exit protection: a cover), never the local-exit lock; only 「断开连接」 in
// the compositor's confirmation is the local exit.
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

// Remote exit must adopt the compositor cover without a stop/start gap (2026-11-11).
// Existing lease tests did not cover persistence or native lock acknowledgement.
// Unit: fake compositor statuses and timers; no physical input or OS changes.
// Standalone vitest duration: 1.31 s on 2026-11-11.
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

// PR #14180 review (docs/product-rules/privacy-screen.md): on Hyprland, failing to prepare
// or cover, an unreadable idle clock, or a locked session must release display-awake so the
// OS can lock and stay off instead of keeping an uncovered or locked screen awake.
// Unit: fake probes and clock, no hyprctl or Electron process.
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

  // Prepare failure releases awake and backs off for AWAY_GUARD_RETRY_MS.
  prepare.mockRejectedValueOnce(new Error('DESKTOP_PRIVACY_UNAVAILABLE'));
  await controller.tick();
  expect(awake).toBe(false);
  expect(onError).toHaveBeenCalledTimes(1);
  now += AWAY_GUARD_RETRY_MS - 1;
  await controller.tick();
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(awake).toBe(false);

  // After backoff expires, unlocked + readable idle keeps the display awake.
  now += 1;
  await controller.tick();
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(awake).toBe(true);
  expect(cover).not.toHaveBeenCalled();

  // Unreadable idle releases awake immediately so the OS can lock.
  idle = null;
  await controller.tick();
  expect(awake).toBe(false);

  // Locked session keeps awake released (e.g. right after the cover locked the screen).
  idle = 5_000;
  unlocked = false;
  await controller.tick();
  expect(awake).toBe(false);

  // Unlocked past awayAfterMs covers; a cover failure releases awake and backs off.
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

  // Disabling releases awake.
  enabled = false;
  await controller.tick();
  expect(awake).toBe(false);
});
