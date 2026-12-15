import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { toast } from '@/lib/toast';
import { useAuth } from '@/contexts/AuthContext';

export function useSignInToCindy(returnTo?: string): () => Promise<void> {
  const { mode, exitLocalMode } = useAuth();
  const { t } = useTranslation();
  const navigate = useNavigate();

  return useCallback(() => {
    const navigateAfterExit = async () => {
      if (mode === 'local') await exitLocalMode();
      navigate('/login', returnTo ? { state: { returnTo } } : undefined);
    };
    const navigation = navigateAfterExit();
    void navigation.catch(() => { toast.error(t('login.errors.AUTH_REQUEST_FAILED')); });
    return navigation;
  }, [mode, exitLocalMode, navigate, returnTo, t]);
}
