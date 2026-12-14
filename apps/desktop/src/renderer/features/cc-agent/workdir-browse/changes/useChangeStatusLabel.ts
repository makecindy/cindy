import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';

import type { ChangeRowStatus } from './changeRows';

export function useChangeStatusLabel() {
  const { t } = useTranslation();
  return useCallback(
    (status: ChangeRowStatus) =>
      t(`ccAgent.workdirBrowse.changes.status.${status}`, {
        defaultValue: t('ccAgent.workdirBrowse.changes.status.unknown'),
      }),
    [t],
  );
}
