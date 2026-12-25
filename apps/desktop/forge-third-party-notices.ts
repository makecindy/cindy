import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ForgePlatform } from '@electron-forge/shared-types';

export function desktopNoticeNameForPlatform(platform: ForgePlatform): string {
  switch (platform) {
    case 'win32':
      return 'desktop-win.txt';
    case 'darwin':
    case 'mas':
      return 'desktop-macos.txt';
    case 'linux':
      return 'desktop-linux.txt';
    default:
      throw new Error(`[forge:postPackage] unsupported notice platform: ${platform}`);
  }
}

function resolveMacAppBundle(buildPath: string): string {
  if (buildPath.endsWith('.app')) return buildPath;
  if (fs.existsSync(buildPath)) {
    const appDirs = fs.readdirSync(buildPath).filter((entry) => entry.endsWith('.app'));
    if (appDirs.length === 1) return path.join(buildPath, appDirs[0]);
  }
  return path.join(buildPath, 'xdt-maker.app');
}

export function packagedResourcesPath(buildPath: string, platform: ForgePlatform): string {
  return platform === 'darwin' || platform === 'mas'
    ? path.join(resolveMacAppBundle(buildPath), 'Contents', 'Resources')
    : path.join(buildPath, 'resources');
}

export function stagePackagedThirdPartyNotices(
  buildPath: string,
  platform: ForgePlatform,
  noticesRoot = path.join(__dirname, '..', '..', 'docs', 'legal', 'notices'),
): string {
  const noticeName = desktopNoticeNameForPlatform(platform);
  const resourcesDir = packagedResourcesPath(buildPath, platform);
  if (!fs.existsSync(resourcesDir)) {
    throw new Error(`[forge:postPackage] packaged resources missing: ${resourcesDir}`);
  }

  const pairs = [
    [path.join(noticesRoot, noticeName), path.join(resourcesDir, 'THIRD-PARTY-NOTICES.txt')],
    [
      path.join(noticesRoot, noticeName.replace('.txt', '-restricted.txt')),
      path.join(resourcesDir, 'THIRD-PARTY-RESTRICTED.txt'),
    ],
  ] as const;
  for (const [source, destination] of pairs) {
    if (!fs.existsSync(source)) {
      throw new Error(
        `[forge:postPackage] third-party notice missing: ${source}; run pnpm licenses:generate`,
      );
    }
    fs.copyFileSync(source, destination);
  }
  return noticeName;
}
