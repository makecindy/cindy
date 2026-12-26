import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemoteDesktopController } from '../controller';
import {
  WINDOWS_DISPLAY_RECT_TOLERANCE,
  WindowsDisplayModesManager,
  encodeWindowsModeId,
  parseWindowsDisplayModesOutput,
  waitForWindowsDisplayRect,
  type WindowsDisplayModesExec,
  type WindowsDisplayRect,
} from '../windowsDisplayModesCore';

afterEach(() => {
  vi.useRealTimers();
});

const mode4k = { id: '384002160', width: 3840, height: 2160, current: true, native: true };
const mode1440 = { id: '256001440', width: 2560, height: 1440, current: false };
const mode1080 = { id: '192001080', width: 1920, height: 1080, current: false };

function modesJson(currentWidth: number, currentHeight: number, hz = 144) {
  return JSON.stringify({
    device: '\\\\.\\DISPLAY1',
    restore: {
      width: currentWidth,
      height: currentHeight,
      hz,
      bpp: 32,
      orientation: 0,
      displayFlags: 0,
      fixedOutput: 0,
    },
    modes: [
      { ...mode1080, current: currentWidth === 1920 && currentHeight === 1080 },
      { ...mode1440, current: currentWidth === 2560 && currentHeight === 1440 },
      { ...mode4k, current: currentWidth === 3840 && currentHeight === 2160 },
    ],
  });
}

describe('windowsDisplayModesCore', () => {
  it('encodes mode ids and rejects malformed helper output', () => {
    expect(encodeWindowsModeId(3840, 2160)).toBe('384002160');
    expect(encodeWindowsModeId(319, 240)).toBeNull();
    expect(encodeWindowsModeId(16385, 1080)).toBeNull();

    const parsed = parseWindowsDisplayModesOutput(modesJson(3840, 2160, 120));
    expect(parsed.device).toBe('\\\\.\\DISPLAY1');
    expect(parsed.restore).toEqual({
      device: '\\\\.\\DISPLAY1',
      width: 3840,
      height: 2160,
      hz: 120,
      bpp: 32,
      orientation: 0,
      displayFlags: 0,
      fixedOutput: 0,
    });
    expect(parsed.modes).toHaveLength(3);

    expect(() => parseWindowsDisplayModesOutput('not-json')).toThrow(
      'DESKTOP_DISPLAY_MODES_UNAVAILABLE',
    );
    expect(() =>
      parseWindowsDisplayModesOutput(
        JSON.stringify({
          device: 'DISPLAY1',
          restore: { width: 1920, height: 1080, hz: 60, bpp: 32, orientation: 0, displayFlags: 0, fixedOutput: 0 },
          modes: [mode1080, mode1440],
        }),
      ),
    ).toThrow('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    expect(() =>
      parseWindowsDisplayModesOutput(
        JSON.stringify({
          device: '\\\\.\\DISPLAY1',
          restore: { width: 1920, height: 1080, hz: 60, bpp: 32, orientation: 0, displayFlags: 0, fixedOutput: 0 },
          modes: [{ ...mode1080, current: true }],
        }),
      ),
    ).toThrow('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  });

  it('probes availability fail-closed', async () => {
    const run = vi.fn<WindowsDisplayModesExec>();
    const manager = new WindowsDisplayModesManager(() => '/bin/win-input.exe', run);
    run.mockResolvedValueOnce({ stdout: 'available\n' });
    expect(await manager.available()).toBe(true);
    expect(run).toHaveBeenLastCalledWith('/bin/win-input.exe', ['--display-modes-available'], {
      timeout: 3000,
      maxBuffer: 256,
      windowsHide: true,
    });

    run.mockResolvedValueOnce({ stdout: 'unavailable\n' });
    expect(await manager.available()).toBe(false);

    run.mockRejectedValueOnce(new Error('exit 2'));
    expect(await manager.available()).toBe(false);

    const missing = new WindowsDisplayModesManager(() => null, run);
    expect(await missing.available()).toBe(false);
  });

  it('preserves the first pre-switch restore snapshot across consecutive temporary switches and restores exact original attributes', async () => {
    let currentRect: WindowsDisplayRect = { x: 0, y: 0, width: 3840, height: 2160 };
    let currentHz = 144;
    const calls: string[][] = [];
    const run = vi.fn<WindowsDisplayModesExec>(async (_file, args) => {
      calls.push(args);
      if (args[0] === '--display-modes') {
        return { stdout: modesJson(currentRect.width, currentRect.height, currentHz) };
      }
      if (args[0] === '--display-mode') {
        if (args[2] === '256001440') {
          currentRect = { x: 0, y: 0, width: 2560, height: 1440 };
          currentHz = 60;
        } else if (args[2] === '192001080') {
          currentRect = { x: 0, y: 0, width: 1920, height: 1080 };
          currentHz = 60;
        }
        return { stdout: 'ready\n' };
      }
      if (args[0] === '--display-mode-restore') {
        currentRect = { x: 0, y: 0, width: Number(args[2]), height: Number(args[3]) };
        currentHz = Number(args[4]);
        return { stdout: 'ready\n' };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });

    const manager = new WindowsDisplayModesManager(() => 'C:\\win-input.exe', run);
    const before = vi.fn();

    await manager.set('disp-1', currentRect, '256001440', before, { temporary: true });
    await manager.set('disp-1', currentRect, '192001080', before, { temporary: true });
    await manager.set('disp-1', currentRect, '384002160', before, { restoringOriginal: true });

    expect(before).toHaveBeenCalledTimes(3);
    expect(calls.filter((args) => args[0] === '--display-mode')).toEqual([
      ['--display-mode', '\\\\.\\DISPLAY1', '256001440'],
      ['--display-mode', '\\\\.\\DISPLAY1', '192001080'],
    ]);
    expect(calls.filter((args) => args[0] === '--display-mode-restore')).toEqual([
      ['--display-mode-restore', '\\\\.\\DISPLAY1', '3840', '2160', '144', '32', '0', '0', '0'],
    ]);
    expect(currentRect).toEqual({ x: 0, y: 0, width: 3840, height: 2160 });
    expect(currentHz).toBe(144);
  });

  it('uses exact restore parameters when selecting the original resolution mid-session and rolls back failed initial switches', async () => {
    const run = vi.fn<WindowsDisplayModesExec>();
    const manager = new WindowsDisplayModesManager(() => 'C:\\win-input.exe', run);

    run.mockResolvedValueOnce({ stdout: modesJson(3840, 2160, 120) });
    run.mockRejectedValueOnce(new Error('CDS_TEST failed: C:\\Users\\secret\\win-input.exe'));
    await expect(
      manager.set('disp-1', { x: 0, y: 0, width: 3840, height: 2160 }, '192001080', vi.fn(), {
        temporary: true,
      }),
    ).rejects.toThrow('DESKTOP_DISPLAY_MODES_UNAVAILABLE');

    run.mockResolvedValueOnce({ stdout: modesJson(3840, 2160, 120) });
    run.mockResolvedValueOnce({ stdout: 'ready\n' });
    await manager.set('disp-1', { x: 0, y: 0, width: 3840, height: 2160 }, '192001080', vi.fn(), {
      temporary: true,
    });

    run.mockResolvedValueOnce({ stdout: modesJson(1920, 1080, 60) });
    await expect(
      manager.set(
        'disp-1',
        { x: 0, y: 0, width: 1920, height: 1080 },
        '256001440',
        () => {
          throw new Error('DESKTOP_LEASE_EXPIRED');
        },
        { temporary: false },
      ),
    ).rejects.toThrow('DESKTOP_LEASE_EXPIRED');

    run.mockResolvedValueOnce({ stdout: modesJson(1920, 1080, 60) });
    run.mockResolvedValueOnce({ stdout: 'ready\n' });
    await manager.set('disp-1', { x: 0, y: 0, width: 1920, height: 1080 }, '384002160', vi.fn(), {
      temporary: true,
    });

    expect(run).toHaveBeenLastCalledWith(
      'C:\\win-input.exe',
      ['--display-mode-restore', '\\\\.\\DISPLAY1', '3840', '2160', '120', '32', '0', '0', '0'],
      { timeout: 5000, maxBuffer: 1024, windowsHide: true },
    );
  });

  it('keeps the original snapshot when a helper failure follows an applied temporary switch', async () => {
    let currentRect: WindowsDisplayRect = { x: 0, y: 0, width: 3840, height: 2160 };
    let currentHz = 144;
    const calls: string[][] = [];
    const run = vi.fn<WindowsDisplayModesExec>(async (_file, args) => {
      calls.push(args);
      if (args[0] === '--display-modes') {
        return { stdout: modesJson(currentRect.width, currentRect.height, currentHz) };
      }
      if (args[0] === '--display-mode' && args[2] === '192001080') {
        currentRect = { x: 0, y: 0, width: 1920, height: 1080 };
        currentHz = 60;
        throw new Error('helper response lost after driver applied mode');
      }
      if (args[0] === '--display-mode-restore') {
        currentRect = { x: 0, y: 0, width: Number(args[2]), height: Number(args[3]) };
        currentHz = Number(args[4]);
        return { stdout: 'ready\n' };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });
    const manager = new WindowsDisplayModesManager(() => 'C:\\win-input.exe', run);

    await expect(
      manager.set('disp-1', currentRect, '192001080', vi.fn(), { temporary: true }),
    ).rejects.toThrow('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    await manager.set('disp-1', currentRect, '384002160', vi.fn(), { restoringOriginal: true });

    expect(calls).toContainEqual([
      '--display-mode-restore',
      '\\\\.\\DISPLAY1',
      '3840',
      '2160',
      '144',
      '32',
      '0',
      '0',
      '0',
    ]);
    expect(currentRect).toEqual({ x: 0, y: 0, width: 3840, height: 2160 });
    expect(currentHz).toBe(144);
  });

  it('keeps the snapshot when dimensions match but helper attributes changed after failure', async () => {
    let current = {
      width: 3840,
      height: 2160,
      hz: 144,
      bpp: 32,
      orientation: 0,
      displayFlags: 0,
      fixedOutput: 0,
    };
    const calls: string[][] = [];
    const modes = () => {
      const value = JSON.parse(modesJson(current.width, current.height, current.hz)) as Record<string, unknown>;
      value.restore = { ...current };
      return { stdout: JSON.stringify(value) };
    };
    const run = vi.fn<WindowsDisplayModesExec>(async (_file, args) => {
      calls.push(args);
      if (args[0] === '--display-modes') return modes();
      if (args[0] === '--display-mode' && args[2] === '384002160') {
        current = { ...current, hz: 60, bpp: 16, orientation: 1, displayFlags: 1, fixedOutput: 2 };
        throw new Error('helper response lost after driver changed attributes');
      }
      if (args[0] === '--display-mode-restore') {
        current = {
          width: Number(args[2]),
          height: Number(args[3]),
          hz: Number(args[4]),
          bpp: Number(args[5]),
          orientation: Number(args[6]),
          displayFlags: Number(args[7]),
          fixedOutput: Number(args[8]),
        };
        return { stdout: 'ready\n' };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });
    const manager = new WindowsDisplayModesManager(() => 'C:\\win-input.exe', run);

    await expect(
      manager.set('disp-1', { x: 0, y: 0, width: 3840, height: 2160 }, '384002160', vi.fn(), {
        temporary: true,
      }),
    ).rejects.toThrow('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    await manager.set('disp-1', { x: 0, y: 0, width: 3840, height: 2160 }, '384002160', vi.fn(), {
      restoringOriginal: true,
    });

    expect(calls).toContainEqual([
      '--display-mode-restore',
      '\\\\.\\DISPLAY1',
      '3840',
      '2160',
      '144',
      '32',
      '0',
      '0',
      '0',
    ]);
    expect(current).toEqual({
      width: 3840,
      height: 2160,
      hz: 144,
      bpp: 32,
      orientation: 0,
      displayFlags: 0,
      fixedOutput: 0,
    });
  });

  it('keeps the snapshot when the helper rejects before changing the display', async () => {
    let currentRect: WindowsDisplayRect = { x: 0, y: 0, width: 3840, height: 2160 };
    const calls: string[][] = [];
    const run = vi.fn<WindowsDisplayModesExec>(async (_file, args) => {
      calls.push(args);
      if (args[0] === '--display-modes') {
        return { stdout: modesJson(currentRect.width, currentRect.height) };
      }
      if (args[0] === '--display-mode' && args[2] === '192001080') {
        throw new Error('helper rejected before driver change');
      }
      if (args[0] === '--display-mode-restore') return { stdout: 'ready\n' };
      if (args[0] === '--display-mode') return { stdout: 'ready\n' };
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });
    const manager = new WindowsDisplayModesManager(() => 'C:\\win-input.exe', run);

    await expect(
      manager.set('disp-1', currentRect, '192001080', vi.fn(), { temporary: true }),
    ).rejects.toThrow('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    await manager.set('disp-1', currentRect, '384002160', vi.fn(), { restoringOriginal: true });

    expect(calls.filter((args) => args[0] === '--display-mode-restore')).toHaveLength(1);
    expect(calls.at(-1)).toEqual([
      '--display-mode-restore',
      '\\\\.\\DISPLAY1',
      '3840',
      '2160',
      '144',
      '32',
      '0',
      '0',
      '0',
    ]);
  });

  it('does not apply a saved snapshot to a different helper device or a later lease', async () => {
    let currentRect: WindowsDisplayRect = { x: 0, y: 0, width: 3840, height: 2160 };
    let currentDevice = '\\\\.\\DISPLAY1';
    let allowTargetFailure = true;
    const calls: string[][] = [];
    const modesForCurrentDevice = () => {
      const value = JSON.parse(modesJson(currentRect.width, currentRect.height)) as Record<string, unknown>;
      value.device = currentDevice;
      return { stdout: JSON.stringify(value) };
    };
    const run = vi.fn<WindowsDisplayModesExec>(async (_file, args) => {
      calls.push(args);
      if (args[0] === '--display-modes') return modesForCurrentDevice();
      if (args[0] === '--display-mode' && args[2] === '192001080') {
        currentRect = { x: 0, y: 0, width: 1920, height: 1080 };
        if (allowTargetFailure) {
          currentDevice = '\\\\.\\DISPLAY2';
          throw new Error('helper response lost after driver applied mode');
        }
        return { stdout: 'ready\n' };
      }
      if (args[0] === '--display-mode') return { stdout: 'ready\n' };
      if (args[0] === '--display-mode-restore') {
        currentRect = { x: 0, y: 0, width: Number(args[2]), height: Number(args[3]) };
        return { stdout: 'ready\n' };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });
    const manager = new WindowsDisplayModesManager(() => 'C:\\win-input.exe', run);

    await expect(
      manager.set('disp-1', currentRect, '192001080', vi.fn(), { temporary: true }),
    ).rejects.toThrow('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    currentDevice = '\\\\.\\DISPLAY2';
    await expect(
      manager.set('disp-1', currentRect, '384002160', vi.fn(), { temporary: true }),
    ).rejects.toThrow('DESKTOP_DISPLAY_CHANGED');
    expect(calls.filter((args) => args[0] === '--display-mode')).toHaveLength(1);
    await expect(
      manager.set('disp-1', currentRect, '384002160', vi.fn(), { restoringOriginal: true }),
    ).rejects.toThrow('DESKTOP_DISPLAY_CHANGED');

    expect(calls.filter((args) => args[0] === '--display-mode-restore')).toHaveLength(0);
    expect(calls.at(-1)?.[0]).toBe('--display-modes');

    currentDevice = '\\\\.\\DISPLAY1';
    currentRect = { x: 0, y: 0, width: 3840, height: 2160 };
    allowTargetFailure = false;
    await manager.set('disp-1', currentRect, '192001080', vi.fn(), { temporary: true });
    await manager.set('disp-1', currentRect, '384002160', vi.fn(), { restoringOriginal: true });
    manager.clearSaved('disp-1');
    await expect(
      manager.set('disp-1', currentRect, '384002160', vi.fn(), { restoringOriginal: true }),
    ).rejects.toThrow('DESKTOP_DISPLAY_CHANGED');
    expect(calls.filter((args) => args[0] === '--display-mode-restore')).toHaveLength(1);
    expect(calls.filter((args) => args[0] === '--display-mode')).toHaveLength(2);
  });

  it.each([
    ['a missing display rectangle', null],
    ['a failed display read', { x: 0, y: 0, width: 3840, height: 2160 }],
  ])('restores the saved snapshot after %s during disconnect', async (_label, restoreRect) => {
    let failRead = false;
    const calls: string[][] = [];
    const run = vi.fn<WindowsDisplayModesExec>(async (_file, args) => {
      calls.push(args);
      if (args[0] === '--display-modes') {
        if (failRead) throw new Error('display disappeared during disconnect');
        return { stdout: modesJson(3840, 2160) };
      }
      if (args[0] === '--display-mode') return { stdout: 'ready\n' };
      if (args[0] === '--display-mode-restore') return { stdout: 'ready\n' };
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });
    const manager = new WindowsDisplayModesManager(() => 'C:\\win-input.exe', run);
    const originalRect = { x: 0, y: 0, width: 3840, height: 2160 };

    await manager.set('disp-1', originalRect, '192001080', vi.fn(), { temporary: true });
    if (restoreRect) failRead = true;
    await manager.set('disp-1', restoreRect, '384002160', vi.fn(), { restoringOriginal: true });

    expect(calls).toContainEqual([
      '--display-mode-restore',
      '\\\\.\\DISPLAY1',
      '3840',
      '2160',
      '144',
      '32',
      '0',
      '0',
      '0',
    ]);
    manager.clearSaved('disp-1');
    await expect(
      manager.set('disp-1', null, '384002160', vi.fn(), { restoringOriginal: true }),
    ).rejects.toThrow('DESKTOP_DISPLAY_CHANGED');
    expect(calls.filter((args) => args[0] === '--display-mode-restore')).toHaveLength(1);
  });

  it('rejects a readable cross-device restore and clears the old snapshot', async () => {
    let currentDevice = '\\\\.\\DISPLAY1';
    const calls: string[][] = [];
    const run = vi.fn<WindowsDisplayModesExec>(async (_file, args) => {
      calls.push(args);
      if (args[0] === '--display-modes') {
        const value = JSON.parse(modesJson(3840, 2160)) as Record<string, unknown>;
        value.device = currentDevice;
        return { stdout: JSON.stringify(value) };
      }
      if (args[0] === '--display-mode') return { stdout: 'ready\n' };
      if (args[0] === '--display-mode-restore') return { stdout: 'ready\n' };
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });
    const manager = new WindowsDisplayModesManager(() => 'C:\\win-input.exe', run);
    const rect = { x: 0, y: 0, width: 3840, height: 2160 };

    await manager.set('disp-1', rect, '192001080', vi.fn(), { temporary: true });
    currentDevice = '\\\\.\\DISPLAY2';
    await expect(
      manager.set('disp-1', rect, '384002160', vi.fn(), { restoringOriginal: true }),
    ).rejects.toThrow('DESKTOP_DISPLAY_CHANGED');
    expect(calls.filter((args) => args[0] === '--display-mode-restore')).toHaveLength(0);
    expect(calls.filter((args) => args[0] === '--display-mode')).toHaveLength(1);
    await expect(
      manager.set('disp-1', null, '384002160', vi.fn(), { restoringOriginal: true }),
    ).rejects.toThrow('DESKTOP_DISPLAY_CHANGED');
  });

  it('ends a cross-device restore and allows a new session without changing the replacement device', async () => {
    let rect: WindowsDisplayRect = { x: 0, y: 0, width: 3840, height: 2160 };
    let currentDevice = '\\\\.\\DISPLAY1';
    const calls: string[][] = [];
    const run = vi.fn<WindowsDisplayModesExec>(async (_file, args) => {
      calls.push(args);
      if (args[0] === '--display-modes') {
        const value = JSON.parse(modesJson(rect.width, rect.height)) as Record<string, unknown>;
        value.device = currentDevice;
        return { stdout: JSON.stringify(value) };
      }
      if (args[0] === '--display-mode' && args[2] === '192001080') {
        rect = { x: 0, y: 0, width: 1920, height: 1080 };
        currentDevice = '\\\\.\\DISPLAY2';
        throw new Error('helper response lost after driver applied mode');
      }
      if (args[0] === '--display-mode') return { stdout: 'ready\n' };
      if (args[0] === '--display-mode-restore') return { stdout: 'ready\n' };
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });
    const manager = new WindowsDisplayModesManager(() => 'C:\\win-input.exe', run);
    const controller = new RemoteDesktopController({
      authorized: () => true,
      capabilities: async () => ({
        version: 1,
        enabled: true,
        canControl: true,
        platform: 'win32',
        displayModes: true,
        displays: [{ id: '1', name: 'Display 1', width: rect.width, height: rect.height }],
      }),
      frame: async () => null,
      startInput: async () => {},
      input: async () => true,
      stopInput: () => {},
      stopVideo: () => {},
      offer: async () => 'answer',
      changed: () => {},
      displayModes: (id) => manager.read(id, rect),
      displayPresent: async () => true,
      resolution: async (id, modeId, beforeChange, expected) => {
        await manager.set(id, rect, modeId, beforeChange, { temporary: Boolean(expected) });
        if (expected) await waitForWindowsDisplayRect(() => rect, expected, beforeChange);
      },
      restoreResolution: async (id, modeId, beforeChange, expected) => {
        await manager.set(id, rect, modeId, beforeChange, { restoringOriginal: true });
        await waitForWindowsDisplayRect(() => rect, expected, beforeChange);
      },
    });

    const started = (await controller.request('peer', {
      op: 'start',
      displayId: '1',
      control: true,
    })) as { lease: string };
    await expect(
      controller.request('peer', {
        op: 'resolution',
        lease: started.lease,
        modeId: '192001080',
        temporary: true,
        control: true,
      }),
    ).rejects.toThrow('DESKTOP_DISPLAY_MODES_UNAVAILABLE');

    await expect(controller.stopAndRestore()).resolves.toBeUndefined();
    expect(calls.filter((args) => args[0] === '--display-mode-restore')).toHaveLength(0);
    expect(calls.filter((args) => args[0] === '--display-mode' && args[1] === currentDevice)).toHaveLength(0);

    await expect(
      controller.request('peer', { op: 'start', displayId: '1', control: true }),
    ).resolves.toMatchObject({ display: { width: 1920, height: 1080 } });
    expect(calls.filter((args) => args[0] === '--display-mode-restore')).toHaveLength(0);
    expect(calls.filter((args) => args[0] === '--display-mode' && args[1] === currentDevice)).toHaveLength(0);
  });

  it.each(['at the presence check', 'after a failed restore read'])(
    'does not write the old mode when a rejected first switch is followed by replacement %s',
    async (replacementTiming) => {
      let rect: WindowsDisplayRect = { x: 0, y: 0, width: 3840, height: 2160 };
      let device = '\\\\.\\DISPLAY1';
      const replacementDevice = '\\\\.\\DISPLAY2';
      let failRead = false;
      const writes: string[][] = [];
      const replaceDisplay = () => {
        device = replacementDevice;
        rect = { ...rect, width: 1920, height: 1080 };
        failRead = false;
      };
      const run = vi.fn<WindowsDisplayModesExec>(async (_file, args) => {
        if (args[0] === '--display-modes') {
          if (failRead) throw new Error('display read failed during automatic restore');
          const value = JSON.parse(modesJson(rect.width, rect.height)) as Record<string, unknown>;
          return { stdout: JSON.stringify({ ...value, device }) };
        }
        writes.push(args);
        if (args[0] === '--display-mode' && args[1] === '\\\\.\\DISPLAY1') {
          throw new Error('helper rejected before driver change');
        }
        if (args[0] === '--display-mode' && args[2] === '384002160') {
          rect = { ...rect, width: 3840, height: 2160 };
          return { stdout: 'ready\n' };
        }
        throw new Error('unexpected display write');
      });
      const manager = new WindowsDisplayModesManager(() => 'C:\\win-input.exe', run);
      const restoreResolution = vi.fn(
        async (id: string, modeId: string, beforeChange: () => void, expected?: {
          width: number;
          height: number;
        }) => {
          await manager.set(id, rect, modeId, beforeChange, { restoringOriginal: true });
          await waitForWindowsDisplayRect(() => rect, expected, beforeChange, { attempts: 1 });
          manager.clearSaved(id);
        },
      );
      const displayPresent = vi.fn().mockResolvedValue(true).mockImplementationOnce(async () => {
        if (replacementTiming === 'at the presence check') replaceDisplay();
        else failRead = true;
        return true;
      });
      const controller = new RemoteDesktopController({
        authorized: () => true,
        capabilities: async () => ({
          version: 1,
          enabled: true,
          canControl: true,
          platform: 'win32',
          displayModes: true,
          displays: [{ id: '1', name: device, width: rect.width, height: rect.height }],
        }),
        frame: async () => null,
        startInput: async () => {},
        input: async () => true,
        stopInput: () => {},
        stopVideo: () => {},
        offer: async () => 'answer',
        changed: () => {},
        displayModes: (id) => manager.read(id, rect),
        displayPresent,
        resolution: (id, modeId, beforeChange) =>
          manager.set(id, rect, modeId, beforeChange, { temporary: true }),
        restoreResolution,
      });

      const started = (await controller.request('peer', {
        op: 'start',
        displayId: '1',
        control: true,
      })) as { lease: string };
      await expect(
        controller.request('peer', {
          op: 'resolution',
          lease: started.lease,
          modeId: '192001080',
          temporary: true,
          control: true,
        }),
      ).rejects.toThrow('DESKTOP_DISPLAY_MODES_UNAVAILABLE');

      await vi.waitFor(() => expect(restoreResolution).toHaveBeenCalledOnce());
      const [firstRestore] = await Promise.allSettled([restoreResolution.mock.results[0].value]);
      if (replacementTiming === 'after a failed restore read') replaceDisplay();
      const restarted = await controller.request('peer', {
        op: 'start',
        displayId: '1',
        control: true,
      });

      expect(writes.filter((args) => args[0] === '--display-mode')).toEqual([
        ['--display-mode', '\\\\.\\DISPLAY1', '192001080'],
      ]);
      expect(writes.filter((args) => args[1] === replacementDevice)).toHaveLength(0);
      expect(firstRestore).toMatchObject({
        status: 'rejected',
        reason: {
          message:
            replacementTiming === 'at the presence check'
              ? 'DESKTOP_DISPLAY_CHANGED'
              : 'DESKTOP_DISPLAY_MODES_UNAVAILABLE',
        },
      });
      expect(restoreResolution).toHaveBeenCalledTimes(
        replacementTiming === 'at the presence check' ? 1 : 2,
      );
      expect(restarted).toMatchObject({
        display: { name: replacementDevice, width: 1920, height: 1080 },
      });
    },
  );

  it('keeps the restore snapshot until post-validation and terminates a replacement device retry', async () => {
    let rect: WindowsDisplayRect = { x: 0, y: 0, width: 3840, height: 2160 };
    let currentDevice = '\\\\.\\DISPLAY1';
    const calls: string[][] = [];
    const run = vi.fn<WindowsDisplayModesExec>(async (_file, args) => {
      calls.push(args);
      if (args[0] === '--display-modes') {
        const value = JSON.parse(modesJson(rect.width, rect.height)) as Record<string, unknown>;
        value.device = currentDevice;
        return { stdout: JSON.stringify(value) };
      }
      if (args[0] === '--display-mode' && args[2] === '192001080') {
        rect = { x: 0, y: 0, width: 1920, height: 1080 };
        return { stdout: 'ready\n' };
      }
      if (args[0] === '--display-mode-restore') {
        currentDevice = '\\\\.\\DISPLAY2';
        return { stdout: 'ready\n' };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });
    const manager = new WindowsDisplayModesManager(() => 'C:\\win-input.exe', run);
    const controller = new RemoteDesktopController({
      authorized: () => true,
      capabilities: async () => ({
        version: 1,
        enabled: true,
        canControl: true,
        platform: 'win32',
        displayModes: true,
        displays: [{ id: '1', name: 'Display 2', width: rect.width, height: rect.height }],
      }),
      frame: async () => null,
      startInput: async () => {},
      input: async () => true,
      stopInput: () => {},
      stopVideo: () => {},
      offer: async () => 'answer',
      changed: () => {},
      displayModes: (id) => manager.read(id, rect),
      displayPresent: async () => true,
      resolution: async (id, modeId, beforeChange, expected) => {
        await manager.set(id, rect, modeId, beforeChange, { temporary: Boolean(expected) });
        if (expected) await waitForWindowsDisplayRect(() => rect, expected, beforeChange);
      },
      restoreResolution: async (id, modeId, beforeChange, expected) => {
        await manager.set(id, rect, modeId, beforeChange, { restoringOriginal: true });
        await waitForWindowsDisplayRect(() => rect, expected, beforeChange, {
          attempts: 1,
          intervalMs: 0,
        });
        manager.clearSaved(id);
      },
    });

    const started = (await controller.request('peer', {
      op: 'start',
      displayId: '1',
      control: true,
    })) as { lease: string };
    await controller.request('peer', {
      op: 'resolution',
      lease: started.lease,
      modeId: '192001080',
      temporary: true,
      control: true,
    });

    await expect(controller.stopAndRestore()).rejects.toThrow('DESKTOP_DISPLAY_MODE_MISSING');
    await expect(
      controller.request('peer', { op: 'start', displayId: '1', control: true }),
    ).resolves.toMatchObject({ display: { width: 1920, height: 1080 } });

    expect(calls.filter((args) => args[1] === '\\\\.\\DISPLAY2')).toHaveLength(0);
    expect(calls.filter((args) => args[0] === '--display-mode-restore')).toHaveLength(1);
  });

  it('retains the snapshot for a same-device post-validation retry', async () => {
    let rect: WindowsDisplayRect = { x: 0, y: 0, width: 3840, height: 2160 };
    let restoreCalls = 0;
    const run = vi.fn<WindowsDisplayModesExec>(async (_file, args) => {
      if (args[0] === '--display-modes') return { stdout: modesJson(rect.width, rect.height) };
      if (args[0] === '--display-mode' && args[2] === '192001080') {
        rect = { x: 0, y: 0, width: 1920, height: 1080 };
        return { stdout: 'ready\n' };
      }
      if (args[0] === '--display-mode-restore') {
        restoreCalls += 1;
        if (restoreCalls === 2) rect = { x: 0, y: 0, width: 3840, height: 2160 };
        return { stdout: 'ready\n' };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });
    const manager = new WindowsDisplayModesManager(() => 'C:\\win-input.exe', run);
    const beforeChange = vi.fn();
    await manager.set('disp-1', rect, '192001080', beforeChange, { temporary: true });

    await expect(
      (async () => {
        await manager.set('disp-1', rect, '384002160', beforeChange, { restoringOriginal: true });
        await waitForWindowsDisplayRect(() => rect, { width: 3840, height: 2160 }, beforeChange, {
          attempts: 1,
          intervalMs: 0,
        });
      })(),
    ).rejects.toThrow('DESKTOP_DISPLAY_MODE_MISSING');

    await manager.set('disp-1', rect, '384002160', beforeChange, { restoringOriginal: true });
    await waitForWindowsDisplayRect(() => rect, { width: 3840, height: 2160 }, beforeChange, {
      attempts: 1,
      intervalMs: 0,
    });
    manager.clearSaved('disp-1');
    expect(restoreCalls).toBe(2);
  });

  it('rejects a second temporary switch after a device change and preserves the replacement device', async () => {
    let rect: WindowsDisplayRect = { x: 0, y: 0, width: 3840, height: 2160 };
    let currentDevice = '\\\\.\\DISPLAY1';
    const calls: string[][] = [];
    const run = vi.fn<WindowsDisplayModesExec>(async (_file, args) => {
      calls.push(args);
      if (args[0] === '--display-modes') {
        const value = JSON.parse(modesJson(rect.width, rect.height)) as Record<string, unknown>;
        value.device = currentDevice;
        return { stdout: JSON.stringify(value) };
      }
      if (args[0] === '--display-mode') {
        if (args[2] === '192001080') rect = { x: 0, y: 0, width: 1920, height: 1080 };
        if (args[2] === '256001440') rect = { x: 0, y: 0, width: 2560, height: 1440 };
        return { stdout: 'ready\n' };
      }
      if (args[0] === '--display-mode-restore') {
        rect = { x: 0, y: 0, width: Number(args[2]), height: Number(args[3]) };
        return { stdout: 'ready\n' };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });
    const manager = new WindowsDisplayModesManager(() => 'C:\\win-input.exe', run);
    const controller = new RemoteDesktopController({
      authorized: () => true,
      capabilities: async () => ({
        version: 1,
        enabled: true,
        canControl: true,
        platform: 'win32',
        displayModes: true,
        displays: [{ id: '1', name: 'Display 1', width: rect.width, height: rect.height }],
      }),
      frame: async () => null,
      startInput: async () => {},
      input: async () => true,
      stopInput: () => {},
      stopVideo: () => {},
      offer: async () => 'answer',
      changed: () => {},
      displayModes: (id) => manager.read(id, rect),
      displayPresent: async () => true,
      resolution: async (id, modeId, beforeChange, expected) => {
        await manager.set(id, rect, modeId, beforeChange, { temporary: Boolean(expected) });
        if (expected) await waitForWindowsDisplayRect(() => rect, expected, beforeChange);
      },
      restoreResolution: async (id, modeId, beforeChange, expected) => {
        await manager.set(id, rect, modeId, beforeChange, { restoringOriginal: true });
        await waitForWindowsDisplayRect(() => rect, expected, beforeChange);
      },
    });

    const started = (await controller.request('peer', {
      op: 'start',
      displayId: '1',
      control: true,
    })) as { lease: string };
    await controller.request('peer', {
      op: 'resolution',
      lease: started.lease,
      modeId: '192001080',
      temporary: true,
      control: true,
    });
    currentDevice = '\\\\.\\DISPLAY2';

    await expect(
      controller.request('peer', {
        op: 'resolution',
        lease: started.lease,
        modeId: '256001440',
        temporary: true,
        control: true,
      }),
    ).rejects.toThrow('DESKTOP_DISPLAY_CHANGED');

    await controller.stopAndRestore();
    expect(rect).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
    expect(calls.filter((args) => args[0] === '--display-mode' && args[1] === currentDevice)).toHaveLength(0);
    expect(calls.filter((args) => args[0] === '--display-mode-restore')).toHaveLength(0);

    await expect(
      controller.request('peer', { op: 'start', displayId: '1', control: true }),
    ).resolves.toMatchObject({ display: { width: 1920, height: 1080 } });
  });

  it('rejects a mode-id mismatch when the restore rectangle is unavailable', async () => {
    const calls: string[][] = [];
    const run = vi.fn<WindowsDisplayModesExec>(async (_file, args) => {
      calls.push(args);
      if (args[0] === '--display-modes') return { stdout: modesJson(3840, 2160) };
      if (args[0] === '--display-mode') return { stdout: 'ready\n' };
      if (args[0] === '--display-mode-restore') return { stdout: 'ready\n' };
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });
    const manager = new WindowsDisplayModesManager(() => 'C:\\win-input.exe', run);
    const rect = { x: 0, y: 0, width: 3840, height: 2160 };

    await manager.set('disp-1', rect, '192001080', vi.fn(), { temporary: true });
    await expect(
      manager.set('disp-1', null, '192001080', vi.fn(), { restoringOriginal: true }),
    ).rejects.toThrow('DESKTOP_DISPLAY_CHANGED');
    expect(calls.filter((args) => args[0] === '--display-mode-restore')).toHaveLength(0);
  });

  it('waits for physical display bounds with fractional-DPI tolerance and handles unplug/timeout/cancellation', async () => {
    vi.useFakeTimers();
    let rect: WindowsDisplayRect | null = { x: 0, y: 0, width: 3840, height: 2160 };
    const settled = vi.fn();
    const pending = waitForWindowsDisplayRect(
      () => rect,
      { width: 2560, height: 1440 },
      () => {},
    ).then(settled);

    await vi.advanceTimersByTimeAsync(100);
    expect(settled).not.toHaveBeenCalled();

    rect = { x: 0, y: 0, width: 2561, height: 1440 };
    await vi.advanceTimersByTimeAsync(50);
    await pending;
    expect(settled).toHaveBeenCalledOnce();

    await expect(
      waitForWindowsDisplayRect(() => null, { width: 1920, height: 1080 }, () => {}),
    ).resolves.toBeUndefined();

    let transientRect: WindowsDisplayRect | null = null;
    const switchSettled = vi.fn();
    const switchPending = waitForWindowsDisplayRect(
      () => transientRect,
      { width: 1920, height: 1080 },
      () => {},
      { requirePresent: true, attempts: 5, intervalMs: 50 },
    ).then(switchSettled);
    await vi.advanceTimersByTimeAsync(100);
    expect(switchSettled).not.toHaveBeenCalled();
    transientRect = { x: 0, y: 0, width: 1920, height: 1080 };
    await vi.advanceTimersByTimeAsync(50);
    await switchPending;
    expect(switchSettled).toHaveBeenCalledOnce();

    await expect(
      waitForWindowsDisplayRect(
        () => ({ x: 0, y: 0, width: 3840, height: 2160 }),
        { width: 1920, height: 1080 },
        () => {
          throw new Error('DESKTOP_LEASE_EXPIRED');
        },
      ),
    ).rejects.toThrow('DESKTOP_LEASE_EXPIRED');

    const timedOut = expect(
      waitForWindowsDisplayRect(
        () => ({ x: 0, y: 0, width: 3840, height: 2160 }),
        { width: 1920, height: 1080 },
        () => {},
        { attempts: 3, intervalMs: 50 },
      ),
    ).rejects.toThrow('DESKTOP_DISPLAY_MODE_MISSING');
    await vi.advanceTimersByTimeAsync(200);
    await timedOut;
  });

  it('integrates with RemoteDesktopController to advertise resolutionRestore and restore original resolution on stop', async () => {
    let rect: WindowsDisplayRect = { x: 0, y: 0, width: 3840, height: 2160 };
    const display = () => ({
      id: '1',
      name: 'Display 1',
      width: Math.round(rect.width / 1.5),
      height: Math.round(rect.height / 1.5),
    });
    const run = vi.fn<WindowsDisplayModesExec>(async (_file, args) => {
      if (args[0] === '--display-modes') return { stdout: modesJson(rect.width, rect.height, 144) };
      if (args[0] === '--display-mode') {
        rect = { x: 0, y: 0, width: 1920, height: 1080 };
        return { stdout: 'ready\n' };
      }
      if (args[0] === '--display-mode-restore') {
        rect = { x: 0, y: 0, width: Number(args[2]), height: Number(args[3]) };
        return { stdout: 'ready\n' };
      }
      return { stdout: 'available\n' };
    });
    const manager = new WindowsDisplayModesManager(() => 'C:\\win-input.exe', run);
    const controller = new RemoteDesktopController({
      authorized: () => true,
      capabilities: async () => ({
        version: 1,
        enabled: true,
        canControl: true,
        platform: 'win32',
        displayModes: await manager.available(),
        displays: [display()],
      }),
      frame: async () => null,
      startInput: async () => {},
      input: async () => true,
      stopInput: () => {},
      stopVideo: () => {},
      offer: async () => 'answer',
      changed: () => {},
      listDisplays: () => [display()],
      displayModes: (id) => manager.read(id, rect),
      displayPresent: async () => true,
      resolution: async (id, modeId, beforeChange, expected) => {
        await manager.set(id, rect, modeId, beforeChange, { temporary: Boolean(expected) });
        if (expected) await waitForWindowsDisplayRect(() => rect, expected, beforeChange);
      },
      restoreResolution: async (id, modeId, beforeChange, expected) => {
        await manager.set(id, rect, modeId, beforeChange, { restoringOriginal: true });
        await waitForWindowsDisplayRect(() => rect, expected, beforeChange);
      },
    });

    const caps = (await controller.request('mac', { op: 'capabilities' })) as {
      displayModes?: boolean;
      resolutionRestore?: boolean;
    };
    expect(caps.displayModes).toBe(true);
    expect(caps.resolutionRestore).toBe(true);

    const started = (await controller.request('mac', {
      op: 'start',
      displayId: '1',
      control: true,
    })) as { lease: string; display: { width: number; height: number } };
    expect(started.display).toMatchObject({ width: 2560, height: 1440 });
    const listed = await controller.request('mac', { op: 'displayModes', lease: started.lease });
    expect(listed).toEqual([mode1080, mode1440, mode4k]);
    expect(controller.displayGeometryMatches('1', 3840, 2160, WINDOWS_DISPLAY_RECT_TOLERANCE)).toBe(false);

    const changed = (await controller.request('mac', {
      op: 'resolution',
      lease: started.lease,
      modeId: '192001080',
      temporary: true,
      control: true,
    })) as { display: { width: number; height: number } };
    expect(changed.display).toMatchObject({ width: 1280, height: 720 });
    expect(rect).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
    expect(controller.displayGeometryMatches('1', 1280, 720)).toBe(true);
    expect(controller.displayGeometryMatches('1', 1281, 719)).toBe(false);

    await controller.stopAndRestore();
    expect(rect).toEqual({ x: 0, y: 0, width: 3840, height: 2160 });
    expect(run).toHaveBeenLastCalledWith(
      'C:\\win-input.exe',
      ['--display-mode-restore', '\\\\.\\DISPLAY1', '3840', '2160', '144', '32', '0', '0', '0'],
      { timeout: 5000, maxBuffer: 1024, windowsHide: true },
    );
  });

  it('restores all original attributes after a pending switch fails late during signaling loss', async () => {
    let rect: WindowsDisplayRect = { x: 0, y: 0, width: 3840, height: 2160 };
    let hz = 144;
    let bpp = 32;
    let orientation = 0;
    let displayFlags = 0;
    let fixedOutput = 0;
    let targetStarted!: () => void;
    let rejectTarget!: (error: Error) => void;
    const targetReady = new Promise<void>((resolve) => {
      targetStarted = resolve;
    });
    const run = vi.fn<WindowsDisplayModesExec>(async (_file, args) => {
      if (args[0] === '--display-modes') {
        const value = JSON.parse(modesJson(rect.width, rect.height, hz)) as Record<string, unknown>;
        value.restore = { width: rect.width, height: rect.height, hz, bpp, orientation, displayFlags, fixedOutput };
        return { stdout: JSON.stringify(value) };
      }
      if (args[0] === '--display-mode' && args[2] === '192001080') {
        rect = { x: 0, y: 0, width: 1920, height: 1080 };
        hz = 60;
        bpp = 16;
        orientation = 1;
        displayFlags = 1;
        fixedOutput = 2;
        targetStarted();
        await new Promise<never>((_resolve, reject) => {
          rejectTarget = reject;
        });
      }
      if (args[0] === '--display-mode') return { stdout: 'ready\n' };
      if (args[0] === '--display-mode-restore') {
        rect = { x: 0, y: 0, width: Number(args[2]), height: Number(args[3]) };
        hz = args[4] === '-' ? hz : Number(args[4]);
        bpp = args[5] === '-' ? bpp : Number(args[5]);
        orientation = args[6] === '-' ? orientation : Number(args[6]);
        displayFlags = args[7] === '-' ? displayFlags : Number(args[7]);
        fixedOutput = args[8] === '-' ? fixedOutput : Number(args[8]);
        return { stdout: 'ready\n' };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });
    const manager = new WindowsDisplayModesManager(() => 'C:\\win-input.exe', run);
    const controller = new RemoteDesktopController({
      authorized: () => true,
      capabilities: async () => ({
        version: 1,
        enabled: true,
        canControl: true,
        platform: 'win32',
        displayModes: true,
        displays: [{ id: '1', name: 'Display 1', width: rect.width, height: rect.height }],
      }),
      frame: async () => null,
      startInput: async () => {},
      input: async () => true,
      stopInput: () => {},
      stopVideo: () => {},
      offer: async () => 'answer',
      changed: () => {},
      displayModes: (id) => manager.read(id, rect),
      displayPresent: async () => true,
      resolution: async (id, modeId, beforeChange, expected) => {
        await manager.set(id, rect, modeId, beforeChange, { temporary: Boolean(expected) });
        if (expected) await waitForWindowsDisplayRect(() => rect, expected, beforeChange, { requirePresent: true, attempts: 2, intervalMs: 0 });
      },
      restoreResolution: async (id, modeId, beforeChange, expected) => {
        await manager.set(id, rect, modeId, beforeChange, { restoringOriginal: true });
        await waitForWindowsDisplayRect(() => rect, expected, beforeChange, { attempts: 2, intervalMs: 0 });
      },
    });

    const started = (await controller.request('peer', { op: 'start', displayId: '1', control: true })) as { lease: string };
    const resolutionRequest = controller.request('peer', {
      op: 'resolution',
      lease: started.lease,
      modeId: '192001080',
      temporary: true,
      control: true,
    });
    await targetReady;
    controller.signalingLost('peer');
    rejectTarget(new Error('late helper response lost'));
    await expect(resolutionRequest).rejects.toThrow('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    await controller.stopAndRestore();

    expect(rect).toEqual({ x: 0, y: 0, width: 3840, height: 2160 });
    expect({ hz, bpp, orientation, displayFlags, fixedOutput }).toEqual({
      hz: 144,
      bpp: 32,
      orientation: 0,
      displayFlags: 0,
      fixedOutput: 0,
    });
    expect(run).toHaveBeenLastCalledWith(
      'C:\\win-input.exe',
      ['--display-mode-restore', '\\\\.\\DISPLAY1', '3840', '2160', '144', '32', '0', '0', '0'],
      { timeout: 5000, maxBuffer: 1024, windowsHide: true },
    );
  });
});
