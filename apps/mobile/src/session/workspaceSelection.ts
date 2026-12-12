export function workspacePathsEqual(left: string, right: string): boolean {
  return normalizeWorkspacePath(left) === normalizeWorkspacePath(right);
}

function normalizeWorkspacePath(value: string): string {
  const trimmed = value.trim();
  const windows = /^[a-z]:[\\/]/i.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('//');
  const path = windows ? trimmed.replaceAll('\\', '/').toLowerCase() : trimmed;
  let end = path.length;
  while (end > 1 && path[end - 1] === '/') {
    if (end === 3 && /^[a-z]:/i.test(path)) break;
    end -= 1;
  }
  return path.slice(0, end);
}
