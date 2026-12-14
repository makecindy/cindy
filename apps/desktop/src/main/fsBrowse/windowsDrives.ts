import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import { createLogger } from '../logger.js';
import { listWin32LogicalDriveRoots } from '../utils/win32NativeProbe.js';

const log = createLogger('fsBrowse/windowsDrives');
const execFileAsync = promisify(execFile);

export interface FsBrowseDrive {
  name: string;
  path: string;
  current: boolean;
}

type DriveCommand = (
  file: string,
  args: string[],
  options: { encoding: 'utf8'; timeout: number; maxBuffer: number; windowsHide: boolean },
) => Promise<{ stdout: string }>;

const DRIVE_CACHE_TTL_MS = 30_000;
const DRIVE_COMMAND_TIMEOUT_MS = 5_000;

export function parseLogicalDriveRoots(stdout: string): string[] {
  const roots = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^([A-Za-z]):\\?$/.exec(line.trim());
    if (match) roots.add(`${match[1]!.toUpperCase()}:\\`);
  }
  return [...roots].sort();
}

function driveLetterRoot(root: string): string | null {
  const match = /^([A-Za-z]):[\\/]?$/.exec(root);
  return match ? `${match[1]!.toUpperCase()}:\\` : null;
}

export function buildDriveOptions(roots: readonly string[], resolvedPath: string): FsBrowseDrive[] {
  const currentRoot = path.win32.parse(resolvedPath).root;
  const currentDrive = driveLetterRoot(currentRoot);
  const driveRoots = new Set(roots);
  if (currentDrive) driveRoots.add(currentDrive);
  const drives: FsBrowseDrive[] = [...driveRoots].sort().map((root) => ({
    name: root.slice(0, 2),
    path: root,
    current: root === currentDrive,
  }));
  if (!currentDrive && currentRoot.startsWith('\\\\')) {
    drives.push({ name: currentRoot.replace(/[\\/]+$/, ''), path: currentRoot, current: true });
  }
  return drives;
}

type NativeDriveRootLister = () => string[] | null;

async function queryLogicalDriveRoots(
  listNativeDrives: NativeDriveRootLister,
  run: DriveCommand,
): Promise<string[]> {
  try {
    const nativeRoots = listNativeDrives();
    if (nativeRoots !== null) return nativeRoots;
  } catch (err) {
    log.warn('native logical drive lookup failed; falling back to PowerShell', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const powershell = path.win32.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  try {
    const { stdout } = await run(
      powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '[System.IO.Directory]::GetLogicalDrives()'],
      { encoding: 'utf8', timeout: DRIVE_COMMAND_TIMEOUT_MS, maxBuffer: 16 * 1024, windowsHide: true },
    );
    return parseLogicalDriveRoots(stdout);
  } catch (err) {
    log.warn('list logical drives failed; drive switching hidden', {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

export function createWindowsDriveRootLister(
  options: {
    run?: DriveCommand;
    now?: () => number;
    listNativeDrives?: NativeDriveRootLister;
  } = {},
): () => Promise<string[]> {
  const listNativeDrives = options.listNativeDrives ?? listWin32LogicalDriveRoots;
  const run = options.run ?? execFileAsync;
  const now = options.now ?? Date.now;
  let cached: { at: number; roots: string[] } | null = null;
  let inflight: Promise<string[]> | null = null;
  return () => {
    if (!cached || now() - cached.at >= DRIVE_CACHE_TTL_MS) {
      inflight ??= queryLogicalDriveRoots(listNativeDrives, run)
        .then((roots) => {
          cached = { at: now(), roots };
          return roots;
        })
        .finally(() => {
          inflight = null;
        });
    }
    return cached ? Promise.resolve(cached.roots) : inflight!;
  };
}

export const listWindowsDriveRoots = createWindowsDriveRootLister();
