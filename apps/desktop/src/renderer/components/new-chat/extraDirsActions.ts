import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { createLogger } from '@/lib/logger';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir';

const log = createLogger('ExtraDirsActions');

export const MAX_EXTRA_DIRS = 10;

export const LIBRARY_EXTRA_DIR_SLOT_PREFIX = 'cindy-library:';

export function isLibraryExtraDirSlot(dir: string): boolean {
  return dir.startsWith(LIBRARY_EXTRA_DIR_SLOT_PREFIX);
}

export function extraDirDisplayLabel(dir: string, libraryLabel: string): string {
  return isLibraryExtraDirSlot(dir) ? libraryLabel : extraDirBasename(dir);
}

export function partitionExtraDirs(dirs: readonly string[]): {
  system: string[];
  user: string[];
} {
  const system: string[] = [];
  const user: string[] = [];
  for (const dir of dirs) {
    if (isLibraryExtraDirSlot(dir)) system.push(dir);
    else user.push(dir);
  }
  return { system, user };
}

export function countUserExtraDirs(dirs: readonly string[]): number {
  return dirs.filter((dir) => !isLibraryExtraDirSlot(dir)).length;
}

function normalizedPathForComparison(raw: string | null | undefined): string | null {
  const normalized = normalizeWorkingDirForStorage(raw);
  if (!normalized) return null;
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith('//')
    ? normalized.toLowerCase()
    : normalized;
}

function isSelfOrSubdir(candidate: string, base: string): boolean {
  const c = normalizedPathForComparison(candidate);
  const b = normalizedPathForComparison(base);
  if (!c || !b) return false;
  if (c === b) return true;
  return c.startsWith(b.endsWith('/') ? b : `${b}/`);
}

function isSameStoragePath(a: string, b: string): boolean {
  const normalizedA = normalizedPathForComparison(a);
  const normalizedB = normalizedPathForComparison(b);
  return !!normalizedA && !!normalizedB && normalizedA === normalizedB;
}

function hasExtraDir(extraDirs: readonly string[], candidate: string): boolean {
  return extraDirs.some((existing) => isSameStoragePath(existing, candidate));
}

function isParentOrAncestor(candidate: string, base: string): boolean {
  const c = normalizedPathForComparison(candidate);
  const b = normalizedPathForComparison(base);
  if (!c || !b || c === b) return false;
  return isSelfOrSubdir(b, c);
}

export const __extraDirsPathOverlapForTesting = {
  hasExtraDir,
  isParentOrAncestor,
  isSelfOrSubdir,
};

export function extraDirBasename(p: string): string {
  const normalized = normalizeWorkingDirForStorage(p) ?? '';
  // Storage normalization converts Windows separators and preserves literal POSIX backslashes.
  const withoutTrailingSlash = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
  return withoutTrailingSlash.slice(withoutTrailingSlash.lastIndexOf('/') + 1) || '/';
}

export interface PickAndAddExtraDirOptions {
  extraDirs: readonly string[];
  otherDirs?: readonly string[];
  workingDir?: string | null;
  writableGrantScope?: string;
  onChange: (next: string[]) => void | Promise<void>;
  confirm: (opts: {
    title: string;
    description: string;
    confirmText: string;
    cancelText: string;
  }) => Promise<boolean>;
  parentDirectoryConfirm: {
    title: string;
    description: (path: string) => string;
    confirmText: string;
    cancelText: string;
  };
}

export function selectableRecentExtraDirs<T extends { path: string; missing?: boolean }>(
  options: readonly T[],
  { addedDirs, workingDir }: { addedDirs: readonly string[]; workingDir?: string | null },
): T[] {
  return options.filter(
    (option) =>
      !option.missing &&
      !isTeammateProjectPath(option.path) &&
      !hasExtraDir(addedDirs, option.path) &&
      !(
        workingDir &&
        (isSelfOrSubdir(option.path, workingDir) || isParentOrAncestor(option.path, workingDir))
      ),
  );
}

export interface AddRecentWritableDirOptions {
  path: string;
  writableDirs: readonly string[];
  otherDirs?: readonly string[];
  writableGrantScope: string;
  onChange: (next: string[]) => void | Promise<void>;
}

export async function addRecentWritableDir({
  path,
  writableDirs,
  otherDirs = [],
  writableGrantScope,
  onChange,
}: AddRecentWritableDirOptions): Promise<void> {
  if (countUserExtraDirs(writableDirs) + countUserExtraDirs(otherDirs) >= MAX_EXTRA_DIRS) return;
  const normalized = normalizeWorkingDirForStorage(path);
  if (!normalized || hasExtraDir([...writableDirs, ...otherDirs], normalized)) return;
  await window.electronAPI.dialog.authorizeRecentWritableDirectory({
    directory: path,
    writableGrantScope,
  });
  await onChange([...writableDirs, normalized]);
}

export async function pickAndAddExtraDir({
  extraDirs,
  otherDirs = [],
  workingDir,
  writableGrantScope,
  onChange,
  confirm,
  parentDirectoryConfirm,
}: PickAndAddExtraDirOptions): Promise<boolean> {
  if (countUserExtraDirs(extraDirs) + countUserExtraDirs(otherDirs) >= MAX_EXTRA_DIRS) return false;
  let picked: string | null = null;
  try {
    const r = await window.electronAPI.dialog.showOpenDirectory(
      writableGrantScope ? { writableGrantScope } : {},
    );
    picked = r?.success ? r.path : null;
  } catch (e) {
    log.warn('showOpenDirectory failed', { error: String(e) });
    return false;
  }
  const normalizedPicked = normalizeWorkingDirForStorage(picked);
  if (!normalizedPicked) return false;

  if (hasExtraDir([...extraDirs, ...otherDirs], normalizedPicked)) return false;
  if (workingDir && isSelfOrSubdir(normalizedPicked, workingDir)) {
    log.debug('add: silently skipped (subdir of workingDir)', {
      picked: normalizedPicked,
      workingDir,
    });
    return false;
  }

  if (workingDir && isParentOrAncestor(normalizedPicked, workingDir)) {
    const ok = await confirm({
      title: parentDirectoryConfirm.title,
      description: parentDirectoryConfirm.description(normalizedPicked),
      confirmText: parentDirectoryConfirm.confirmText,
      cancelText: parentDirectoryConfirm.cancelText,
    });
    if (!ok) return false;
  }

  await onChange([...extraDirs, normalizedPicked]);
  return true;
}
