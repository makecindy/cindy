import { useEffect, useState } from 'react';

export const REMOTE_LOADING_DELAY_MS = 250;

export function useRemoteSessionLoading({
  sessionId,
  remoteDeviceId,
  historyLoaded,
  contentSyncing,
  hasMessages,
  connectionNotice,
  hasTaskHeader,
}: {
  sessionId: string | undefined;
  remoteDeviceId: string | undefined;
  historyLoaded: boolean;
  contentSyncing: boolean;
  hasMessages: boolean;
  connectionNotice: boolean;
  hasTaskHeader: boolean;
}): 'hidden' | 'loading' | 'syncing' | 'inline-syncing' {
  const active =
    !!sessionId && !!remoteDeviceId && !connectionNotice && (!historyLoaded || contentSyncing);
  const [revealed, setRevealed] = useState<{ sessionId: string; deviceId: string } | null>(null);

  useEffect(() => {
    setRevealed(null);
    if (!active || !sessionId || !remoteDeviceId) return;
    const timer = setTimeout(() => {
      setRevealed({ sessionId, deviceId: remoteDeviceId });
    }, REMOTE_LOADING_DELAY_MS);
    return () => clearTimeout(timer);
  }, [active, sessionId, remoteDeviceId]);

  const delayElapsed = revealed?.sessionId === sessionId && revealed?.deviceId === remoteDeviceId;
  if (!active || !delayElapsed) return 'hidden';
  if (!hasMessages) return 'loading';
  return hasTaskHeader ? 'syncing' : 'inline-syncing';
}
