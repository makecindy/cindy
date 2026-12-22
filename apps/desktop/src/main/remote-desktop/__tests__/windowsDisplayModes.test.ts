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
});
