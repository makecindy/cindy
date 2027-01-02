import fs from 'node:fs';
import path from 'node:path';

import type { DbClient } from './client/DbClient.js';
import { getDbClient } from './client/current.js';
import { dialogueWorkspaceRoots } from './dialogueWorkspace.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:\//;

const isWindowsDrivePath = (dir: string): boolean =>
  process.platform === 'win32' && WINDOWS_DRIVE_PATH_RE.test(dir);

export const windowsWorkingDirIo = {
  realpath: (candidate: string): Promise<string> => fs.promises.realpath(candidate),
};

type WindowsWorkingDirProbe =
  | { kind: 'existing'; canonical: string }
  | { kind: 'missing' }
  | { kind: 'unknown' };

async function probeWindowsWorkingDir(normalized: string): Promise<WindowsWorkingDirProbe> {
  try {
    const canonical = normalizeWorkingDirForStorage(await windowsWorkingDirIo.realpath(normalized));
    return { kind: 'existing', canonical: canonical ?? normalized };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'unknown' };
  }
}

export function historyWorkingDirKey(raw: string | null | undefined): string | null {
  const normalized = normalizeWorkingDirForStorage(raw);
  return normalized && isWindowsDrivePath(normalized)
    ? normalized.replace(/[^/]+/g, (segment) => `${segment.toLowerCase()}\0${segment.toUpperCase()}`)
    : normalized;
}

export async function historyWorkingDirGroupKey(raw: string | null | undefined): Promise<string | null> {
  const normalized = normalizeWorkingDirForStorage(raw);
  if (!normalized) return null;
  if (!isWindowsDrivePath(normalized)) return normalized;
  const probe = await probeWindowsWorkingDir(normalized);
  return probe.kind === 'existing'
    ? `existing:${probe.canonical}`
    : `case-folded:${historyWorkingDirKey(normalized) ?? normalized}`;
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
  const targetKey = historyWorkingDirKey(target);
  const out = new Set<string>();
  const foldedMatches = rows
    .map((row) => row.workingDir)
    .filter((stored): stored is string => typeof stored === 'string' && historyWorkingDirKey(stored) === targetKey);
  if (!isWindowsDrivePath(target)) {
    for (const stored of foldedMatches) {
      if (normalizeWorkingDirForStorage(stored) === target) out.add(stored);
    }
    return [...out];
  }
  const targetProbe = await probeWindowsWorkingDir(target);
  for (const stored of foldedMatches) {
    const normalized = normalizeWorkingDirForStorage(stored);
    if (!normalized) continue;
    if (normalized === target) {
      out.add(stored);
      continue;
    }
    if (targetProbe.kind === 'unknown') {
      out.add(stored);
      continue;
    }
    const storedProbe = await probeWindowsWorkingDir(normalized);
    if (storedProbe.kind === 'unknown') {
      out.add(stored);
      continue;
    }
    if (targetProbe.kind === 'existing' && storedProbe.kind === 'existing') {
      if (storedProbe.canonical === targetProbe.canonical) out.add(stored);
      continue;
    }
    if (targetProbe.kind === 'missing' && storedProbe.kind === 'missing') out.add(stored);
  }
  return [...out];
}
