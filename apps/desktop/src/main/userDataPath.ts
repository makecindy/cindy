import path from 'node:path';
import { recordApprovedUserDataRoot } from './utils/approvedUserDataRoot.js';

let configuredUserDataDir: string | null = null;
let configuredUserDataIsolated = false;

export function configureUserDataDir(dir: string, options: { isolated?: boolean } = {}): void {
  if (!dir) throw new Error('userData directory must not be empty');
  configuredUserDataDir = dir;
  configuredUserDataIsolated = options.isolated === true;
  recordApprovedUserDataRoot(dir);
}

export function isIsolatedUserDataDir(dir: string): boolean {
  if (!configuredUserDataIsolated || !configuredUserDataDir) return false;
  const normalize = (value: string) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(dir) === normalize(configuredUserDataDir);
}

export function getUserDataDir(): string {
  if (!configuredUserDataDir) {
    throw new Error('userData directory is not configured; call configureUserDataDir() during startup');
  }
  return configuredUserDataDir;
}

export function userDataPath(...parts: string[]): string {
  return path.join(getUserDataDir(), ...parts);
}

let configuredAppDataDir: string | null = null;
export function configureAppDataDir(dir: string): void {
  if (!dir || !path.isAbsolute(dir)) throw new Error('appData must be an absolute directory');
  configuredAppDataDir = dir;
}
export function getAppDataDir(): string {
  if (!configuredAppDataDir) throw new Error('appData directory is not configured');
  return configuredAppDataDir;
}
