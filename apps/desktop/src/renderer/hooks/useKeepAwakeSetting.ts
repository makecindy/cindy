import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';

const log = createLogger('useKeepAwakeSetting');

export function useKeepAwakeSetting(): {
  keepAwake: boolean;
  setKeepAwake: (next: boolean, options?: { announce?: boolean }) => Promise<boolean>;
} {
  const { t } = useTranslation();
  const [keepAwake, setKeepAwakeState] = useState(false);
  const mounted = useRef(true);
  const hasLocalEdit = useRef(false);

  useEffect(() => {
    mounted.current = true;
    void window.electronAPI?.deviceLink
      ?.getState()
      .then((s) => {
        if (mounted.current && !hasLocalEdit.current) setKeepAwakeState(s.keepAwake);
      })
      .catch((err) => log.warn('load keepAwake failed', err));
    const offKeepAwake = window.electronAPI?.deviceLink?.onKeepAwakeChanged?.((p) => {
      if (mounted.current) setKeepAwakeState(p.keepAwake);
    });
    return () => {
      mounted.current = false;
      offKeepAwake?.();
    };
  }, []);

  const setKeepAwake = useCallback(
    async (next: boolean, { announce = true }: { announce?: boolean } = {}): Promise<boolean> => {
      const prev = keepAwake;
      hasLocalEdit.current = true;
      setKeepAwakeState(next);
      try {
        await window.electronAPI.deviceLink.setKeepAwake(next);
        if (announce) toast.success(
          t(next ? 'settings.devices.toast.keepAwakeOn' : 'settings.devices.toast.keepAwakeOff'),
        );
        return true;
      } catch (err) {
        log.warn('setKeepAwake failed', err);
        if (mounted.current) setKeepAwakeState(prev);
        toast.error(t('settings.devices.toast.keepAwakeToggleFailed'));
        return false;
      }
    },
    [keepAwake, t],
  );

  return { keepAwake, setKeepAwake };
}
