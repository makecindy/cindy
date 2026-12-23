import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { resolveApprovedUserDataRoot, type ApprovedUserDataRootResolution } from './approvedUserDataRoot.js';
import { toUint64StatId } from './pinnedDirectory.js';
import { openWindowsMaintenanceDirectory } from './windowsMaintenanceDirectory.js';

export interface MaintenanceDirectory {
  path: string;
  identity: string;
  close(): void;
}

interface DirectoryOptions {
  createTail?: number;
  parent?: MaintenanceDirectory;
  expectedIdentity?: string;
}

type ApprovedResolution = Extract<ApprovedUserDataRootResolution, { status: 'approved' }>;
const approvedVerifiers = new WeakMap<MaintenanceDirectory, () => void>();

function sameFile(a: fs.BigIntStats | undefined, b: fs.BigIntStats | undefined): boolean {
  return Boolean(a && b && a.ino !== 0n && b.ino !== 0n && a.dev === b.dev && toUint64StatId(a.ino) === toUint64StatId(b.ino));
}

function sameApprovedResolution(before: ApprovedResolution, after: ApprovedUserDataRootResolution): boolean {
  return after.status === 'approved'
    && after.configuredPath === before.configuredPath
    && after.configuredPhysicalPath === before.configuredPhysicalPath
    && sameFile(after.configuredPhysicalStat, before.configuredPhysicalStat)
    && after.physicalPath === before.physicalPath
    && sameFile(after.physicalStat, before.physicalStat)
    && sameFile(after.logicalStat, before.logicalStat);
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
  const { createTail, parent, expectedIdentity } = options;
  if (!path.isAbsolute(directory)) throw Error('Absolute directory required');
  const candidate = parent ? directory : path.resolve(directory);
  const verifyParent = parent ? approvedVerifiers.get(parent) : undefined;
  verifyParent?.();
  const resolved = parent ? { mode: 'not-approved' as const } : resolveApprovedForMaintenance(candidate, createTail);
  const assertApprovedCurrent = resolved.mode === 'approved'
    ? () => {
      if (!sameApprovedResolution(resolved.resolution, resolveApprovedUserDataRoot(resolved.probe))) {
        throw Error('Directory changed');
      }
    }
    : undefined;
  const verifier = assertApprovedCurrent ?? verifyParent;
  if (process.platform === 'win32') {
    const result = openWindowsMaintenanceDirectory(
      candidate,
      createTail ?? 0, createTail !== undefined || expectedIdentity !== undefined, expectedIdentity, parent,
      resolved.mode === 'approved' && assertApprovedCurrent
        ? {
          configuredPhysicalPath: resolved.resolution.configuredPhysicalPath,
          configuredPhysicalStat: resolved.resolution.configuredPhysicalStat,
          physicalPath: resolved.resolution.physicalPath,
          physicalStat: resolved.resolution.physicalStat,
          missingSegments: resolved.missingSegments,
          assertCurrent: assertApprovedCurrent,
        }
        : undefined,
      verifyParent,
    );
    if (verifier) {
      const originalClose = result.close;
      result.close = () => {
        approvedVerifiers.delete(result);
        originalClose();
      };
      approvedVerifiers.set(result, verifier);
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
  try {
    verifier?.();
    if (resolved.mode === 'approved' && configuredSegmentIndex === -1) {
      const rootStat = fs.statSync(volume, { bigint: true });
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
        verifier?.();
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
      identity = stat.dev + ':' + stat.ino;
      anchor = process.platform === 'darwin' ? `/.vol/${stat.dev}/${stat.ino}` : `/proc/self/fd/${fd}`;
      const live = fs.statSync(anchor, { bigint: true });
      if (live.dev !== stat.dev || live.ino !== stat.ino) throw Error('Directory changed');
      if (resolved.mode === 'approved') {
        if (i === configuredSegmentIndex) {
          if (!sameFile(stat, resolved.resolution.configuredPhysicalStat)) throw Error('Directory changed');
          assertApprovedCurrent?.();
          matchedConfiguredRoot = true;
        }
        if (i === probeSegmentIndex) {
          if (!sameFile(stat, resolved.resolution.physicalStat)) throw Error('Directory changed');
          assertApprovedCurrent?.();
          matchedProbe = true;
        }
      }
    }
    if (!matchedConfiguredRoot || !matchedProbe) throw Error('Directory changed');
    verifier?.();
    if (!identity) {
      const stat = fs.statSync(volume, { bigint: true });
      identity = stat.dev + ':' + stat.ino;
    }
    if (expectedIdentity !== undefined && identity !== expectedIdentity) {
      throw Error('Backup directory authorization changed');
    }
    const result: MaintenanceDirectory = {
      path: anchor,
      identity,
      close() {
        approvedVerifiers.delete(result);
        close();
      },
    };
    if (verifier) approvedVerifiers.set(result, verifier);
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
