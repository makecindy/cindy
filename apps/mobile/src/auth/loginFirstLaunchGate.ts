import { useEffect, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';

const LOGIN_FIRST_LAUNCH_KEY = 'cindy.login.firstLaunchLightShown';

let cached: boolean | null = null;
let pending: Promise<boolean> | null = null;
const listeners = new Set<(value: boolean) => void>();

function readGate(): Promise<boolean> {
  if (cached !== null) return Promise.resolve(cached);
  if (pending) return pending;
  pending = AsyncStorage.getItem(LOGIN_FIRST_LAUNCH_KEY)
    .then((v) => {
      const first = v == null;
      if (first) {
        void AsyncStorage.setItem(LOGIN_FIRST_LAUNCH_KEY, String(Date.now()));
      }
      cached = first;
      listeners.forEach((l) => l(first));
      return first;
    })
    .catch(() => {
      cached = false;
      listeners.forEach((l) => l(false));
      return false;
    });
  return pending;
}

void readGate();

export type LoginFirstLaunchGateState = 'light' | 'passthrough' | 'pending';

export function getLoginFirstLaunchGateState(): LoginFirstLaunchGateState {
  if (cached === null) return 'pending';
  return cached ? 'light' : 'passthrough';
}

export function useLoginFirstLaunchLight(): LoginFirstLaunchGateState {
  const [state, setState] = useState<LoginFirstLaunchGateState>(getLoginFirstLaunchGateState);
  useEffect(() => {
    if (cached !== null) {
      setState(getLoginFirstLaunchGateState());
      return;
    }
    const listener = () => setState(getLoginFirstLaunchGateState());
    listeners.add(listener);
    void readGate();
    return () => {
      listeners.delete(listener);
    };
  }, []);
  return state;
}
