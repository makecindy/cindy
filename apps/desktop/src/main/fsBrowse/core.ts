import { promises as fs, type Dirent } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { expandLocalHomeWorkingDir } from '../device-link/remote-workdir-guard.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { buildDriveOptions, listWindowsDriveRoots, type FsBrowseDrive } from './windowsDrives.js';

export type { FsBrowseDrive } from './windowsDrives.js';

export interface FsBrowseEntry {
  name: string;
  kind: 'dir' | 'symlink';
  path: string;
}
export interface FsListDirResult {
  resolvedPath: string;
  entries: FsBrowseEntry[];
  parent: string | null;
  drives?: FsBrowseDrive[];
  drivesPending?: boolean;
}
export interface FsListDirDeps {
  canonicalDirectory?: boolean;
  platform?: NodeJS.Platform;
  listDriveRoots?: () => Promise<string[]>;
}
export interface FsStatResult {
  kind: 'dir' | 'file' | 'missing';
  resolvedPath: string;
  mtimeMs?: number;
  birthtimeMs?: number;
}
export interface FsMkdirResult {
  resolvedPath: string;
}

export function expandHome(
  input: string,
  options?: {
    homeDir?: string;
    pathApi?: Pick<typeof path, 'resolve' | 'isAbsolute' | 'sep'>;
  },
): string {
  const pathApi = options?.pathApi ?? path;
  const home = options?.homeDir ?? os.homedir();
  const raw = pathApi.sep === '\\' ? (input ?? '').trim() : (input ?? '').trimStart();
  if (raw === '') return home;
  if (raw.trimEnd() === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) {
    const expanded = expandLocalHomeWorkingDir(raw, { homeDir: home, pathApi });
    if (!pathApi.isAbsolute(expanded)) {
      throwIpcError('INVALID_PARAMS', 'invalid home-relative path');
    }
    return expanded;
  }
  if (pathApi.isAbsolute(raw)) return pathApi.resolve(raw);
  return pathApi.resolve(home, raw);
}

const DRIVE_LIST_WAIT_MS = 1_500;
const DRIVE_WAIT_TIMEOUT = Symbol('drive-wait-timeout');

async function waitForDriveRoots(
  listDriveRoots: () => Promise<string[]>,
): Promise<{ roots: string[]; pending: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof DRIVE_WAIT_TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(DRIVE_WAIT_TIMEOUT), DRIVE_LIST_WAIT_MS);
  });
  try {
    const result = await Promise.race([listDriveRoots().catch(() => [] as string[]), expired]);
    if (result === DRIVE_WAIT_TIMEOUT) return { roots: [], pending: true };
    return { roots: result, pending: false };
  } finally {
    clearTimeout(timer);
  }
}

export async function listDir(rawPath: string, deps: FsListDirDeps = {}): Promise<FsListDirResult> {
  const input = expandHome(rawPath);
  let resolvedPath = input;
  const driveRoots = (deps.platform ?? process.platform) === 'win32'
    ? waitForDriveRoots(deps.listDriveRoots ?? listWindowsDriveRoots)
    : null;
  let dirents: Dirent[];
  try {
    if (deps.canonicalDirectory) resolvedPath = await fs.realpath(input);
    dirents = await fs.readdir(resolvedPath, { withFileTypes: true, encoding: 'utf8' });
  } catch (err) {
    throwIpcError('FS_BROWSE_FAILED', `list dir failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const entries: FsBrowseEntry[] = [];
  for (const d of dirents) {
    const childPath = path.join(resolvedPath, d.name);
    if (d.isDirectory()) {
      entries.push({ name: d.name, kind: 'dir', path: childPath });
    } else if (d.isSymbolicLink()) {
      try {
        const st = await fs.stat(childPath);
        if (st.isDirectory()) entries.push({ name: d.name, kind: 'symlink', path: childPath });
      } catch {
      }
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const parent = path.dirname(resolvedPath);
  const result: FsListDirResult = { resolvedPath, entries, parent: parent === resolvedPath ? null : parent };
  const driveWait = driveRoots ? await driveRoots : null;
  if (driveWait?.roots.length) result.drives = buildDriveOptions(driveWait.roots, resolvedPath);
  else if (driveWait?.pending) result.drivesPending = true;
  return result;
}

export async function statPath(rawPath: string, canonicalDirectory = false): Promise<FsStatResult> {
  const resolvedPath = expandHome(rawPath);
  try {
    const st = await fs.stat(resolvedPath);
    return st.isDirectory()
      ? { kind: 'dir', resolvedPath: canonicalDirectory ? await fs.realpath(resolvedPath) : resolvedPath }
      : { kind: 'file', resolvedPath, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { kind: 'missing', resolvedPath };
    }
    throwIpcError('FS_BROWSE_FAILED', `stat failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function mkdirP(rawPath: string): Promise<FsMkdirResult> {
  const resolvedPath = expandHome(rawPath);
  try {
    await fs.mkdir(resolvedPath, { recursive: true });
    return { resolvedPath };
  } catch (err) {
    throwIpcError('FS_BROWSE_FAILED', `mkdir failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
