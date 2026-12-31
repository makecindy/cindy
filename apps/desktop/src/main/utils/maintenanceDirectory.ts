import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import {
  isVolumeRootDirectory,
  samePersistedDirectoryAuthorization,
} from '../restartStableIdentityCore.js';
import { resolveApprovedUserDataRoot, type ApprovedUserDataRootResolution } from './approvedUserDataRoot.js';
import { toUint64StatId } from './pinnedDirectory.js';
import { openWindowsMaintenanceDirectory } from './windowsMaintenanceDirectory.js';

export interface MaintenanceDirectory {
  path: string;
  identity: string;
  persistedIdentity?: string;
  birthtimeNs?: bigint;
  isVolumeRoot?: boolean;
  close(): void;
}

interface DirectoryOptions {
  createTail?: number;
  parent?: MaintenanceDirectory;
  expectedIdentity?: string;
  allowPersistedDeviceDrift?: boolean;
}

function parseMaintenanceIdentity(value: string): { dev: string; ino: string; birthtimeNs?: string } | null {
  const parts = value.split(':');
  if (parts.length !== 2 && parts.length !== 3) return null;
  if (!/^-?\d+$/.test(parts[0]!) || !/^-?[1-9]\d*$/.test(parts[1]!)) return null;
  if (parts.length === 3 && !/^\d+$/.test(parts[2]!)) return null;
  return parts.length === 3
    ? { dev: parts[0]!, ino: parts[1]!, birthtimeNs: parts[2]! }
    : { dev: parts[0]!, ino: parts[1]! };
}

export function matchesMaintenanceDirectoryIdentity(
  dir: Pick<MaintenanceDirectory, 'identity' | 'persistedIdentity' | 'birthtimeNs' | 'isVolumeRoot'>,
  expectedIdentity: string | null | undefined,
  options?: { readonly allowPersistedDeviceDrift?: boolean; readonly platform?: NodeJS.Platform },
): boolean {
  if (!expectedIdentity) return false;
  if (options?.allowPersistedDeviceDrift !== true) {
    return (
      dir.identity === expectedIdentity ||
      (dir.persistedIdentity !== undefined && dir.persistedIdentity === expectedIdentity)
    );
  }
  const parsed = parseMaintenanceIdentity(expectedIdentity);
  const liveParsed = parseMaintenanceIdentity(dir.identity);
  if (!parsed || !liveParsed) return false;
  return samePersistedDirectoryAuthorization(
    {
      dev: BigInt(liveParsed.dev),
      ino: BigInt(liveParsed.ino),
      birthtimeNs: dir.birthtimeNs ?? 0n,
      isVolumeRoot: dir.isVolumeRoot ?? true,
    },
    parsed,
    { platform: options?.platform },
  );
}

type ApprovedResolution = Extract<ApprovedUserDataRootResolution, { status: 'approved' }>;
interface ApprovedHandleState {
  logicalPath: string;
  resolution: ApprovedResolution;
  verify: () => void;
}
const approvedHandles = new WeakMap<MaintenanceDirectory, ApprovedHandleState>();

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function sameFile(a: fs.BigIntStats | undefined, b: fs.BigIntStats | undefined): boolean {
  return Boolean(a && b && a.ino !== 0n && b.ino !== 0n && a.dev === b.dev && toUint64StatId(a.ino) === toUint64StatId(b.ino));
}

function sameIdentity(stat: fs.BigIntStats, identity: string): boolean {
  return stat.ino !== 0n && `${stat.dev}:${toUint64StatId(stat.ino)}` === identity;
}

function sameApprovedResolution(before: ApprovedResolution, after: ApprovedUserDataRootResolution): boolean {
  return after.status === 'approved'
    && samePath(after.configuredPath, before.configuredPath)
    && samePath(after.configuredPhysicalPath, before.configuredPhysicalPath)
    && sameFile(after.configuredPhysicalStat, before.configuredPhysicalStat)
    && samePath(after.physicalPath, before.physicalPath)
    && sameFile(after.physicalStat, before.physicalStat)
    && sameFile(after.logicalStat, before.logicalStat);
}

function assertApprovedSnapshot(expected: ApprovedResolution, logicalPath: string): ApprovedResolution {
  const live = resolveApprovedUserDataRoot(logicalPath);
  if (!sameApprovedResolution(expected, live)) throw Error('Directory changed');
  return live as ApprovedResolution;
}

function assertApprovedSegment(
  base: ApprovedResolution,
  logicalPath: string,
  expectedPhysicalPath: string,
  identity: string,
): ApprovedResolution {
  const live = resolveApprovedUserDataRoot(logicalPath);
  if (
    live.status !== 'approved'
    || !samePath(live.configuredPath, base.configuredPath)
    || !samePath(live.configuredPhysicalPath, base.configuredPhysicalPath)
    || !sameFile(live.configuredPhysicalStat, base.configuredPhysicalStat)
    || !samePath(live.physicalPath, expectedPhysicalPath)
    || !sameIdentity(live.physicalStat, identity)
    || !sameIdentity(live.logicalStat, identity)
  ) {
    throw Error('Directory changed');
  }
  return live;
}

function missingDirectory(): never {
  throw Object.assign(new Error('Physical directory does not exist'), { code: 'ENOENT' });
}

function resolveApprovedForMaintenance(candidate: string, createTail: number | undefined):
  | { mode: 'not-approved' }
  | { mode: 'approved'; probe: string; resolution: ApprovedResolution; missingSegments: string[] } {
  const resolution = resolveApprovedUserDataRoot(candidate);
  if (resolution.status === 'not-approved') return { mode: 'not-approved' };
  if (resolution.status === 'invalidated') throw Error('Directory changed');
  if (resolution.status === 'approved') return { mode: 'approved', probe: candidate, resolution, missingSegments: [] };
  if (createTail === undefined || createTail <= 0) missingDirectory();
  const missingSegments: string[] = [];
  let probe = candidate;
  while (missingSegments.length < createTail) {
    const parentProbe = path.dirname(probe);
    if (parentProbe === probe) break;
    missingSegments.unshift(path.basename(probe));
    probe = parentProbe;
    const parentResolution = resolveApprovedUserDataRoot(probe);
    if (parentResolution.status === 'invalidated') throw Error('Directory changed');
    if (parentResolution.status === 'not-approved') return { mode: 'not-approved' };
    if (parentResolution.status === 'approved') {
      return { mode: 'approved', probe, resolution: parentResolution, missingSegments };
    }
  }
  missingDirectory();
}

export function openMaintenanceDirectory(directory: string, options: DirectoryOptions = {}): MaintenanceDirectory {
  const { createTail, parent, expectedIdentity, allowPersistedDeviceDrift } = options;
  if (!path.isAbsolute(directory)) throw Error('Absolute directory required');
  const candidate = parent ? directory : path.resolve(directory);
  const parentState = parent ? approvedHandles.get(parent) : undefined;
  parentState?.verify();
  if (parentState) {
    const childSegments = candidate.split(process.platform === 'win32' ? /[\\/]/ : path.sep).filter(Boolean);
    if (childSegments.some((segment) => segment === '.' || segment === '..')) {
      throw Error('Directory is redirected');
    }
  }
  const resolved = parent ? { mode: 'not-approved' as const } : resolveApprovedForMaintenance(candidate, createTail);
  let currentApproved = resolved.mode === 'approved' ? resolved.resolution : parentState?.resolution;
  let currentLogical = resolved.mode === 'approved' ? resolved.probe : parentState?.logicalPath;
  const verifyCurrent = () => {
    parentState?.verify();
    if (currentApproved && currentLogical !== undefined && currentLogical !== parentState?.logicalPath) {
      assertApprovedSnapshot(currentApproved, currentLogical);
    }
  };
  const advanceApprovedSegment = (segment: string, identity: string) => {
    if (!currentApproved || currentLogical === undefined) return;
    const nextLogical = path.join(currentLogical, segment);
    const nextPhysical = path.join(currentApproved.physicalPath, segment);
    currentApproved = assertApprovedSegment(currentApproved, nextLogical, nextPhysical, identity);
    currentLogical = nextLogical;
  };
  if (process.platform === 'win32') {
    const result = openWindowsMaintenanceDirectory(
      candidate,
      createTail ?? 0, createTail !== undefined || expectedIdentity !== undefined, expectedIdentity, parent,
      resolved.mode === 'approved'
        ? {
          configuredPhysicalPath: resolved.resolution.configuredPhysicalPath,
          configuredPhysicalStat: resolved.resolution.configuredPhysicalStat,
          physicalPath: resolved.resolution.physicalPath,
          physicalStat: resolved.resolution.physicalStat,
          missingSegments: resolved.missingSegments,
          assertCurrent: verifyCurrent,
          assertCreatedSegment: advanceApprovedSegment,
        }
        : undefined,
      parentState ? verifyCurrent : undefined,
      parentState ? advanceApprovedSegment : undefined,
    );
    if (currentApproved && currentLogical !== undefined) {
      const savedResolution = currentApproved;
      const savedLogical = currentLogical;
      const originalClose = result.close;
      result.close = () => {
        approvedHandles.delete(result);
        originalClose();
      };
      approvedHandles.set(result, { logicalPath: savedLogical, resolution: savedResolution, verify: verifyCurrent });
    }
    return result;
  }
  let volume: string;
  let segments: string[];
  let createFromIndex: number;
  let configuredSegmentIndex = -1;
  let probeSegmentIndex = -1;
  let matchedConfiguredRoot = resolved.mode !== 'approved';
  let matchedProbe = resolved.mode !== 'approved';
  if (resolved.mode === 'approved') {
    const physicalConfigured = resolved.resolution.configuredPhysicalPath;
    volume = path.parse(physicalConfigured).root;
    const configuredSegments = physicalConfigured.slice(volume.length).split(path.sep).filter(Boolean);
    const relativeSegments = resolved.resolution.relativeFromConfigured.split(path.sep).filter(Boolean);
    const totalExisting = configuredSegments.length + relativeSegments.length;
    segments = [...configuredSegments, ...relativeSegments, ...resolved.missingSegments];
    createFromIndex = totalExisting;
    configuredSegmentIndex = configuredSegments.length - 1;
    probeSegmentIndex = totalExisting - 1;
  } else {
    let absolute = candidate;
    if (process.platform === 'darwin' && /^\/(?:var|tmp|etc)(?:\/|$)/.test(absolute)) absolute = '/private' + absolute;
    volume = path.parse(absolute).root;
    segments = absolute.slice(volume.length).split(path.sep).filter(Boolean);
    createFromIndex = createTail === undefined ? segments.length : segments.length - createTail;
  }
  const fds: number[] = [];
  const close = () => { for (const fd of fds.splice(0).reverse()) fs.closeSync(fd); };
  let anchor = parent?.path ?? volume;
  let identity = '';
  let prevStat: fs.BigIntStats | null = parent ? null : fs.statSync(volume, { bigint: true });
  let leafParentStat: fs.BigIntStats | null = null;
  let leafStat: fs.BigIntStats | null = null;
  try {
    verifyCurrent();
    if (resolved.mode === 'approved' && configuredSegmentIndex === -1) {
      const rootStat = prevStat ?? fs.statSync(volume, { bigint: true });
      if (!sameFile(rootStat, resolved.resolution.configuredPhysicalStat)) throw Error('Directory changed');
      matchedConfiguredRoot = true;
      if (probeSegmentIndex === -1) {
        if (!sameFile(rootStat, resolved.resolution.physicalStat)) throw Error('Directory changed');
        matchedProbe = true;
      }
    }
    for (const [i, segment] of segments.entries()) {
      const name = path.join(anchor, segment);
      let entry: fs.BigIntStats;
      try {
        entry = fs.lstatSync(name, { bigint: true });
      } catch (error) {
        if (i < createFromIndex || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        verifyCurrent();
        try { fs.mkdirSync(name, { mode: 0o700 }); }
        catch (mkdirError) { if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError; }
        entry = fs.lstatSync(name, { bigint: true });
      }
      if (!entry.isDirectory() || !entry.ino) throw Error('Directory is redirected');
      const flags = fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY;
      const fd = fs.openSync(name, fs.constants.O_RDONLY | flags);
      fds.push(fd);
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isDirectory() || stat.dev !== entry.dev || stat.ino !== entry.ino) throw Error('Directory changed');
      leafParentStat = prevStat;
      leafStat = stat;
      prevStat = stat;
      identity = stat.dev + ':' + stat.ino;
      anchor = process.platform === 'darwin' ? `/.vol/${stat.dev}/${stat.ino}` : `/proc/self/fd/${fd}`;
      const live = fs.statSync(anchor, { bigint: true });
      if (live.dev !== stat.dev || live.ino !== stat.ino) throw Error('Directory changed');
      if (resolved.mode === 'approved') {
        if (i === configuredSegmentIndex) {
          if (!sameFile(stat, resolved.resolution.configuredPhysicalStat)) throw Error('Directory changed');
          verifyCurrent();
          matchedConfiguredRoot = true;
        }
        if (i === probeSegmentIndex) {
          if (!sameFile(stat, resolved.resolution.physicalStat)) throw Error('Directory changed');
          verifyCurrent();
          matchedProbe = true;
        }
        if (i >= createFromIndex) {
          advanceApprovedSegment(segment, `${stat.dev}:${toUint64StatId(stat.ino)}`);
        }
      } else if (parentState) {
        advanceApprovedSegment(segment, `${stat.dev}:${toUint64StatId(stat.ino)}`);
      }
    }
    if (!matchedConfiguredRoot || !matchedProbe) throw Error('Directory changed');
    verifyCurrent();
    if (!identity) {
      const stat = fs.statSync(volume, { bigint: true });
      leafParentStat = null;
      leafStat = stat;
      identity = stat.dev + ':' + stat.ino;
    }
    const birthtimeNs = leafStat?.birthtimeNs ?? 0n;
    const persistedIdentity = birthtimeNs > 0n ? `${identity}:${birthtimeNs}` : identity;
    const isVolumeRoot = leafStat ? isVolumeRootDirectory(candidate, leafStat, leafParentStat) : true;
    const candidateDir = { identity, persistedIdentity, birthtimeNs, isVolumeRoot };
    if (
      expectedIdentity !== undefined &&
      !matchesMaintenanceDirectoryIdentity(candidateDir, expectedIdentity, { allowPersistedDeviceDrift })
    ) {
      throw Error('Backup directory authorization changed');
    }
    const result: MaintenanceDirectory = {
      path: anchor,
      identity,
      persistedIdentity,
      birthtimeNs,
      isVolumeRoot,
      close() {
        approvedHandles.delete(result);
        close();
      },
    };
    if (currentApproved && currentLogical !== undefined) {
      approvedHandles.set(result, { logicalPath: currentLogical, resolution: currentApproved, verify: verifyCurrent });
    }
    return result;
  } catch (error) { close(); throw error; }
}

const darwinAnchor = new AsyncLocalStorage<{ anchor: string; logical: string }>();
export function withMaintenanceAnchor<T>(anchor: string, logical: string, run: () => T): T {
  return process.platform === 'darwin' ? darwinAnchor.run({ anchor, logical }, run) : run();
}

export async function realpathForContainment(name: string): Promise<string> {
  const context = darwinAnchor.getStore();
  if (!context || (name !== context.anchor && !name.startsWith(context.anchor + path.sep))) {
    return fs.promises.realpath(name);
  }
  const logical = path.join(context.logical, path.relative(context.anchor, name));
  const physical = await fs.promises.realpath(logical);
  const actual = await fs.promises.stat(name, { bigint: true });
  const expected = await fs.promises.stat(physical, { bigint: true });
  if (actual.dev !== expected.dev || actual.ino !== expected.ino) throw Error('Directory changed');
  return physical;
}
