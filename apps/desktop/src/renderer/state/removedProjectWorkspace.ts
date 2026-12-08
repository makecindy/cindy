import { projectKeyComparisonKey } from '../../shared/projectKeys';
import { normalizeWorkingDirForProjectSettings } from '../../shared/workingDir';
import { clearMatchingLocalTaskWorkspaces } from './lastCreatedTaskWorkspace';
import { getDraft, getDraftForOwnerPreferenceSync, resetDraftWorkspaceTargets } from './newMakerDraft';

export function clearHiddenLocalProjectWorkspace(
  ownerId: string | null,
  hiddenProjectKeys: Iterable<string>,
  platform: string,
): void {
  if (!ownerId) return;
  const hiddenLocalKeys = new Set<string>();
  for (const key of hiddenProjectKeys) {
    const comparisonKey = projectKeyComparisonKey(key, platform);
    if (comparisonKey?.startsWith('local:')) hiddenLocalKeys.add(comparisonKey);
  }
  if (hiddenLocalKeys.size === 0) return;
  const matches = (workingDir: string | null) => {
    const path = normalizeWorkingDirForProjectSettings(workingDir);
    const key = path && projectKeyComparisonKey(`local:${path}`, platform);
    return !!key && hiddenLocalKeys.has(key);
  };

  clearMatchingLocalTaskWorkspaces(ownerId, matches);
  const draft = getDraft();
  if (
    !draft.deviceLinkDeviceId && !draft.remoteHostId && matches(draft.workingDir)
    && getDraftForOwnerPreferenceSync(ownerId)
  ) {
    resetDraftWorkspaceTargets();
  }
}
