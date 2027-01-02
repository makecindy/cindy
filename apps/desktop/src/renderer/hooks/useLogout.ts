import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/contexts/AuthContext';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { runAccountLeave } from '@/lib/accountLeaveNotice';
import { toast } from '@/lib/toast';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';

export function useLogout(): { handleLogout: () => Promise<void> } {
  const { logout } = useAuth();
  const { confirm } = useConfirmDialog();
  const { t } = useTranslation();

  const handleLogout = useCallback(async () => {
    try {
      await runAccountLeave({ action: { leaveAction: 'logout' }, confirm, t, commit: logout });
    } catch (error) {
      toast.error(
        t(mapIpcErrorToI18nKey(error, { fallback: 'ipcError.INTERNAL' }), {
          defaultValue: t('ipcError.INTERNAL'),
        }),
      );
    }
  }, [logout, confirm, t]);

  return { handleLogout };
}
