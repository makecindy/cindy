import { getActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import { coldStartRelayKey } from './mobileColdStartCache';

export function getHomeDeviceDirectoryScopeKey(accountKey: string): string {
  return JSON.stringify([accountKey, coldStartRelayKey(getActiveSelfHostedRelay())]);
}
