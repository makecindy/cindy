import { useEffect } from 'react';

import { i18n } from '@/i18n';
import { createLogger } from '@/lib/logger';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { toast } from '@/lib/toast';

const log = createLogger('usePluginRemovalNoticeToast');

export function usePluginRemovalNoticeToast(): void {
  useEffect(() => {
    if (isSecondaryWindow()) return undefined;

    let cancelled = false;
    const showIfPending = async (): Promise<void> => {
      try {
        const notice = await window.electronAPI.pluginMarket.consumeRemovalNotice();
        if (cancelled || !notice) return;
        const message =
          notice.count === 1 && notice.name
            ? i18n.t('settings.ghosts.market.removalNotice.single', {
                name: notice.name,
              })
            : i18n.t('settings.ghosts.market.removalNotice.multiple', {
                count: notice.count,
              });
        toast.info(message, { duration: 8000 });
      } catch (error) {
        log.warn('failed to consume plugin removal notice:', error);
      }
    };

    const unsubscribe = window.electronAPI.pluginMarket.onRemovalNoticeAvailable(() => {
      void showIfPending();
    });
    void showIfPending();
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);
}
