import { createContext, useContext } from 'react';
import { EyeOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import { isProjectHidden } from '../lib/sidebarProjectVisibility';
import type { ProjectNode } from '../lib/projectGrouping';
import { MENU_ITEM_CLASS } from './menuStyles';

const log = createLogger('HideProjectMenuItem');

function logVisibilityFailure(stage: string, error: unknown) {
  const ipc = extractIpcError(error);
  if ((stage === 'hide' || stage === 'unhide') && ipc?.code === 'INTERNAL' &&
      ipc.message.replace(/^\[INTERNAL\]\s*/, '') === 'failed to persist sidebar settings') return;
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  const fallback = typeof code === 'string' && /^HTTP_[45]\d{2}$/.test(code) ? code : 'REQUEST_FAILED';
  log.warn(stage === 'hide' ? 'hideProject' : 'undoHideProject', stage, ipc?.code ?? fallback);
}

export const ProjectFilterUndoContext = createContext<((key: string) => (() => void | Promise<void>) | undefined) | null>(null);

export function HideProjectMenuItem({ project, compact = false }: { project: ProjectNode; compact?: boolean }) {
  const { t } = useTranslation();
  const captureProjectFilter = useContext(ProjectFilterUndoContext);
  const { confirm } = useConfirmDialog();
  if (project.scope !== 'local' || project.deviceLinkDeviceId) return null;

  const label = t('ccAgent.sidebar.projectAction.hideProject');
  const owner = getDataOwnerGeneration();
  const hide = async () => {
    if (!isDataOwnerGenerationCurrent(owner)) return;
    const confirmed = await confirm({
      title: t('ccAgent.sidebar.projectAction.hideProjectTitle', { name: project.displayName }),
      description: t('ccAgent.sidebar.projectAction.hideProjectDescription', { path: project.workingDir }),
      confirmText: label,
    });
    if (!confirmed || !isDataOwnerGenerationCurrent(owner)) return;
    try {
      const stamp = {
        dataOwnerId: owner.dataOwnerId,
        ownerGeneration: owner.generation,
      };
      const restoreFilter = captureProjectFilter?.(project.projectKey);
      const changed = await window.electronAPI.sidebarSettings.setProjectHidden(project.projectKey, true, stamp);
      if (!changed || !isDataOwnerGenerationCurrent(owner)) return;
      let attempt = 0;
      const undo = async (canRetry: boolean) => {
        if (attempt !== (canRetry ? 0 : 1) || !isDataOwnerGenerationCurrent(owner)) return;
        attempt += 1;
        let stage = 'unhide';
        try {
          const settings = window.electronAPI.sidebarSettings;
          const unhidden = await settings.setProjectHidden(project.projectKey, false, stamp);
          if (!isDataOwnerGenerationCurrent(owner) || !restoreFilter) return;
          if (!unhidden) {
            stage = 'verifyVisibility';
            const snapshot = settings.loadSnapshot();
            if (!isDataOwnerPushStampCurrent(snapshot) ||
                isProjectHidden(project.projectKey, new Set(snapshot.hiddenProjectKeys), window.electronAPI.platform)) return;
          }
          stage = 'restoreFilter';
          await restoreFilter();
        } catch (error) {
          logVisibilityFailure(stage, error);
          if (!isDataOwnerGenerationCurrent(owner)) return;
          if (canRetry && stage === 'unhide') {
            toast.error(t('ipcError.INTERNAL'), {
              duration: 8000,
              action: {
                label: t('commonUi.retry'),
                onClick: () => undo(false),
              },
            });
          } else {
            toast.error(t('ipcError.INTERNAL'));
          }
        }
      };
      toast.success(t('ccAgent.sidebar.projectAction.projectHidden', { name: project.displayName }), {
        duration: 8000,
        action: {
          label: t('ccAgent.sidebar.projectAction.undoHide'),
          onClick: () => undo(true),
        },
      });
    } catch (error) {
      logVisibilityFailure('hide', error);
      if (isDataOwnerGenerationCurrent(owner)) toast.error(t('ccAgent.sidebar.projectAction.hideProjectFailed'));
    }
  };
  return (
    <DropdownMenuItem
      className={MENU_ITEM_CLASS}
      onSelect={() => void hide()}
      aria-label={compact ? t('ccAgent.sidebar.projectAction.hideProjectTitle', { name: project.displayName }) : undefined}
      title={compact ? label : undefined}
    >
      <EyeOff aria-hidden="true" size={15} />
      {!compact && label}
    </DropdownMenuItem>
  );
}
