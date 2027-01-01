import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { setDiscoveredProviderMediaModels, setOpenAiImagesApiKeyConfigured } from '../../../../desktop/src/main/maker-host/active-catalog.js';
import { createOpenAiMediaDiscovery } from '../../../../desktop/src/main/maker-host/model-discovery/openaiMediaDiscoveryCore.js';
import { createXaiMediaDiscovery } from '../../../../desktop/src/main/maker-host/model-discovery/xaiMediaDiscoveryCore.js';
import { createXaiAuthInvalidationHost } from '../../../../desktop/src/main/maker-host/xaiAuthInvalidationCore.js';
import type { GrokAccessTokenOptions } from '../../../../desktop/src/main/maker-host/grok-oauth-login.js';
import type { CredentialsRotationScope } from '../../../../desktop/src/main/model-access/credentialsSync.js';

export interface HostMediaModelDiscoveryPorts {
  grok: Parameters<typeof createXaiAuthInvalidationHost>[0] & {
    hasGrokOAuthLogin(providerId?: string): boolean;
    getGrokAccessToken(providerId?: string, options?: GrokAccessTokenOptions): Promise<string>;
    getGrokOAuthCredentialGeneration(providerId?: string): number;
  };
  readImagesApiKey(): string | null;
  fetchImpl: typeof fetch;
  isCurrent(): boolean;
  isHeld?(): boolean;
  applyMedia?(providerId: 'xai' | 'openai', snapshot: MediaSnapshot | null): void;
  setImagesKeyConfigured?(configured: boolean): void;
}

type MediaSnapshot = Parameters<typeof setDiscoveredProviderMediaModels>[1] & object;

const log = createLogger('host-media-model-discovery');
const HOLD_STEP = 2 ** 20;

export function createHostMediaModelDiscovery(ports: HostMediaModelDiscoveryPorts) {
  const invalidation = createXaiAuthInvalidationHost(ports.grok);
  const applyMedia = ports.applyMedia ?? ((providerId, snapshot) => setDiscoveredProviderMediaModels(providerId, snapshot));
  const setImagesKeyConfigured = ports.setImagesKeyConfigured ?? ((configured: boolean) => setOpenAiImagesApiKeyConfigured(configured));
  const activeScopes = { xai: new Set<CredentialsRotationScope>(), openai: new Set<CredentialsRotationScope>() };
  let closed = false;
  let xaiStarted = false;
  let holdEpoch = 0;
  let imagesKeyApplied: string | null = null;
  const held = () => ports.isHeld?.() === true;
  let openAiCredentialGeneration = 0;
  let openAiCredentialSeen = '';
  const assertSomeOperationCurrent = (scopes: ReadonlySet<CredentialsRotationScope>) => {
    let failure: unknown;
    for (const scope of scopes) {
      try { scope.assertBeforeCommit(); return; } catch (error) { failure ??= error; }
    }
    if (failure !== undefined) throw failure;
  };
  const guardedApply = (kind: 'xai' | 'openai') => (snapshot: MediaSnapshot | null) => {
    if (snapshot !== null) assertSomeOperationCurrent(activeScopes[kind]);
    if (!closed && ports.isCurrent()) applyMedia(kind, snapshot);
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
    hasOAuthLogin: () => ports.isCurrent() && !held() && ports.grok.hasGrokOAuthLogin('xai'),
    getAccessToken: () => ports.grok.getGrokAccessToken('xai', { trigger: 'background' }),
    getCredentialGeneration: () => ports.grok.getGrokOAuthCredentialGeneration('xai') + holdEpoch * HOLD_STEP,
    applySnapshot: guardedApply('xai'),
    onAuthRejected: async failure => (held() ? 'ignored' as const : invalidation.invalidateXaiBridgeAuth(failure)),
  });
  const openai = createOpenAiMediaDiscovery({
    ...common,
    hasCredential: () => ports.isCurrent() && !held() && Boolean(imagesApiKey()),
    getCredential: async () => {
      const key = imagesApiKey();
      return key ? { kind: 'api-key', token: key } : null;
    },
    getCredentialGeneration: () => {
      const key = imagesApiKey();
      if (key !== openAiCredentialSeen) { openAiCredentialSeen = key; openAiCredentialGeneration += 1; }
      return openAiCredentialGeneration + holdEpoch * HOLD_STEP;
    },
    applySnapshot: guardedApply('openai'),
  });

  const unscopedOperation = (): CredentialsRotationScope => ({ signal: new AbortController().signal, assertBeforeCommit() {} });

  async function scoped(kind: 'xai' | 'openai', caller: CredentialsRotationScope, refresh: () => Promise<boolean>): Promise<() => boolean> {
    const epoch = holdEpoch;
    const scope: CredentialsRotationScope = {
      signal: caller.signal,
      assertBeforeCommit() {
        caller.assertBeforeCommit();
        if (held() || holdEpoch !== epoch) throw new Error('The profile is held by the desktop app');
      },
    };
    scope.assertBeforeCommit();
    activeScopes[kind].add(scope);
    try {
      const applied = await refresh();
      scope.assertBeforeCommit();
      return () => applied && !closed;
    } finally {
      activeScopes[kind].delete(scope);
    }
  }

  return {
    discoverXaiMediaScoped: async (scope: CredentialsRotationScope): Promise<() => boolean> => {
      xaiStarted = true;
      if (held()) return () => false;
      return scoped('xai', scope, () => xai.refresh());
    },
    discoverOpenAiMediaScoped: async (scope: CredentialsRotationScope): Promise<() => boolean> => {
      if (held()) return () => false;
      return scoped('openai', scope, () => {
        if (!closed && ports.isCurrent()) setImagesKeyConfigured(Boolean(imagesApiKey()));
        return openai.refresh();
      });
    },
    credentialChanged() {
      if (closed || held() || !ports.isCurrent()) return;
      imagesKeyApplied = imagesApiKey();
      setImagesKeyConfigured(Boolean(imagesApiKey()));
      openai.clear();
      if (imagesApiKey()) void scoped('openai', unscopedOperation(), () => openai.refresh()).catch(() => undefined);
    },
    pauseForHold() { holdEpoch += 1; },
    resume() {
      if (closed || held() || !ports.isCurrent()) return;
      const key = imagesApiKey();
      if (imagesKeyApplied !== null && key !== imagesKeyApplied) openai.clear();
      imagesKeyApplied = key;
      setImagesKeyConfigured(Boolean(key));
      xaiStarted = true;
      void scoped('xai', unscopedOperation(), () => xai.refresh()).catch(() => undefined);
      void scoped('openai', unscopedOperation(), () => openai.refresh()).catch(() => undefined);
    },
    xaiAccountChanged(options: { clear: boolean }) {
      if (closed || !xaiStarted || held()) return;
      if (options.clear) applyMedia('xai', null);
      queueMicrotask(() => {
        if (!closed) void scoped('xai', unscopedOperation(), () => xai.refresh()).catch(() => undefined);
      });
    },
    close() {
      if (closed) return;
      closed = true;
      applyMedia('xai', null);
      applyMedia('openai', null);
      setImagesKeyConfigured(false);
    },
  };
}

export type HostMediaModelDiscovery = ReturnType<typeof createHostMediaModelDiscovery>;
