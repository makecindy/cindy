import { useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { isCredentialStoreReadable } from '@/auth/deviceId';
import { MOBILE_VISUAL_MOCK_ENABLED } from '@/config/env';
import { native } from './native';
import { useCarPlayEnabled } from './useCarPlayEnabled';

export function useCarPlayLaunchGate(): boolean | null {
  const enabled = useCarPlayEnabled();
  const [ready, setReady] = useState(MOBILE_VISUAL_MOCK_ENABLED || !enabled);
  useEffect(() => {
    if (ready || !enabled || !native) return;
    const car = native;
    let mounted = true;
    let revision = 0;
    const check = async () => {
      const run = ++revision;
      const prepared = await car.prepareConnectionCredentials().catch(() => false);
      const readable = prepared && await isCredentialStoreReadable().catch(() => false);
      if (!mounted || run !== revision) return;
      if (readable) setReady(true);
      void car.bootStatus(readable ? 'connecting' : 'unlock').catch(() => undefined);
    };
    const event = car.addListener('protectedData', () => { void check(); });
    const appState = AppState.addEventListener('change', (next) => {
      if (next === 'active') void check();
    });
    void check();
    return () => { mounted = false; event.remove(); appState.remove(); };
  }, [enabled, ready]);
  return enabled ? ready : null;
}
