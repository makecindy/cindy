import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';

const log = createLogger('useVoiceInputShortcutRecoveryToast');

export function useVoiceInputShortcutRecoveryToast(): void {
  const { t } = useTranslation();
  useEffect(() => {
    let cancelled = false;
    const showIfPending = async (): Promise<void> => {
      try {
        const result = await window.electronAPI.voiceInput.consumeShortcutRecoveryFailure();
        if (cancelled || !result.failed) return;
        toast.error(t('settings.voiceInput.shortcut.toast.listenerUnavailable'), { duration: 10000 });
      } catch (error) {
        log.warn('failed to consume voice input shortcut recovery failure:', error);
      }
    };
    void showIfPending();
    const unsubscribe = window.electronAPI.voiceInput.onShortcutRecoveryFailed(() => {
      void showIfPending();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [t]);
}
