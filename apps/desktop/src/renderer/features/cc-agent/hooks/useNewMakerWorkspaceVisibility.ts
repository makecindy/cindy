import { useCallback, useLayoutEffect, useMemo } from 'react';
import { isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import { resolveTaskSettingsScope, setLastTaskScope } from '@/state/lastWorkingDir';
import { getDraft, resetDraftWorkspaceTargets, useNewMakerDraft } from '@/state/newMakerDraft';
import { projectIdentityKey } from '../lib/projectGrouping';
import { buildProjectKeyComparisonSet, projectKeyComparisonSetHas } from '../lib/sidebarProjectVisibility';
import { stripDraftProjectMentions } from '../lib/draftProjectMentions';
import { useHiddenProjects } from './useHiddenProjects';

export function useNewMakerWorkspaceVisibility(composerKey: string) {
  const storedDraft = useNewMakerDraft();
  const { hiddenProjectKeys, initialSnapshot } = useHiddenProjects();
  const platform = window.electronAPI.platform;
  const hiddenKeys = useMemo(
    () => buildProjectKeyComparisonSet(hiddenProjectKeys, platform),
    [hiddenProjectKeys, platform],
  );
  const visibleWorkingDir = useCallback((
    workingDir: string | null, deviceId: string | null, remoteHostId?: string | null,
  ) => {
    if (!workingDir || deviceId || remoteHostId || !hiddenKeys.size) return workingDir;
    return projectKeyComparisonSetHas(hiddenKeys, projectIdentityKey('local', workingDir, null), platform)
      ? null : workingDir;
  }, [hiddenKeys, platform]);
  const removed = storedDraft.workingDir !== visibleWorkingDir(
    storedDraft.workingDir, storedDraft.deviceLinkDeviceId, storedDraft.remoteHostId,
  );
  const savedDraft = useMemo(() => removed ? {
    ...storedDraft, workingDir: null, explicitNoProject: true,
    extraDirs: [], writableDirs: [], collab: { ...storedDraft.collab, enabled: false },
  } : storedDraft, [removed, storedDraft]);
  useLayoutEffect(() => {
    if (removed && getDraft() === storedDraft && isDataOwnerPushStampCurrent(initialSnapshot)) {
      stripDraftProjectMentions(composerKey);
      resetDraftWorkspaceTargets();
    }
  }, [removed, storedDraft, initialSnapshot, composerKey]);
  const { workingDir, remoteHostId, deviceLinkDeviceId } = savedDraft;
  useLayoutEffect(() => {
    setLastTaskScope(undefined, resolveTaskSettingsScope({
      workingDir, remoteHostId, deviceLinkDeviceId: deviceLinkDeviceId ?? undefined,
      workspaceKind: workingDir ? 'project' : 'dialogue',
    }, deviceLinkDeviceId ? 'remote' : 'local'));
  }, [workingDir, remoteHostId, deviceLinkDeviceId]);
  return { savedDraft, visibleWorkingDir };
}
