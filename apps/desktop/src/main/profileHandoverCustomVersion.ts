import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { renameSyncWithRetry, stageExclusiveFileSync } from './utils/atomicWriteFile.js';
import { resolveVerifiedWindowsPhysicalPath } from './windowsPhysicalPathCore.js';

const physicalPathIo = { lstatSync, realpathSync };
const VERSION_ID = /^[a-f0-9-]{36}$/i;
const LAUNCH_RECORD_FILE = /^[a-f0-9-]{36}\.json$/i;
const MAX_VERSION_JSON_BYTES = 256n * 1024n;

export type CustomVersionHandoverState = 'allow' | 'reset-selection' | 'defer' | 'refuse';

export interface CustomVersionInspectionOptions {
  readonly isPidAlive?: (pid: number) => boolean;
  readonly currentPid?: number;
}

function defaultPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

function isPositivePid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isDisappearedError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function presentStat(filePath: string) {
  return lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
}

function verifyPhysicalEntry(
  targetPath: string,
  kind: 'file' | 'directory',
  platform: NodeJS.Platform,
): string | null {
  try {
    return resolveVerifiedWindowsPhysicalPath(physicalPathIo, targetPath, { kind, platform }).canonical;
  } catch {
    return null;
  }
}

function safeReaddir(directory: string): string[] | null {
  try {
    return readdirSync(directory).sort();
  } catch (error) {
    if (isDisappearedError(error)) return null;
    throw error;
  }
}

function readSmallRegularJson(
  filePath: string,
  platform: NodeJS.Platform,
): { status: 'missing' } | { status: 'invalid' } | { status: 'malformed' } | { status: 'ok'; value: Record<string, unknown> } {
  const stat = presentStat(filePath);
  if (!stat) return { status: 'missing' };
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > MAX_VERSION_JSON_BYTES || !verifyPhysicalEntry(filePath, 'file', platform)) {
    return { status: 'invalid' };
  }
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    if (isDisappearedError(error)) return { status: 'missing' };
    return { status: 'invalid' };
  }
  if (Buffer.byteLength(raw, 'utf8') > Number(MAX_VERSION_JSON_BYTES)) {
    return { status: 'invalid' };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 'malformed' };
    }
    return { status: 'ok', value: parsed as Record<string, unknown> };
  } catch {
    return { status: 'malformed' };
  }
}

function validateRegularTree(directory: string, platform: NodeJS.Platform): boolean {
  const entries = safeReaddir(directory);
  if (entries === null) return true;
  for (const name of entries) {
    const childPath = join(directory, name);
    const stat = presentStat(childPath);
    if (!stat) continue;
    if (stat.isFile()) {
      if (stat.nlink !== 1n || !verifyPhysicalEntry(childPath, 'file', platform)) return false;
      continue;
    }
    if (!stat.isDirectory() || !verifyPhysicalEntry(childPath, 'directory', platform)) return false;
    if (!validateRegularTree(childPath, platform)) return false;
  }
  return true;
}

function validateVersionsDirectory(versionsDir: string, platform: NodeJS.Platform): boolean {
  if (!verifyPhysicalEntry(versionsDir, 'directory', platform)) return false;
  const versions = safeReaddir(versionsDir);
  if (versions === null) return true;
  for (const versionName of versions) {
    const versionPath = join(versionsDir, versionName);
    const versionStat = presentStat(versionPath);
    if (!versionStat) continue;
    if (versionStat.isFile()) {
      if (versionStat.nlink !== 1n || !verifyPhysicalEntry(versionPath, 'file', platform)) return false;
      continue;
    }
    if (!versionStat.isDirectory() || !verifyPhysicalEntry(versionPath, 'directory', platform)) return false;
    const entries = safeReaddir(versionPath);
    if (entries === null) continue;
    for (const entryName of entries) {
      const entryPath = join(versionPath, entryName);
      const entryStat = presentStat(entryPath);
      if (!entryStat) continue;
      if (entryStat.isFile()) {
        if (entryStat.nlink !== 1n || !verifyPhysicalEntry(entryPath, 'file', platform)) return false;
        continue;
      }
      if (!entryStat.isDirectory() || !verifyPhysicalEntry(entryPath, 'directory', platform)) return false;
      if (entryName !== 'runtime' && !validateRegularTree(entryPath, platform)) return false;
    }
  }
  return true;
}

function hasLiveLaunchProcess(
  launch: Record<string, unknown>,
  isPidAlive: (pid: number) => boolean,
): boolean {
  if (launch.state !== 'pending' && launch.state !== 'starting') return false;
  for (const field of ['parentPid', 'helperPid', 'claimedPid'] as const) {
    const pid = launch[field];
    if (isPositivePid(pid) && isPidAlive(pid)) return true;
  }
  return false;
}

function syncPosixDirectory(directory: string, platform: NodeJS.Platform): void {
  if (platform === 'win32' || process.platform === 'win32') return;
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function inspectCustomVersionHandoverState(
  source: string,
  platform: NodeJS.Platform = process.platform,
  options: CustomVersionInspectionOptions = {},
): CustomVersionHandoverState {
  const canonicalSource = verifyPhysicalEntry(source, 'directory', platform);
  if (!canonicalSource) return 'refuse';
  const versionsRoot = join(canonicalSource, 'cindy-versions');
  const rootStat = presentStat(versionsRoot);
  if (!rootStat) return 'allow';
  if (!rootStat.isDirectory()) return 'refuse';
  const canonicalVersionsRoot = verifyPhysicalEntry(versionsRoot, 'directory', platform);
  if (!canonicalVersionsRoot) return 'refuse';

  const isPidAlive = options.isPidAlive ?? defaultPidAlive;
  const currentPid = options.currentPid ?? process.pid;

  const rootEntries = safeReaddir(canonicalVersionsRoot);
  if (rootEntries === null) return 'allow';

  for (const name of rootEntries) {
    const entryPath = join(canonicalVersionsRoot, name);
    const stat = presentStat(entryPath);
    if (!stat) continue;
    if (name === 'versions') {
      if (!stat.isDirectory() || !validateVersionsDirectory(entryPath, platform)) return 'refuse';
      continue;
    }
    if (name === 'launches') {
      if (!stat.isDirectory() || !verifyPhysicalEntry(entryPath, 'directory', platform)) return 'refuse';
      const launchFiles = safeReaddir(entryPath);
      if (launchFiles === null) continue;
      for (const launchName of launchFiles) {
        const launchPath = join(entryPath, launchName);
        const launchStat = presentStat(launchPath);
        if (!launchStat) continue;
        if (!launchStat.isFile() || launchStat.nlink !== 1n || !verifyPhysicalEntry(launchPath, 'file', platform)) {
          return 'refuse';
        }
      }
      continue;
    }
    if (stat.isFile()) {
      if (stat.nlink !== 1n || !verifyPhysicalEntry(entryPath, 'file', platform)) return 'refuse';
      continue;
    }
    if (!stat.isDirectory() || !verifyPhysicalEntry(entryPath, 'directory', platform)) return 'refuse';
    if (!validateRegularTree(entryPath, platform)) return 'refuse';
  }

  const pendingResult = readSmallRegularJson(join(canonicalVersionsRoot, 'pending.json'), platform);
  if (pendingResult.status === 'invalid') return 'refuse';
  if (pendingResult.status === 'ok') {
    const pendingPid = pendingResult.value.pid;
    const pendingId = pendingResult.value.id;
    if (isPositivePid(pendingPid) && isPidAlive(pendingPid)) {
      if (typeof pendingId === 'string' && VERSION_ID.test(pendingId)) {
        const launchResult = readSmallRegularJson(join(canonicalVersionsRoot, 'launches', `${pendingId}.json`), platform);
        if (launchResult.status === 'invalid') return 'refuse';
        if (
          launchResult.status === 'missing' ||
          launchResult.status === 'malformed' ||
          launchResult.value.state === 'pending' ||
          launchResult.value.state === 'starting'
        ) {
          return 'defer';
        }
      } else {
        return 'defer';
      }
    }
  }

  const launchesDir = join(canonicalVersionsRoot, 'launches');
  const launchEntries = safeReaddir(launchesDir);
  if (launchEntries !== null) {
    for (const launchName of launchEntries) {
      if (!LAUNCH_RECORD_FILE.test(launchName)) continue;
      const launchResult = readSmallRegularJson(join(launchesDir, launchName), platform);
      if (launchResult.status === 'invalid') return 'refuse';
      if (launchResult.status === 'ok' && hasLiveLaunchProcess(launchResult.value, isPidAlive)) {
        return 'defer';
      }
    }
  }

  const activeResult = readSmallRegularJson(join(canonicalVersionsRoot, 'active.json'), platform);
  if (activeResult.status === 'invalid') return 'refuse';
  if (activeResult.status === 'ok') {
    const activePid = activeResult.value.pid;
    const activeId = activeResult.value.id;
    if (
      typeof activeId === 'string' &&
      activeId !== 'original' &&
      isPositivePid(activePid) &&
      activePid !== currentPid &&
      isPidAlive(activePid)
    ) {
      return 'defer';
    }
  }

  const selectedResult = readSmallRegularJson(join(canonicalVersionsRoot, 'selected.json'), platform);
  if (selectedResult.status === 'invalid') return 'refuse';
  if (selectedResult.status === 'missing') return 'allow';
  if (selectedResult.status === 'ok' && selectedResult.value.id === 'original') return 'allow';
  return 'reset-selection';
}

const RESET_SELECTION_CONTENT = '{"id":"original"}\n';

function replaceSelectedFile(
  selectedPath: string,
  canonicalVersionsRoot: string,
  content: string,
  platform: NodeJS.Platform,
): void {
  const staged = stageExclusiveFileSync(selectedPath, content, 0o600);
  try {
    renameSyncWithRetry(staged, selectedPath, platform === 'win32', () => {
      const current = presentStat(selectedPath);
      if (
        current &&
        (!current.isFile() || current.nlink !== 1n || !verifyPhysicalEntry(selectedPath, 'file', platform))
      ) {
        throw new Error('HANDOVER_UNVERIFIED');
      }
    });
    syncPosixDirectory(canonicalVersionsRoot, platform);
  } catch (error) {
    try {
      unlinkSync(staged);
    } catch {}
    throw error;
  }
}

function restoreSelectionIfStillReset(
  selectedPath: string,
  canonicalVersionsRoot: string,
  previousSelection: string,
  platform: NodeJS.Platform,
): void {
  try {
    if (readFileSync(selectedPath, 'utf8') !== RESET_SELECTION_CONTENT) return;
    replaceSelectedFile(selectedPath, canonicalVersionsRoot, previousSelection, platform);
  } catch {}
}

export function prepareCustomVersionForHandover(
  source: string,
  platform: NodeJS.Platform = process.platform,
  options: CustomVersionInspectionOptions = {},
): boolean {
  const state = inspectCustomVersionHandoverState(source, platform, options);
  if (state === 'defer' || state === 'refuse') return false;
  if (state === 'allow') return true;

  const canonicalSource = verifyPhysicalEntry(source, 'directory', platform);
  if (!canonicalSource) return false;
  const canonicalVersionsRoot = verifyPhysicalEntry(join(canonicalSource, 'cindy-versions'), 'directory', platform);
  if (!canonicalVersionsRoot) return false;
  const selectedPath = join(canonicalVersionsRoot, 'selected.json');
  const existing = presentStat(selectedPath);
  if (!existing) return inspectCustomVersionHandoverState(source, platform, options) === 'allow';
  if (!existing.isFile() || existing.nlink !== 1n || !verifyPhysicalEntry(selectedPath, 'file', platform)) {
    return false;
  }

  let previousSelection: string;
  try {
    previousSelection = readFileSync(selectedPath, 'utf8');
  } catch {
    return false;
  }

  try {
    replaceSelectedFile(selectedPath, canonicalVersionsRoot, RESET_SELECTION_CONTENT, platform);
  } catch {
    restoreSelectionIfStillReset(selectedPath, canonicalVersionsRoot, previousSelection, platform);
    return false;
  }
  if (inspectCustomVersionHandoverState(source, platform, options) === 'allow') return true;
  restoreSelectionIfStillReset(selectedPath, canonicalVersionsRoot, previousSelection, platform);
  return false;
}
