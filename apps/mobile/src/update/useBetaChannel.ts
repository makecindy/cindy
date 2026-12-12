import { useCallback, useEffect, useState } from 'react';

import {
  hydrateBetaChannel,
  isBetaChannel,
  subscribeBetaChannel,
  syncBetaChannel,
} from './betaChannelStore';

export function useBetaChannel(): {
  enabled: boolean;
  ready: boolean;
  setEnabled: (next: boolean) => Promise<void>;
} {
  const [enabled, setEnabledState] = useState(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const sync = () => {
      if (!cancelled) setEnabledState(isBetaChannel());
    };
    const unsubscribe = subscribeBetaChannel(sync);
    void hydrateBetaChannel().then(() => {
      if (!cancelled) {
        sync();
        setReady(true);
      }
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const setEnabled = useCallback(async (next: boolean) => {
    await syncBetaChannel(next);
    setEnabledState(next);
  }, []);

  return { enabled, ready, setEnabled };
}
