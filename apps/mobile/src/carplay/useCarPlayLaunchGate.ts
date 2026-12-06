import { useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { isCredentialStoreReadable } from '@/auth/deviceId';
import { MOBILE_VISUAL_MOCK_ENABLED } from '@/config/env';
import { native } from './native';

/** CarPlay may be the active scene on a locked phone: AppState alone is not an unlock receipt.
 * Migrate only approved connection slots, then prove Keychain readability before auth starts.
 * Once bootstrapped, an ordinary lock does not tear down the in-memory authenticated runtime. */
export function useCarPlayLaunchGate(): boolean | null {
  const [ready, setReady] = useState(MOBILE_VISUAL_MOCK_ENABLED || !native?.enabled);
  useEffect(() => {
    if (ready || !native?.enabled) return;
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
  }, [ready]);
  return native?.enabled ? ready : null;
}
