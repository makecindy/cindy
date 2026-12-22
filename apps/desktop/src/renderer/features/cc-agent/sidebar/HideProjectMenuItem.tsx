import { createContext, useContext } from 'react';
import { EyeOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import type { ProjectNode } from '../lib/projectGrouping';
import { MENU_ITEM_CLASS } from './menuStyles';

const log = createLogger('HideProjectMenuItem');

export const ProjectFilterUndoContext = createContext<((key: string) => (() => void) | undefined) | null>(null);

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
      toast.success(t('ccAgent.sidebar.projectAction.projectHidden', { name: project.displayName }), {
        duration: 8000,
        action: {
          label: t('ccAgent.sidebar.projectAction.undoHide'),
          onClick: async () => {
            if (!isDataOwnerGenerationCurrent(owner)) return;
            try {
              const restored = await window.electronAPI.sidebarSettings.setProjectHidden(project.projectKey, false, stamp);
              if (restored && isDataOwnerGenerationCurrent(owner)) restoreFilter?.();
            } catch {
              if (isDataOwnerGenerationCurrent(owner)) toast.error(t('ipcError.INTERNAL'));
            }
          },
        },
      });
    } catch (error) {
      log.warn('Could not hide project', error);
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
