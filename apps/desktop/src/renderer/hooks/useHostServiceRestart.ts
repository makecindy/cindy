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

  const explain = useCallback(async (reason: 'not-stopped' | 'reopen-failed') => {
    const stopped = reason === 'reopen-failed';
    await confirm({
      title: stopped ? t('settings.hostServiceRestart.reopenFailedTitle') : t('settings.hostServiceRestart.notStoppedTitle'),
      description: stopped
        ? t('settings.hostServiceRestart.reopenFailedDescription')
        : t('settings.hostServiceRestart.notStoppedDescription'),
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
      if (outcome.status === 'not-stopped' || outcome.status === 'reopen-failed') await explain(outcome.status);
    } catch {
      await explain('not-stopped');
    } finally {
      if (!reopening) {
        running.current = false;
        setPending(false);
      }
    }
  }, [api, confirm, explain, t]);

  return api ? { pending, restart } : null;
}
