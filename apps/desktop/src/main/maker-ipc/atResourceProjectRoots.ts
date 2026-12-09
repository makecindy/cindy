import { listRegisteredProjectPaths } from '../localDb/ipc/recentWorkdirsCore.js';
import { listAllowedSkillhubProjectRoots } from '../skillhub/allowedProjectRoots.js';

export async function listAtResourceProjectRoots(): Promise<string[]> {
  const [projects, worktrees] = await Promise.all([listRegisteredProjectPaths(), listAllowedSkillhubProjectRoots()]);
  return [...projects, ...worktrees];
}
