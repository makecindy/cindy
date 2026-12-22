import { EyeOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { deviceLinkProjectKey } from '../../../../shared/projectKeys';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { projectDisplayLabelWithMachine } from '../lib/remoteProjectIdentity';
import type { ProjectNode } from '../lib/projectGrouping';
import { MENU_ITEM_CLASS } from './menuStyles';

const log = createLogger('HideProjectMenuItem');

export function HideProjectMenuItem({ project, compact = false }: { project: ProjectNode; compact?: boolean }) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  if (project.deviceLinkDeviceId
    ? project.projectKey !== deviceLinkProjectKey(project.deviceLinkDeviceId, project.workingDir)
    : project.scope !== 'local') return null;
  const name = projectDisplayLabelWithMachine(project);

  const label = t('ccAgent.sidebar.projectAction.hideProject');
  const owner = getDataOwnerGeneration();
  const hide = async () => {
    if (!isDataOwnerGenerationCurrent(owner)) return;
    const confirmed = await confirm({
      title: t('ccAgent.sidebar.projectAction.hideProjectTitle', { name }),
      description: t('ccAgent.sidebar.projectAction.hideProjectDescription', { path: project.workingDir }),
      confirmText: label,
    });
    if (!confirmed || !isDataOwnerGenerationCurrent(owner)) return;
    try {
      await window.electronAPI.sidebarSettings.setProjectHidden(project.projectKey, true, {
        dataOwnerId: owner.dataOwnerId,
        ownerGeneration: owner.generation,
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
      aria-label={compact ? t('ccAgent.sidebar.projectAction.hideProjectTitle', { name }) : undefined}
      title={compact ? label : undefined}
    >
      <EyeOff aria-hidden="true" size={15} />
      {!compact && label}
    </DropdownMenuItem>
  );
}
