export function workspacePathsEqual(left: string, right: string): boolean {
  return normalizeWorkspacePath(left) === normalizeWorkspacePath(right);
}

export function workspacePathMatchesQuery(workingDir: string, query: string): boolean {
  const trimmed = workingDir.trim();
  if (!trimmed) return false;
  const windows = isWindowsPath(trimmed);
  const path = windows ? trimmed.replaceAll('\\', '/') : trimmed;
  const needle = windows ? query.replaceAll('\\', '/') : query;
  return path.toLowerCase().includes(needle.toLowerCase());
}

function isWindowsPath(value: string): boolean {
  return /^[a-z]:[\\/]/i.test(value) || value.startsWith('\\\\') || value.startsWith('//');
}

function normalizeWorkspacePath(value: string): string {
  const trimmed = value.trim();
  const windows = isWindowsPath(trimmed);
  const path = windows ? trimmed.replaceAll('\\', '/').toLowerCase() : trimmed;
  let end = path.length;
  while (end > 1 && path[end - 1] === '/') {
    if (end === 3 && /^[a-z]:/i.test(path)) break;
    end -= 1;
  }
  return path.slice(0, end);
}
