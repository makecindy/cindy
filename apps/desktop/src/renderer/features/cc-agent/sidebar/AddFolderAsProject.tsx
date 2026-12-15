import { useEffect, useSyncExternalStore } from 'react';
import { FolderPlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';

import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushStampCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { recentWorkdirsStore, type RecentWorkdirEntry } from '@/lib/recentWorkdirsStore';
import { toast } from '@/lib/toast';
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

interface FolderRegistrationRequest {
  directory: string;
  projectGrantScope: string;
  owner: DataOwnerGeneration;
}

let request: FolderRegistrationRequest | null = null;
const listeners = new Set<() => void>();

function subscribeRequest(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function readRequest(): FolderRegistrationRequest | null {
  return request;
}

function setRequest(next: FolderRegistrationRequest | null): void {
  request = next;
  for (const listener of listeners) listener();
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
  const ownsTasks = project.sessions.some(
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
    try {
      const picked = await window.electronAPI.dialog.showOpenDirectory({
        defaultPath: folder,
        projectGrantScope,
      });
      if (!picked.success || !picked.path || !isDataOwnerGenerationCurrent(owner)) return;
      setRequest({ directory: picked.path, projectGrantScope, owner });
    } catch (error) {
      log.warn('Could not open the folder picker', error);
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
  const pending = useSyncExternalStore(subscribeRequest, readRequest);
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  useEffect(() => () => setRequest(null), []);
  if (
    !pending ||
    pending.owner.dataOwnerId !== owner.dataOwnerId ||
    pending.owner.generation !== owner.generation
  ) {
    return null;
  }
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
        if (readRequest() === pending) setRequest(null);
      }}
      onCreated={() => {
        void recentWorkdirsStore.forceRefresh().catch(() => undefined);
      }}
    />
  );
}
