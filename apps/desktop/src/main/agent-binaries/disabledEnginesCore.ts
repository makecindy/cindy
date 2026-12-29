import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export type ManagedCliKind = 'claude-code' | 'codex';

export const MANAGED_CLI_KINDS: readonly ManagedCliKind[] = ['claude-code', 'codex'];

const SETTINGS_FILE_NAME = 'disabled-engines.json';

const INSTALL_SUBDIRS: Record<ManagedCliKind, readonly string[]> = {
  'claude-code': ['claude-code'],
  codex: ['codex-package', 'codex'],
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

export function readDisabledEnginesFile(userDataDir: string): Set<ManagedCliKind> {
  const result = new Set<ManagedCliKind>();
  if (!userDataDir) return result;
  try {
    const parsed = JSON.parse(fs.readFileSync(disabledEnginesFilePath(userDataDir), 'utf8')) as {
      disabled?: unknown;
    };
    if (!Array.isArray(parsed?.disabled)) return result;
    for (const item of parsed.disabled) {
      if (isManagedCliKind(item)) result.add(item);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn('Cannot read disabled managed CLI setting');
    }
  }
  return result;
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

export function managedCliCleanupTargets(
  kind: ManagedCliKind,
  roots: readonly string[],
): string[] {
  const seenRoots = new Set<string>();
  const targets: string[] = [];
  for (const rawRoot of roots) {
    if (!rawRoot || !path.isAbsolute(rawRoot)) continue;
    const resolved = path.resolve(rawRoot);
    if (seenRoots.has(resolved)) continue;
    seenRoots.add(resolved);
    targets.push(
      ...INSTALL_SUBDIRS[kind].map((subdir) => path.join(resolved, subdir)),
      path.join(resolved, 'agent-binary-downloads', DOWNLOAD_SUBDIR[kind]),
      path.join(resolved, 'agent-runtime', kind),
    );
  }
  return targets;
}

export async function removeManagedCliFiles(options: {
  kind: ManagedCliKind;
  roots: readonly string[];
  maxRetries?: number;
  retryDelayMs?: number;
}): Promise<{ removedPaths: string[]; failedPaths: string[] }> {
  const targets = managedCliCleanupTargets(options.kind, options.roots);
  const maxRetries = options.maxRetries ?? 4;
  const retryDelay = options.retryDelayMs ?? 150;
  const removedPaths: string[] = [];
  const failedPaths: string[] = [];

  for (const target of targets) {
    let exists = false;
    try {
      fs.lstatSync(target);
      exists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      failedPaths.push(target);
      continue;
    }
    if (!exists) continue;
    try {
      await fs.promises.rm(target, { recursive: true, force: true, maxRetries, retryDelay });
      removedPaths.push(target);
    } catch {
      failedPaths.push(target);
    }
  }

  return { removedPaths, failedPaths };
}
