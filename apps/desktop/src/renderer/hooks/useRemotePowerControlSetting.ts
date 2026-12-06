/**
 * useRemotePowerControlSetting —— 「允许远程休眠 / 重启本机」开关的渲染层数据。
 *
 * 默认关闭（false），防止意外断电或中断任务；仅由本机用户在设置中显式开启。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';

const log = createLogger('useRemotePowerControlSetting');

export function useRemotePowerControlSetting(): {
  remotePowerControlEnabled: boolean;
  setRemotePowerControlEnabled: (next: boolean) => Promise<void>;
} {
  const { t } = useTranslation();
  const [enabled, setEnabledState] = useState(false);
  const mounted = useRef(true);
  const hasLocalEdit = useRef(false);

  useEffect(() => {
    mounted.current = true;
    void window.electronAPI?.deviceLink
      ?.getState()
      .then((s) => {
        if (mounted.current && !hasLocalEdit.current) {
          setEnabledState(s.remotePowerControlEnabled === true);
        }
      })
      .catch((err) => log.warn('load remotePowerControlEnabled failed', err));
    const offChanged = window.electronAPI?.deviceLink?.onRemotePowerControlChanged?.((p) => {
      if (mounted.current) setEnabledState(p.remotePowerControlEnabled === true);
    });
    return () => {
      mounted.current = false;
      offChanged?.();
    };
  }, []);

  const setRemotePowerControlEnabled = useCallback(
    async (next: boolean) => {
      const setter = window.electronAPI?.deviceLink?.setRemotePowerControlEnabled;
      if (!setter) return;
      const prev = enabled;
      hasLocalEdit.current = true;
      setEnabledState(next);
      try {
        await setter(next);
        toast.success(
          t(
            next
              ? 'settings.devices.toast.remotePowerControlOn'
              : 'settings.devices.toast.remotePowerControlOff',
          ),
        );
      } catch (err) {
        log.warn('setRemotePowerControlEnabled failed', err);
        setEnabledState(prev);
        toast.error(t('settings.devices.toast.remotePowerControlToggleFailed'));
      }
    },
    [enabled, t],
  );

  return { remotePowerControlEnabled: enabled, setRemotePowerControlEnabled };
}
