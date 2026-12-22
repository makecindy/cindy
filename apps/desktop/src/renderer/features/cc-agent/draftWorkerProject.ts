import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import type { GitContextSnapshot } from '@/lib/gitContext.types';
import { pluginEnableStateFor } from '@/lib/makerTransport';
import type { DetectCwdResp } from '@/lib/worktree.types';
import { getManagedWorktreeBasePath } from '../../../shared/managedWorktreePaths';
import type { WorkerProjectContext, WorkerProjectInfo } from '../../../shared/orca-worker-project';
import { normalizeWorkingDirForProjectSettings, workingDirEquals } from '../../../shared/workingDir';

export interface DraftWorkerLeadProject {
  workingDir?: string | null;
  worktreePath?: string;
  projects: readonly FolderPickerOption[];
}

export async function readDraftWorkerProject(directory: string, explicit = false): Promise<WorkerProjectInfo> {
  const empty: WorkerProjectInfo = { directory, exists: !directory, baseRepo: null, branch: null, dirty: false, isWorktree: false };
  if (!directory) return empty;
  const api = window.electronAPI;
  const absolute = api.platform === 'win32' ? /^(?:[a-z]:[\\/]|[\\/]{1,2})/i : /^\//;
  if (!absolute.test(directory) || directory.length > 4096 || directory.includes('\0')) return empty;
  const stat = await api.fsBrowse.statPath(directory);
  if (stat.kind !== 'dir') return empty;
  if (explicit) {
    const policy = await pluginEnableStateFor(null, 'collab', normalizeWorkingDirForProjectSettings(directory) ?? directory, 'project');
    if (!policy.effectiveEnabled) throw new Error('Collaboration is disabled for the selected Worker directory');
  }
  const git = await api.worktreeDetectCwd({ cwd: directory }) as DetectCwdResp;
  if (!git.isGitRepo || !git.repoRoot) return { ...empty, exists: true };
  const detached = !git.currentBranch ? (await api.gitContext.get(directory) as GitContextSnapshot).head : null;
  const detachedSha = detached?.kind === 'detached' ? detached.shortSha : null;
  return {
    ...empty,
    exists: true,
    baseRepo: getManagedWorktreeBasePath(git.repoRoot.replace(/\\/g, '/')) ?? git.repoRoot,
    branch: git.currentBranch ?? detachedSha,
    headState: git.currentBranch ? 'branch' : detachedSha ? 'detached' : 'unborn',
    isWorktree: git.isInsideWorktree,
  };
}

export async function readDraftWorkerProjectContext(lead: DraftWorkerLeadProject): Promise<WorkerProjectContext> {
  const directory = lead.worktreePath ?? lead.workingDir ?? '';
  const inherited = await readDraftWorkerProject(directory);
  const windows = window.electronAPI.platform === 'win32';
  const projectPath = lead.workingDir ?? '';
  const projects = lead.projects.map(project => ({
    path: project.path,
    name: project.name,
    description: project.description ?? project.path,
    missing: project.missing === true,
  }));
  if (projectPath && !projects.some(project => workingDirEquals(project.path, projectPath, { windows }))) {
    projects.unshift({ path: projectPath, name: projectPath.split(/[\\/]/).filter(Boolean).at(-1) ?? projectPath,
      description: projectPath, missing: !inherited.exists });
  }
  return { recordedDirectory: directory, inherited, selected: inherited, dialogue: !directory, projects };
}
