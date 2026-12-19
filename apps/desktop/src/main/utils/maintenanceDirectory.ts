import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { resolveApprovedUserDataDirectory } from './approvedUserDataRoot.js';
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
  resolveApprovedRoot?: boolean;
}

interface ApprovedMaintenanceTarget {
  target: string;
  identity?: string;
  identityPath?: string;
  verify: () => void;
}

function approvedMaintenanceTarget(directory: string, resolveApprovedRoot: boolean): ApprovedMaintenanceTarget {
  if (!resolveApprovedRoot) return { target: path.resolve(directory), verify: () => undefined };
  const approved = resolveApprovedUserDataDirectory(directory);
  if (approved.status === 'invalidated') throw Error('Directory changed');
  if (approved.status !== 'approved') return { target: path.resolve(directory), verify: () => undefined };
  const physicalPath = approved.physicalPath;
  return {
    target: physicalPath,
    identity: approved.physicalIdentity,
    identityPath: approved.existingPhysicalPath,
    verify: () => {
      const live = resolveApprovedUserDataDirectory(directory);
      if (live.status !== 'approved' || live.physicalPath !== physicalPath) throw Error('Directory changed');
    },
  };
}

function verifiedMaintenanceDirectory(opened: MaintenanceDirectory, verify: () => void): MaintenanceDirectory {
  try {
    verify();
  } catch (error) {
    opened.close();
    throw error;
  }
  return opened;
}

export function openMaintenanceDirectory(directory: string, options: DirectoryOptions = {}): MaintenanceDirectory {
  const { createTail, parent, expectedIdentity } = options;
  if (!path.isAbsolute(directory)) throw Error('Absolute directory required');
  if (parent) {
    if (process.platform === 'win32') {
      return openWindowsMaintenanceDirectory(directory, createTail ?? 0, createTail !== undefined || expectedIdentity !== undefined, expectedIdentity, parent);
    }
    return openPosixMaintenanceDirectory(path.resolve(directory), createTail, parent);
  }
  const approved = approvedMaintenanceTarget(directory, options.resolveApprovedRoot !== false);
  const opened = process.platform === 'win32'
    ? openWindowsMaintenanceDirectory(approved.target, createTail ?? 0, createTail !== undefined || expectedIdentity !== undefined, expectedIdentity)
    : openPosixMaintenanceDirectory(approved.target, createTail, undefined, approved.identity, approved.identityPath);
  return verifiedMaintenanceDirectory(opened, approved.verify);
}

function openPosixMaintenanceDirectory(
  absolute: string,
  createTail?: number,
  parent?: MaintenanceDirectory,
  expectedIdentity?: string,
  expectedIdentityPath?: string,
): MaintenanceDirectory {
  if (process.platform === 'darwin' && /^\/(?:var|tmp|etc)(?:\/|$)/.test(absolute)) absolute = '/private' + absolute;
  const volume = path.parse(absolute).root;
  const segments = absolute.slice(volume.length).split(path.sep).filter(Boolean);
  const fds: number[] = [];
  const close = () => { for (const fd of fds.splice(0).reverse()) fs.closeSync(fd); };
  let anchor = parent?.path ?? volume;
  let plainPath = volume;
  let identity = '';
  try {
    for (const [i, segment] of segments.entries()) {
      const name = path.join(anchor, segment);
      plainPath = path.join(plainPath, segment);
      let entry: fs.BigIntStats;
      try {
        entry = fs.lstatSync(name, { bigint: true });
      } catch (error) {
        if (createTail === undefined || i < segments.length - createTail || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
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
      if (expectedIdentity !== undefined && plainPath === expectedIdentityPath && identity !== expectedIdentity) {
        throw Error('Directory changed');
      }
      anchor = process.platform === 'darwin' ? `/.vol/${stat.dev}/${stat.ino}` : `/proc/self/fd/${fd}`;
      const live = fs.statSync(anchor, { bigint: true });
      if (live.dev !== stat.dev || live.ino !== stat.ino) throw Error('Directory changed');
    }
    if (!identity) {
      const stat = fs.statSync(volume, { bigint: true });
      identity = stat.dev + ':' + stat.ino;
    }
    return { path: anchor, identity, close };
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
