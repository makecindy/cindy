import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState.js';
import { createLogger } from '../../logger.js';
import { getProviderSecretStore } from '../../secrets/providerSecretStore.js';
import { setDiscoveredProviderMediaModels, setOpenAiImagesApiKeyConfigured } from '../active-catalog.js';
import { outboundFetch } from '../outbound-fetch.desktop.js';
import { createOpenAiMediaDiscovery } from './openaiMediaDiscoveryCore.js';

export * from './openaiMediaDiscoveryCore.js';

function imagesApiKey(): string {
  return getProviderSecretStore().get('openai-images')?.trim() ?? '';
}

const log = createLogger('model-discovery:openai-media');
let credentialGeneration = 0;

const discovery = createOpenAiMediaDiscovery({
  hasCredential: () => Boolean(imagesApiKey()),
  getCredential: async () => {
    const key = imagesApiKey();
    return key ? { kind: 'api-key', token: key } : null;
  },
  getCredentialGeneration: () => credentialGeneration,
  getOwnerScopeKey: () => activeOwnerScopeKey(),
  isOwnerBoundaryPending: () => isAppSessionBoundaryPending(),
  fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
  applySnapshot: (snapshot) => setDiscoveredProviderMediaModels('openai', snapshot),
  log,
});

export const refreshOpenAiMediaModels = (): Promise<boolean> => {
  setOpenAiImagesApiKeyConfigured(Boolean(imagesApiKey()));
  return discovery.refresh();
};
export const clearOpenAiMediaModels = (): void => {
  setOpenAiImagesApiKeyConfigured(Boolean(imagesApiKey()));
  credentialGeneration += 1;
  discovery.clear();
};

export function notifyOpenAiMediaCredentialChanged(): void {
  clearOpenAiMediaModels();
  if (imagesApiKey()) {
    void discovery.refresh();
  }
}

export function syncOpenAiMediaAfterCodexAuthChange(): void {
  setOpenAiImagesApiKeyConfigured(Boolean(imagesApiKey()));
  if (!imagesApiKey()) {
    clearOpenAiMediaModels();
  }
}
