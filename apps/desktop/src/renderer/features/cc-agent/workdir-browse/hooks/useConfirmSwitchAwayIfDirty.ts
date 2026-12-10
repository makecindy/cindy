import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';

import { getActiveFileBodyHandle } from '../lib/activeFileBodyHandle';

export function useConfirmSwitchAwayIfDirty(hostId: string | null) {
  const { t } = useTranslation();
  const { confirmThree } = useConfirmDialog();

  return useCallback(
    async (currentRelPath: string | null, nextRelPath: string | null): Promise<boolean> => {
      if (!currentRelPath || (nextRelPath !== null && currentRelPath === nextRelPath)) return true;
      const handle = getActiveFileBodyHandle(hostId);
      if (handle?.hasUnsavedAnnotationPreview()) return false;
      if (!handle || !handle.isDirty()) return true;
      const choice = await confirmThree({
        title: t('ccAgent.workdirBrowse.confirmSwitchAway.title'),
        description: t('ccAgent.workdirBrowse.confirmSwitchAway.descriptionSwitchFile', { path: currentRelPath }),
        confirmText: t('ccAgent.workdirBrowse.confirmSwitchAway.saveAndSwitch'),
        tertiaryText: t('ccAgent.workdirBrowse.confirmSwitchAway.tertiary'),
        cancelText: t('ccAgent.workdirBrowse.confirmSwitchAway.cancel'),
      });
      if (choice === 'cancel') return false;
      if (choice === 'tertiary') return true;
      return await handle.save();
    },
    [confirmThree, hostId, t],
  );
}
