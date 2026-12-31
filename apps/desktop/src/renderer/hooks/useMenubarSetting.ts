import { useCallback, useEffect, useRef, useState } from 'react';

import { i18n } from '@/i18n';
import { toast } from '@/lib/toast';
import type { MenubarState } from '../../shared/menubarQuota';

export function useMenubarSetting(active = true) {
  const [state, setState] = useState<MenubarState | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  const generation = useRef(0);
  const platform = window.electronAPI?.platform;
  const supported = active && (platform === 'darwin' || platform === 'win32' || platform === 'linux');

  const refresh = useCallback(async () => {
    const current = ++generation.current;
    try {
      const getMenubarState = window.electronAPI?.windowBehavior?.getMenubarState;
      if (!getMenubarState) {
        if (mounted.current && generation.current === current) setState(null);
        return;
      }
      const next = await getMenubarState();
      if (mounted.current && generation.current === current) setState(next);
    } catch {
      if (mounted.current && generation.current === current) setState(null);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    if (supported) {
      void refresh();
      window.addEventListener('focus', refresh);
    }
    return () => {
      mounted.current = false;
      ++generation.current;
      window.removeEventListener('focus', refresh);
    };
  }, [supported, refresh]);

  const setEnabled = useCallback(async (enabled: boolean) => {
    const current = ++generation.current;
    setBusy(true);
    setState((previous) => (previous ? { ...previous, enabled } : previous));
    try {
      const next = await window.electronAPI.windowBehavior.setMenubarEnabled(enabled);
      if (mounted.current && generation.current === current) setState(next);
    } catch {
      toast.error(i18n.t('settings.agentResource.saveFailed'));
      if (mounted.current && generation.current === current) void refresh();
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, [refresh]);

  return { available: supported && state?.available === true, state, busy, setEnabled };
}
