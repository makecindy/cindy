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
  mocks.check.mockResolvedValue({ stdout: 'privacy-capable-v3\n' });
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
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe('Windows standby privacy', () => {
  it('does not ship the provider until the release gate is open', () => {
    vi.stubEnv('CINDY_WINDOWS_PRIVACY_SCREEN', undefined);
    expect(createDefaultPlatformAdapter({ platform: 'win32' }).privacy).toBeUndefined();
    vi.stubEnv('CINDY_WINDOWS_PRIVACY_SCREEN', '1');
    expect(createDefaultPlatformAdapter({ platform: 'win32' }).privacy).toBeInstanceOf(WindowsSessionPrivacy);
    expect(createDefaultPlatformAdapter({ platform: 'darwin' }).privacy).toBeUndefined();
    expect(createDefaultPlatformAdapter({ platform: 'win32', env: {} }).privacy).toBeUndefined();
    expect(createDefaultPlatformAdapter({ platform: 'win32', onInput: vi.fn() }).privacy).toBeUndefined();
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
    mocks.check.mockResolvedValueOnce({ stdout: 'privacy-capable-v3\n' });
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
    first.stdout.write('ered-v2 1 2/2\n');
    expect(await Promise.all([pending, duplicate])).toEqual([{ enabled: true }, { enabled: true }]);
    expect(await toggle(lease, false)).toEqual({ enabled: false });
    const second = helper();
    const again = toggle(lease);
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    second.stdout.write('covered-v2 1 2/2\n');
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
    child.stdout.write('covered-v2 1 2/2\n');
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
    finish({ stdout: 'privacy-capable-v3' });
    await expect(pending).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    expect(mocks.spawn).not.toHaveBeenCalled();
    service.dispose();
  });
});

describe('Windows standby coverage receipts', () => {
  it('does not launch a probe after an asynchronous binary lookup is cancelled', async () => {
    let finish!: (binary: string) => void;
    const lookup = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const privacy = new WindowsSessionPrivacy(lookup);
    const first = privacy.available();
    const second = privacy.available();
    await Promise.resolve();
    expect(lookup).toHaveBeenCalledOnce();
    await privacy.stop();
    expect(await Promise.all([first, second])).toEqual([false, false]);
    finish('cancelled.exe');
    await Promise.resolve();
    expect(mocks.check).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('bounds binary lookup and retries with the newly available executable', async () => {
    vi.useFakeTimers();
    const lookup = vi.fn<() => Promise<string>>()
      .mockReturnValueOnce(new Promise(() => {})).mockResolvedValue('new.exe');
    mocks.check.mockResolvedValue({ stdout: 'privacy-capable-v3\n' });
    const privacy = new WindowsSessionPrivacy(lookup);
    const first = privacy.available();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await first).toBe(false);
    expect(mocks.check).not.toHaveBeenCalled();
    expect(await privacy.available()).toBe(true);
    expect(mocks.check).toHaveBeenCalledExactlyOnceWith('new.exe', ['--privacy-screen-check'], expect.anything());
  });

  it.each(['local-exit', 'mask-lost'])('ends access before closing the mask on %s', async (reason) => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { privacy } = fixture();
    const child = helper();
    const end = vi.fn(() => expect(child.stdin.writableEnded).toBe(false));
    const started = privacy.set(true, () => true, end);
    await vi.advanceTimersByTimeAsync(0);
    child.stdout.write('covered-v2 1 2/2\n');
    await started;
    child.stdout.write(reason + '\n');
    expect(end).toHaveBeenCalledExactlyOnceWith(reason === 'local-exit');
    expect(child.stdin.writableEnded).toBe(true);
    await privacy.stop();
  });

  it.each([1, 2])('rejects a v%i helper before starting a mask', async (version) => {
    const { privacy } = fixture();
    mocks.check.mockResolvedValueOnce({ stdout: 'privacy-capable-v' + version + '\n' });
    expect(await privacy.available()).toBe(false);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each([
    ['bare acknowledgement', 'covered\n', 'DESKTOP_PRIVACY_UNAVAILABLE'],
    ['silent helper', '', 'DESKTOP_PRIVACY_TIMEOUT'],
    ['heartbeat only', 'ready\nalive\n', 'DESKTOP_PRIVACY_TIMEOUT'],
    ['empty layout', 'covered-v2 1 0/0\n', 'DESKTOP_PRIVACY_UNAVAILABLE'],
    ['oversized layout', 'covered-v2 1 33/33\n', 'DESKTOP_PRIVACY_UNAVAILABLE'],
    ['future challenge', 'covered-v2 2 2/2\n', 'DESKTOP_PRIVACY_UNAVAILABLE'],
    ['partial coverage', 'covered-v2 1 1/2\n', 'DESKTOP_PRIVACY_UNAVAILABLE'],
    ['early loss', 'covered-v2 1 1/1\nmask-lost\n', 'DESKTOP_PRIVACY_UNAVAILABLE'],
  ])('rejects %s before granting access', async (_, reply, expected) => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { privacy } = fixture();
    const child = helper();
    const result = privacy.set(true, () => true, vi.fn()).then(() => 'accepted', (e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(0);
    child.stdout.write(reply);
    for (let i = 0; i < 7; i++) {
      await vi.advanceTimersByTimeAsync(500);
      if (reply.includes('alive')) child.stdout.write('alive\n');
    }
    expect(await result).toBe(expected);
    expect(child.stdin.writableEnded).toBe(true);
    await privacy.stop();
  });

  it.each(['timeout', 'stop'] as const)('bounds a stalled probe on %s', async (reason) => {
    vi.useFakeTimers();
    const { privacy } = fixture();
    const child = { stdin: new PassThrough(), kill: vi.fn() };
    mocks.check.mockReturnValueOnce(Object.assign(new Promise(() => {}), { child }));
    const result = privacy.set(true, () => true, vi.fn()).catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(0);
    if (reason === 'stop') await privacy.stop();
    else await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toBe(reason === 'stop' ? 'DESKTOP_LEASE_EXPIRED' : 'DESKTOP_PRIVACY_TIMEOUT');
    expect(child.kill).toHaveBeenCalledOnce();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each(['replay', 'topology', 'partial', 'alive', 'stdin', 'stdout', 'exit', 'error'] as const)(
    'renews only on fresh complete coverage and retires once on %s',
    async (reason) => {
      vi.useFakeTimers();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { privacy } = fixture();
      const child = helper();
      const end = vi.fn();
      const started = privacy.set(true, () => true, end);
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 1; i <= 8; i++) {
        expect(child.stdin.read().toString()).toBe('ping ' + i + '\n');
        child.stdout.write('covered-v2 ' + i + ' 2/2\n');
        await vi.advanceTimersByTimeAsync(500);
      }
      await started;
      expect(end).not.toHaveBeenCalled();
      if (reason === 'replay') child.stdout.write('covered-v2 8 2/2\n');
      if (reason === 'topology') child.stdout.write('covered-v2 9 1/1\n');
      if (reason === 'partial') child.stdout.write('covered-v2 9 1/2\n');
      if (reason === 'stdin') child.stdin.emit('error', new Error('write'));
      if (reason === 'stdout') child.stdout.emit('end');
      if (reason === 'exit') child.emit('exit');
      if (reason === 'error') child.emit('error', new Error('process'));
      if (reason === 'alive') {
        for (let i = 0; i < 5; i++) {
          child.stdout.write('alive\n');
          await vi.advanceTimersByTimeAsync(500);
        }
      }
      expect(end).toHaveBeenCalledWith(false);
      child.stdout.write('local-exit\ncovered-v2 9 2/2\n');
      child.emit('close');
      expect(end).toHaveBeenCalledOnce();
      await privacy.stop();
    },
  );

  it('ignores late success, withdrawal and errors from a revoked generation', async () => {
    vi.useFakeTimers();
    const { privacy } = fixture();
    const first = helper();
    const end = vi.fn();
    let granted = true;
    const current = () => granted;
    const pending = privacy.set(true, current, end).catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(0);
    granted = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(await pending).toBe('DESKTOP_LEASE_EXPIRED');
    expect(first.stdin.writableEnded).toBe(true);
    const second = helper();
    const next = privacy.set(true, () => true, end);
    await vi.advanceTimersByTimeAsync(0);
    second.stdout.write('covered-v2 1 1/1\n');
    await next;
    first.stdout.write('covered-v2 1 1/1\nmask-lost\n');
    first.emit('error', new Error('stale'));
    await expect(privacy.set(false, current, end)).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    expect(end).not.toHaveBeenCalled();
    expect(second.stdin.writable).toBe(true);
    await privacy.stop();
  });

  it('does not accept a late success while the timer callback is delayed', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { privacy } = fixture();
    const child = helper();
    const pending = privacy.set(true, () => true, vi.fn()).catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(0);
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 3100);
    child.stdout.write('covered-v2 1 1/1\n');
    expect(await pending).toBe('DESKTOP_PRIVACY_TIMEOUT');
    await privacy.stop();
  });

  it('retires during a reentrant lease check before accepting the receipt', async () => {
    vi.useFakeTimers();
    const { privacy } = fixture();
    const child = helper();
    let retire = false;
    const current = () => {
      if (retire) void privacy.stop();
      return true;
    };
    const end = vi.fn();
    const pending = privacy.set(true, current, end).catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(0);
    retire = true;
    child.stdout.write('covered-v2 1 1/1\n');
    expect(await pending).toBe('DESKTOP_LEASE_EXPIRED');
    expect(end).not.toHaveBeenCalled();
    await privacy.stop();
  });

  it('isolates consecutive helper failures, fragmented receipts and delayed events over 180 restarts', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { privacy, service } = fixture();
    const faults = [
      'local-exit', 'mask-lost', 'replay', 'topology', 'partial', 'oversize',
      'stdin', 'stdout', 'exit', 'crash', 'timeout', 'revoked',
    ] as const;
    let previous: ReturnType<typeof helper> | undefined;
    let previousEnd: ReturnType<typeof vi.fn> | undefined;
    for (let round = 0; round < 180; round++) {
      const fault = faults[round % faults.length]!;
      const displays = 1 + Math.floor(round / faults.length) % 4;
      const child = helper();
      const end = vi.fn();
      let granted = true;
      const start = privacy.set(true, () => granted, end);
      await vi.advanceTimersByTimeAsync(0);
      const count = previousEnd?.mock.calls.length;
      const sendStale = () => {
        previous?.stdout.write('covered-v2 1 1/1\nmask-lost\nlocal-exit\n');
        previous?.emit('error', new Error('retired'));
        previous?.emit('close');
        expect(previousEnd?.mock.calls.length).toBe(count);
        expect(end).not.toHaveBeenCalled();
      };
      sendStale();
      for (let sequence = 1; sequence <= 6; sequence++) {
        expect(child.stdin.read()?.toString()).toBe('ping ' + sequence + '\n');
        const receipt = 'covered-v2 ' + sequence + ' ' + displays + '/' + displays + '\n';
        const split = 1 + (round * 7 + sequence) % (receipt.length - 1);
        child.stdout.write(receipt.slice(0, split));
        if (sequence === 1) expect(await privacy.available()).toBe(false);
        child.stdout.write(receipt.slice(split));
        if (sequence === 1) await start;
        expect(await privacy.available()).toBe(true);
        await vi.advanceTimersByTimeAsync(500);
      }
      sendStale();
      expect(child.stdin.read()?.toString()).toBe('ping 7\n');
      if (fault === 'local-exit' || fault === 'mask-lost') child.stdout.write(fault + '\n');
      if (fault === 'replay') child.stdout.write('covered-v2 6 ' + displays + '/' + displays + '\n');
      if (fault === 'topology') {
        const next = displays + 1;
        child.stdout.write('covered-v2 7 ' + next + '/' + next + '\n');
      }
      if (fault === 'partial') child.stdout.write('covered-v2 7 1/2\n');
      if (fault === 'oversize') child.stdout.write('x'.repeat(257));
      if (fault === 'stdin') child.stdin.emit('error', new Error('closed'));
      if (fault === 'stdout') child.stdout.emit('end');
      if (fault === 'exit') child.emit('exit');
      if (fault === 'crash') child.emit('error', new Error('crash'));
      if (fault === 'timeout') await vi.advanceTimersByTimeAsync(3001);
      if (fault === 'revoked') {
        granted = false;
        await vi.advanceTimersByTimeAsync(500);
      }
      child.stdout.write('local-exit\ncovered-v2 7 1/1\n');
      child.emit('close');
      if (fault === 'revoked') expect(end).not.toHaveBeenCalled();
      else expect(end).toHaveBeenCalledExactlyOnceWith(fault === 'local-exit');
      await privacy.stop();
      await vi.advanceTimersByTimeAsync(30001);
      expect(child.kill).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      previous = child;
      previousEnd = end;
    }
    expect(mocks.spawn).toHaveBeenCalledTimes(180);
    service.dispose();
  });

  it('bounds teardown on throwing stdin and a child that never confirms exit', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { privacy } = fixture();
    const child = helper();
    vi.spyOn(child.stdin, 'write').mockImplementation(() => { throw new Error('pipe'); });
    vi.spyOn(child.stdin, 'end').mockImplementation(() => { throw new Error('end'); });
    const pending = privacy.set(true, () => true, vi.fn()).catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(1600);
    expect(await pending).toBe('DESKTOP_PRIVACY_UNAVAILABLE');
    await privacy.stop();
    expect(child.kill).toHaveBeenCalledOnce();
    expect(child.stdin.destroyed).toBe(true);
    expect(child.stdout.destroyed).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await privacy.available()).toBe(false);
    child.emit('exit');
    expect(await privacy.available()).toBe(true);
  });
});
