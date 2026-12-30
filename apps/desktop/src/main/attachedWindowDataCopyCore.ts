import { randomBytes } from 'node:crypto';
import {
  constants as fsConstants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import type { AttachedClientDataPlan } from './attachedClientDataCore.js';
import { recoveryFailure } from './handoverFailureCore.js';

export const WINDOW_DATA_ROOT_FILES = [
  'window-state.json',
  'right-sidebar-window-state.json',
  'sidebar-tab-window-state.json',
  'right-sidebar-window-settings.json',
  'voice-input-overlay-position.v1.json',
] as const;

export const WINDOWS_LOCAL_STATE_FILE = 'Local State';
export const WINDOW_DATA_LOCAL_STORAGE_DIR = 'Local Storage';
export const WINDOW_DATA_BROWSER_PARTITION_REL = path.join('Partitions', 'xdmaker-browser-app');

const SKIPPED_BROWSER_DIRS = new Set([
  'cache',
  'code cache',
  'gpucache',
  'dawngraphitecache',
  'dawnwebgpucache',
  'graphitedawncache',
  'grshadercache',
  'shadercache',
  'crashpad',
  'blob_storage',
  'service worker',
  'videodecodestats',
]);

const SKIPPED_FILES = new Set([
  'lock',
  'singletonlock',
  'singletonsocket',
  'singletoncookie',
  'devtoolsactiveport',
  'log',
  'log.old',
]);

const TRANSIENT_LOCK_CODES = new Set(['EBUSY', 'EACCES', 'EPERM']);
const DEFAULT_TRANSIENT_RETRY_DELAYS_MS = [50, 150] as const;
const CLOUD_GUEST_TRANSIENT_RETRY_DELAYS_MS = [50, 150, 350, 750] as const;
const ALLOWED_ERROR_CODE_RE = /^[A-Z0-9_]{1,32}$/;

export interface WindowDataCopyFsOps {
  copyFileSync: (src: string, dest: string, mode?: number) => void;
  renameSync: (oldPath: string, newPath: string) => void;
}

export type WindowDataCopyResult =
  | { readonly status: 'copied'; readonly copiedFiles: readonly string[]; readonly copiedDirs: readonly string[] }
  | { readonly status: 'skipped-existing' }
  | { readonly status: 'nothing-to-copy' };

export type WindowDataFailureChoice = 'retry' | 'skip' | 'abort';
export type WindowDataStartupOutcome = 'continue' | 'relaunch' | 'abort';

function isRegularFile(target: string): boolean {
  const stat = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  return Boolean(stat && stat.isFile() && !stat.isSymbolicLink());
}

function isRealDirectory(target: string): boolean {
  const stat = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  return Boolean(stat && stat.isDirectory() && !stat.isSymbolicLink());
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === 'EPERM';
  }
}

function parseTempDirPid(entryName: string, prefixes: readonly string[]): number | null {
  for (const prefix of prefixes) {
    if (!entryName.startsWith(prefix)) continue;
    const rest = entryName.slice(prefix.length);
    const match = /^(\d+)-/.exec(rest);
    return match ? Number(match[1]) : null;
  }
  return null;
}

function cleanupStaleTempDirs(parent: string, name: string): void {
  const prefixes = [`.${name}.copying-`, `.${name}.prompt-`];
  let entries;
  try {
    entries = readdirSync(parent, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!prefixes.some((prefix) => entry.name.startsWith(prefix))) continue;
    const pid = parseTempDirPid(entry.name, prefixes);
    if (pid !== null && isProcessAlive(pid)) continue;
    try {
      rmSync(path.join(parent, entry.name), { recursive: true, force: true });
    } catch {
    }
  }
}

function copyTree(
  srcDir: string,
  destDir: string,
  copyMode: number,
  skipDirs: ReadonlySet<string>,
  fsOps: WindowDataCopyFsOps,
): void {
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const stat = lstatSync(srcPath, { bigint: true });
    if (stat.isSymbolicLink()) continue;
    const lower = entry.name.toLowerCase();
    if (stat.isDirectory()) {
      if (skipDirs.has(lower)) continue;
      copyTree(srcPath, destPath, copyMode, skipDirs, fsOps);
    } else if (stat.isFile()) {
      if (SKIPPED_FILES.has(lower)) continue;
      fsOps.copyFileSync(srcPath, destPath, copyMode);
    }
  }
}

export function copyAttachedWindowDataOnce(
  plan: AttachedClientDataPlan,
  options: {
    platform?: NodeJS.Platform;
    fsOps?: Partial<WindowDataCopyFsOps>;
  } = {},
): WindowDataCopyResult {
  const platform = options.platform ?? process.platform;
  const fsOps: WindowDataCopyFsOps = {
    copyFileSync: options.fsOps?.copyFileSync ?? copyFileSync,
    renameSync: options.fsOps?.renameSync ?? renameSync,
  };
  const existing = lstatSync(plan.root, { bigint: true, throwIfNoEntry: false });
  if (existing) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) throw recoveryFailure('DIRECTORY');
    cleanupStaleTempDirs(plan.parent, plan.name);
    return { status: 'skipped-existing' };
  }

  cleanupStaleTempDirs(plan.parent, plan.name);

  const rootFiles = WINDOW_DATA_ROOT_FILES.filter((file) => isRegularFile(path.join(plan.profileDir, file)));
  const hasLocalState = platform === 'win32' && isRegularFile(path.join(plan.profileDir, WINDOWS_LOCAL_STATE_FILE));
  const hasLocalStorage = isRealDirectory(path.join(plan.profileDir, WINDOW_DATA_LOCAL_STORAGE_DIR));
  const hasBrowserPartition =
    isRealDirectory(path.join(plan.profileDir, 'Partitions'))
    && isRealDirectory(path.join(plan.profileDir, WINDOW_DATA_BROWSER_PARTITION_REL));

  if (rootFiles.length === 0 && !hasLocalState && !hasLocalStorage && !hasBrowserPartition) {
    return { status: 'nothing-to-copy' };
  }

  const copyMode = platform === 'darwin' ? fsConstants.COPYFILE_FICLONE : 0;
  const staging = path.join(plan.parent, `.${plan.name}.copying-${process.pid}-${randomBytes(6).toString('hex')}`);
  const stagingSession = path.join(staging, 'session');
  const copiedFiles: string[] = [];
  const copiedDirs: string[] = [];

  try {
    mkdirSync(staging, { mode: 0o700 });
    mkdirSync(stagingSession, { mode: 0o700 });
    mkdirSync(path.join(staging, 'Crashpad'), { mode: 0o700 });

    if (hasLocalState) {
      fsOps.copyFileSync(
        path.join(plan.profileDir, WINDOWS_LOCAL_STATE_FILE),
        path.join(stagingSession, WINDOWS_LOCAL_STATE_FILE),
        copyMode,
      );
      copiedFiles.push(path.join('session', WINDOWS_LOCAL_STATE_FILE));
    }

    for (const file of rootFiles) {
      fsOps.copyFileSync(path.join(plan.profileDir, file), path.join(staging, file), copyMode);
      copiedFiles.push(file);
    }

    if (hasLocalStorage) {
      copyTree(
        path.join(plan.profileDir, WINDOW_DATA_LOCAL_STORAGE_DIR),
        path.join(stagingSession, WINDOW_DATA_LOCAL_STORAGE_DIR),
        copyMode,
        new Set<string>(),
        fsOps,
      );
      copiedDirs.push(path.join('session', WINDOW_DATA_LOCAL_STORAGE_DIR));
    }

    if (hasBrowserPartition) {
      copyTree(
        path.join(plan.profileDir, WINDOW_DATA_BROWSER_PARTITION_REL),
        path.join(stagingSession, WINDOW_DATA_BROWSER_PARTITION_REL),
        copyMode,
        SKIPPED_BROWSER_DIRS,
        fsOps,
      );
      copiedDirs.push(path.join('session', WINDOW_DATA_BROWSER_PARTITION_REL));
    }

    try {
      fsOps.renameSync(staging, plan.root);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const after = lstatSync(plan.root, { bigint: true, throwIfNoEntry: false });
      if (after) {
        try {
          rmSync(staging, { recursive: true, force: true });
        } catch {
        }
        if (!after.isDirectory() || after.isSymbolicLink()) throw recoveryFailure('DIRECTORY');
        if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM' || code === 'EACCES') {
          return { status: 'skipped-existing' };
        }
      }
      throw error;
    }

    return { status: 'copied', copiedFiles, copiedDirs };
  } catch (error) {
    try {
      rmSync(staging, { recursive: true, force: true });
    } catch {
    }
    throw error;
  }
}

export function formatWindowDataCopyErrorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && ALLOWED_ERROR_CODE_RE.test(code) ? code : 'UNKNOWN';
}

export function stripHandoverResultArg(argv: readonly string[]): string[] {
  return argv.filter((arg) => !arg.startsWith('--profile-handover-result='));
}

function isTransientLockError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && TRANSIENT_LOCK_CODES.has(code);
}

export async function runAttachedWindowDataStartupCopy(input: {
  plan: AttachedClientDataPlan;
  platform?: NodeJS.Platform;
  isCloudGuest: () => boolean;
  onWarn: (message: string, error: unknown) => void;
  prepareDialog: () => Promise<() => void>;
  promptChoice: () => Promise<WindowDataFailureChoice>;
  createEmptyTarget: () => void;
  copy?: (plan: AttachedClientDataPlan) => WindowDataCopyResult;
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}): Promise<WindowDataStartupOutcome> {
  const copy = input.copy ?? ((plan) => copyAttachedWindowDataOnce(plan, { platform: input.platform }));
  const sleep = input.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const cloudGuest = input.isCloudGuest();
  const retryDelaysMs = input.retryDelaysMs ?? (cloudGuest ? CLOUD_GUEST_TRANSIENT_RETRY_DELAYS_MS : DEFAULT_TRANSIENT_RETRY_DELAYS_MS);

  let lastError: unknown;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    try {
      copy(input.plan);
      return 'continue';
    } catch (error) {
      if (error instanceof AdmissionError) throw error;
      lastError = error;
      if (attempt < retryDelaysMs.length && isTransientLockError(error)) {
        await sleep(retryDelaysMs[attempt]!);
        continue;
      }
      break;
    }
  }

  input.onWarn('attached window data copy failed', lastError);
  if (cloudGuest) return 'continue';

  const cleanupPromptDir = await input.prepareDialog();
  try {
    for (;;) {
      const choice = await input.promptChoice();
      if (choice === 'abort') return 'abort';
      if (choice === 'skip') {
        const existing = lstatSync(input.plan.root, { bigint: true, throwIfNoEntry: false });
        if (existing) {
          if (!existing.isDirectory() || existing.isSymbolicLink()) throw recoveryFailure('DIRECTORY');
          return 'relaunch';
        }
        input.createEmptyTarget();
        return 'relaunch';
      }
      try {
        copy(input.plan);
        return 'relaunch';
      } catch (retryError) {
        if (retryError instanceof AdmissionError) throw retryError;
        input.onWarn('attached window data copy retry failed', retryError);
      }
    }
  } finally {
    try {
      cleanupPromptDir();
    } catch {
    }
  }
}
