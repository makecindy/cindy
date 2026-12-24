import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

async function isPlainFixtureTree(entry: string, depth: number): Promise<boolean> {
  const stat = await lstat(entry);
  if (stat.isFile()) return stat.nlink === 1;
  if (!stat.isDirectory() || depth === 0) return false;
  for (const name of await readdir(entry)) {
    if (!await isPlainFixtureTree(path.join(entry, name), depth - 1)) return false;
  }
  return true;
}

export async function validateImportFixtureHome(home: string): Promise<string | undefined> {
  if (!path.isAbsolute(home)) return undefined;
  try {
    const resolved = await realpath(home);
    if (path.relative(home, resolved) || !(await lstat(home)).isDirectory()) return undefined;
    const claude = path.join(resolved, '.claude');
    const codex = path.join(resolved, '.codex');
    if (!(await lstat(claude)).isDirectory() || !(await lstat(codex)).isDirectory()) return undefined;
    const projects = path.join(claude, 'projects');
    if (!(await lstat(projects)).isDirectory() || !await isPlainFixtureTree(projects, 6)) return undefined;
    for (const name of await readdir(codex)) {
      const entry = path.join(codex, name);
      if (name === 'sessions' || name === 'archived_sessions') {
        if (!(await lstat(entry)).isDirectory() || !await isPlainFixtureTree(entry, 7)) return undefined;
      } else if (name === '.codex-global-state.json' || name === 'session_index.jsonl' || /^state_\d+\.sqlite(?:-shm|-wal|-journal)?$/.test(name)) {
        const stat = await lstat(entry);
        if (!stat.isFile() || stat.nlink !== 1) return undefined;
      }
    }
    return resolved;
  } catch {
    return undefined;
  }
}
