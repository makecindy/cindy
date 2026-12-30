import { useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { checkAccountLeave } from '@/lib/accountLeaveNotice';
import { toast } from '@/lib/toast';
import { useAuth } from '@/contexts/AuthContext';

export type SignInToCindyResult = 'proceeded' | 'cancelled';

export function useSignInToCindy(returnTo?: string): () => Promise<SignInToCindyResult> {
  const { mode, exitLocalMode } = useAuth();
  const confirmDialog = useOptionalConfirmDialog();
  const confirm = confirmDialog?.confirm;
  const { t } = useTranslation();
  const navigate = useNavigate();
  const leavingRef = useRef(false);

  return useCallback(() => {
    if (leavingRef.current) return Promise.resolve<SignInToCindyResult>('cancelled');
    leavingRef.current = true;
    const navigateAfterExit = async (): Promise<SignInToCindyResult> => {
      try {
        if (mode === 'local') {
          if ((await checkAccountLeave(confirm, t, 'add-account')) === 'cancelled') return 'cancelled';
          await exitLocalMode();
        }
        navigate('/login', returnTo ? { state: { returnTo } } : undefined);
        return 'proceeded';
      } finally {
        leavingRef.current = false;
      }
    };
    const navigation = navigateAfterExit();
    void navigation.catch(() => { toast.error(t('login.errors.AUTH_REQUEST_FAILED')); });
    return navigation;
  }, [mode, exitLocalMode, confirm, navigate, returnTo, t]);
}
