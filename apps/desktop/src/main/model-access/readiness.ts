import { getAppCapabilities } from '../appCapabilities.js';
import { getProviderSecretStore } from '../secrets/providerSecretStore.js';
import type { ModelAccessStatus } from '../../shared/modelAccess.js';

let credentialsTransientlyUnavailable = false;

export function isModelAccessReady(): boolean {
  return getAppCapabilities().canUseCindyGateway && Boolean(getProviderSecretStore().get('xd'));
}

export function isModelAccessTransientlyUnavailable(): boolean {
  return credentialsTransientlyUnavailable;
}

export function noteModelAccessSyncState(state: ModelAccessStatus['state']): void {
  credentialsTransientlyUnavailable = state === 'syncing' || state === 'failed';
}
