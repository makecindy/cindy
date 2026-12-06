import fs from 'node:fs/promises';

/**
 * Check whether `dirPath` currently exists and resolves to a directory.
 *
 * Node's `child_process.spawn` / `execFile` reports an ambiguous `ENOENT`
 * (`syscall: 'spawn'`) when `cwd` does not exist or is not a directory,
 * indistinguishable from a missing `git` binary. Pre-flighting `fs.stat`
 * prevents doomed spawns while remaining immediately fresh if the directory
 * is recreated.
 */
export async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolve `dirPath` to its physical path only when it currently exists as a
 * directory. Returns `null` when missing, non-directory, broken symlink, or
 * inaccessible.
 */
export async function resolveExistingDirectory(
  dirPath: string,
  realpathFn: (p: string) => Promise<string> = (p) => fs.realpath(p),
): Promise<string | null> {
  try {
    const physical = await realpathFn(dirPath);
    const stat = await fs.stat(physical);
    return stat.isDirectory() ? physical : null;
  } catch {
    return null;
  }
}

export function currentPathEnv(): string {
  return process.platform === 'win32'
    ? (process.env.PATH ?? process.env.Path ?? '')
    : (process.env.PATH ?? '');
}

/**
 * Whether `PATH` resolves executables identically regardless of child `cwd`.
 *
 * - POSIX `execvp`: empty segments (`""`, leading/trailing/double `:`) and any
 *   non-`/` segment resolve relative to `cwd`.
 * - Windows `libuv` `search_path`: skips empty `;` segments (trailing `;` is
 *   common on Windows), while relative segments (`.`, `.\bin`), drive-relative
 *   segments (`\bin`, `C:bin`), or quoted empty/relative segments depend on
 *   `cwd` or its drive. Only drive-rooted and UNC entries are cwd-independent.
 */
export function isPathEnvCwdIndependent(
  pathEnv: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!pathEnv) return false;
  if (platform === 'win32') {
    let hasAbsoluteEntry = false;
    for (const rawSegment of pathEnv.split(';')) {
      if (rawSegment === '') continue;
      const unquoted = rawSegment.replace(/"/g, '');
      if (unquoted.length === 0) return false;
      const isDriveRooted = /^[a-zA-Z]:[\\/]/.test(unquoted);
      const isUncRooted = /^\\\\[^\\/]+[\\/][^\\/]+/.test(unquoted);
      if (!isDriveRooted && !isUncRooted) return false;
      hasAbsoluteEntry = true;
    }
    return hasAbsoluteEntry;
  }
  return pathEnv.split(':').every((segment) => segment.length > 0 && segment.startsWith('/'));
}
