import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { stripComposerDraftWorkspaceMentions } from '@/lib/composerDraftStore';
import { projectKeyComparisonKey } from '../../shared/projectKeys';
import { normalizeWorkingDirForProjectSettings } from '../../shared/workingDir';
import { getDefaultNewTaskWorkingDir } from './defaultNewTaskWorkingDir';
import { clearMatchingLocalTaskWorkspaces } from './lastCreatedTaskWorkspace';
import { getDraft, getDraftForOwnerPreferenceSync, resetDraftWorkspaceTargets } from './newMakerDraft';

function hiddenLocalProjectMatcher(hiddenProjectKeys: Iterable<string>, platform: string) {
  const hiddenLocalKeys = new Set<string>();
  for (const key of hiddenProjectKeys) {
    const comparisonKey = projectKeyComparisonKey(key, platform);
    if (comparisonKey?.startsWith('local:')) hiddenLocalKeys.add(comparisonKey);
  }
  if (hiddenLocalKeys.size === 0) return null;
  return (workingDir: string | null) => {
    const path = normalizeWorkingDirForProjectSettings(workingDir);
    const key = path && projectKeyComparisonKey(`local:${path}`, platform);
    return !!key && hiddenLocalKeys.has(key);
  };
}

export function resolveVisibleLocalDefaultWorkingDir(
  ownerId: string | null,
  hiddenProjectKeys: Iterable<string>,
  platform: string,
): string | null {
  const workingDir = getDefaultNewTaskWorkingDir(ownerId);
  if (!workingDir) return null;
  return hiddenLocalProjectMatcher(hiddenProjectKeys, platform)?.(workingDir) ? null : workingDir;
}

export function clearHiddenLocalProjectWorkspace(
  ownerId: string | null,
  hiddenProjectKeys: Iterable<string>,
  platform: string,
  composerKey = NEW_MAKER_DRAFT_KEY,
): void {
  if (!ownerId) return;
  const matches = hiddenLocalProjectMatcher(hiddenProjectKeys, platform);
  if (!matches) return;
  clearMatchingLocalTaskWorkspaces(ownerId, matches);
  const draft = getDraft();
  if (
    !draft.deviceLinkDeviceId && !draft.remoteHostId && matches(draft.workingDir)
    && getDraftForOwnerPreferenceSync(ownerId)
  ) {
    stripComposerDraftWorkspaceMentions(composerKey, false, ownerId);
    resetDraftWorkspaceTargets();
  }
}
