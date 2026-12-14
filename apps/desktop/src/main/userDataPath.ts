import fs from 'node:fs';
import path from 'node:path';

export interface ApprovedSymlinkedUserDataRoot {
  configuredPath: string;
  linkDev: bigint;
  linkIno: bigint;
  physicalPath: string;
  physicalDev: bigint;
  physicalIno: bigint;
}

export interface VerifiedSymlinkedUserDataRoot {
  linkStat: fs.BigIntStats;
  physicalPath: string;
  physicalStat: fs.BigIntStats;
}

let configuredUserDataDir: string | null = null;
let approvedSymlinkedUserDataRoot: ApprovedSymlinkedUserDataRoot | null = null;

function sameConfiguredPath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function captureApprovedSymlinkedUserDataRoot(dir: string): ApprovedSymlinkedUserDataRoot | null {
  try {
    const configuredPath = path.resolve(dir);
    const linkStat = fs.lstatSync(configuredPath, { bigint: true, throwIfNoEntry: false });
    if (!linkStat?.isSymbolicLink() || linkStat.ino === 0n) return null;
    const physicalPath = fs.realpathSync.native(configuredPath);
    const physicalStat = fs.lstatSync(physicalPath, { bigint: true, throwIfNoEntry: false });
    if (!physicalStat?.isDirectory() || physicalStat.ino === 0n) return null;
    return {
      configuredPath,
      linkDev: linkStat.dev,
      linkIno: linkStat.ino,
      physicalPath,
      physicalDev: physicalStat.dev,
      physicalIno: physicalStat.ino,
    };
  } catch {
    return null;
  }
}

export function configureUserDataDir(dir: string): void {
  if (!dir) throw new Error('userData directory must not be empty');
  configuredUserDataDir = dir;
  approvedSymlinkedUserDataRoot = captureApprovedSymlinkedUserDataRoot(dir);
}

export function getUserDataDir(): string {
  if (!configuredUserDataDir) {
    throw new Error('userData directory is not configured; call configureUserDataDir() during startup');
  }
  return configuredUserDataDir;
}

export function resolveApprovedSymlinkedUserDataRoot(dir: string): VerifiedSymlinkedUserDataRoot | null {
  const approved = approvedSymlinkedUserDataRoot;
  if (!approved || configuredUserDataDir === null) return null;
  if (!sameConfiguredPath(path.resolve(dir), approved.configuredPath)) return null;
  try {
    const linkStat = fs.lstatSync(approved.configuredPath, { bigint: true, throwIfNoEntry: false });
    if (!linkStat?.isSymbolicLink() || linkStat.ino === 0n
      || linkStat.dev !== approved.linkDev || linkStat.ino !== approved.linkIno) {
      return null;
    }
    const physicalPath = fs.realpathSync.native(approved.configuredPath);
    if (physicalPath !== approved.physicalPath) return null;
    const physicalStat = fs.lstatSync(physicalPath, { bigint: true, throwIfNoEntry: false });
    if (!physicalStat?.isDirectory() || physicalStat.ino === 0n
      || physicalStat.dev !== approved.physicalDev || physicalStat.ino !== approved.physicalIno) {
      return null;
    }
    return { linkStat, physicalPath, physicalStat };
  } catch {
    return null;
  }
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
