import { useCallback, useRef } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect, useNavigation, useRouter } from 'expo-router';
import { parseSharedTaskPeer } from '@cindy/device-link';
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { getColdStartScope, subscribeColdStart } from './mobileColdStartCache';
import { discardMissingSession, isRestoringSession, rememberFocusedSession } from './mobileSessionResume';

export function useViewedSession(deviceId: string, sessionId: string, status: string,
  readDevices: () => Promise<{ devices: { deviceId: string }[]; stale?: boolean }>) {
  const navigation = useNavigation();
  const router = useRouter();
  const returning = useRef(false);
  const missing = useCallback(() => {
    if (!navigation.isFocused() || !discardMissingSession(deviceId, sessionId)) return false;
    returning.current = true;
    router.dismissTo('/');
    return true;
  }, [deviceId, navigation, router, sessionId]);

  useFocusEffect(useCallback(() => {
    returning.current = false;
    const owner = getMobileAuthOwner();
    if (!owner.accountKey || !deviceId || !sessionId) return;
    const remember = () => {
      if (!returning.current && owner === getMobileAuthOwner() && navigation.isFocused()) rememberFocusedSession(deviceId, sessionId);
    };
    remember();
    // The owner/relay can still be hydrating when an explicit link opens a task.
    let seenScope = getColdStartScope();
    const stop = subscribeColdStart(() => {
      const scope = getColdStartScope();
      if (scope && !seenScope && scope.accountKey === owner.accountKey) remember();
      seenScope = scope;
    });
    const foreground = AppState.addEventListener('change', state => { if (state === 'background') remember(); });
    return () => { stop(); foreground.remove(); };
  }, [deviceId, navigation, sessionId]));

  useFocusEffect(useCallback(() => {
    if (status !== 'online' || !isRestoringSession(deviceId, sessionId) || parseSharedTaskPeer(deviceId)) return;
    let active = true;
    void readDevices().then(result => {
      if (active && !result.stale && !result.devices.some(d => d.deviceId === deviceId)) missing();
    }).catch(() => undefined);
    return () => { active = false; };
  }, [deviceId, missing, readDevices, sessionId, status]));
  return { missing, returning };
}
