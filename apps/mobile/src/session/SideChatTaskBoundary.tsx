import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Keyboard } from 'react-native';
import { useRouter } from 'expo-router';
import { useIsFocused } from 'expo-router/react-navigation';
import { remoteSessionStore } from './remoteSessionStore';
import { goBackGuarded } from '@/utils/backGuard';

export function SideChatTaskBoundary({
  children,
  deviceId,
  sessionId,
  enabled,
  isRemovalDeferred,
  onBack,
}: {
  children: ReactNode;
  deviceId: string;
  sessionId: string;
  enabled: boolean;
  isRemovalDeferred?: (ownerDeviceId: string, removedSessionId: string) => boolean;
  onBack?: () => void;
}) {
  const router = useRouter();
  const focused = useIsFocused();
  const identity = JSON.stringify([deviceId, sessionId]);
  const [removedIdentity, setRemovedIdentity] = useState<string | null>(null);
  const removed = removedIdentity === identity;
  const returnedIdentity = useRef<string | null>(null);
  const isRemovalDeferredRef = useRef(isRemovalDeferred);
  isRemovalDeferredRef.current = isRemovalDeferred;
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  useEffect(() => {
    setRemovedIdentity((prev) => (prev === identity ? prev : null));
    if (returnedIdentity.current !== identity) returnedIdentity.current = null;
  }, [identity]);
  useEffect(() => {
    if (!enabled) return;
    return remoteSessionStore.onSessionRemoved((ownerDeviceId, removedSessionId) => {
      if (ownerDeviceId !== deviceId || removedSessionId !== sessionId) return;
      if (isRemovalDeferredRef.current?.(ownerDeviceId, removedSessionId)) return;
      setRemovedIdentity(identity);
    });
  }, [deviceId, enabled, identity, sessionId]);
  useEffect(() => {
    if (!focused || !removed || returnedIdentity.current === identity) return;
    returnedIdentity.current = identity;
    Keyboard.dismiss();
    if (onBackRef.current) onBackRef.current();
    else goBackGuarded(router);
  }, [focused, identity, removed, router]);
  return removed ? null : children;
}
