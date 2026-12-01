import { afterEach, expect, it, vi } from 'vitest';

// Review P1 (#13931): Electron display bounds are divided by scaleFactor, while
// RandR works in X11 pixels. The display-mode entry points must convert first.
const h = vi.hoisted(() => ({
  read: vi.fn(async () => []),
  set: vi.fn(async () => {}),
  readOutputs: vi.fn(async (): Promise<Array<{ name: string; primary: boolean; normal: boolean; bounds: { x: number; y: number; width: number; height: number } }>> => []),
  displays: [
    { id: 1, scaleFactor: 2, bounds: { x: 0, y: 0, width: 960, height: 540 } },
    { id: 2, scaleFactor: 2, bounds: { x: 960, y: 0, width: 1920, height: 1080 } },
  ],
}));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp' }, screen: { getAllDisplays: () => h.displays } }));
vi.mock('../linuxX11Modes', () => ({
  linuxX11Modes: { read: h.read, set: h.set, readOutputs: h.readOutputs },
}));
vi.mock('../linuxInput', async (original) => ({
  ...(await original<object>()),
  isX11Desktop: () => true,
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) }));

import { readDesktopDisplayModes, setDesktopDisplayMode } from '../inputHost';

const platform = process.platform;
afterEach(() => Object.defineProperty(process, 'platform', { value: platform }));

it('passes X11 pixel bounds with explicit normalized coordinate space for uniform scaling', async () => {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  const target = { bounds: { x: 1920, y: 0, width: 3840, height: 2160 }, space: 'normalized' };
  await readDesktopDisplayModes('2');
  expect(h.read).toHaveBeenLastCalledWith(target);
  const before = vi.fn();
  await setDesktopDisplayMode('2', '82', before);
  expect(h.set).toHaveBeenLastCalledWith(target, '82', before);
});

it('resolves mixed-DPI X11 display modes via RandR absolute physical bounds and fails closed when RandR is unavailable', async () => {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  const original = h.displays[0].scaleFactor;
  h.displays[0].scaleFactor = 1;
  try {
    h.readOutputs.mockResolvedValueOnce([
      { name: 'HDMI-1', primary: false, normal: true, bounds: { x: 0, y: 0, width: 960, height: 540 } },
      { name: 'DP-2', primary: true, normal: true, bounds: { x: 960, y: 0, width: 3840, height: 2160 } },
    ]);
    await readDesktopDisplayModes('2');
    expect(h.read).toHaveBeenLastCalledWith({
      bounds: { x: 960, y: 0, width: 3840, height: 2160 },
      space: 'absolute',
    });

    h.readOutputs.mockRejectedValueOnce(new Error('xrandr unavailable'));
    await expect(readDesktopDisplayModes('2')).rejects.toThrow('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  } finally {
    h.displays[0].scaleFactor = original;
  }
});
