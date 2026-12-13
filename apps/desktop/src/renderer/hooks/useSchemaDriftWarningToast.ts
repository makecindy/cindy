import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';

const SHOWN_FLAG_KEY = 'schema-drift-warning-toast-shown';

export function useSchemaDriftWarningToast(): void {
  const { t } = useTranslation();
  useEffect(() => {
    const unsubscribe = window.electronAPI.localDb.onSchemaDriftWarning(() => {
      try {
        if (sessionStorage.getItem(SHOWN_FLAG_KEY) === '1') return;
        sessionStorage.setItem(SHOWN_FLAG_KEY, '1');
      } catch {
      }
      toast.warning(t('logic.toasts.schemaDriftWarning'), { duration: 10000 });
    });
    return unsubscribe;
  }, [t]);
}
