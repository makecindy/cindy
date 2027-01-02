import { useCallback, useRef, useState, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';

import { settleUserSidebarOpen } from '@/features/right-sidebar/lib/sidebarTabLimit';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';

const log = createLogger('DmTopicListHandover');

export function useDmTopicListHandover(sidebarCollapsed: boolean) {
  const { t } = useTranslation();
  const [indexOpen, setOpen] = useState(false);
  const [pending, setPending] = useState<object | null>(null);
  const latest = useRef<object | null>(null);
  const listShown = useRef(false);
  if (pending && !sidebarCollapsed) {
    setPending(null);
    setOpen(false);
  }
  listShown.current = indexOpen;

  const setIndexOpen = useCallback((next: SetStateAction<boolean>) => {
    latest.current = null;
    setPending(null);
    setOpen(next);
  }, []);

  const handOver = useCallback(async (openTab: (replacesList: boolean) => Promise<string | null>): Promise<boolean> => {
    const current = {};
    latest.current = current;
    setPending(current);
    let opened = false;
    try {
      opened = Boolean(await settleUserSidebarOpen(openTab(listShown.current)));
    } catch (error) {
      log.warn('failed to open topic', error);
      if (latest.current === current) toast.error(t('bots.dmThread.openFailed'));
    }
    if (latest.current !== current) return opened;
    latest.current = null;
    setPending(null);
    if (opened) setOpen(false);
    return opened;
  }, [t]);

  return { indexOpen, setIndexOpen, handOver };
}
