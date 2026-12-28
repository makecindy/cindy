import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushStampCurrent,
} from '@/contexts/dataOwnerGeneration';
import { askRepositoryTrust } from '@/lib/repositoryTrust';
import { normalizeProjectKey, projectKeyComparisonKey } from '../../../../shared/projectKeys';
import { normalizeWorkingDirForStorage } from '../../../../shared/workingDir';
import { buildProjectKeyComparisonSet } from './sidebarProjectVisibility';

export interface MoveProjectFolderPick {
  workingDir: string;
  projectGrantScope: string;
}

export async function pickMoveProjectFolder(): Promise<MoveProjectFolderPick | null> {
  const owner = getDataOwnerGeneration();
  const projectGrantScope = crypto.randomUUID();
  const picked = await window.electronAPI.dialog.showOpenDirectory({ projectGrantScope });
  if (!isDataOwnerGenerationCurrent(owner)) return null;
  if (!picked.success || !picked.path) return null;
  await askRepositoryTrust(picked.path);
  if (!isDataOwnerGenerationCurrent(owner)) return null;
  const workingDir = normalizeWorkingDirForStorage(picked.path);
  if (!workingDir) throw new Error('Invalid project folder');
  return { workingDir, projectGrantScope };
}

export async function registerProjectFolderForMove(input: MoveProjectFolderPick): Promise<boolean> {
  const owner = getDataOwnerGeneration();
  const sidebar = window.electronAPI.sidebarSettings.loadSnapshot();
  if (!isDataOwnerPushStampCurrent(sidebar)) return false;
  const projectKey = normalizeProjectKey(`local:${input.workingDir}`);
  if (!projectKey) throw new Error('Invalid project folder');
  const platform = window.electronAPI.platform;
  const hidden = buildProjectKeyComparisonSet(sidebar.hiddenProjectKeys, platform);
  const hiddenKey = projectKeyComparisonKey(projectKey, platform);
  if (hiddenKey != null && hidden.has(hiddenKey)) return true;
  try {
    const request = {
      create: true,
      projectKey,
      field: 'profile' as const,
      value: {},
      projectGrantScope: input.projectGrantScope,
      dataOwnerId: sidebar.dataOwnerId,
      ownerGeneration: sidebar.ownerGeneration,
    };
    await window.electronAPI.localDb.projectAliases.updateInfo(request);
  } catch (err) {
    if (!isDataOwnerGenerationCurrent(owner) || !isDataOwnerPushStampCurrent(sidebar)) return false;
    throw err;
  }
  return isDataOwnerGenerationCurrent(owner) && isDataOwnerPushStampCurrent(sidebar);
}
