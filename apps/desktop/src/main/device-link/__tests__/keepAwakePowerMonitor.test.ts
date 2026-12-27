import { beforeEach, describe, expect, it, vi } from 'vitest';

const ports = vi.hoisted(() => ({
  listeners: new Map<string, () => void>(),
  read: vi.fn<() => boolean>(),
  apply: vi.fn<(onBattery: boolean) => void>(),
  execFile: vi.fn((_file, _args, _options, done: (error: Error | null, output: { stdout: string }) => void) => done(null, { stdout: '0' })),
}));

vi.mock('electron', () => ({
  powerMonitor: {
    isOnBatteryPower: ports.read,
    on: (event: string, listener: () => void) => ports.listeners.set(event, listener),
    removeListener: (event: string) => ports.listeners.delete(event),
  },
}));
vi.mock('node:child_process', () => ({ execFile: ports.execFile }));
vi.mock('../power-blocker', () => ({ keepAwakeController: { setOnBattery: ports.apply } }));

import { getKeepAwakeState, watchKeepAwakePowerSource } from '../keepAwakePowerMonitor';

describe('keep-awake power monitoring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ports.read.mockReset().mockReturnValue(false);
  });

  it('applies the startup state, AC and battery events, and the refreshed state after resume', () => {
    ports.read.mockReturnValueOnce(true);
    const detected = vi.fn();
    const stop = watchKeepAwakePowerSource(detected, 'darwin');
    try {
      expect(getKeepAwakeState({ keepAwake: true })).toEqual({ keepAwake: true, keepAwakeOnBattery: true, hasBattery: true });
      ports.listeners.get('on-ac')!();
      ports.listeners.get('on-battery')!();
      ports.listeners.get('resume')!();
      expect(ports.apply.mock.calls).toEqual([[true], [false], [true], [false]]);
      expect(detected).toHaveBeenCalledTimes(1);
      expect(ports.execFile).not.toHaveBeenCalled();
    } finally {
      stop();
    }
    expect(ports.listeners.size).toBe(0);
  });

  it('discovers a battery while plugged in and ignores a probe that finishes after cleanup', async () => {
    const detected = vi.fn();
    ports.execFile.mockImplementationOnce((_file, _args, _options, done) => {
      done(null, { stdout: "Now drawing from 'AC Power'\n -InternalBattery-0 (id=123)\t90%; charging" });
    });
    const stop = watchKeepAwakePowerSource(detected, 'darwin');
    try {
      await vi.waitFor(() => expect(detected).toHaveBeenCalledTimes(1));
      expect(getKeepAwakeState({ keepAwake: false, keepAwakeOnBattery: true }).hasBattery).toBe(true);
    } finally {
      stop();
    }
    ports.execFile.mockImplementationOnce((_file, _args, _options, done) => done(null, { stdout: '1' }));
    watchKeepAwakePowerSource(detected, 'win32')();
    await Promise.resolve();
    expect(detected).toHaveBeenCalledTimes(1);
  });

  it('uses AC and hides the battery setting when detection is unavailable or the device has no battery', async () => {
    const detected = vi.fn();
    watchKeepAwakePowerSource(detected, 'linux')();
    expect(ports.read).not.toHaveBeenCalled();
    ports.read.mockImplementationOnce(() => { throw new Error('unavailable'); });
    watchKeepAwakePowerSource(detected, 'win32')();
    expect(ports.execFile).not.toHaveBeenCalled();
    const stop = watchKeepAwakePowerSource(detected, 'win32');
    try {
      await Promise.resolve();
      expect(getKeepAwakeState({ keepAwake: true, keepAwakeOnBattery: false }).hasBattery).toBe(false);
      expect(ports.apply.mock.calls).toEqual([[false], [false]]);
      expect(detected).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });
});
