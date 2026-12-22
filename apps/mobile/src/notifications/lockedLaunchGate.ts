import { useEffect, useState } from 'react';
import { AppState, Platform } from 'react-native';
import { isCredentialStoreReadable } from '@/auth/deviceId';
import Notifications from './nativeNotifications';
import { handleNotificationActionResponse } from './notificationActionRunner';

function startingUnseen(): boolean {
  return Platform.OS === 'ios' && AppState.currentState !== 'active';
}

export function useLockedLaunchGate(): boolean {
  const [ready, setReady] = useState(() => !startingUnseen());
  useEffect(() => {
    if (ready) return;
    let open = false;
    let listening: { remove(): void } | undefined;
    const pass = () => { if (!open) { open = true; listening?.remove(); setReady(true); } };
    const appState = AppState.addEventListener('change', next => { if (next === 'active') pass(); });
    void isCredentialStoreReadable().then(readable => {
      if (open) return;
      if (readable || AppState.currentState === 'active') { pass(); return; }
      const undelivered = (response: unknown) => { handleNotificationActionResponse(response, { canRun: false }); };
      listening = Notifications.addNotificationResponseReceivedListener(undelivered);
      void Notifications.getLastNotificationResponseAsync()
        .then(response => { if (response && !open) undelivered(response); })
        .catch(() => undefined);
    });
    return () => { open = true; listening?.remove(); appState.remove(); };
  }, [ready]);
  return ready;
}
