import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const { app, configure, configurePosix } = vi.hoisted(() => ({
  app: { isPackaged: false, getAppPath: vi.fn() },
  configure: vi.fn(),
  configurePosix: vi.fn(),
}));
vi.mock('electron', () => ({ app }));
vi.mock('../process-scope-paths.js', () => ({ configurePreRunWindowsJobAddon: configure, configurePreRunPosixLauncher: configurePosix }));

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const resourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath');

afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  if (resourcesPath) Object.defineProperty(process, 'resourcesPath', resourcesPath);
  else Reflect.deleteProperty(process, 'resourcesPath');
  vi.clearAllMocks();
});

it('does not resolve Windows addon paths on Linux', async () => {
  // reset-modules: simulate a fresh desktop process on Linux
  vi.resetModules();
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  app.isPackaged = true;
  Object.defineProperty(process, 'resourcesPath', { value: '/resources', configurable: true });
  await import('../pre-run-hook-windows.desktop');
  expect(app.getAppPath).not.toHaveBeenCalled();
  expect(configure).not.toHaveBeenCalled();
  expect(configurePosix).toHaveBeenCalledWith(path.join('/resources', 'posix-scope-launcher', `linux-${process.arch}`, 'cindy-posix-scope-launcher'));
});

it('skips scope configuration when Electron app paths are unavailable', async () => {
  // reset-modules: simulate a fresh desktop process without Electron app paths
  vi.resetModules();
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  Reflect.deleteProperty(process, 'resourcesPath');
  app.isPackaged = true;
  app.getAppPath.mockReturnValue(undefined as never);
  await expect(import('../pre-run-hook-windows.desktop')).resolves.toBeDefined();
  expect(configure).not.toHaveBeenCalled();
  expect(configurePosix).not.toHaveBeenCalled();
});

it.each([false, true])('configures the Windows addon path (packaged=%s)', async (packaged) => {
  // reset-modules: simulate a fresh desktop process for each package mode
  vi.resetModules();
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  Object.defineProperty(process, 'resourcesPath', { value: '/resources', configurable: true });
  app.isPackaged = packaged;
  app.getAppPath.mockReturnValue('/app');
  await import('../pre-run-hook-windows.desktop');
  expect(configure).toHaveBeenCalledWith(packaged
    ? path.join('/resources', 'windows-process-job', 'cindy-windows-process-job.node')
    : path.join('/app', 'native', 'windows-process-job', 'dist', process.arch, 'cindy-windows-process-job.node'));
});
