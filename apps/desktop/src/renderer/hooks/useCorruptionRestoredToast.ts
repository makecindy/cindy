import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import { i18n } from '@/i18n';

const SHOWN_FLAG_KEY = 'corruption-restored-toast-shown';

export function useCorruptionRestoredToast(): void {
  const { t } = useTranslation();
  useEffect(() => {
    const unsubscribe = window.electronAPI.localDb.onCorruptionRestored((info) => {
      try {
        if (sessionStorage.getItem(SHOWN_FLAG_KEY) === '1') return;
        sessionStorage.setItem(SHOWN_FLAG_KEY, '1');
      } catch {
      }

      const formatted = formatLocalDateTime(new Date(info.backupMtime));
      toast.warning(
        t('logic.toasts.corruptionRestored', { time: formatted }),
        { duration: 8000 },
      );
    });

    return unsubscribe;
  }, [t]);
}

function formatLocalDateTime(d: Date): string {
  if (Number.isNaN(d.getTime())) return i18n.t('logic.time.unknown');
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
