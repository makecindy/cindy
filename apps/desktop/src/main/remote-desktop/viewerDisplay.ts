import { app, screen } from 'electron';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { RemoteDesktopDisplay } from '@cindy/device-link';
import { createLinuxViewerDisplay, supportsLinuxViewerDisplay } from './linuxViewerDisplay';
import {
  createMacViewerDisplayCore,
  waitForMacViewerDisplayRestoreCore,
  type ViewerDisplayHandle,
} from './macViewerDisplayCore';

export type { ViewerDisplayHandle };

const exec = promisify(execFile);
let build: Promise<string> | undefined;

export const viewerDisplayDeps =
  process.platform === 'darwin' || process.platform === 'linux' ? { createViewerDisplay } : {};

export async function viewerDisplaySupported(): Promise<boolean> {
  if (process.platform === 'linux') return supportsLinuxViewerDisplay();
  try {
    await binary();
    return true;
  } catch {
    return false;
  }
}

async function binary(): Promise<string> {
  if (process.platform !== 'darwin')
    throw new Error('DESKTOP_VIEWER_DISPLAY_UNAVAILABLE');
  if (build) return build;
  build = (async () => {
    if (app.isPackaged)
      return path.join(process.resourcesPath, 'tools', 'remote-desktop', 'cindy-viewer-display');
    const source = path.join(
      app.getAppPath(),
      'native',
      'remote-desktop',
      'macos-viewer-display.m',
    );
    const digest = createHash('sha256')
      .update(await fs.readFile(source))
      .update(process.arch)
      .digest('hex');
    const directory = path.join(app.getPath('userData'), 'remote-desktop', 'native', digest);
    const target = path.join(directory, 'cindy-viewer-display');
    try {
      await fs.access(target);
      return target;
    } catch {
    }
    await fs.mkdir(directory, { recursive: true });
    const temporary = `${target}.${process.pid}.tmp`;
    await exec(
      'clang',
      [
        '-fobjc-arc',
        '-framework',
        'Foundation',
        '-framework',
        'CoreGraphics',
        source,
        '-o',
        temporary,
      ],
      { timeout: 60_000 },
    );
    await fs.rename(temporary, target);
    return target;
  })()
    .then(async (target) => {
      await exec(target, ['--probe'], { timeout: 5000 });
      return target;
    })
    .catch(() => {
      build = undefined;
      throw new Error('DESKTOP_VIEWER_DISPLAY_UNAVAILABLE');
    });
  return build;
}

function mapElectronDisplay(display: Electron.Display): RemoteDesktopDisplay {
  return {
    id: String(display.id),
    name: display.label || '',
    width: display.size.width,
    height: display.size.height,
  };
}

export async function waitForDisplayRestore(
  displayId: string,
  expected: { width: number; height: number } | undefined,
  requireCurrent: () => void,
  released: (displays: Electron.Display[]) => boolean = () => true,
): Promise<RemoteDesktopDisplay> {
  let latest: Electron.Display[] = [];
  return waitForMacViewerDisplayRestoreCore({
    displayId,
    expected,
    listDisplays: () => {
      latest = screen.getAllDisplays();
      return latest.map(mapElectronDisplay);
    },
    requireCurrent,
    released: () => released(latest),
  });
}

export async function createViewerDisplay(
  sourceDisplayId: string,
  isCurrent: () => boolean,
  onFailure: () => void,
): Promise<ViewerDisplayHandle> {
  if (process.platform === 'linux')
    return createLinuxViewerDisplay(sourceDisplayId, isCurrent, onFailure);
  const executable = await binary();
  return createMacViewerDisplayCore({
    executable,
    sourceDisplayId,
    listDisplays: () => screen.getAllDisplays().map(mapElectronDisplay),
    isCurrent,
    onFailure,
  });
}
