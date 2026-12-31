import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export type ManagedCliKind = 'claude-code' | 'codex';

export const MANAGED_CLI_KINDS: readonly ManagedCliKind[] = ['claude-code', 'codex'];

const SETTINGS_FILE_NAME = 'disabled-engines.json';

const INSTALL_SUBDIRS: Record<ManagedCliKind, readonly string[]> = {
  'claude-code': ['claude-code'],
  codex: ['codex-package'],
};

const LEGACY_USER_DATA_SUBDIRS: Record<ManagedCliKind, readonly string[]> = {
  'claude-code': [],
  codex: ['codex'],
};

const DOWNLOAD_SUBDIR: Record<ManagedCliKind, string> = {
  'claude-code': 'claude',
  codex: 'codex',
};

export function isManagedCliKind(value: unknown): value is ManagedCliKind {
  return value === 'claude-code' || value === 'codex';
}

export function parseEnvDisabledEngines(envValue: string | undefined): Set<ManagedCliKind> {
  const result = new Set<ManagedCliKind>();
  if (!envValue) return result;
  for (const raw of envValue.split(',')) {
    const token = raw.trim().toLowerCase();
    if (isManagedCliKind(token)) result.add(token);
  }
  return result;
}

export function disabledEnginesFilePath(userDataDir: string): string {
  return path.join(userDataDir, SETTINGS_FILE_NAME);
}

function disabledEnginesFromSettings(raw: string): Set<ManagedCliKind> {
  const parsed = JSON.parse(raw) as { disabled?: unknown } | null;
  return new Set(Array.isArray(parsed?.disabled) ? parsed.disabled.filter(isManagedCliKind) : []);
}

function warnUnlessMissing(error: unknown): void {
  if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
    console.warn('Cannot read disabled managed CLI setting');
  }
}

export function readDisabledEnginesFile(userDataDir: string): Set<ManagedCliKind> {
  if (!userDataDir) return new Set();
  try {
    return disabledEnginesFromSettings(fs.readFileSync(disabledEnginesFilePath(userDataDir), 'utf8'));
  } catch (error) {
    warnUnlessMissing(error);
    return new Set();
  }
}

export async function readDisabledEnginesFileAsync(userDataDir: string): Promise<Set<ManagedCliKind>> {
  if (!userDataDir) return new Set();
  try {
    return disabledEnginesFromSettings(await fs.promises.readFile(disabledEnginesFilePath(userDataDir), 'utf8'));
  } catch (error) {
    warnUnlessMissing(error);
    return new Set();
  }
}

export function writeDisabledEnginesFile(
  userDataDir: string,
  disabled: Iterable<ManagedCliKind>,
): ManagedCliKind[] {
  const normalized = MANAGED_CLI_KINDS.filter((kind) => new Set(disabled).has(kind));
  fs.mkdirSync(userDataDir, { recursive: true });
  const target = disabledEnginesFilePath(userDataDir);
  const temp = `${target}.${randomUUID()}`;
  try {
    fs.writeFileSync(temp, JSON.stringify({ disabled: normalized }), { flag: 'wx' });
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return normalized;
}

export type ManagedCliCleanupTargetKind =
  | 'install'
  | 'legacy-install'
  | 'downloads'
  | 'linux-runtime'
  | 'custom-root';

export interface ManagedCliCleanupTarget {
  path: string;
  targetKind: Exclude<ManagedCliCleanupTargetKind, 'custom-root'>;
}

export interface ManagedCliCleanupFailure {
  path: string;
  targetKind: ManagedCliCleanupTargetKind;
  stage: 'stat' | 'remove' | 'ownership';
  code: string;
}

function errorCodeOf(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === 'string' && code.length > 0 ? code : 'UNKNOWN';
}

export function managedCliCleanupTargetEntries(
  kind: ManagedCliKind,
  roots: readonly string[],
  legacyRoots: readonly string[] = [],
): ManagedCliCleanupTarget[] {
  const seenRoots = new Set<string>();
  const legacyRootSet = new Set<string>();
  for (const rawLegacyRoot of legacyRoots) {
    if (!rawLegacyRoot || !path.isAbsolute(rawLegacyRoot)) continue;
    legacyRootSet.add(path.resolve(rawLegacyRoot));
  }
  const targets: ManagedCliCleanupTarget[] = [];
  for (const rawRoot of roots) {
    if (!rawRoot || !path.isAbsolute(rawRoot)) continue;
    const resolved = path.resolve(rawRoot);
    if (seenRoots.has(resolved)) continue;
    seenRoots.add(resolved);
    for (const subdir of INSTALL_SUBDIRS[kind]) {
      targets.push({
        path: path.join(resolved, subdir),
        targetKind: 'install',
      });
    }
    if (legacyRootSet.has(resolved)) {
      for (const legacySubdir of LEGACY_USER_DATA_SUBDIRS[kind]) {
        targets.push({
          path: path.join(resolved, legacySubdir),
          targetKind: 'legacy-install',
        });
      }
    }
    targets.push(
      {
        path: path.join(resolved, 'agent-binary-downloads', DOWNLOAD_SUBDIR[kind]),
        targetKind: 'downloads',
      },
      {
        path: path.join(resolved, 'agent-runtime', kind),
        targetKind: 'linux-runtime',
      },
    );
  }
  return targets;
}

export function managedCliCleanupTargets(
  kind: ManagedCliKind,
  roots: readonly string[],
  legacyRoots: readonly string[] = [],
): string[] {
  return managedCliCleanupTargetEntries(kind, roots, legacyRoots).map((entry) => entry.path);
}

export function hasManagedCliFilesOnDisk(
  kind: ManagedCliKind,
  roots: readonly string[],
  legacyRoots: readonly string[] = [],
): boolean {
  for (const entry of managedCliCleanupTargetEntries(kind, roots, legacyRoots)) {
    try {
      fs.lstatSync(entry.path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      return true;
    }
  }
  return false;
}

export async function removeManagedCliFiles(options: {
  kind: ManagedCliKind;
  roots: readonly string[];
  legacyRoots?: readonly string[];
  maxRetries?: number;
  retryDelayMs?: number;
}): Promise<{
  removedPaths: string[];
  failedPaths: string[];
  failures: ManagedCliCleanupFailure[];
}> {
  const targets = managedCliCleanupTargetEntries(options.kind, options.roots, options.legacyRoots);
  const maxRetries = options.maxRetries ?? 4;
  const retryDelay = options.retryDelayMs ?? 150;
  const removedPaths: string[] = [];
  const failedPaths: string[] = [];
  const failures: ManagedCliCleanupFailure[] = [];

  for (const entry of targets) {
    let exists = false;
    try {
      fs.lstatSync(entry.path);
      exists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      failedPaths.push(entry.path);
      failures.push({
        path: entry.path,
        targetKind: entry.targetKind,
        stage: 'stat',
        code: errorCodeOf(error),
      });
      continue;
    }
    if (!exists) continue;
    try {
      await fs.promises.rm(entry.path, { recursive: true, force: true, maxRetries, retryDelay });
      removedPaths.push(entry.path);
    } catch (error) {
      failedPaths.push(entry.path);
      failures.push({
        path: entry.path,
        targetKind: entry.targetKind,
        stage: 'remove',
        code: errorCodeOf(error),
      });
    }
  }

  return { removedPaths, failedPaths, failures };
}
