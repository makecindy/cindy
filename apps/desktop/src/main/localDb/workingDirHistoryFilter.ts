import path from 'node:path';

import type { DbClient } from './client/DbClient.js';
import { getDbClient } from './client/current.js';
import { dialogueWorkspaceRoots } from './dialogueWorkspace.js';
import { normalizeWorkingDirForStorage, workingDirComparisonKey, workingDirEquals } from '../../shared/workingDir.js';

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:\//;

const isWindowsDrivePath = (dir: string): boolean =>
  process.platform === 'win32' && WINDOWS_DRIVE_PATH_RE.test(dir);

export function historyWorkingDirKey(raw: string | null | undefined): string | null {
  const normalized = normalizeWorkingDirForStorage(raw);
  return normalized && isWindowsDrivePath(normalized)
    ? workingDirComparisonKey(normalized, { windows: true })
    : normalized;
}

export function normalizeHistoryWorkingDir(raw: string | null | undefined): string | null {
  return normalizeWorkingDirForStorage(raw);
}

export function escapeLikePattern(value: string): string {
  return value.replace(/[!%_]/g, (m) => `!${m}`);
}

export function managedDialogueRootLikePatterns(): string[] {
  return [...new Set(dialogueWorkspaceRoots().flatMap(managedRootLikePatterns))];
}

function managedRootLikePatterns(rawRoot: string): string[] {
  const patterns = new Set<string>([`${escapeLikePattern(rawRoot)}${path.sep}%`]);
  const normRoot = normalizeWorkingDirForStorage(rawRoot);
  if (normRoot) patterns.add(`${escapeLikePattern(normRoot)}/%`);
  patterns.add(`${escapeLikePattern(rawRoot.replace(/\\/g, '/'))}/%`);
  return [...patterns];
}

function isUnderManagedDialogueRoot(normalizedDir: string): boolean {
  const targetKey = historyWorkingDirKey(normalizedDir);
  if (!targetKey) return false;
  return dialogueWorkspaceRoots().some((root) => {
    const rootKey = historyWorkingDirKey(root);
    return !!rootKey && targetKey.startsWith(`${rootKey}/`);
  });
}

export async function resolveStoredWorkingDirCandidates(
  raw: string | null | undefined,
  readClient: () => DbClient = getDbClient,
): Promise<string[]> {
  const original = typeof raw === 'string' ? raw : '';
  const target = normalizeWorkingDirForStorage(original);
  if (!target) return [];

  if (isUnderManagedDialogueRoot(target)) {
    const probes = [...new Set([original, target])];
    const rows = await readClient().query<{ workingDir: string | null }>(
      `SELECT DISTINCT working_dir AS workingDir FROM sessions
        WHERE working_dir IN (${probes.map(() => '?').join(',')})`,
      probes,
    );
    return rows
      .map((row) => row.workingDir)
      .filter((stored): stored is string => typeof stored === 'string');
  }

  const exclusions = managedDialogueRootLikePatterns();
  const rows = await readClient().query<{ workingDir: string | null }>(
    `SELECT DISTINCT working_dir AS workingDir FROM sessions
      WHERE working_dir IS NOT NULL
        ${exclusions.map(() => "AND working_dir NOT LIKE ? ESCAPE '!'").join('\n        ')}`,
    exclusions,
  );
  const driveTarget = isWindowsDrivePath(target);
  const out = new Set<string>();
  for (const row of rows) {
    const stored = row.workingDir;
    if (typeof stored !== 'string') continue;
    const normalized = normalizeWorkingDirForStorage(stored);
    if (normalized && (driveTarget
      ? WINDOWS_DRIVE_PATH_RE.test(normalized) && workingDirEquals(normalized, target, { windows: true })
      : normalized === target)) {
      out.add(stored);
    }
  }
  return [...out];
}
