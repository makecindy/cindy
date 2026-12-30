import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { setDiscoveredProviderMediaModels, setOpenAiImagesApiKeyConfigured } from '../../../../desktop/src/main/maker-host/active-catalog.js';
import { createOpenAiMediaDiscovery } from '../../../../desktop/src/main/maker-host/model-discovery/openaiMediaDiscoveryCore.js';
import { createXaiMediaDiscovery } from '../../../../desktop/src/main/maker-host/model-discovery/xaiMediaDiscoveryCore.js';
import { createXaiAuthInvalidationHost } from '../../../../desktop/src/main/maker-host/xaiAuthInvalidationCore.js';
import type { CredentialsRotationScope } from '../../../../desktop/src/main/model-access/credentialsSync.js';

export interface HostMediaModelDiscoveryPorts {
  grok: Parameters<typeof createXaiAuthInvalidationHost>[0] & {
    hasGrokOAuthLogin(providerId?: string): boolean;
    getGrokAccessToken(providerId?: string): Promise<string>;
    getGrokOAuthCredentialGeneration(providerId?: string): number;
  };
  readImagesApiKey(): string | null;
  fetchImpl: typeof fetch;
  isCurrent(): boolean;
}

const log = createLogger('host-media-model-discovery');

export function createHostMediaModelDiscovery(ports: HostMediaModelDiscoveryPorts) {
  const invalidation = createXaiAuthInvalidationHost(ports.grok);
  let activeScope: CredentialsRotationScope | null = null;
  let openAiCredentialGeneration = 0;
  let openAiCredentialSeen = '';
  const guardedApply = <T>(apply: (snapshot: T | null) => void) => (snapshot: T | null) => {
    if (snapshot !== null) activeScope?.assertBeforeCommit();
    if (ports.isCurrent()) apply(snapshot);
  };
  const imagesApiKey = () => ports.readImagesApiKey()?.trim() ?? '';
  const common = {
    getOwnerScopeKey: () => activeOwnerScopeKey(),
    isOwnerBoundaryPending: () => isAppSessionBoundaryPending(),
    fetchImplementation: ports.fetchImpl,
    log,
  };
  const xai = createXaiMediaDiscovery({
    ...common,
    hasOAuthLogin: () => ports.isCurrent() && ports.grok.hasGrokOAuthLogin('xai'),
    getAccessToken: () => ports.grok.getGrokAccessToken('xai'),
    getCredentialGeneration: () => ports.grok.getGrokOAuthCredentialGeneration('xai'),
    applySnapshot: guardedApply(snapshot => setDiscoveredProviderMediaModels('xai', snapshot)),
    onAuthRejected: failure => invalidation.invalidateXaiBridgeAuth(failure),
  });
  const openai = createOpenAiMediaDiscovery({
    ...common,
    hasCredential: () => ports.isCurrent() && Boolean(imagesApiKey()),
    getCredential: async () => {
      const key = imagesApiKey();
      return key ? { kind: 'api-key', token: key } : null;
    },
    getCredentialGeneration: () => {
      const key = imagesApiKey();
      if (key !== openAiCredentialSeen) { openAiCredentialSeen = key; openAiCredentialGeneration += 1; }
      return openAiCredentialGeneration;
    },
    applySnapshot: guardedApply(snapshot => setDiscoveredProviderMediaModels('openai', snapshot)),
  });

  async function scoped(scope: CredentialsRotationScope, refresh: () => Promise<boolean>): Promise<() => boolean> {
    scope.assertBeforeCommit();
    activeScope = scope;
    try {
      const applied = await refresh();
      scope.assertBeforeCommit();
      return () => applied;
    } finally {
      if (activeScope === scope) activeScope = null;
    }
  }

  return {
    discoverXaiMediaScoped: (scope: CredentialsRotationScope) => scoped(scope, () => xai.refresh()),
    discoverOpenAiMediaScoped: (scope: CredentialsRotationScope) => scoped(scope, () => {
      setOpenAiImagesApiKeyConfigured(Boolean(imagesApiKey()));
      return openai.refresh();
    }),
  };
}

export type HostMediaModelDiscovery = ReturnType<typeof createHostMediaModelDiscovery>;
