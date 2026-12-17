import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemoteDesktopService } from '../remoteDesktopService.js';
import { WindowsSessionPrivacy } from '../platform/windowsPrivacy.js';
import { createDefaultPlatformAdapter } from '../platform/defaultAdapter.js';

const mocks = vi.hoisted(() => ({ check: vi.fn(), spawn: vi.fn() }));

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  spawn: mocks.spawn,
  execFile: Object.assign(vi.fn(), { [promisify.custom]: mocks.check }),
}));
vi.mock('node:os', async (original) => ({
  ...await original<typeof import('node:os')>(),
  release: () => '10.0.26300',
}));

function helper() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(),
  });
  child.stdin.once('finish', () => child.emit('close'));
  mocks.spawn.mockReturnValueOnce(child);
  return child;
}

function fixture() {
  mocks.check.mockResolvedValue({ stdout: 'privacy-capable-v1\n' });
  const privacy = new WindowsSessionPrivacy(() => 'fixture.exe');
  const settings = { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] as string[] };
  const lockScreen = vi.fn(async () => {});
  const service = new RemoteDesktopService({
    adapter: {
      platform: 'win32',
      canControl: async () => true,
      listDisplays: async () => [{ id: '1', name: 'Main', width: 100, height: 100 }],
      lockScreen,
      privacy,
    },
    getSettings: () => settings,
  });
  const start = async (control = true) => {
    const result = await service.handleRequest('peer', {
      op: 'start', displayId: '1', control, lockOnExit: true,
    }) as { lease: string };
    return result.lease;
  };
  const caps = () => service.handleRequest('peer', { op: 'capabilities' });
  const toggle = (lease: string, enabled = true, peer = 'peer') =>
    service.handleRequest(peer, { op: 'privacyScreen', lease, enabled }, 'media');
  return { service, start, caps, toggle, settings, lockScreen, privacy };
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe('Windows standby privacy', () => {
  it('does not ship the provider until the release gate is open', () => {
    expect(createDefaultPlatformAdapter({ platform: 'win32' }).privacy).toBeUndefined();
    expect(mocks.check).not.toHaveBeenCalled();
  });

  it('requires the native probe and refuses legacy readiness and startup failures', async () => {
    const { caps, service } = fixture();
    mocks.check.mockResolvedValueOnce({ stdout: 'ready' }).mockRejectedValueOnce(new Error('missing'));
    expect(await caps()).not.toHaveProperty('privacyScreen');
    expect(await caps()).not.toHaveProperty('privacyScreen');
    expect(await caps()).toHaveProperty('privacyScreen', true);
    service.dispose();
  });

  it('ends probe input without sending commands and shares one legacy check until exit', async () => {
    const binary = vi.fn(() => 'legacy.exe');
    const privacy = new WindowsSessionPrivacy(binary);
    const stdin = new PassThrough();
    const probe = Object.assign(Promise.resolve({ stdout: 'ready\n' }), { child: { stdin } });
    mocks.check.mockReturnValueOnce(probe);
    const checks = Array.from({ length: 32 }, () => privacy.available());
    expect(await Promise.all(checks)).toEqual(Array(32).fill(false));
    expect(stdin.writableEnded).toBe(true);
    expect(stdin.readableLength).toBe(0);
    expect(binary).toHaveBeenCalledOnce();
    expect(mocks.check).toHaveBeenCalledOnce();
    expect(mocks.spawn).not.toHaveBeenCalled();

    binary.mockReturnValue('current.exe');
    mocks.check.mockResolvedValueOnce({ stdout: 'privacy-capable-v1\n' });
    expect(await privacy.available()).toBe(true);
    expect(mocks.check).toHaveBeenLastCalledWith('current.exe', ['--privacy-screen-check'], expect.anything());
  });

  it('rejects view-only, unrelated and revoked peers before launch', async () => {
    const { start, settings, service, toggle } = fixture();
    const lease = await start(false);
    await expect(toggle(lease)).rejects.toThrow('DESKTOP_VIEW_ONLY');
    await expect(toggle(lease, true, 'other')).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    settings.revokedControllers.push('peer');
    await expect(toggle(lease)).rejects.toThrow('DESKTOP_DISABLED');
    expect(mocks.spawn).not.toHaveBeenCalled();
    service.dispose();
  });

  it('waits for cover, closes on disable and ignores stale events after replacement', async () => {
    const { start, service, toggle, lockScreen } = fixture();
    const lease = await start();
    const first = helper();
    const pending = toggle(lease);
    const duplicate = toggle(lease);
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    first.stdout.write('cov');
    first.stdout.write('ered\n');
    expect(await Promise.all([pending, duplicate])).toEqual([{ enabled: true }, { enabled: true }]);
    expect(await toggle(lease, false)).toEqual({ enabled: false });
    const second = helper();
    const again = toggle(lease);
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    second.stdout.write('covered\n');
    await again;
    first.stdout.write('local-exit\n');
    expect(service.controller.hasLease(lease)).toBe(true);
    second.stdout.write('local-exit\n');
    await vi.waitFor(() => expect(service.hasActiveSession()).toBe(false));
    expect(lockScreen).toHaveBeenCalledOnce();
    service.dispose();
  });

  it.each(['closed', 'timeout', 'protocol', 'mask-lost'] as const)('terminates on %s without locking or automatic resume', async (reason) => {
    const { start, service, toggle, lockScreen, caps } = fixture();
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const lease = await start();
    const child = helper();
    vi.useFakeTimers();
    const pending = toggle(lease);
    await vi.advanceTimersByTimeAsync(0);
    child.stdout.write('covered\n');
    await pending;
    if (reason === 'closed') child.emit('close');
    if (reason === 'mask-lost') child.stdout.write('mask-lost\n');
    if (reason === 'protocol') child.stdout.write('unexpected\n');
    if (reason === 'timeout') await vi.advanceTimersByTimeAsync(3600);
    expect(service.hasActiveSession()).toBe(false);
    expect(lockScreen).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('privacy screen'), { reason, stopSession: true });
    expect(await caps()).not.toHaveProperty('privacyScreen');
    await expect(service.handleRequest('peer', { op: 'start', displayId: '1', resume: true }))
      .rejects.toThrow('DESKTOP_STOPPED');
    service.dispose();
  });

  it('does not acknowledge an unconfirmed start and suppresses repeat advertising', async () => {
    const { start, toggle, caps, service } = fixture();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const lease = await start();
    const child = helper();
    const pending = toggle(lease);
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    child.emit('close');
    await expect(pending).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    expect(await caps()).not.toHaveProperty('privacyScreen');
    await service.handleRequest('peer', { op: 'stop', lease });
    service.dispose();
  });

  it('withdraws the capability after a synchronous spawn failure', async () => {
    const { start, toggle, caps, service } = fixture();
    const lease = await start();
    mocks.spawn.mockImplementationOnce(() => { throw new Error('unavailable'); });
    await expect(toggle(lease)).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    expect(await caps()).not.toHaveProperty('privacyScreen');
    await service.handleRequest('peer', { op: 'stop', lease });
    service.dispose();
  });

  it('cancels a delayed probe when the control lease is revoked', async () => {
    const { start, toggle, service, settings } = fixture();
    const lease = await start();
    let finish!: (value: { stdout: string }) => void;
    mocks.check.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const pending = toggle(lease);
    settings.revokedControllers.push('peer');
    service.controller.tick();
    finish({ stdout: 'privacy-capable-v1' });
    await expect(pending).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    expect(mocks.spawn).not.toHaveBeenCalled();
    service.dispose();
  });
});
