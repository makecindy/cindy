import AsyncStorage from '@react-native-async-storage/async-storage';

import { resolveUpdateChannel, type UpdateChannel } from '@cindy/maker-shared/update-channel';

import { isBetaChannel } from './betaChannelStore';

export const CANARY_UPDATE_HEADER = 'x-cindy-update-channel';
const STORAGE_KEY = 'cindy.mobile.update.canary';

let canary = false;
let hydrated = false;
let hydratePromise: Promise<boolean> | null = null;
let mutationEpoch = 0;
let mutationQueue: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
    }
  }
}

function enqueueMutation(operation: () => Promise<void>): Promise<void> {
  const run = mutationQueue.then(operation, operation);
  mutationQueue = run.catch(() => undefined);
  return run;
}

export function hydrateCanaryChannel(): Promise<boolean> {
  if (hydrated) return Promise.resolve(canary);
  if (hydratePromise) return hydratePromise;
  const epoch = mutationEpoch;
  hydratePromise = AsyncStorage.getItem(STORAGE_KEY)
    .then((raw) => {
      if (epoch === mutationEpoch) {
        const next = raw === 'true';
        if (canary !== next || !hydrated) {
          canary = next;
          notifyListeners();
        }
      }
      hydrated = true;
      return canary;
    })
    .catch(() => {
      if (epoch === mutationEpoch) {
        if (canary || !hydrated) {
          canary = false;
          notifyListeners();
        }
      }
      hydrated = true;
      return canary;
    })
    .finally(() => {
      hydratePromise = null;
    });
  return hydratePromise;
}

export function isCanaryChannel(): boolean {
  return hydrated && canary;
}

export function subscribeCanaryChannel(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function syncCanaryChannel(next: boolean): Promise<void> {
  const value = next === true;
  mutationEpoch += 1;
  hydrated = true;
  canary = value;
  notifyListeners();
  return enqueueMutation(() => (
    value
      ? AsyncStorage.setItem(STORAGE_KEY, 'true')
      : AsyncStorage.removeItem(STORAGE_KEY)
  ));
}

export function clearCanaryChannel(): Promise<void> {
  mutationEpoch += 1;
  hydrated = true;
  canary = false;
  notifyListeners();
  return enqueueMutation(() => AsyncStorage.removeItem(STORAGE_KEY));
}

export function updateChannelRequestHeaders(channel: UpdateChannel): Record<string, string> {
  return channel === 'release' ? {} : { [CANARY_UPDATE_HEADER]: channel };
}

export interface DeviceUpdateChannelOptions {
  defaultToBeta?: boolean;
}

export function resolveUpdateChannelForDevice(
  options?: DeviceUpdateChannelOptions,
): UpdateChannel {
  return resolveUpdateChannel(
    isCanaryChannel(),
    isBetaChannel() || options?.defaultToBeta === true,
  );
}

export const __testing = {
  storageKey: STORAGE_KEY,
  async resetMemory(): Promise<void> {
    await mutationQueue.catch(() => undefined);
    canary = false;
    hydrated = false;
    hydratePromise = null;
    mutationEpoch = 0;
    mutationQueue = Promise.resolve();
    listeners.clear();
  },
};
