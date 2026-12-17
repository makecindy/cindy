import { LIBRARY_READ_ROOT } from '@cindy/maker-core';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import { createLogger } from '../logger.js';

const log = createLogger('extra-dirs-validator');

export const EXTRA_DIRS_MAX = 10;

export const LIBRARY_EXTRA_DIR_SLOT_PREFIX = 'cindy-library:';

export function isLibraryExtraDirSlot(dir: string): boolean {
  return dir.startsWith(LIBRARY_EXTRA_DIR_SLOT_PREFIX);
}

export function libraryExtraDirSlot(root: string): string {
  return `${LIBRARY_EXTRA_DIR_SLOT_PREFIX}${root}`;
}

export function libraryRootFromSlot(dir: string): string {
  return isLibraryExtraDirSlot(dir) ? dir.slice(LIBRARY_EXTRA_DIR_SLOT_PREFIX.length) : dir;
}

export function splitExtraDirSlots(dirs: readonly string[]): { user: string[]; library: string[] } {
  const user: string[] = [];
  const library: string[] = [];
  for (const dir of dirs) {
    if (isLibraryExtraDirSlot(dir)) library.push(dir);
    else user.push(dir);
  }
  return { user, library };
}

export function replaceUserExtraDirs(requested: readonly string[], persisted: readonly string[]): string[] {
  const user = requested.filter(dir => typeof dir === 'string' && !isLibraryExtraDirSlot(dir.trim()));
  return [...user, ...splitExtraDirSlots(persisted).library];
}

export function extraDirsForRuntime(dirs: readonly string[]): string[] {
  return dirs.map((dir) => libraryRootFromSlot(dir));
}

export function libraryRootForRuntime(dirs: readonly string[]): string | null {
  const slots = dirs.filter(isLibraryExtraDirSlot);
  return slots.length === 1 ? libraryRootFromSlot(slots[0]) : null;
}

export function directoryGrantsForRuntime(dirs: readonly string[]) {
  return { extraDirs: extraDirsForRuntime(dirs), [LIBRARY_READ_ROOT]: libraryRootForRuntime(dirs) };
}

export function nextLibraryExtraDirs(current: readonly string[], root: string | null): string[] {
  const { user } = splitExtraDirSlots(current);
  return root ? [...user, libraryExtraDirSlot(root)] : user;
}

export async function excludeDirectoryGrantConflictsWithSlots(
  candidates: readonly string[],
  blocked: readonly string[],
  inherited: readonly string[] = [],
): Promise<string[]> {
  const runtimeAccepted = await excludeDirectoryGrantConflicts(
    extraDirsForRuntime(candidates),
    extraDirsForRuntime(blocked),
    undefined,
    extraDirsForRuntime(inherited),
  );
  const accepted = new Set(runtimeAccepted);
  const requested = inherited.length ? [...new Set([...candidates, ...inherited])] : candidates;
  return requested.filter((dir) => accepted.has(libraryRootFromSlot(dir)));
}

export interface ValidateResult {
  valid: string[];
  rejected: Array<{ path: string; reason: ValidateRejectReason }>;
}

export type ValidateRejectReason =
  | 'empty'
  | 'not-absolute'
  | 'not-exist'
  | 'not-dir'
  | 'redundant-subdir'
  | 'over-limit';

function isSelfOrSubdir(candidate: string, base: string): boolean {
  const rel = path.relative(base, candidate);
  if (rel === '' || rel === '.') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`)) return false;
  if (path.isAbsolute(rel)) return false;
  return true;
}

export async function validateExtraDirs(
  rawDirs: string[] | undefined | null,
  workingDir: string | undefined | null,
  statDirectory: (dir: string) => Promise<{ isDirectory(): boolean }> = fs.stat,
): Promise<ValidateResult> {
  const valid: string[] = [];
  const rejected: ValidateResult['rejected'] = [];

  if (!Array.isArray(rawDirs) || rawDirs.length === 0) {
    return { valid, rejected };
  }

  const seen = new Set<string>();
  const wd = workingDir && workingDir.trim() ? workingDir : null;

  for (const raw of rawDirs) {
    if (typeof raw !== 'string') {
      rejected.push({ path: String(raw), reason: 'empty' });
      continue;
    }
    const dir = raw.trim();
    if (!dir) {
      rejected.push({ path: raw, reason: 'empty' });
      continue;
    }

    const librarySlot = isLibraryExtraDirSlot(dir);
    const root = librarySlot ? dir.slice(LIBRARY_EXTRA_DIR_SLOT_PREFIX.length) : dir;

    if (!path.isAbsolute(root)) {
      rejected.push({ path: dir, reason: 'not-absolute' });
      continue;
    }

    if (seen.has(dir)) continue;

    let stat;
    try {
      stat = await statDirectory(root);
    } catch {
      rejected.push({ path: dir, reason: 'not-exist' });
      continue;
    }
    if (!stat.isDirectory()) {
      rejected.push({ path: dir, reason: 'not-dir' });
      continue;
    }

    if (wd && isSelfOrSubdir(root, wd)) {
      rejected.push({ path: dir, reason: 'redundant-subdir' });
      continue;
    }

    const userCount = valid.filter((entry) => !isLibraryExtraDirSlot(entry)).length;
    if (!librarySlot && userCount >= EXTRA_DIRS_MAX) {
      rejected.push({ path: dir, reason: 'over-limit' });
      continue;
    }

    seen.add(dir);
    valid.push(dir);
  }

  if (rejected.length > 0) {
    log.debug('validateExtraDirs filtered', {
      kept: valid.length,
      rejectedCount: rejected.length,
      reasons: rejected.map((r) => r.reason),
    });
  }

  return { valid, rejected };
}

async function canonicalDirectoryKey(dir: string): Promise<string> {
  try {
    return await fs.realpath(dir);
  } catch {
    return path.resolve(dir);
  }
}

export async function excludeDirectoryGrantConflicts(
  candidates: readonly string[],
  blocked: readonly string[],
  resolvePath?: (dir: string) => Promise<string>,
  inherited: readonly string[] = [],
): Promise<string[]> {
  if (!candidates.length && !inherited.length) return [];
  const canonical = (dir: string) => resolvePath
    ? resolvePath(dir).catch(() => null)
    : canonicalDirectoryKey(dir);
  const blockedKeys = await Promise.all(blocked.map(canonical));
  if (blockedKeys.some((key) => key === null)) return [];
  const validateSource = async (source: readonly string[]) => {
    const accepted: Array<{ path: string; key: string }> = [];
    for (const candidate of source) {
      const candidateKey = await canonical(candidate);
      if (candidateKey === null) continue;
      const overlaps = (key: string | null) => key !== null &&
        (isSelfOrSubdir(candidateKey, key) || isSelfOrSubdir(key, candidateKey));
      if (blockedKeys.some(overlaps) || accepted.some(dir => overlaps(dir.key))) continue;
      accepted.push({ path: candidate, key: candidateKey });
    }
    return accepted;
  };
  const [taskRoots, projectRoots] = await Promise.all([validateSource(candidates), validateSource(inherited)]);
  const additional = taskRoots.filter(task => !projectRoots.some(project => isSelfOrSubdir(task.key, project.key)));
  return [...additional, ...projectRoots].map(dir => dir.path);
}

export async function validateSessionDirectoryGrants(
  axis: 'extraDirs' | 'writableDirs', requested: string[], workDir: string | null | undefined,
): Promise<ValidateResult> {
  if (axis !== 'extraDirs') {
    return validateExtraDirs(requested, workDir);
  }
  const { user, library } = splitExtraDirSlots(requested);
  const userResult = await validateExtraDirs(user, workDir);
  const libraryValid: string[] = [];
  const libraryRejected: ValidateResult['rejected'] = [];
  for (const slot of library) {
    const root = libraryRootFromSlot(slot);
    const checked = await validateExtraDirs([root], workDir);
    if (checked.valid.length === 1) libraryValid.push(libraryExtraDirSlot(checked.valid[0]));
    else libraryRejected.push(...checked.rejected);
  }
  return {
    valid: [...userResult.valid, ...libraryValid],
    rejected: [...userResult.rejected, ...libraryRejected],
  };
}
