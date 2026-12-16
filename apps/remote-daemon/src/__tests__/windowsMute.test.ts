import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { RemoteDesktopLease } from '@cindy/device-link';
import { createDefaultPlatformAdapter } from '../platform/defaultAdapter.js';
import { WindowsHostMute, WindowsMuteHelperMissing } from '../platform/windowsMute.js';
import { RemoteDesktopService } from '../remoteDesktopService.js';

function helper(status = 'host-mute-v2\n', code = 0) {
  const commands: string[] = [];
  const launch = vi.fn(() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    });
    child.stdin.on('data', (data) => {
      commands.push(data.toString());
      child.stdout.write('mut');
      child.stdout.write('ed\r\n');
    });
    child.stdin.once('end', () => child.emit('close', code));
    queueMicrotask(() => child.stdout.write(status));
    return child as unknown as ChildProcessWithoutNullStreams;
  });
  return { launch, commands, mute: new WindowsHostMute(() => 'input.exe', launch) };
}

describe('Windows standby host mute', () => {
  it('does not offer mute outside the Windows native adapter or without a binary', async () => {
    expect(createDefaultPlatformAdapter({ platform: 'darwin' }).hostMute).toBeUndefined();
    expect(createDefaultPlatformAdapter({ platform: 'win32', synthetic: true }).hostMute).toBeUndefined();
    const missing = createDefaultPlatformAdapter({ platform: 'win32', inputBinaryPath: 'missing-input.exe' });
    expect(await missing.hostMute?.available()).toBe(false);
    await expect(missing.hostMute?.set(true)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
  });

  it.each(['ready\n', 'host-mute-v1\n', 'host-mute-v2 2\n', 'x'.repeat(33)])(
    'never sends the mute command to an incompatible helper (%s)',
    async (status) => {
      const { mute, commands } = helper(status);
      expect(await mute.available()).toBe(false);
      await expect(mute.set(true)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
      expect(commands).toEqual([]);
    },
  );

  it('distinguishes absent and legacy helpers from failed negotiation', async () => {
    for (const status of ['ready\n', 'host-mute-v1\n']) {
      await expect(helper(status).mute.set(true)).rejects.toBeInstanceOf(WindowsMuteHelperMissing);
    }
    const missing = new WindowsHostMute(() => 'missing-input.exe');
    await expect(missing.set(true)).rejects.toBeInstanceOf(WindowsMuteHelperMissing);
    await expect(helper('bad\n').mute.set(true)).rejects.not.toBeInstanceOf(WindowsMuteHelperMissing);
  });

  it('probes read-only and serializes repeated toggles around restoration', async () => {
    const { mute, launch, commands } = helper('host-mute-v2\r\n');
    expect(await mute.available()).toBe(true);
    expect(commands).toEqual([]);
    await Promise.all([mute.set(true), mute.set(true)]);
    expect(commands).toEqual(['M']);
    expect(launch).toHaveBeenLastCalledWith('input.exe', ['--host-mute'], {
      detached: true,
      windowsHide: true,
    });
    const first = launch.mock.results[1].value;
    const stopping = mute.set(false);
    const next = mute.set(true);
    await stopping;
    expect(first.stdin.writableEnded).toBe(true);
    await next;
    expect(commands).toEqual(['M', 'M']);
    await mute.set(false);
    await mute.set(false);
  });

  it('cancels late starts and propagates failed restoration', async () => {
    const { mute, commands } = helper();
    const pending = expect(mute.set(true)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
    await mute.set(false);
    await pending;
    expect(commands).toEqual([]);
    const failed = helper('host-mute-v2\n', 2).mute;
    await failed.set(true);
    await expect(failed.set(false)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
  });

  it('bounds a silent probe without sending the mute command', async () => {
    vi.useFakeTimers();
    try {
      const { mute, commands, launch } = helper('');
      const available = mute.available();
      await vi.advanceTimersByTimeAsync(3000);
      expect(await available).toBe(false);
      expect(launch.mock.results[0].value.kill).toHaveBeenCalledOnce();
      expect(commands).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds concurrent probes even when a helper reports support but never exits', async () => {
    vi.useFakeTimers();
    try {
      const { mute, commands, launch } = helper();
      const concurrent = Promise.all(Array.from({ length: 64 }, () => mute.available()));
      expect(launch).toHaveBeenCalledOnce();
      const child = launch.mock.results[0].value;
      child.stdin.removeAllListeners('end');
      await vi.advanceTimersByTimeAsync(3000);
      expect(await concurrent).toEqual(Array(64).fill(false));
      expect(child.kill).toHaveBeenCalledOnce();
      expect(await mute.available()).toBe(false);
      expect(launch).toHaveBeenCalledOnce();
      expect(commands).toEqual([]);
      child.emit('close', null);
      await Promise.resolve();
      expect(await mute.available()).toBe(true);
      expect(launch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a queued enable outlive control loss during restoration', async () => {
    const { mute, commands } = helper();
    await mute.set(true);
    const stop = mute.set(false);
    const enable = expect(mute.set(true)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
    await mute.set(false);
    await Promise.all([stop, enable]);
    expect(commands).toEqual(['M']);
  });

  it('requires control and restores on control loss, stop and revocation', async () => {
    const { mute, launch, commands } = helper();
    const settings = { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] as string[] };
    const service = new RemoteDesktopService({
      getSettings: () => settings,
      adapter: {
        platform: 'win32',
        hostMute: mute,
        canControl: async () => true,
        listDisplays: async () => [{ id: '1', name: 'display', width: 800, height: 600 }],
      },
    });
    const request = (body: unknown) => service.handleRequest('test-peer', body);
    try {
      expect(await request({ op: 'capabilities' })).toMatchObject({ hostMute: true });
      const start = async () => (await request({ op: 'start', displayId: '1' }) as RemoteDesktopLease).lease;
      for (const end of ['control', 'stop', 'revoke']) {
        const lease = await start();
        const enable = { op: 'hostMute', enabled: true, lease };
        await expect(request(enable)).rejects.toThrow('DESKTOP_VIEW_ONLY');
        await request({ op: 'control', lease, enabled: true });
        expect(await request(enable)).toEqual({ enabled: true });
        const child = launch.mock.results.at(-1)!.value;
        expect(child.stdin.writableEnded).toBe(false);
        if (end === 'revoke') {
          settings.revokedControllers.push('test-peer');
          service.controller.tick();
        } else {
          if (end === 'control') {
            await request({ op: 'control', lease, enabled: false });
            expect(child.stdin.writableEnded).toBe(true);
          }
          await request({ op: 'stop', lease });
        }
        expect(child.stdin.writableEnded).toBe(true);
      }
      expect(commands).toEqual(['M', 'M', 'M']);
    } finally {
      service.dispose();
    }
  });
});
