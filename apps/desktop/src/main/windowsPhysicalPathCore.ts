import type { BigIntStats } from 'node:fs';
import path from 'node:path';

export interface WindowsPhysicalPathIo {
  lstatSync(targetPath: string, options: { bigint: true }): BigIntStats;
  realpathSync: { native(targetPath: string): string };
  isReparsePoint?(targetPath: string): boolean;
}

export interface VerifyPhysicalPathOptions {
  kind: 'file' | 'directory';
  platform: NodeJS.Platform;
  maxLinks?: bigint;
  hostPlatform?: NodeJS.Platform;
}

export interface VerifiedPhysicalPath {
  canonical: string;
  stat: BigIntStats;
}

function rejectPath(): never {
  throw new Error('UNVERIFIED_PHYSICAL_PATH');
}

function isWindowsDrivePath(value: string): boolean {
  return /^[A-Za-z]:\\/.test(value);
}

function validRawWindowsSyntax(value: string): boolean {
  if (!value || value !== value.trim() || value.includes('\0')) return false;
  if (!isWindowsDrivePath(value) || path.win32.normalize(value) !== value) return false;
  const parts = value.slice(3).split('\\');
  return parts.length > 0 && parts.every(part => Boolean(part) && !/[.: ]$|:/.test(part));
}

function validCanonicalWindowsSyntax(value: string): boolean {
  if (!value || value !== value.trim() || value.includes('\0')) return false;
  if (!/^[A-Z]:\\/.test(value) || path.win32.normalize(value) !== value) return false;
  const parts = value.slice(3).split('\\');
  return parts.length > 0 && parts.every(part => Boolean(part) && !/[.: ]$|:/.test(part));
}

function validAbsolutePosixSyntax(value: string): boolean {
  if (!value || value !== value.trim() || value.includes('\0')) return false;
  if (!path.posix.isAbsolute(value) || value.startsWith('//')) return false;
  if (path.posix.normalize(value) !== value) return false;
  const parts = value.slice(1).split('/');
  return parts.length > 0 && parts.every(Boolean);
}

function sameNodeIdentity(a: BigIntStats, b: BigIntStats, isFile: boolean, maxLinks: bigint): boolean {
  if (a.isSymbolicLink() || b.isSymbolicLink()) return false;
  if (!a.ino || !b.ino) return false;
  if (a.dev !== b.dev || a.ino !== b.ino || a.birthtimeNs !== b.birthtimeNs) return false;
  if (isFile) {
    return a.isFile() && b.isFile()
      && a.nlink === maxLinks && b.nlink === maxLinks
      && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
  }
  return a.isDirectory() && b.isDirectory();
}

function checkReparse(io: WindowsPhysicalPathIo, targetPath: string): void {
  if (io.isReparsePoint?.(targetPath) === true) rejectPath();
}

export function resolveVerifiedWindowsPhysicalPath(
  io: WindowsPhysicalPathIo,
  rawPath: string,
  options: VerifyPhysicalPathOptions,
): VerifiedPhysicalPath {
  const maxLinks = options.maxLinks ?? 1n;
  const hostPlatform = options.hostPlatform ?? process.platform;
  if (!rawPath || rawPath !== rawPath.trim() || rawPath.includes('\0')) rejectPath();

  const useWindowsDriveCheck = options.platform === 'win32'
    && (hostPlatform === 'win32' || isWindowsDrivePath(rawPath));
  const useSimulatedPosixAliasCheck = options.platform === 'win32'
    && hostPlatform !== 'win32'
    && !isWindowsDrivePath(rawPath);

  if (!useWindowsDriveCheck && !useSimulatedPosixAliasCheck) {
    const canonical = io.realpathSync.native(rawPath);
    if (canonical !== rawPath) rejectPath();
    checkReparse(io, rawPath);
    const stat = io.lstatSync(rawPath, { bigint: true });
    const isFile = options.kind === 'file';
    if (!sameNodeIdentity(stat, stat, isFile, maxLinks)) rejectPath();
    const after = io.lstatSync(canonical, { bigint: true });
    if (!sameNodeIdentity(stat, after, isFile, maxLinks)) rejectPath();
    return { canonical, stat };
  }

  if (useSimulatedPosixAliasCheck) {
    if (!validAbsolutePosixSyntax(rawPath)) rejectPath();
    const canonical = io.realpathSync.native(rawPath);
    if (!validAbsolutePosixSyntax(canonical)) rejectPath();
    const rawParts = rawPath.slice(1).split('/');
    const canonParts = canonical.slice(1).split('/');
    if (rawParts.length !== canonParts.length || rawParts.length === 0) rejectPath();
    let leafStat: BigIntStats | undefined;
    for (let i = 1; i <= rawParts.length; i += 1) {
      const rawPrefix = '/' + rawParts.slice(0, i).join('/');
      const canonPrefix = '/' + canonParts.slice(0, i).join('/');
      const isFile = i === rawParts.length && options.kind === 'file';
      checkReparse(io, rawPrefix);
      checkReparse(io, canonPrefix);
      const rawStat = io.lstatSync(rawPrefix, { bigint: true });
      const canonStat = io.lstatSync(canonPrefix, { bigint: true });
      if (!sameNodeIdentity(rawStat, canonStat, isFile, maxLinks)) rejectPath();
      if (io.realpathSync.native(rawPrefix) !== canonPrefix) rejectPath();
      if (io.realpathSync.native(canonPrefix) !== canonPrefix) rejectPath();
      checkReparse(io, canonPrefix);
      const afterStat = io.lstatSync(canonPrefix, { bigint: true });
      if (!sameNodeIdentity(canonStat, afterStat, isFile, maxLinks)) rejectPath();
      if (i === rawParts.length) leafStat = afterStat;
    }
    if (!leafStat) rejectPath();
    return { canonical, stat: leafStat };
  }

  if (!validRawWindowsSyntax(rawPath)) rejectPath();
  const canonical = io.realpathSync.native(rawPath);
  if (!validCanonicalWindowsSyntax(canonical)) rejectPath();
  if (rawPath[0]!.toUpperCase() !== canonical[0]) rejectPath();

  const rawRoot = rawPath.slice(0, 3);
  const canonRoot = canonical.slice(0, 3);
  checkReparse(io, rawRoot);
  checkReparse(io, canonRoot);
  const rawRootStat = io.lstatSync(rawRoot, { bigint: true });
  const canonRootStat = io.lstatSync(canonRoot, { bigint: true });
  if (rawRootStat.isSymbolicLink() || canonRootStat.isSymbolicLink()
    || !rawRootStat.isDirectory() || !canonRootStat.isDirectory()
    || !rawRootStat.ino || !canonRootStat.ino
    || rawRootStat.dev !== canonRootStat.dev
    || rawRootStat.ino !== canonRootStat.ino
    || rawRootStat.birthtimeNs !== canonRootStat.birthtimeNs) {
    rejectPath();
  }

  const rawParts = rawPath.slice(3).split('\\');
  const canonParts = canonical.slice(3).split('\\');
  if (rawParts.length !== canonParts.length || rawParts.length === 0) rejectPath();

  let leafStat: BigIntStats | undefined;
  for (let i = 1; i <= rawParts.length; i += 1) {
    const rawPrefix = rawRoot + rawParts.slice(0, i).join('\\');
    const canonPrefix = canonRoot + canonParts.slice(0, i).join('\\');
    const isFile = i === rawParts.length && options.kind === 'file';
    checkReparse(io, rawPrefix);
    checkReparse(io, canonPrefix);
    const rawStat = io.lstatSync(rawPrefix, { bigint: true });
    const canonStat = io.lstatSync(canonPrefix, { bigint: true });
    if (!sameNodeIdentity(rawStat, canonStat, isFile, maxLinks)) rejectPath();
    if (rawStat.dev !== canonRootStat.dev) rejectPath();
    if (io.realpathSync.native(rawPrefix) !== canonPrefix) rejectPath();
    if (io.realpathSync.native(canonPrefix) !== canonPrefix) rejectPath();
    checkReparse(io, canonPrefix);
    const afterStat = io.lstatSync(canonPrefix, { bigint: true });
    if (!sameNodeIdentity(canonStat, afterStat, isFile, maxLinks)) rejectPath();
    if (i === rawParts.length) leafStat = afterStat;
  }

  if (!leafStat) rejectPath();
  return { canonical, stat: leafStat };
}

export function sameVerifiedWindowsPhysicalPath(
  io: WindowsPhysicalPathIo,
  leftPath: string,
  rightPath: string,
  options: VerifyPhysicalPathOptions,
): VerifiedPhysicalPath {
  const maxLinks = options.maxLinks ?? 1n;
  const isFile = options.kind === 'file';
  const left = resolveVerifiedWindowsPhysicalPath(io, leftPath, options);
  const right = resolveVerifiedWindowsPhysicalPath(io, rightPath, options);
  if (left.canonical !== right.canonical) rejectPath();
  if (!sameNodeIdentity(left.stat, right.stat, isFile, maxLinks)) rejectPath();
  const after = io.lstatSync(left.canonical, { bigint: true });
  if (!sameNodeIdentity(left.stat, after, isFile, maxLinks)) rejectPath();
  return { canonical: left.canonical, stat: after };
}
