import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { RemoteDesktopLease } from '@cindy/device-link';
import { createDefaultPlatformAdapter } from '../platform/defaultAdapter.js';
import { WindowsHostMute, WindowsMuteHelperMissing } from '../platform/windowsMute.js';
import { createWindowsMuteLog } from '../platform/windowsMuteDiagnostics.js';
import { RemoteDesktopService } from '../remoteDesktopService.js';

function helper(status = 'host-mute-v2\n', code = 0, acknowledge = true) {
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
      if (!acknowledge) return;
      child.stdout.write('mut');
      child.stdout.write('ed\r\n');
    });
    child.stdin.once('end', () => child.emit('close', code));
    queueMicrotask(() => child.stdout.write(status));
    return child as unknown as ChildProcessWithoutNullStreams;
  });
  const report = vi.fn();
  return { launch, commands, report, mute: new WindowsHostMute(() => 'input.exe', launch, report) };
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

  it('reports only real launch failures with a bounded diagnostic code', async () => {
    const report = vi.fn();
    const failure = Object.assign(new Error('private path'), { code: 'EPERM', cause: 'private id' });
    const mute = new WindowsHostMute(() => 'input.exe', () => { throw failure; }, report);
    expect(await mute.available()).toBe(false);
    expect(report).not.toHaveBeenCalled();
    await expect(mute.set(true)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
    expect(report.mock.calls).toEqual([['launch', 'ACCESS_DENIED']]);
  });

  it('records just the first error from a broken pipe followed by exit', async () => {
    const { launch, mute, report } = helper('');
    const enabled = expect(mute.set(true)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
    const child = launch.mock.results[0].value;
    child.stdout.emit('error', new Error('private reply'));
    child.stdin.emit('error', new Error('private path'));
    child.emit('close', 2);
    await enabled;
    expect(report.mock.calls).toEqual([['handshake', 'PIPE_ERROR']]);
  });

  it('suppresses failed probes and cancellation, even with a late pipe error', async () => {
    const { mute, report, launch } = helper('invalid\n');
    expect(await mute.available()).toBe(false);
    const enable = expect(mute.set(true)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
    await mute.set(false);
    launch.mock.results[1].value.stdin.emit('error', new Error('late'));
    await enable;
    expect(report).not.toHaveBeenCalled();
  });


  it.each([0, 2])('reports only failed cleanup when cancelling before acknowledgement, exit %s', async code => {
    const { mute, launch, commands, report } = helper('host-mute-v2\n', code, false);
    const enable = expect(mute.set(true)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
    await Promise.resolve();
    expect(commands).toEqual(['M']);
    const close = mute.set(false);
    launch.mock.results[0].value.stdout.emit('error', new Error('private pipe'));
    if (code === 0) await close;
    else await expect(close).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
    await enable;
    expect(mute.muteState).toBe(code === 0 ? 'idle' : 'unconfirmed');
    expect(report.mock.calls).toEqual(code === 0 ? [] : [['restore', 'NATIVE_FAILURE']]);
  });

  it('uses the restore deadline when cancellation follows M but precedes the acknowledgement', async () => {
    vi.useFakeTimers();
    try {
      const { mute, launch, commands, report } = helper('host-mute-v2\n', 0, false);
      const enable = expect(mute.set(true)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
      await vi.advanceTimersByTimeAsync(2500);
      expect(commands).toEqual(['M']);
      const child = launch.mock.results[0].value;
      child.stdin.removeAllListeners('end');
      const closing = expect(mute.set(false)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
      child.stdout.write('muted\n');
      await vi.advanceTimersByTimeAsync(500);
      await enable;
      expect(report).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2500);
      await closing;
      expect(mute.muteState).toBe('unconfirmed');
      await expect(mute.set(false)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
      child.emit('close', 0);
      await Promise.resolve();
      await mute.set(false);
      expect(mute.muteState).toBe('idle');
      expect(report.mock.calls).toEqual([['restore', 'TIMEOUT']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([0, 2])('cannot reuse a helper stopping after a pipe failure, exit %s', async code => {
    const { mute, launch, commands, report } = helper();
    await mute.set(true);
    const child = launch.mock.results[0].value;
    child.stdin.removeAllListeners('end');
    child.stdout.emit('error', new Error('private pipe'));
    expect(mute.muteState).toBe('unconfirmed');
    await expect(mute.set(true)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
    expect(commands).toEqual(['M']);
    child.emit('close', code);
    await Promise.resolve();
    if (code === 0) {
      expect(mute.muteState).toBe('idle');
      await mute.set(true);
      expect(commands).toEqual(['M', 'M']);
      await mute.set(false);
    } else {
      await expect(mute.set(true)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
      expect(launch).toHaveBeenCalledOnce();
    }
    expect(report.mock.calls).toEqual([['active', 'PIPE_ERROR']]);
  });

  it('reports a native failure only once during restoration', async () => {
    const { mute, report } = helper('host-mute-v2\n', 2);
    await mute.set(true);
    const restore = mute.set(false);
    await expect(restore).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
    expect(report.mock.calls).toEqual([['restore', 'NATIVE_FAILURE']]);
  });

  it.each(['handshake', 'apply', 'restore'])('identifies a timeout during %s', async phase => {
    vi.useFakeTimers();
    try {
      const { mute, launch, report } = helper(phase === 'handshake' ? '' : 'host-mute-v2\n');
      const enable = mute.set(true);
      const child = launch.mock.results[0].value;
      if (phase === 'apply') child.stdin.removeAllListeners('data');
      if (phase === 'restore') {
        await enable;
        child.stdin.removeAllListeners('end');
      }
      const pending = expect(phase === 'restore' ? mute.set(false) : enable)
        .rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
      await vi.advanceTimersByTimeAsync(3000);
      child.emit('close', 2);
      await pending;
      expect(report.mock.calls).toEqual([[phase, 'TIMEOUT']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('writes only controlled daemon diagnostics once per failure class per minute', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mute-log-'));
    try {
      const adapter = createDefaultPlatformAdapter({
        platform: 'win32',
        inputBinaryPath: path.join(root, 'private.exe'),
        logsDir: root,
      });
      const mute = adapter.hostMute!;
      expect(await mute.available()).toBe(false);
      expect(await fs.readdir(root)).toEqual([]);
      for (let i = 0; i < 3; i++) await expect(mute.set(true)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
      await vi.waitFor(async () => {
        expect(await fs.readFile(path.join(root, 'host-mute.log'), 'utf8')).toBe(
          '{"level":"warn","operation":"hostMute","stage":"launch","code":"NOT_FOUND"}\n',
        );
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('logs loss of an active helper without treating it as a normal stop', async () => {
    const { mute, launch, report } = helper();
    await mute.set(true);
    launch.mock.results[0].value.emit('close', null);
    await expect(mute.set(false)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
    expect(report.mock.calls).toEqual([['active', 'UNEXPECTED_EXIT']]);
  });

  it('rotates bounded logs and resumes reporting after the cooldown', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mute-rotation-'));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1);
    try {
      const file = path.join(root, 'host-mute.log');
      await fs.writeFile(file, 'x'.repeat(65536));
      const report = createWindowsMuteLog(root);
      report('launch', 'START_FAILED');
      report('launch', 'START_FAILED');
      clock.mockReturnValue(60001);
      report('launch', 'START_FAILED');
      clock.mockRestore();
      await vi.waitFor(async () => {
        const lines = (await fs.readFile(file, 'utf8')).trim().split('\n');
        expect(lines).toHaveLength(2);
        expect(lines[0]).toBe(lines[1]);
        expect((await fs.stat(file + '.1')).size).toBe(65536);
      });
    } finally {
      clock.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });


  it('retains a failed restore across concurrent closes and refuses an unverified new mute', async () => {
    const { mute, commands, launch, report } = helper('host-mute-v2\n', 2);
    await mute.set(true);
    const calls = [mute.set(false), mute.set(false), mute.set(true)];
    await Promise.all(calls.map(pending => expect(pending).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE')));
    await expect(mute.set(false)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
    await expect(mute.set(true)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
    expect(launch).toHaveBeenCalledOnce();
    expect(commands).toEqual(['M']);
    expect(report.mock.calls).toEqual([['restore', 'NATIVE_FAILURE']]);
  });

  it('shares one deadline and only accepts a successful late close as recovery', async () => {
    vi.useFakeTimers();
    try {
      const { mute, launch, report, commands } = helper();
      await mute.set(true);
      const child = launch.mock.results[0].value;
      child.stdin.removeAllListeners('end');
      const first = expect(mute.set(false)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
      await vi.advanceTimersByTimeAsync(2900);
      const second = expect(mute.set(false)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all([first, second]);
      await expect(mute.set(true)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
      await expect(mute.set(false)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
      expect(commands).toEqual(['M']);
      child.emit('close', 0);
      await Promise.resolve();
      await mute.set(false);
      await Promise.all([mute.set(true), mute.set(true)]);
      await mute.set(false);
      expect(commands).toEqual(['M', 'M']);
      expect(report.mock.calls).toEqual([['restore', 'TIMEOUT']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([null, 0, 2])('does not forget an unexpected active exit (%s)', async (code) => {
    const { mute, launch, report } = helper();
    await mute.set(true);
    launch.mock.results[0].value.emit('close', code);
    await Promise.resolve();
    await expect(mute.set(false)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
    await expect(mute.set(true)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
    expect(launch).toHaveBeenCalledOnce();
    expect(report.mock.calls).toEqual([['active', code === 2 ? 'NATIVE_FAILURE' : 'UNEXPECTED_EXIT']]);
  });

  it('retires a revoked lease after failure even when cleanup cannot prove restoration', async () => {
    const { mute, report } = helper('host-mute-v2\n', 2);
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
      const { lease } = await request({ op: 'start', displayId: '1', control: true }) as RemoteDesktopLease;
      await request({ op: 'hostMute', enabled: true, lease });
      await expect(request({ op: 'hostMute', enabled: false, lease })).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
      settings.revokedControllers.push('test-peer');
      service.controller.tick();
      expect(service.controller.state).toBeNull();
      await expect(mute.set(false)).rejects.toThrow('DESKTOP_HOST_MUTE_UNAVAILABLE');
      expect(report.mock.calls).toEqual([['restore', 'NATIVE_FAILURE']]);
    } finally {
      service.dispose();
    }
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
