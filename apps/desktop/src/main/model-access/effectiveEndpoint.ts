import { getModelAccessCredentialsStore } from './credentialsStore.js';

export function effectiveXdGatewayBaseUrl(): string {
  return getModelAccessCredentialsStore().getServerEndpoint() ?? '';
}
