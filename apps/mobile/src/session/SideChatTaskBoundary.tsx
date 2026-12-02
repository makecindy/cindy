import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Keyboard } from 'react-native';
import { useRouter } from 'expo-router';
import { useIsFocused } from 'expo-router/react-navigation';
import { remoteSessionStore } from './remoteSessionStore';
import { goBackGuarded } from '@/utils/backGuard';

/** Follow-ups use the ordinary task page. Keep deletion handling independent of
 * presentation, without introducing a second message host or keyboard layout. */
export function SideChatTaskBoundary({
  children,
  deviceId,
  sessionId,
  enabled,
  isRemovalDeferred,
  onRemoved,
}: {
  children: ReactNode;
  deviceId: string;
  sessionId: string;
  enabled: boolean;
  /** Suppresses boundary dismissal while an initiated dual-pane removal owns the outcome. */
  isRemovalDeferred?: (ownerDeviceId: string, removedSessionId: string) => boolean;
  /** Optional navigation override (e.g. dual-pane in-place advance). Return true when handled. */
  onRemoved?: () => boolean;
}) {
  const router = useRouter();
  const focused = useIsFocused();
  const identity = JSON.stringify([deviceId, sessionId]);
  const [removedIdentity, setRemovedIdentity] = useState<string | null>(null);
  const removed = removedIdentity === identity;
  const returnedIdentity = useRef<string | null>(null);
  const isRemovalDeferredRef = useRef(isRemovalDeferred);
  isRemovalDeferredRef.current = isRemovalDeferred;
  const onRemovedRef = useRef(onRemoved);
  onRemovedRef.current = onRemoved;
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
    // A hidden route waits for focus so deletion never pops a different screen.
    if (!focused || !removed || returnedIdentity.current === identity) return;
    returnedIdentity.current = identity;
    Keyboard.dismiss();
    if (!onRemovedRef.current?.()) goBackGuarded(router);
  }, [focused, identity, removed, router]);
  return removed ? null : children;
}
