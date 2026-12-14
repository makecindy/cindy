import path from 'node:path';

let configuredUserDataDir: string | null = null;

export function configureUserDataDir(dir: string): void {
  if (!dir) throw new Error('userData directory must not be empty');
  configuredUserDataDir = dir;
}

export function getUserDataDir(): string {
  if (!configuredUserDataDir) {
    throw new Error('userData directory is not configured; call configureUserDataDir() during startup');
  }
  return configuredUserDataDir;
}

export function isConfiguredUserDataRoot(dir: string): boolean {
  return configuredUserDataDir !== null && path.resolve(dir) === path.resolve(configuredUserDataDir);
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
