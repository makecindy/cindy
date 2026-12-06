/** Compare actual workspace directories, without the worktree folding used by project groups. */
export function workspacePathsEqual(left: string, right: string): boolean {
  return normalizeWorkspacePath(left) === normalizeWorkspacePath(right);
}

/**
 * Whether a workspace path contains the search query.
 *
 * The path belongs to the remote host, so a Windows host path and the query the user
 * typed on the phone must agree on separators: `D:\work\client` has to match
 * `D:/work/client`. Only paths detected as Windows are normalized — a POSIX path may
 * legally contain a backslash in a file name.
 */
export function workspacePathMatchesQuery(workingDir: string, query: string): boolean {
  const trimmed = workingDir.trim();
  if (!trimmed) return false;
  const windows = isWindowsPath(trimmed);
  const path = windows ? trimmed.replaceAll('\\', '/') : trimmed;
  const needle = windows ? query.replaceAll('\\', '/') : query;
  // 路径身份与语言环境无关:土耳其语/阿塞拜疆语会把大写 I 折叠成点下加 ı,
  // 用 toLocaleLowerCase() 会让 `D:\Istanbul` 与 `d:/istanbul` 永远匹配不上。
  return path.toLowerCase().includes(needle.toLowerCase());
}

function isWindowsPath(value: string): boolean {
  // The path belongs to the remote host, not the phone's OS. POSIX backslashes are literal.
  return /^[a-z]:[\\/]/i.test(value) || value.startsWith('\\\\') || value.startsWith('//');
}

function normalizeWorkspacePath(value: string): string {
  const trimmed = value.trim();
  const windows = isWindowsPath(trimmed);
  const path = windows ? trimmed.replaceAll('\\', '/').toLowerCase() : trimmed;
  let end = path.length;
  while (end > 1 && path[end - 1] === '/') {
    // Keep drive roots absolute: D:/ is not the drive-relative D:.
    if (end === 3 && /^[a-z]:/i.test(path)) break;
    end -= 1;
  }
  return path.slice(0, end);
}
