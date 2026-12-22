import { useEffect, useRef, useSyncExternalStore } from 'react';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { observeConfirmedCreationCancellation } from './durableOutbox';
import { mobileDurableOutbox } from './mobileDurableOutbox';

export function useConfirmedCreationCancellation(
  sessionId: string,
  deviceId: string,
  isFocused: () => boolean,
  onConfirmed: () => void,
): void {
  const owner = useSyncExternalStore(subscribeMobileAuthOwner, getMobileAuthOwner);
  const latest = useRef({ sessionId, deviceId, isFocused, onConfirmed });
  latest.current = { sessionId, deviceId, isFocused, onConfirmed };
  useEffect(() => observeConfirmedCreationCancellation(mobileDurableOutbox, owner.accountKey, deviceId, sessionId, () => {
    const current = latest.current;
    if (isMobileAuthOwnerCurrent(owner) && current.sessionId === sessionId
      && current.deviceId === deviceId && current.isFocused()) current.onConfirmed();
  }), [owner, deviceId, sessionId]);
}
