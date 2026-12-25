import { useEffect, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { useInitialRemoteRecentWorkdirsLoading } from '@/features/device-link/remoteProjectsStore';
import {
  MACHINE_ALL,
  setSelectedMachineIdTransient,
  type MachineSelection,
} from '@/features/device-link/selectedMachineStore';
import { toast } from '@/lib/toast';
import {
  consumePendingProjectFocus,
  markProjectLocated,
  usePendingProjectFocus,
} from '@/state/pendingProjectFocus';
import {
  deviceLinkProjectKey,
  projectKeyForDeepLink,
  type ProjectKeyComparisonScope,
} from '../../../../shared/projectKeys';
import type { ProjectNode } from '../lib/projectGrouping';
import { scrollProjectGroupIntoView } from '../lib/scrollIntoNearestView';
import { findProjectRepresentativeKey } from '../lib/sidebarProjectVisibility';

interface SidebarProjectFocusOptions {
  projects: readonly Pick<ProjectNode, 'projectKey'>[];
  projectKeyScope: ProjectKeyComparisonScope;
  expand: (projectKey: string) => void;
  sidebarScrollRef: RefObject<HTMLElement | null>;
  selectedMachineId: MachineSelection;
  isLoadingSessions: boolean;
  isLoadingSidebarSessions: boolean;
}

export function useSidebarProjectFocus({
  projects,
  projectKeyScope,
  expand,
  sidebarScrollRef,
  selectedMachineId,
  isLoadingSessions,
  isLoadingSidebarSessions,
}: SidebarProjectFocusOptions): void {
  const pendingFocus = usePendingProjectFocus();
  const initialRemoteCatalogsLoading = useInitialRemoteRecentWorkdirsLoading();
  const selfDeviceId = useOptionalAuthDeviceId();
  const { t } = useTranslation();
  useEffect(() => {
    if (!pendingFocus) return;
    if (isLoadingSessions) return;
    const targetDir = pendingFocus.workingDir;
    const opensSession = Boolean(pendingFocus.sessionId);
    if (!targetDir && opensSession) return;
    const targetKey = projectKeyForDeepLink(targetDir, selfDeviceId) ?? `local:${targetDir}`;
    const representativeKey = findProjectRepresentativeKey(
      projects,
      targetKey,
      projectKeyScope,
    );
    if (representativeKey) {
      if (isLoadingSidebarSessions) return;
      expand(representativeKey);
      if (!opensSession) {
        requestAnimationFrame(() => {
          scrollProjectGroupIntoView(
            sidebarScrollRef.current,
            document.querySelector(`[data-project-workingdir="${CSS.escape(representativeKey)}"]`),
          );
          markProjectLocated(representativeKey);
        });
      }
    } else if (!opensSession) {
      if (!pendingFocus.onlyIfVisible && selectedMachineId !== MACHINE_ALL) {
        setSelectedMachineIdTransient(MACHINE_ALL);
        return;
      }
      if (
        targetKey.startsWith('device:') &&
        (isLoadingSidebarSessions || [...initialRemoteCatalogsLoading.keys()].some(
          (deviceId) => targetKey.startsWith(deviceLinkProjectKey(deviceId, '')),
        ))
      ) {
        return;
      }
      if (!pendingFocus.onlyIfVisible) {
        toast.warning(t('ccAgent.sidebar.deepLink.projectNotFound'));
      }
    }
    consumePendingProjectFocus();
  }, [
    pendingFocus,
    selfDeviceId,
    sidebarScrollRef,
    isLoadingSidebarSessions,
    initialRemoteCatalogsLoading,
    projects,
    expand,
    isLoadingSessions,
    projectKeyScope,
    selectedMachineId,
    t,
  ]);
}
