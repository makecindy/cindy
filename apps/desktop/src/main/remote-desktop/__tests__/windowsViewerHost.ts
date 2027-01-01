import { vi } from 'vitest';
import { RemoteDesktopController } from '../controller';
import { DesktopInputHost, readDesktopLockState } from '../inputHost';

const { lockProbe, spawn } = vi.hoisted(() => ({ lockProbe: vi.fn(), spawn: vi.fn() }));
vi.mock('node:child_process', async (original) => {
  const child = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const execFile = Object.assign(vi.fn(), { [promisify.custom]: lockProbe });
  return { ...child, execFile, spawn, default: { ...child, execFile, spawn } };
});
vi.mock('electron', () => ({ app: { isPackaged: true }, screen: {} }));
vi.mock('../windowsHost', () => ({
  readWindowsDesktopSupport: async () => 'missing',
  openWindowsDesktopConnection: vi.fn().mockRejectedValue(new Error('DESKTOP_SYSTEM_SERVICE_UNAVAILABLE')),
}));

export function createWindowsViewerHost(lockState: 'locked' | 'unavailable') {
  vi.stubGlobal('process', Object.create(process, {
    platform: { value: 'win32' }, resourcesPath: { value: '/test-resources' },
  }));
  const input = new DesktopInputHost(vi.fn());
  const controller = new RemoteDesktopController({
    authorized: (peer) => peer === 'phone',
    capabilities: async () => ({
      version: 1, enabled: true, canControl: true, platform: 'win32', privacyScreen: true,
      displays: [{ id: 'display', name: 'Desktop', width: 1920, height: 1080 }],
    }),
    startInput: (id) => input.start(id),
    stopInput: () => input.stop(),
    input: (events) => input.input(events),
    frame: async () => 'QUJD',
    offer: vi.fn(),
    stopVideo: vi.fn(),
    changed: vi.fn(),
  });
  lockProbe.mockReset().mockResolvedValue({ stdout: lockState });
  return { controller, readDesktopLockState, lockProbe, spawn: spawn.mockReset() };
}
