import { beforeEach, afterEach, expect, it, vi } from 'vitest';

const audio = vi.hoisted(() => ({
  warn: vi.fn(),
  getSystemOutputMuted: vi.fn(),
  setSystemOutputMuted: vi.fn(),
  muteSystemOutputAndReadPrevious: vi.fn(),
}));
vi.mock('../../windowsTaskbarNative.js', () => audio);
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: audio.warn }) }));

beforeEach(() => {
  vi.resetModules();
  vi.doMock('../../windowsTaskbarNative.js', () => audio);
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  audio.warn.mockReset();
  audio.getSystemOutputMuted.mockReset().mockResolvedValue(false);
  audio.setSystemOutputMuted.mockReset().mockResolvedValue(undefined);
  audio.muteSystemOutputAndReadPrevious.mockReset().mockResolvedValue(false);
});
afterEach(() => vi.restoreAllMocks());

it('reserves output while the OS mute is pending, and releases only after restoration', async () => {
  const { SystemAudioMuteGuard } = await import('../SystemAudioMuteGuard');
  let finish!: (value: boolean) => void;
  audio.muteSystemOutputAndReadPrevious.mockImplementationOnce(
    () => new Promise((resolve) => { finish = resolve; }),
  );
  const guard = new SystemAudioMuteGuard();
  expect(guard.hasPendingOrActiveMute).toBe(false);
  const muting = guard.mute(1);
  expect(guard.hasPendingOrActiveMute).toBe(true);
  await vi.waitFor(() => expect(audio.muteSystemOutputAndReadPrevious).toHaveBeenCalledOnce());
  finish(false); await muting;
  expect(guard.hasPendingOrActiveMute).toBe(true);
  await guard.restore(1);
  expect(guard.hasPendingOrActiveMute).toBe(false);
  expect(audio.setSystemOutputMuted.mock.calls).toEqual([[false]]);
});

it.each(['restore', 'restoreAll'] as const)(
  'retains original audio state after failed %s through a new owner',
  async (method) => {
    const { SystemAudioMuteGuard } = await import('../SystemAudioMuteGuard');
    const guard = new SystemAudioMuteGuard();
    await guard.mute(1);
    audio.setSystemOutputMuted.mockRejectedValueOnce(new Error('OS unavailable'));
    await expect(method === 'restore' ? guard.restore(1) : guard.restoreAll()).rejects.toThrow(
      'OS unavailable',
    );
    await guard.mute(2);
    await guard.restore(1);
    expect(audio.setSystemOutputMuted.mock.calls).toEqual([[false], [true]]);
    await guard.restore(2);
    expect(audio.muteSystemOutputAndReadPrevious).toHaveBeenCalledTimes(1);
    expect(audio.setSystemOutputMuted.mock.calls).toEqual([[false], [true], [false]]);
  },
);

it('allows a failed last-owner restore to be retried without another mute', async () => {
  const { SystemAudioMuteGuard } = await import('../SystemAudioMuteGuard');
  const guard = new SystemAudioMuteGuard();
  await guard.mute(1);
  audio.setSystemOutputMuted.mockRejectedValueOnce(new Error('OS unavailable'));
  await expect(guard.restore(1)).rejects.toThrow();
  await guard.restore(1);
  expect(audio.muteSystemOutputAndReadPrevious).toHaveBeenCalledTimes(1);
  expect(audio.setSystemOutputMuted.mock.calls).toEqual([[false], [false]]);
});

it('preserves pre-existing system mute state across mute and restore', async () => {
  audio.muteSystemOutputAndReadPrevious.mockResolvedValueOnce(true);
  const { SystemAudioMuteGuard } = await import('../SystemAudioMuteGuard');
  const guard = new SystemAudioMuteGuard();
  await guard.mute(1);
  await guard.restore(1);
  expect(audio.muteSystemOutputAndReadPrevious).toHaveBeenCalledTimes(1);
  expect(audio.setSystemOutputMuted.mock.calls).toEqual([[true]]);
});

it('rejects mute when the Windows backend is unavailable without leaving active state', async () => {
  audio.muteSystemOutputAndReadPrevious.mockRejectedValue(new Error('SYSTEM_AUDIO_UNAVAILABLE'));
  const { SystemAudioMuteGuard } = await import('../SystemAudioMuteGuard');
  const guard = new SystemAudioMuteGuard();
  await expect(guard.mute(1)).rejects.toThrow('SYSTEM_AUDIO_UNAVAILABLE');
  await expect(guard.mute(2)).rejects.toThrow('SYSTEM_AUDIO_UNAVAILABLE');
  expect(guard.hasPendingOrActiveMute).toBe(false);
  await guard.restore(1);
  expect(audio.setSystemOutputMuted).not.toHaveBeenCalled();
});

it.each([true, false])(
  'keeps remote and WebContents owners independent, remote first=%s',
  async (remoteFirst) => {
    const { SystemAudioMuteGuard } = await import('../SystemAudioMuteGuard');
    const guard = new SystemAudioMuteGuard();
    const owners = remoteFirst
      ? ['remote-desktop' as const, 0xc1d0]
      : [0xc1d0, 'remote-desktop' as const];
    await guard.mute(owners[0]);
    await guard.mute(owners[1]);
    await guard.mute(owners[0]);
    await guard.restore(owners[0]);
    await guard.restore(owners[0]);
    expect(audio.muteSystemOutputAndReadPrevious).toHaveBeenCalledTimes(1);
    expect(audio.setSystemOutputMuted).not.toHaveBeenCalled();
    await guard.restore(owners[1]);
    expect(audio.setSystemOutputMuted.mock.calls).toEqual([[false]]);
  },
);

it.each(['restore', 'restoreAll'] as const)('shares one native mute until the last %s', async method => {
  const { SystemAudioMuteGuard } = await import('../SystemAudioMuteGuard');
  const set = vi.fn().mockResolvedValue(undefined);
  const guard = new SystemAudioMuteGuard(async () => ({ set }));
  await Promise.all([guard.mute(1), guard.mute('remote-desktop')]);
  await guard.restore(1);
  expect(set.mock.calls).toEqual([[true]]);
  expect(guard.hasPendingOrActiveMute).toBe(true);
  await (method === 'restore' ? guard.restore('remote-desktop') : guard.restoreAll());
  expect(set.mock.calls).toEqual([[true], [false]]);
  expect(guard.hasPendingOrActiveMute).toBe(false);
  expect(audio.muteSystemOutputAndReadPrevious).not.toHaveBeenCalled();
  expect(audio.setSystemOutputMuted).not.toHaveBeenCalled();
});

it('keeps the legacy backend for missing helpers but never bypasses arbitration failure', async () => {
  const { SystemAudioMuteGuard } = await import('../SystemAudioMuteGuard');
  const { WindowsMuteHelperMissing } = await import('../../../../../remote-daemon/src/platform/windowsMute.js');
  const set = vi.fn().mockRejectedValueOnce(new WindowsMuteHelperMissing())
    .mockRejectedValueOnce(new Error('DESKTOP_HOST_MUTE_UNAVAILABLE'));
  const guard = new SystemAudioMuteGuard(async () => ({ set }));
  await guard.mute(1);
  await guard.mute(2);
  await guard.restoreAll();
  await expect(guard.mute(3)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
  expect(guard.hasPendingOrActiveMute).toBe(false);
  expect(audio.muteSystemOutputAndReadPrevious).toHaveBeenCalledOnce();
  expect(audio.setSystemOutputMuted.mock.calls).toEqual([[false]]);
});

it('binds the production resolver once and resolves lazily without starting remote control', async () => {
  const { WindowsHostMute } = await import('../../../../../remote-daemon/src/platform/windowsMute.js');
  let muted = false;
  vi.spyOn(WindowsHostMute.prototype, 'muteState', 'get')
    .mockImplementation(() => muted ? 'requested' : 'idle');
  const set = vi.spyOn(WindowsHostMute.prototype, 'set')
    .mockImplementationOnce(async enabled => { muted = enabled; })
    .mockRejectedValueOnce(new Error('private native path', { cause: 'private endpoint' }));
  const { systemAudioMuteGuard: guard, bindWindowsMuteHelper } = await import('../SystemAudioMuteGuard');
  const resolve = vi.fn(async () => 'input.exe');
  const replacement = vi.fn(async () => 'other.exe');
  bindWindowsMuteHelper(resolve);
  bindWindowsMuteHelper(replacement);
  expect(resolve).not.toHaveBeenCalled();
  await guard.mute(4);
  expect(resolve).toHaveBeenCalledOnce();
  expect(replacement).not.toHaveBeenCalled();
  await expect(guard.restoreAll()).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
  expect(set.mock.calls).toEqual([[true], [false]]);
  expect(audio.setSystemOutputMuted).not.toHaveBeenCalled();
  expect(audio.muteSystemOutputAndReadPrevious).not.toHaveBeenCalled();
  expect(audio.warn.mock.calls).toEqual([
    ['system audio mute job failed', { error: 'DESKTOP_HOST_MUTE_UNAVAILABLE' }],
  ]);
});

it('keeps dictation available before binding and when resolving the helper fails', async () => {
  const { systemAudioMuteGuard: guard, bindWindowsMuteHelper } = await import('../SystemAudioMuteGuard');
  await guard.mute(1);
  await guard.restoreAll();
  bindWindowsMuteHelper(async () => { throw new Error('private path'); });
  await guard.mute(2);
  await guard.restoreAll();
  expect(audio.muteSystemOutputAndReadPrevious).toHaveBeenCalledTimes(2);
  expect(audio.setSystemOutputMuted.mock.calls).toEqual([[false], [false]]);
  expect(audio.warn.mock.calls).toEqual([
    ['Windows host mute failed', { operation: 'hostMute', stage: 'launch', code: 'START_FAILED' }],
  ]);
});

it('redacts unexpected helper errors for callers and the guard logger', async () => {
  const { SystemAudioMuteGuard } = await import('../SystemAudioMuteGuard');
  const guard = new SystemAudioMuteGuard(async () => ({
    set: async () => { throw new Error('private native path', { cause: 'private endpoint' }); },
  }));
  await expect(guard.mute(5)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
  expect(audio.warn.mock.calls).toEqual([
    ['system audio mute job failed', { error: 'DESKTOP_HOST_MUTE_UNAVAILABLE' }],
  ]);
  expect(audio.muteSystemOutputAndReadPrevious).not.toHaveBeenCalled();
});

it('preserves failed restoration across repeated cleanup and new owners until success', async () => {
  const { SystemAudioMuteGuard } = await import('../SystemAudioMuteGuard');
  const { WindowsMuteError } = await import('../../../../../remote-daemon/src/platform/windowsMute.js');
  const set = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new WindowsMuteError());
  const create = vi.fn(async () => ({ set }));
  const guard = new SystemAudioMuteGuard(create);
  await guard.mute(1);
  await expect(guard.restore(1)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
  await expect(guard.restoreAll()).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
  await expect(guard.mute(2)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
  expect(create).toHaveBeenCalledOnce();
  expect(guard.hasPendingOrActiveMute).toBe(true);
  expect(set.mock.calls).toEqual([[true], [false], [false], [false]]);
  expect(audio.warn).not.toHaveBeenCalled();
  expect(audio.setSystemOutputMuted).not.toHaveBeenCalled();
  set.mockResolvedValue(undefined);
  await guard.restoreAll();
  expect(guard.hasPendingOrActiveMute).toBe(false);
  await guard.mute(2);
  await guard.restore(2);
  expect(create).toHaveBeenCalledTimes(2);
});

it('throttles launch diagnostics across production helpers and hides the original exception', async () => {
  const { systemAudioMuteGuard: guard, bindWindowsMuteHelper } = await import('../SystemAudioMuteGuard');
  bindWindowsMuteHelper(async () => 'private\0helper.exe');
  for (const owner of [1, 2]) await expect(guard.mute(owner)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
  expect(audio.warn.mock.calls).toEqual([
    ['Windows host mute failed', { operation: 'hostMute', stage: 'launch', code: 'START_FAILED' }],
  ]);
});

it.each([42, 'remote-desktop'] as const)('reacquires an idle helper before accepting owner %s', async owner => {
  const { SystemAudioMuteGuard } = await import('../SystemAudioMuteGuard');
  let state: 'idle' | 'requested' | 'unconfirmed' = 'idle';
  const set = vi.fn(async (enabled: boolean) => { state = enabled ? 'requested' : 'idle'; });
  const guard = new SystemAudioMuteGuard(async () => ({ set, get muteState() { return state; } }));
  await guard.mute('remote-desktop');
  state = 'unconfirmed';
  await expect(guard.mute(owner)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
  expect(set.mock.calls).toEqual([[true]]);
  state = 'idle';
  await Promise.all([guard.mute(owner), guard.mute(owner)]);
  expect(state).toBe('requested');
  expect(set.mock.calls).toEqual([[true], [true]]);
  if (owner !== 'remote-desktop') {
    await guard.restore(owner);
    expect(set).toHaveBeenCalledTimes(2);
  }
  await guard.restore('remote-desktop');
  expect(set.mock.calls).toEqual([[true], [true], [false]]);
  expect(audio.setSystemOutputMuted).not.toHaveBeenCalled();
});

it('does not accept a stale acknowledgement or fall back when reacquisition fails', async () => {
  const { SystemAudioMuteGuard } = await import('../SystemAudioMuteGuard');
  const { WindowsMuteHelperMissing } = await import('../../../../../remote-daemon/src/platform/windowsMute.js');
  let state: 'idle' | 'requested' = 'requested';
  const set = vi.fn().mockResolvedValue(undefined);
  const guard = new SystemAudioMuteGuard(async () => ({ set, get muteState() { return state; } }));
  await guard.mute(1);
  state = 'idle';
  await expect(guard.mute(1)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
  set.mockRejectedValueOnce(new WindowsMuteHelperMissing());
  await expect(guard.mute(2)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
  await guard.restore(1);
  expect(guard.hasPendingOrActiveMute).toBe(false);
  expect(audio.muteSystemOutputAndReadPrevious).not.toHaveBeenCalled();
  expect(audio.warn).not.toHaveBeenCalled();
});

it('classifies and throttles only allowlisted fallback load codes across guard instances', async () => {
  const { SystemAudioMuteGuard } = await import('../SystemAudioMuteGuard');
  const { WindowsMuteHelperMissing } = await import('../../../../../remote-daemon/src/platform/windowsMute.js');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1);
  const attempt = async (cause: unknown) => {
    const error = new Error('SYSTEM_AUDIO_UNAVAILABLE', { cause });
    const guard = new SystemAudioMuteGuard(async () => { throw new WindowsMuteHelperMissing(); });
    audio.muteSystemOutputAndReadPrevious.mockRejectedValueOnce(error);
    await expect(guard.mute(1)).rejects.toBe(error);
    expect(guard.hasPendingOrActiveMute).toBe(false);
  };
  for (const code of ['MODULE_NOT_FOUND', 'ENOENT', 'ERR_DLOPEN_FAILED', 'EPERM', 'EACCES', 'private-path']) {
    await attempt(Object.assign(new Error('private stack\nprivate path'), { code }));
  }
  await attempt('private text');
  await attempt({ get code() { throw new Error('private getter'); } });
  clock.mockReturnValue(60_001);
  await attempt({ code: 'MODULE_NOT_FOUND' });
  expect(audio.warn.mock.calls).toEqual(
    ['NOT_FOUND', 'DLOPEN_FAILED', 'ACCESS_DENIED', 'LOAD_FAILED', 'NOT_FOUND'].map(code => [
      'Windows host mute failed', { operation: 'hostMute', stage: 'fallback_load', code },
    ]),
  );
});

it('keeps native endpoint failures distinct from loading, including retry and restore', async () => {
  const { SystemAudioMuteGuard } = await import('../SystemAudioMuteGuard');
  const guard = new SystemAudioMuteGuard();
  const unavailable = new Error('SYSTEM_AUDIO_UNAVAILABLE: private endpoint');
  audio.muteSystemOutputAndReadPrevious.mockRejectedValueOnce(unavailable);
  await expect(guard.mute(1)).rejects.toBe(unavailable);
  await guard.mute(1);
  const failed = new Error('Windows Core Audio: private failure');
  audio.setSystemOutputMuted.mockRejectedValueOnce(failed).mockRejectedValueOnce(failed);
  await expect(guard.restore(1)).rejects.toBe(failed);
  await expect(guard.mute(2)).rejects.toBe(failed);
  expect(guard.hasPendingOrActiveMute).toBe(true);
  await guard.restoreAll();
  expect(guard.hasPendingOrActiveMute).toBe(false);
  expect(audio.warn.mock.calls).toEqual([
    ['Windows host mute failed', { operation: 'hostMute', stage: 'fallback_apply', code: 'AUDIO_UNAVAILABLE' }],
    ['Windows host mute failed', { operation: 'hostMute', stage: 'fallback_restore', code: 'NATIVE_FAILURE' }],
    ['Windows host mute failed', { operation: 'hostMute', stage: 'fallback_apply', code: 'NATIVE_FAILURE' }],
  ]);
});
