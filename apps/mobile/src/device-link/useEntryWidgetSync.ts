import { useEffect, useMemo, useRef } from 'react';
import { Platform } from 'react-native';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/auth/AuthContext';
import { cindyEntryWidget, writeEntryWidgetTargets } from '../../modules/cindy-entry-widget/src';
import { createEntryWidgetWriter } from './entryWidgetWriter';
import { useDesktopEntryIconResolver } from './useDesktopEntryIconResolver';
import { useDesktopEntryRows } from './useDesktopEntryRows';

export function useEntryWidgetSync(ready: boolean) {
  const auth = useAuth();
  const rows = useDesktopEntryRows();
  const { t } = useTranslation();
  const resolveIcon = useDesktopEntryIconResolver();
  const cindyTaskTitle = t('settings.entryWidget.cindyTask');
  const accountKey = `${auth.accountGeneration}:${auth.user?.id ?? ''}`;

  const resolver = useRef(resolveIcon);
  resolver.current = resolveIcon;
  const writer = useMemo(() => createEntryWidgetWriter({
    write: writeEntryWidgetTargets,
    resolveIcon: (row) => resolver.current(row),
  }), []);

  useEffect(() => {
    if (Platform.OS !== 'android' || !cindyEntryWidget) return;
    if (!auth.initialized) return;
    void writer.update({
      accountKey,
      authenticated: auth.isAuthenticated,
      ready,
      rows,
      cindyTaskTitle,
    });
  }, [accountKey, auth.initialized, auth.isAuthenticated, cindyTaskTitle, ready, rows, writer]);
}
