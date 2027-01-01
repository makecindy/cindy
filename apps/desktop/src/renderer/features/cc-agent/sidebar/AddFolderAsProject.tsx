import { useEffect, useSyncExternalStore } from 'react';
import { FolderPlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';

import { askRepositoryTrust } from '@/lib/repositoryTrust';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushStampCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { recentWorkdirsStore, type RecentWorkdirEntry } from '@/lib/recentWorkdirsStore';
import { toast } from '@/lib/toast';
import {
  beginProjectFolderPick,
  getProjectFolderRegistration,
  setProjectFolderRegistration,
  useProjectFolderRegistration,
} from '@/state/headerProjectMenu';
import { extractIpcError } from '@/utils/ipcError';
import { getManagedWorktreeBasePath } from '../../../../shared/managedWorktreePaths';
import { projectKeyComparisonKey } from '../../../../shared/projectKeys';
import {
  normalizeWorkingDir,
  projectIdentityKeyForSession,
  type ProjectNode,
} from '../lib/projectGrouping';
import { buildProjectKeyComparisonSet } from '../lib/sidebarProjectVisibility';
import { MENU_ITEM_CLASS } from './menuStyles';
import { ProjectSettingsDialog } from './ProjectSettingsDialog';

const log = createLogger('AddFolderAsProject');

const PICKER_FAILURE_ERRNOS = ['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG', 'EBUSY', 'EIO'];
const PICKER_FAILURE_ERRNO_RE = new RegExp(`\\b(${PICKER_FAILURE_ERRNOS.join('|')})\\b`);

function pickerFailureCode(error: unknown): string {
  const controlled = extractIpcError(error);
  if (controlled) return controlled.code;
  const message = error instanceof Error ? error.message : '';
  return PICKER_FAILURE_ERRNO_RE.exec(message)?.[1] ?? 'UNKNOWN';
}

function registrableLocalFolder(
  project: ProjectNode,
  registered: readonly RecentWorkdirEntry[] | null,
): string | null {
  const api = typeof window === 'undefined' ? undefined : window.electronAPI;
  if (!api || !registered || api.hostConnection?.client === 'browser') return null;
  if (project.scope !== 'local' || project.deviceLinkDeviceId || project.remoteHostId) return null;
  if (getManagedWorktreeBasePath(project.workingDir) != null) return null;
  const folder = normalizeWorkingDir(project.workingDir);
  if (!folder || getManagedWorktreeBasePath(folder) != null || isTeammateProjectPath(folder)) return null;
  const platform = api.platform;
  const folderKey = projectKeyComparisonKey(`local:${folder}`, platform);
  if (!folderKey || projectKeyComparisonKey(project.projectKey, platform) !== folderKey) return null;
  const ownsTasks = (project.pinnedOnlySessions ?? project.sessions).some(
    (session) =>
      !session.remoteHostId &&
      !session.deviceLinkDeviceId &&
      projectKeyComparisonKey(projectIdentityKeyForSession(session), platform) === folderKey,
  );
  if (!ownsTasks) return null;
  if (registered.some((entry) => projectKeyComparisonKey(`local:${entry.path}`, platform) === folderKey)) {
    return null;
  }
  const sidebar = api.sidebarSettings?.loadSnapshot?.();
  if (!sidebar || !isDataOwnerPushStampCurrent(sidebar)) return null;
  if (buildProjectKeyComparisonSet(sidebar.hiddenProjectKeys, platform).has(folderKey)) return null;
  return folder;
}

export function AddFolderAsProjectMenuItem({ project }: { project: ProjectNode }) {
  const { t } = useTranslation();
  const registered = useSyncExternalStore(recentWorkdirsStore.subscribe, recentWorkdirsStore.get);
  useEffect(() => {
    void recentWorkdirsStore.ensure().catch(() => undefined);
  }, []);
  const folder = registrableLocalFolder(project, registered);
  if (!folder) return null;

  const chooseFolder = async () => {
    const owner = getDataOwnerGeneration();
    const projectGrantScope = crypto.randomUUID();
    const isCurrentPick = beginProjectFolderPick();
    try {
      const picked = await window.electronAPI.dialog.showOpenDirectory({
        defaultPath: folder,
        projectGrantScope,
      });
      if (!picked.success || !picked.path || !isCurrentPick() || !isDataOwnerGenerationCurrent(owner)) return;
      await askRepositoryTrust(picked.path);
      if (!isCurrentPick() || !isDataOwnerGenerationCurrent(owner)) return;
      setProjectFolderRegistration({ directory: picked.path, projectGrantScope, owner });
    } catch (error) {
      if (!isCurrentPick()) return;
      log.warn('Could not open the folder picker', { stage: 'pick', code: pickerFailureCode(error) });
      if (isDataOwnerGenerationCurrent(owner)) toast.error(t('ccAgent.sidebar.newProjectDialog.failed'));
    }
  };

  return (
    <DropdownMenuItem className={MENU_ITEM_CLASS} onSelect={() => void chooseFolder()}>
      <FolderPlus aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      {t('ccAgent.sidebar.projectAction.addFolderAsProject')}
    </DropdownMenuItem>
  );
}

export function AddFolderAsProjectDialog({ navigate }: { navigate: (path: string) => void | Promise<void> }) {
  const pending = useProjectFolderRegistration();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const stale =
    !!pending &&
    (pending.owner.dataOwnerId !== owner.dataOwnerId || pending.owner.generation !== owner.generation);
  useEffect(() => {
    if (!pending) return;
    const release = () => {
      if (getProjectFolderRegistration() === pending) setProjectFolderRegistration(null);
    };
    if (stale) {
      release();
      return;
    }
    return release;
  }, [stale, pending]);
  if (!pending || stale) return null;
  return (
    <ProjectSettingsDialog
      key={pending.projectGrantScope}
      create
      navigate={navigate}
      projectGrantScope={pending.projectGrantScope}
      project={{
        projectKey: `local:${pending.directory}`,
        scope: 'local',
        workingDir: pending.directory,
        remoteHostId: null,
        deviceLinkDeviceId: null,
        deviceLinkDeviceName: null,
        deviceLinkConnectionStatus: null,
        displayName: '',
        segments: 1,
        sessions: [],
        latestActivityAt: '',
      }}
      onClose={() => {
        if (getProjectFolderRegistration() === pending) setProjectFolderRegistration(null);
      }}
      onCreated={() => {
        void recentWorkdirsStore.forceRefresh().catch(() => undefined);
      }}
    />
  );
}
