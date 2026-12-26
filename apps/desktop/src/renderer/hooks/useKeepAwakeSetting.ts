import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import type { KeepAwakePowerSource, KeepAwakeState } from '../../shared/deviceLinkIpc';

const log = createLogger('useKeepAwakeSetting');

export function useKeepAwakeSetting() {
  const { t } = useTranslation();
  const [settings, setSettings] = useState<KeepAwakeState>({ keepAwake: false });
  const [saving, setSaving] = useState(false);
  const mounted = useRef(true);
  const pending = useRef(false);
  const revision = useRef(0);

  useEffect(() => {
    mounted.current = true;
    let active = true;
    const readRevision = revision.current;
    void window.electronAPI?.deviceLink
      ?.getState()
      .then(({ keepAwake, keepAwakeOnBattery, hasBattery }) => {
        if (active && revision.current === readRevision) setSettings({ keepAwake, keepAwakeOnBattery, hasBattery });
      })
      .catch((err) => log.warn('load keepAwake failed', err));
    const offKeepAwake = window.electronAPI?.deviceLink?.onKeepAwakeChanged?.((p) => {
      revision.current++;
      setSettings(p);
    });
    return () => {
      mounted.current = false;
      active = false;
      offKeepAwake?.();
    };
  }, []);

  const setKeepAwake = useCallback(
    async (next: boolean, { announce = true, source }: { announce?: boolean; source?: KeepAwakePowerSource } = {}): Promise<boolean> => {
      if (pending.current) return false;
      pending.current = true;
      setSaving(true);
      const writeRevision = revision.current;
      try {
        const api = window.electronAPI.deviceLink;
        if (source === undefined) await api.setKeepAwake(next);
        else await api.setKeepAwake(next, source);
        if (mounted.current && revision.current === writeRevision) {
          revision.current++;
          setSettings(current => source === 'battery' ? { ...current, keepAwakeOnBattery: next } : { ...current, keepAwake: next });
        }
        if (announce) toast.success(
          t(next ? 'settings.devices.toast.keepAwakeOn' : 'settings.devices.toast.keepAwakeOff'),
        );
        return true;
      } catch (err) {
        log.warn('setKeepAwake failed', err);
        toast.error(t('settings.devices.toast.keepAwakeToggleFailed'));
        return false;
      } finally {
        pending.current = false;
        if (mounted.current) setSaving(false);
      }
    },
    [t],
  );

  return { ...settings, saving, setKeepAwake };
}
