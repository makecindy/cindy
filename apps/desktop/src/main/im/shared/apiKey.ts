import { getProviderSecretStore } from '../../secrets/providerSecretStore.js';

export function readXdGatewayApiKey(): string | null {
  return getProviderSecretStore().get('xd');
}
