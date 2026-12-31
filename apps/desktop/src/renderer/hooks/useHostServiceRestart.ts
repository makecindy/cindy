import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { flushComposerDraftsAndWait } from '@/lib/composerDraftStore';

export interface HostServiceRestartControl {
  readonly pending: boolean;
  restart(): Promise<void>;
}

export function useHostServiceRestart(): HostServiceRestartControl | null {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [pending, setPending] = useState(false);
  const running = useRef(false);
  const api = window.electronAPI?.hostServiceRestart;

  const explainNotStopped = useCallback(async () => {
    await confirm({
      title: t('settings.hostServiceRestart.notStoppedTitle'),
      description: t('settings.hostServiceRestart.notStoppedDescription'),
      confirmText: t('settings.hostServiceRestart.acknowledge'),
      showCancel: false,
    });
  }, [confirm, t]);

  const restart = useCallback(async () => {
    if (!api || running.current) return;
    running.current = true;
    setPending(true);
    let reopening = false;
    try {
      await flushComposerDraftsAndWait();
      let outcome = await api.restart('if-idle');
      if (outcome.status === 'busy') {
        const interrupt = await confirm({
          title: t('settings.hostServiceRestart.busyTitle'),
          description: t('settings.hostServiceRestart.busyDescription'),
          confirmText: t('settings.hostServiceRestart.busyConfirm'),
          cancelText: t('settings.hostServiceRestart.cancel'),
          confirmVariant: 'destructive',
        });
        if (!interrupt) return;
        outcome = await api.restart('drain');
      }
      reopening = outcome.status === 'reopening';
      if (!reopening) await explainNotStopped();
    } catch {
      await explainNotStopped();
    } finally {
      if (!reopening) {
        running.current = false;
        setPending(false);
      }
    }
  }, [api, confirm, explainNotStopped, t]);

  return api ? { pending, restart } : null;
}
