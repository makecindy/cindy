import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { i18n } from '@/i18n';
import { toast } from '@/lib/toast';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';

const STORAGE_KEY = 'input.swallowActivationClick';
const DEFAULT_ENABLED = false;

export function getSwallowActivationClickEnabled(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  } catch {
  }
  return DEFAULT_ENABLED;
}

export function useSwallowActivationClickSettings(): {
  enabled: boolean;
  setEnabled: (next: boolean) => Promise<boolean>;
} {
  const [enabled, setEnabledState] = useState<boolean>(getSwallowActivationClickEnabled);

  const request = useRef(0);
  const setEnabled = useCallback((next: boolean) => {
    const sequence = ++request.current;
    const apply = () => {
      if (sequence !== request.current) return false;
      setEnabledState(next);
      try { localStorage.setItem(STORAGE_KEY, String(next)); } catch { }
      return true;
    };
    const saved = window.electronAPI?.windowBehavior?.setSwallowActivationClick?.(next);
    if (!saved) return Promise.resolve(apply());
    return saved.then(() => flushSync(apply), error => {
      if (sequence === request.current) {
        toast.error(i18n.t(mapIpcErrorToI18nKey(error, { fallback: 'ipcError.INTERNAL' })));
      }
      return false;
    });
  }, []);

  useEffect(() => {
    const handler = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY) return;
      setEnabledState(getSwallowActivationClickEnabled());
    };
    window.addEventListener('storage', handler);
    return () => window.removeEventListener('storage', handler);
  }, []);

  return { enabled, setEnabled };
}
