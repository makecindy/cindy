import { app } from 'electron';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { spawnAotHelperProcess, type AotHelperChild } from './aotHelperProcess.js';

export const AOT_HELPER_NAMES = [
  'directory-probe',
  'docs-output-writer',
  'customization-scan',
  'spreadsheet-preview',
  'beta-probe',
  'review-pdf',
  'forge-icon-conversion',
] as const;

export type AotHelperName = (typeof AOT_HELPER_NAMES)[number];

export interface AotHelperRoots {
  packaged: boolean;
  resourcesPath: string;
  appPath: string;
}

export interface StartAotHelperOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  captureStderr?: boolean;
  binary?: string | null;
  fallback: () => AotHelperChild;
}

export function isAotHelperEnabled(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env.CINDY_AOT_HELPERS?.trim();
  if (!raw || raw === '0' || raw.toLowerCase() === 'false') return false;
  if (raw === '1' || raw.toLowerCase() === 'true' || raw.toLowerCase() === 'all' || raw === '*') return true;
  return raw.split(',').some(part => part.trim() === name);
}

export function aotHelperBinaryPath(
  name: AotHelperName,
  roots: AotHelperRoots,
  platform: NodeJS.Platform = process.platform,
): string {
  const directory = roots.packaged
    ? path.join(roots.resourcesPath, 'tools', 'aot')
    : path.join(roots.appPath, 'resources', 'tools', 'aot');
  return path.join(directory, platform === 'win32' ? `${name}.exe` : name);
}

export function startAotHelper(name: AotHelperName, options: StartAotHelperOptions): AotHelperChild {
  if (!isAotHelperEnabled(name)) return options.fallback();
  const binary = options.binary ?? aotHelperBinaryPath(name, {
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
  });
  if (!binary || !existsSync(binary)) return options.fallback();
  return spawnAotHelperProcess({
    binary,
    cwd: options.cwd,
    env: options.env,
    captureStderr: options.captureStderr,
    fallback: options.fallback,
  });
}
