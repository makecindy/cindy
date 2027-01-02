import { useCallback, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';

import type { FileBodyHandle } from '../FileBodyView';
import { getActiveFileBodyHandle } from '../lib/activeFileBodyHandle';

export function useConfirmSwitchAwayIfDirty(fileBodyRef?: RefObject<FileBodyHandle | null>) {
  const { t } = useTranslation();
  const { confirmThree } = useConfirmDialog();

  return useCallback(
    async (
      currentRelPath: string | null,
      nextRelPath: string | null,
      reason: 'switch' | 'close' = 'switch',
      signal?: AbortSignal,
    ): Promise<boolean> => {
      if (!currentRelPath || (nextRelPath !== null && currentRelPath === nextRelPath)) return true;
      const handle = fileBodyRef ? fileBodyRef.current : getActiveFileBodyHandle();
      if (!handle || !handle.isDirty()) return true;
      const choice = await confirmThree(
        {
          title: t('ccAgent.workdirBrowse.confirmSwitchAway.title'),
          description: reason === 'close'
            ? t('ccAgent.workdirBrowse.confirmSwitchAway.descriptionCloseTab', { path: currentRelPath })
            : t('ccAgent.workdirBrowse.confirmSwitchAway.descriptionSwitchFile', { path: currentRelPath }),
          confirmText: reason === 'close'
            ? t('ccAgent.workdirBrowse.confirmSwitchAway.save')
            : t('ccAgent.workdirBrowse.confirmSwitchAway.saveAndSwitch'),
          tertiaryText: t('ccAgent.workdirBrowse.confirmSwitchAway.tertiary'),
          cancelText: t('ccAgent.workdirBrowse.confirmSwitchAway.cancel'),
        },
        signal,
      );
      if (choice === 'cancel') return false;
      if (choice === 'tertiary') return true;
      return await handle.save();
    },
    [confirmThree, fileBodyRef, t],
  );
}
