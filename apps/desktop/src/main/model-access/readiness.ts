import { getAppCapabilities } from '../appCapabilities.js';
import { getProviderSecretStore } from '../secrets/providerSecretStore.js';
import type { ModelAccessStatus } from '../../shared/modelAccess.js';
import { isModelAccessReadyWith, isModelAccessTransientState } from '../cindy-brain/cindyMediaCatalogConfigCore.js';

let credentialsTransientlyUnavailable = false;

export function isModelAccessReady(): boolean {
  return isModelAccessReadyWith({
    canUseCindyGateway: getAppCapabilities().canUseCindyGateway,
    credential: () => getProviderSecretStore().get('xd'),
  });
}

export function isModelAccessTransientlyUnavailable(): boolean {
  return credentialsTransientlyUnavailable;
}

export function noteModelAccessSyncState(state: ModelAccessStatus['state']): void {
  credentialsTransientlyUnavailable = isModelAccessTransientState(state);
}
