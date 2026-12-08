import { useEffect, useState } from 'react';
import { Platform } from 'react-native';

import type { UpdateChannel } from '@cindy/maker-shared/update-channel';

import {
  APP_BINARY_VERSION,
  IS_TESTFLIGHT_BUILD,
  REVIEW_MODE,
} from '@/config/env';
import {
  hydrateCanaryChannel,
  resolveUpdateChannelForDevice,
  subscribeCanaryChannel,
} from './canaryChannelStore';
import { hydrateBetaChannel, subscribeBetaChannel } from './betaChannelStore';
import { isDedicatedTestFlightBinary } from './testFlightUpdate';

export interface UpdateChannelGateState {
  ready: boolean;
  channel: UpdateChannel;
}

function resolveCurrentUpdateChannel(): UpdateChannel {
  return resolveUpdateChannelForDevice({
    defaultToBeta: isDedicatedTestFlightBinary({
      platform: Platform.OS,
      isTestFlightBuild: IS_TESTFLIGHT_BUILD,
      isReviewMode: REVIEW_MODE,
      appBinaryVersion: APP_BINARY_VERSION,
    }),
  });
}

export function useUpdateChannelGate(enabled = true): UpdateChannelGateState {
  const [state, setState] = useState<UpdateChannelGateState>(() => (
    enabled
      ? { ready: false, channel: 'release' }
      : { ready: true, channel: 'release' }
  ));

  useEffect(() => {
    if (!enabled) {
      setState({ ready: true, channel: 'release' });
      return undefined;
    }
    let cancelled = false;
    let hydrated = false;
    const syncFromStore = () => {
      if (!cancelled && hydrated) {
        setState({ ready: true, channel: resolveCurrentUpdateChannel() });
      }
    };
    const unsubscribeCanary = subscribeCanaryChannel(syncFromStore);
    const unsubscribeBeta = subscribeBetaChannel(syncFromStore);
    void Promise.all([hydrateCanaryChannel(), hydrateBetaChannel()]).then(() => {
      hydrated = true;
      if (!cancelled) {
        setState({ ready: true, channel: resolveCurrentUpdateChannel() });
      }
    });
    return () => {
      cancelled = true;
      unsubscribeCanary();
      unsubscribeBeta();
    };
  }, [enabled]);

  return state;
}
