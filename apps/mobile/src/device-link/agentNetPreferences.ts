import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSyncExternalStore } from 'react';
import { getActiveSelfHostedRelay, isAgentNetOnlyRoute } from './selfHostedRelayRouting';

const KEY = 'cindy.mobile.agent-net.preferences.v1';
interface Preferences { ready: boolean; enabled: boolean; onlyEncrypted: boolean; removed: boolean; undecided: boolean; generation: number; }
let current: Preferences = { ready: false, enabled: false, onlyEncrypted: false, removed: false, undecided: false, generation: 0 };
let loading: Promise<void> | null = null, writing: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();
function publish(value: Omit<Preferences, 'generation'>) {
  current = { ...value, generation: current.generation + 1 };
  for (const listener of listeners) listener();
}
export const getMobileAgentNetPreferences = (): Readonly<Preferences> => current;
export function subscribeMobileAgentNetPreferences(listener: () => void): () => void {
  listeners.add(listener); return () => { listeners.delete(listener); };
}
export function mobileAgentNetRequiresEncryption(): boolean {
  return !current.ready || (current.enabled && current.onlyEncrypted) || isAgentNetOnlyRoute(getActiveSelfHostedRelay());
}
export function mobileAgentNetAllowsLegacy(): boolean { return current.ready && !mobileAgentNetRequiresEncryption(); }
export function mobileAgentNetAllowsDeviceLinkPush(): boolean {
  return getActiveSelfHostedRelay() === null && mobileAgentNetAllowsLegacy();
}
export function waitForMobileAgentNetPreferences(): Promise<void> {
  if (current.ready) return Promise.resolve();
  if (!loading) loading = (async () => {
    const raw = await AsyncStorage.getItem(KEY);
    const value: unknown = raw ? JSON.parse(raw) : { version: 1, enabled: false, onlyEncrypted: false };
    const entry = value as { version?: unknown; enabled?: unknown; onlyEncrypted?: unknown; removed?: unknown } | null;
    if (!entry || entry.version !== 1 || typeof entry.enabled !== 'boolean' || typeof entry.onlyEncrypted !== 'boolean') {
      throw new Error('AGENT_NET_PREFERENCES_UNREADABLE');
    }
    publish({ ready: true, enabled: entry.enabled, onlyEncrypted: entry.onlyEncrypted, removed: entry.removed === true && !entry.enabled,
      undecided: !raw });
  })().finally(() => { loading = null; });
  return loading;
}
export function setMobileAgentNetPreferences(patch: Partial<Pick<Preferences, 'enabled' | 'onlyEncrypted' | 'removed'>>): Promise<void> {
  const work = writing.then(async () => {
    await waitForMobileAgentNetPreferences();
    const previous = current;
    const enabled = patch.enabled ?? previous.enabled;
    const next = { ready: true, enabled, onlyEncrypted: patch.onlyEncrypted ?? previous.onlyEncrypted, removed: patch.removed === true && !enabled,
      undecided: false };
    publish(next);
    try {
      await AsyncStorage.setItem(KEY, JSON.stringify({ version: 1, enabled: next.enabled, onlyEncrypted: next.onlyEncrypted,
        ...(next.removed ? { removed: true } : {}) }));
    } catch (error) {
      publish({ ready: previous.ready, enabled: previous.enabled, onlyEncrypted: previous.onlyEncrypted, removed: previous.removed,
        undecided: previous.undecided });
      throw error;
    }
  });
  writing = work.then(() => undefined, () => undefined);
  return work;
}
export function useMobileAgentNetPreferences(): Readonly<Preferences> {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, getMobileAgentNetPreferences);
}
