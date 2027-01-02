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
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { renameSyncWithRetry, stageExclusiveFileSync } from './utils/atomicWriteFile.js';
import { resolveVerifiedWindowsPhysicalPath } from './windowsPhysicalPathCore.js';

const physicalPathIo = { lstatSync, realpathSync };
const VERSION_ID = /^[a-f0-9-]{36}$/i;
const LAUNCH_RECORD_FILE = /^[a-f0-9-]{36}\.json$/i;
const MAX_VERSION_JSON_BYTES = 256n * 1024n;

export const DISABLED_HOSTLESS_EXECUTABLE_SUFFIX = '.disabled-by-host';

export type CustomVersionHandoverState = 'allow' | 'reset-selection' | 'defer' | 'refuse';

export interface CustomVersionInspectionOptions {
  readonly isPidAlive?: (pid: number) => boolean;
  readonly currentPid?: number;
  readonly syncDirectory?: (directory: string, platform: NodeJS.Platform) => void;
  readonly onAfterSelectedWrite?: () => void;
}

export interface PreparedCustomVersionHandover {
  readonly ready: boolean;
  restoreIfAborted(): void;
}

export interface CustomVersionDisableOptions {
  readonly rename?: (from: string, to: string) => void;
  readonly onWarn?: (message: string, meta?: Record<string, unknown>) => void;
}

export interface DisabledCustomVersionReport {
  readonly disabled: string[];
  readonly alreadyDisabled: string[];
  readonly keptWithHost: string[];
  readonly failed: Array<{ id: string; reason: string }>;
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

function atomicReplaceSelectedJson(
  selectedPath: string,
  canonicalVersionsRoot: string,
  content: string,
  platform: NodeJS.Platform,
  syncDirectory: (directory: string, platform: NodeJS.Platform) => void,
): { replaced: boolean; synced: boolean } {
  const staged = stageExclusiveFileSync(selectedPath, content, 0o600);
  let replaced = false;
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
    replaced = true;
    syncDirectory(canonicalVersionsRoot, platform);
    return { replaced: true, synced: true };
  } catch {
    if (!replaced) {
      try {
        unlinkSync(staged);
      } catch {}
    }
    return { replaced, synced: false };
  }
}

function restoreSelectedJson(
  selectedPath: string,
  canonicalVersionsRoot: string,
  originalContent: string,
  platform: NodeJS.Platform,
  syncDirectory: (directory: string, platform: NodeJS.Platform) => void,
): void {
  try {
    const current = presentStat(selectedPath);
    if (
      !current ||
      !current.isFile() ||
      current.nlink !== 1n ||
      !verifyPhysicalEntry(selectedPath, 'file', platform) ||
      readFileSync(selectedPath, 'utf8') !== '{"id":"original"}\n'
    ) {
      return;
    }
    atomicReplaceSelectedJson(selectedPath, canonicalVersionsRoot, originalContent, platform, syncDirectory);
  } catch {}
}

function isContainedInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

function splitRuntimeRelativePath(raw: unknown): string[] | null {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0') || isAbsolute(raw)) return null;
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  if (parts.length < 2 || parts[0] !== 'runtime' || parts.some(part => part === '.' || part === '..')) {
    return null;
  }
  return parts;
}

function verifyDirectoryChainInside(
  root: string,
  directory: string,
  platform: NodeJS.Platform,
): string | null {
  if (!isContainedInside(root, directory)) return null;
  const rel = relative(root, directory);
  const parts = rel ? rel.split(sep).filter(Boolean) : [];
  let current = root;
  if (!verifyPhysicalEntry(current, 'directory', platform)) return null;
  for (const part of parts) {
    current = join(current, part);
    const stat = presentStat(current);
    if (!stat || !stat.isDirectory() || !verifyPhysicalEntry(current, 'directory', platform)) {
      return null;
    }
  }
  return current;
}

function stripDisabledSuffix(name: string): string {
  return name.endsWith(DISABLED_HOSTLESS_EXECUTABLE_SUFFIX)
    ? name.slice(0, -DISABLED_HOSTLESS_EXECUTABLE_SUFFIX.length)
    : name;
}

function findFallbackRuntimeTargets(
  runtimePath: string,
  platform: NodeJS.Platform,
): Array<{ executablePath: string; resourcesDir: string }> {
  const entries = safeReaddir(runtimePath);
  if (!entries) return [];
  const candidates: Array<{ executablePath: string; resourcesDir: string }> = [];
  const seen = new Set<string>();
  const add = (executablePath: string, resourcesDir: string) => {
    const key = `${executablePath}\0${resourcesDir}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ executablePath, resourcesDir });
  };

  for (const name of entries) {
    const entryPath = join(runtimePath, name);
    const stat = presentStat(entryPath);
    if (!stat) continue;
    if (platform === 'darwin' && stat.isDirectory() && name.endsWith('.app')) {
      const macosDir = join(entryPath, 'Contents', 'MacOS');
      const resourcesDir = join(entryPath, 'Contents', 'Resources');
      const appBase = name.slice(0, -'.app'.length);
      if (presentStat(join(macosDir, appBase)) || presentStat(join(macosDir, appBase + DISABLED_HOSTLESS_EXECUTABLE_SUFFIX))) {
        add(join(macosDir, appBase), resourcesDir);
      } else {
        const macEntries = safeReaddir(macosDir) ?? [];
        const regularBaseNames = new Set(
          macEntries
            .filter(entry => presentStat(join(macosDir, entry))?.isFile())
            .map(stripDisabledSuffix),
        );
        if (regularBaseNames.size === 1) {
          add(join(macosDir, [...regularBaseNames][0]), resourcesDir);
        }
      }
      continue;
    }
    if (platform === 'win32') {
      if (stat.isFile()) {
        const base = stripDisabledSuffix(name);
        if (base.toLowerCase().endsWith('.exe')) {
          add(join(runtimePath, base), join(runtimePath, 'resources'));
        }
      } else if (stat.isDirectory()) {
        const expected = `${name}.exe`;
        if (presentStat(join(entryPath, expected)) || presentStat(join(entryPath, expected + DISABLED_HOSTLESS_EXECUTABLE_SUFFIX))) {
          add(join(entryPath, expected), join(entryPath, 'resources'));
        }
      }
      continue;
    }
    if (platform === 'linux') {
      if (stat.isDirectory()) {
        for (const candidateName of [name, 'Cindy', 'cindy']) {
          if (
            presentStat(join(entryPath, candidateName)) ||
            presentStat(join(entryPath, candidateName + DISABLED_HOSTLESS_EXECUTABLE_SUFFIX))
          ) {
            add(join(entryPath, candidateName), join(entryPath, 'resources'));
            break;
          }
        }
      } else if (stat.isFile()) {
        const base = stripDisabledSuffix(name);
        if ((stat.mode & 0o111n) !== 0n || name.endsWith(DISABLED_HOSTLESS_EXECUTABLE_SUFFIX)) {
          add(join(runtimePath, base), join(runtimePath, 'resources'));
        }
      }
    }
  }
  return candidates;
}

function resolveVersionRuntimeTargets(
  versionPath: string,
  runtimePath: string,
  platform: NodeJS.Platform,
): { targets: Array<{ executablePath: string; resourcesDir: string }>; invalidManifest: boolean } {
  const manifestResult = readSmallRegularJson(join(versionPath, 'version.json'), platform);
  if (manifestResult.status === 'invalid') {
    return { targets: [], invalidManifest: true };
  }
  if (manifestResult.status === 'ok') {
    const execParts = splitRuntimeRelativePath(manifestResult.value.executable);
    const resParts = splitRuntimeRelativePath(manifestResult.value.resources);
    if (execParts && resParts) {
      return {
        targets: [
          {
            executablePath: join(versionPath, ...execParts),
            resourcesDir: join(versionPath, ...resParts),
          },
        ],
        invalidManifest: false,
      };
    }
    return { targets: [], invalidManifest: true };
  }
  return { targets: findFallbackRuntimeTargets(runtimePath, platform), invalidManifest: false };
}

function runtimeHasBundledHost(
  runtimePath: string,
  resourcesDir: string,
  platform: NodeJS.Platform,
): boolean {
  const verifiedResources = verifyDirectoryChainInside(runtimePath, resourcesDir, platform);
  if (!verifiedResources) return false;
  const hostDir = join(verifiedResources, 'cindy-host');
  const hostDirStat = presentStat(hostDir);
  if (!hostDirStat || !hostDirStat.isDirectory() || !verifyPhysicalEntry(hostDir, 'directory', platform)) {
    return false;
  }
  const releasePath = join(hostDir, 'release.json');
  const releaseStat = presentStat(releasePath);
  if (!releaseStat || !releaseStat.isFile() || releaseStat.nlink !== 1n) return false;
  return verifyPhysicalEntry(releasePath, 'file', platform) !== null;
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

export function prepareCustomVersionForHandoverWithRollback(
  source: string,
  platform: NodeJS.Platform = process.platform,
  options: CustomVersionInspectionOptions = {},
): PreparedCustomVersionHandover {
  const noop = () => {};
  const state = inspectCustomVersionHandoverState(source, platform, options);
  if (state === 'defer' || state === 'refuse') return { ready: false, restoreIfAborted: noop };
  if (state === 'allow') return { ready: true, restoreIfAborted: noop };

  const canonicalSource = verifyPhysicalEntry(source, 'directory', platform);
  if (!canonicalSource) return { ready: false, restoreIfAborted: noop };
  const canonicalVersionsRoot = verifyPhysicalEntry(join(canonicalSource, 'cindy-versions'), 'directory', platform);
  if (!canonicalVersionsRoot) return { ready: false, restoreIfAborted: noop };
  const selectedPath = join(canonicalVersionsRoot, 'selected.json');
  const existing = presentStat(selectedPath);
  if (!existing) {
    return {
      ready: inspectCustomVersionHandoverState(source, platform, options) === 'allow',
      restoreIfAborted: noop,
    };
  }
  if (
    !existing.isFile() ||
    existing.nlink !== 1n ||
    existing.size > MAX_VERSION_JSON_BYTES ||
    !verifyPhysicalEntry(selectedPath, 'file', platform)
  ) {
    return { ready: false, restoreIfAborted: noop };
  }

  let originalContent: string;
  try {
    originalContent = readFileSync(selectedPath, 'utf8');
  } catch (error) {
    if (isDisappearedError(error)) {
      return {
        ready: inspectCustomVersionHandoverState(source, platform, options) === 'allow',
        restoreIfAborted: noop,
      };
    }
    return { ready: false, restoreIfAborted: noop };
  }

  const syncDir = options.syncDirectory ?? syncPosixDirectory;
  const writeOutcome = atomicReplaceSelectedJson(
    selectedPath,
    canonicalVersionsRoot,
    '{"id":"original"}\n',
    platform,
    syncDir,
  );
  if (!writeOutcome.synced) {
    if (writeOutcome.replaced) {
      restoreSelectedJson(selectedPath, canonicalVersionsRoot, originalContent, platform, syncDir);
    }
    return { ready: false, restoreIfAborted: noop };
  }

  options.onAfterSelectedWrite?.();
  if (inspectCustomVersionHandoverState(source, platform, options) !== 'allow') {
    restoreSelectedJson(selectedPath, canonicalVersionsRoot, originalContent, platform, syncDir);
    return { ready: false, restoreIfAborted: noop };
  }

  let restored = false;
  return {
    ready: true,
    restoreIfAborted() {
      if (restored) return;
      restored = true;
      restoreSelectedJson(selectedPath, canonicalVersionsRoot, originalContent, platform, syncDir);
    },
  };
}

export function prepareCustomVersionForHandover(
  source: string,
  platform: NodeJS.Platform = process.platform,
  options: CustomVersionInspectionOptions = {},
): boolean {
  return prepareCustomVersionForHandoverWithRollback(source, platform, options).ready;
}

export function disableHostlessCustomVersions(
  source: string,
  platform: NodeJS.Platform = process.platform,
  options: CustomVersionDisableOptions = {},
): DisabledCustomVersionReport {
  const report: DisabledCustomVersionReport = {
    disabled: [],
    alreadyDisabled: [],
    keptWithHost: [],
    failed: [],
  };
  const warn = (message: string, meta?: Record<string, unknown>) => {
    options.onWarn?.(message, meta);
  };
  const canonicalSource = verifyPhysicalEntry(source, 'directory', platform);
  if (!canonicalSource) return report;
  const versionsRoot = join(canonicalSource, 'cindy-versions');
  if (!presentStat(versionsRoot)) return report;
  const canonicalVersionsRoot = verifyPhysicalEntry(versionsRoot, 'directory', platform);
  if (!canonicalVersionsRoot) {
    warn('Skipped disabling hostless custom versions because cindy-versions is not a physical directory');
    return report;
  }
  const versionsDir = join(canonicalVersionsRoot, 'versions');
  if (!presentStat(versionsDir)) return report;
  const canonicalVersionsDir = verifyPhysicalEntry(versionsDir, 'directory', platform);
  if (!canonicalVersionsDir) {
    warn('Skipped disabling hostless custom versions because cindy-versions/versions is not a physical directory');
    return report;
  }

  const renameFile = options.rename ?? ((from: string, to: string) => renameSyncWithRetry(from, to, platform === 'win32'));
  const entries = safeReaddir(canonicalVersionsDir) ?? [];

  for (const versionName of entries) {
    const versionPath = join(canonicalVersionsDir, versionName);
    const versionStat = presentStat(versionPath);
    if (!versionStat || !versionStat.isDirectory()) continue;
    const canonicalVersionPath = verifyPhysicalEntry(versionPath, 'directory', platform);
    if (!canonicalVersionPath) {
      report.failed.push({ id: versionName, reason: 'invalid-version-dir' });
      warn('Refused to inspect non-physical custom version directory', { id: versionName });
      continue;
    }
    const runtimePath = join(canonicalVersionPath, 'runtime');
    const runtimeStat = presentStat(runtimePath);
    if (!runtimeStat) continue;
    const canonicalRuntimePath = runtimeStat.isDirectory()
      ? verifyPhysicalEntry(runtimePath, 'directory', platform)
      : null;
    if (!canonicalRuntimePath) {
      report.failed.push({ id: versionName, reason: 'invalid-runtime-dir' });
      warn('Refused to inspect non-physical custom version runtime directory', { id: versionName });
      continue;
    }

    const resolved = resolveVersionRuntimeTargets(canonicalVersionPath, canonicalRuntimePath, platform);
    if (resolved.invalidManifest) {
      report.failed.push({ id: versionName, reason: 'invalid-version-manifest' });
      warn('Refused to disable custom version with invalid manifest', { id: versionName });
      continue;
    }

    for (const target of resolved.targets) {
      if (runtimeHasBundledHost(canonicalRuntimePath, target.resourcesDir, platform)) {
        report.keptWithHost.push(versionName);
        continue;
      }
      const verifiedParent = verifyDirectoryChainInside(
        canonicalRuntimePath,
        dirname(target.executablePath),
        platform,
      );
      if (!verifiedParent) {
        report.failed.push({ id: versionName, reason: 'invalid-executable-parent' });
        warn('Refused to disable custom version executable outside verified runtime tree', { id: versionName });
        continue;
      }
      const executablePath = join(verifiedParent, basename(target.executablePath));
      const disabledPath = executablePath + DISABLED_HOSTLESS_EXECUTABLE_SUFFIX;
      const execStat = presentStat(executablePath);
      const disabledStat = presentStat(disabledPath);

      if (!execStat) {
        if (
          disabledStat &&
          disabledStat.isFile() &&
          disabledStat.nlink === 1n &&
          verifyPhysicalEntry(disabledPath, 'file', platform)
        ) {
          report.alreadyDisabled.push(versionName);
        }
        continue;
      }
      if (!execStat.isFile() || execStat.nlink !== 1n || !verifyPhysicalEntry(executablePath, 'file', platform)) {
        report.failed.push({ id: versionName, reason: 'invalid-executable-file' });
        warn('Refused to disable symlinked or hardlinked custom version executable', { id: versionName });
        continue;
      }
      if (disabledStat) {
        report.failed.push({ id: versionName, reason: 'disabled-target-exists' });
        warn('Refused to overwrite existing disabled custom version executable target', { id: versionName });
        continue;
      }
      try {
        renameFile(executablePath, disabledPath);
        report.disabled.push(versionName);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        report.failed.push({ id: versionName, reason });
        warn('Failed to disable hostless custom version executable; will retry on next startup', {
          id: versionName,
          reason,
        });
      }
    }
  }

  return report;
}

export function listDisabledCustomVersionExecutables(
  source: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const results: string[] = [];
  const canonicalSource = verifyPhysicalEntry(source, 'directory', platform);
  if (!canonicalSource) return results;
  const canonicalVersionsDir = verifyPhysicalEntry(
    join(canonicalSource, 'cindy-versions', 'versions'),
    'directory',
    platform,
  );
  if (!canonicalVersionsDir) return results;

  for (const versionName of safeReaddir(canonicalVersionsDir) ?? []) {
    const versionPath = join(canonicalVersionsDir, versionName);
    const canonicalVersionPath = verifyPhysicalEntry(versionPath, 'directory', platform);
    if (!canonicalVersionPath) continue;
    const canonicalRuntimePath = verifyPhysicalEntry(join(canonicalVersionPath, 'runtime'), 'directory', platform);
    if (!canonicalRuntimePath) continue;
    const resolved = resolveVersionRuntimeTargets(canonicalVersionPath, canonicalRuntimePath, platform);
    if (resolved.invalidManifest) continue;
    for (const target of resolved.targets) {
      const verifiedParent = verifyDirectoryChainInside(
        canonicalRuntimePath,
        dirname(target.executablePath),
        platform,
      );
      if (!verifiedParent) continue;
      const executablePath = join(verifiedParent, basename(target.executablePath));
      const disabledPath = executablePath + DISABLED_HOSTLESS_EXECUTABLE_SUFFIX;
      const disabledStat = presentStat(disabledPath);
      if (
        disabledStat &&
        disabledStat.isFile() &&
        disabledStat.nlink === 1n &&
        verifyPhysicalEntry(disabledPath, 'file', platform)
      ) {
        results.push(executablePath);
      }
    }
  }
  return results;
}
