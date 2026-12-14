import path from 'node:path';
import { recordApprovedSymlinkedUserDataRoot } from './utils/approvedSymlinkedUserDataRoot.js';

let configuredUserDataDir: string | null = null;

export function configureUserDataDir(dir: string): void {
  if (!dir) throw new Error('userData directory must not be empty');
  configuredUserDataDir = dir;
  recordApprovedSymlinkedUserDataRoot(dir);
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
