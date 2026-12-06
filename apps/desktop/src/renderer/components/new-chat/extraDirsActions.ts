/**
 * 引用目录(extra dirs)增删逻辑 —— 从旧 ExtraDirsButton 菜单中抽出,供统一
 * composer 建议面板的「添加目录…」动作与目录列表行复用。
 *
 * 校验:选中路径与 workingDir 重叠时:子目录静默去重;父目录弹 confirm。
 * main 端 extraDirsValidator.ts 兜底 — 这里只做 UX 预判。
 */

import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { createLogger } from '@/lib/logger';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir';

const log = createLogger('ExtraDirsActions');

/** 与 main 端 EXTRA_DIRS_MAX 保持一致;UI 满了 disable 添加入口。 */
export const MAX_EXTRA_DIRS = 10;

/** 与 main library 槽前缀对齐:系统项不占用户 10 名额。 */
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

/**
 * 比较用形态：保留根目录(`/`、`D:/`，否则根会被比成空串、认不出它是任何目录的上级)；
 * Windows 盘符 / UNC 路径不区分大小写，与 Main recent_workdirs 的身份口径一致。
 */
function normalizedPathForComparison(raw: string | null | undefined): string | null {
  const normalized = normalizeWorkingDirForStorage(raw);
  if (!normalized) return null;
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith('//')
    ? normalized.toLowerCase()
    : normalized;
}

/**
 * 判断 candidate 是否是 base 自身或子目录(简单字符串前缀,跨平台够用 —— main 端
 * extraDirsValidator 用 path.relative 做权威判定)。
 */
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

/** candidate 是 base 父目录或祖先(反过来:base 是 candidate 的子目录)。 */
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

/** 取目录名做行内显示;空回 '/' 。 */
export function extraDirBasename(p: string): string {
  const normalized = normalizeWorkingDirForStorage(p) ?? '';
  // Storage normalization converts Windows separators and preserves literal POSIX backslashes.
  const withoutTrailingSlash = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
  return withoutTrailingSlash.slice(withoutTrailingSlash.lastIndexOf('/') + 1) || '/';
}

export interface PickAndAddExtraDirOptions {
  extraDirs: readonly string[];
  /** 另一授权组中的目录；用于总上限与跨组去重。 */
  otherDirs?: readonly string[];
  workingDir?: string | null;
  /** 本机可写目录由 Main picker 绑定到当前任务；只读引用目录不传。 */
  writableGrantScope?: string;
  onChange: (next: string[]) => void | Promise<void>;
  /** ConfirmDialogProvider 的 confirm(父目录警告)。 */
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

/**
 * 「添加目录」最近列表里可以直接加的目录：去掉已不在磁盘上的、已添加的(含另一授权组)，
 * 以及当前工作目录自身 / 子目录(加了也会被忽略)与上级目录(范围过大，走系统选择器并二次确认)。
 */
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
  /** recent_workdirs 里原样保存的路径；Main 只认这个形态。 */
  path: string;
  writableDirs: readonly string[];
  /** 另一授权组中的目录；用于总上限。 */
  otherDirs?: readonly string[];
  writableGrantScope: string;
  onChange: (next: string[]) => void | Promise<void>;
}

/**
 * 把最近项目目录加为可写目录：先由 Main 核对它在最近列表里并签发任务授权，再保存。
 * 授权失败直接抛出(调用方展示)，不保存。
 */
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

/**
 * 打开系统目录选择器并把结果并入 extraDirs(带 UX 预判)。
 * 上限判断由调用方负责(达到 MAX_EXTRA_DIRS 时入口应 disabled)。
 * 返回是否真的加入了目录：取消选择、重复、被忽略或父目录确认被拒都返回 false。
 */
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

  // UX 预判: 完全重复 / 是 workingDir 子目录 → 静默忽略(main validator 也会兜)。
  if (hasExtraDir([...extraDirs, ...otherDirs], normalizedPicked)) return false;
  if (workingDir && isSelfOrSubdir(normalizedPicked, workingDir)) {
    log.debug('add: silently skipped (subdir of workingDir)', {
      picked: normalizedPicked,
      workingDir,
    });
    return false;
  }

  // 父目录 / 祖先警告 — 通过则继续。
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
