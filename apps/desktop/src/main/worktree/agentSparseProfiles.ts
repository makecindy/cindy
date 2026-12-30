import path from 'node:path';
import { resolveHandoffBaseRepo } from '../maker-ipc/handoffWorktree.js';
import { detectCwd } from './detectCwd.js';
import { get as getForSession, getAll as listAll } from './worktreeStoreCore.js';
import { listDetailedSparseProfiles } from './sparseProfiles.js';

export async function readAgentSparseProfiles(directory: string) {
  if (!path.isAbsolute(directory) || directory.includes('\0')) {
    return { ok: false as const, errorCode: 'INVALID_ARGS', message: 'repo_dir must be an absolute path.' };
  }
  const resolved = await resolveHandoffBaseRepo({
    detectCwd: cwd => detectCwd(cwd, { repairSafeDirectory: false }),
    getForSession,
    listAll,
  }, undefined, directory);
  if (!resolved.baseRepo) {
    return { ok: false as const, errorCode: 'WORKTREE_UNAVAILABLE', message: 'Could not resolve a Git repository for repo_dir.' };
  }
  return { ok: true as const, ...await listDetailedSparseProfiles(resolved.baseRepo) };
}
