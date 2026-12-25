import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ControlResult } from '@cindy/mcps';
import { dialogueWorkspaceRoots } from './dialogue-workspace-settings.js';
import { normalizeRecentWorkdirPath } from './localDb/ipc/recentWorkdirsCore.js';
const fail = (errorCode: string, message: string) => ({ ok: false as const, errorCode, message });

export function validateLocalProjectDirectory(
  workingDir: string,
): ControlResult<{ workingDir: string }, string> {
  if (!path.isAbsolute(workingDir) || workingDir.includes('\0')) {
    return fail('INVALID_ARGS', 'working_dir must be an absolute local directory path.');
  }
  if (process.platform !== 'win32' && workingDir.includes('\\')) {
    return fail(
      'INVALID_ARGS',
      'Cindy project paths cannot contain literal backslashes on this platform.',
    );
  }
  const directory = normalizeRecentWorkdirPath(path.normalize(workingDir));
  return directory
    ? { ok: true, workingDir: directory }
    : fail('INVALID_ARGS', 'Managed task worktrees cannot be registered as separate projects.');
}

function isWithinDirectory(directory: string, root: string): boolean {
  const relative = path.relative(root, directory);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

export async function validateExistingLocalProjectDirectory(workingDir: string) {
  const roots = dialogueWorkspaceRoots();
  if (roots.some((root) => isWithinDirectory(workingDir, root))) {
    return fail('INVALID_ARGS', 'Managed dialogue workspaces cannot be registered as projects.');
  }
  if (!(await stat(workingDir)).isDirectory())
    return fail('NOT_A_DIRECTORY', 'working_dir is not a directory.');
  const physicalDirectory = await realpath(workingDir);
  for (const root of roots) {
    const physicalRoot = await realpath(root).catch((error: NodeJS.ErrnoException) => {
      if (typeof error.code === 'string') return root;
      throw error;
    });
    if (isWithinDirectory(physicalDirectory, physicalRoot)) {
      return fail('INVALID_ARGS', 'Managed dialogue workspaces cannot be registered as projects.');
    }
  }
  return validateLocalProjectDirectory(physicalDirectory);
}
