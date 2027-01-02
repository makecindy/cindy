import { clearManagedRequestDeltaGateway, clearManagedRequestDeltas } from '@cindy/anthropic-compat-proxy';
import { keyFingerprint, createGatewayKeyRejectionReporter, bearerKeyFromHeaders, type GatewayKeyRejectionReporter } from './gatewayKeyRejectionCore.js';
export { CINDY_KEY_REJECTION_RETRIGGER_WINDOW_MS, createGatewayKeyRejectionReporter, bearerKeyFromHeaders, type GatewayKeyRejectionDeps, type GatewayKeyRejectionReporter } from './gatewayKeyRejectionCore.js';

import { isProviderDisabled } from '@cindy/model-providers';

import type { ModelAccessCredentialSource } from '../../shared/modelAccess.js';
import { getAppCapabilities } from '../appCapabilities.js';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { addProviderSecretsClearedListener, getProviderSecretStore } from '../secrets/providerSecretStore.js';
import { getModelAccessCredentialsStore } from './credentialsStore.js';

const replacedGatewayKeyFingerprints = new Set<string>();
let historyClearListenerInstalled = false;

export function noteCindyGatewayKeyReplaced(previousKey: string | null, nextKey: string): void {
  if (!nextKey || previousKey === nextKey || isAppSessionBoundaryPending()) return;
  if (!previousKey) return;
  const endpoint = getModelAccessCredentialsStore().getServerEndpoint();
  if (endpoint) clearManagedRequestDeltaGateway(endpoint, previousKey);
  if (!historyClearListenerInstalled) {
    addProviderSecretsClearedListener(() => {
      replacedGatewayKeyFingerprints.clear();
      clearManagedRequestDeltas();
    });
    historyClearListenerInstalled = true;
  }
  replacedGatewayKeyFingerprints.add(keyFingerprint(previousKey));
}

export function isReplacedCindyGatewayKey(key: string): boolean {
  return !isAppSessionBoundaryPending() && replacedGatewayKeyFingerprints.has(keyFingerprint(key));
}

let installedReporter: GatewayKeyRejectionReporter | null = null;

export function installCindyGatewayKeyRejectionReporter(
  requestSync: (() => Promise<unknown>) | null,
): void {
  if (!requestSync) {
    installedReporter = null;
    return;
  }
  const log = createLogger('modelAccess');
  installedReporter = createGatewayKeyRejectionReporter({
    canUseCindyGateway: () => getAppCapabilities().canUseCindyGateway
      && !isProviderDisabled(readModelDisableOverrides(), 'xd'),
    isSessionBoundaryPending: isAppSessionBoundaryPending,
    getCredentialSource: () => getModelAccessCredentialsStore().getSource(),
    readCurrentKey: () => getProviderSecretStore().get('xd'),
    requestSync,
    log: {
      info: (msg) => log.info(msg),
      warn: (msg) => log.warn(msg),
    },
  });
}

export function reportCindyGatewayKeyRejected(usedKey: string | null | undefined): void {
  installedReporter?.reportUsedKey(usedKey);
}

export function reportCindyGatewayKeyRejectedForCurrentKey(): void {
  installedReporter?.reportCurrentKey();
}

export function withCindyGatewayKeyRejectionReport(
  fetchImpl: typeof fetch,
  report: (usedKey: string | null) => void = reportCindyGatewayKeyRejected,
): typeof fetch {
  const wrapped = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const response = await fetchImpl(input, init);
    if (response.status === 401) {
      const usedKey =
        bearerKeyFromHeaders(init?.headers)
        ?? (typeof Request !== 'undefined' && input instanceof Request
          ? bearerKeyFromHeaders(input.headers)
          : null);
      report(usedKey);
    }
    return response;
  };
  return wrapped as typeof fetch;
}