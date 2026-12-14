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

export type SymlinkedUserDataRootResolution =
  | { status: 'not-approved' }
  | { status: 'approved'; linkStat: fs.BigIntStats; physicalPath: string; physicalStat: fs.BigIntStats }
  | { status: 'invalidated' };

interface RecordedUserDataRootDecision {
  configuredPath: string;
  approved: ApprovedSymlinkedUserDataRoot | null;
}

let recordedRootDecision: RecordedUserDataRootDecision | null = null;

function sameConfiguredPath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function captureApprovedSymlinkedUserDataRoot(configuredPath: string): ApprovedSymlinkedUserDataRoot | null {
  try {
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

export function recordApprovedSymlinkedUserDataRoot(dir: string): void {
  const configuredPath = path.resolve(dir);
  if (recordedRootDecision && sameConfiguredPath(configuredPath, recordedRootDecision.configuredPath)) {
    return;
  }
  recordedRootDecision = {
    configuredPath,
    approved: captureApprovedSymlinkedUserDataRoot(configuredPath),
  };
}

export function resolveApprovedSymlinkedUserDataRoot(dir: string): SymlinkedUserDataRootResolution {
  const approved = recordedRootDecision?.approved ?? null;
  if (!approved) return { status: 'not-approved' };
  if (!sameConfiguredPath(path.resolve(dir), approved.configuredPath)) return { status: 'not-approved' };
  try {
    const linkStat = fs.lstatSync(approved.configuredPath, { bigint: true, throwIfNoEntry: false });
    if (!linkStat?.isSymbolicLink() || linkStat.ino === 0n
      || linkStat.dev !== approved.linkDev || linkStat.ino !== approved.linkIno) {
      return { status: 'invalidated' };
    }
    const physicalPath = fs.realpathSync.native(approved.configuredPath);
    if (physicalPath !== approved.physicalPath) return { status: 'invalidated' };
    const physicalStat = fs.lstatSync(physicalPath, { bigint: true, throwIfNoEntry: false });
    if (!physicalStat?.isDirectory() || physicalStat.ino === 0n
      || physicalStat.dev !== approved.physicalDev || physicalStat.ino !== approved.physicalIno) {
      return { status: 'invalidated' };
    }
    return { status: 'approved', linkStat, physicalPath, physicalStat };
  } catch {
    return { status: 'invalidated' };
  }
}
