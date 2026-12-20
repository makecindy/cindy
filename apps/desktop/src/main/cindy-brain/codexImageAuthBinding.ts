import { isOpenAiSubscriptionProvider, isOrganizationManagedProvider, type Provider } from '@cindy/model-providers';
import { subscriptionImageModelId } from '../cindy-media/sharedSubscriptionImage.js';
import { createCodexImageChannel, type CreateCodexImageChannelOptions } from './codexImageClient.js';
import type { ImageChannel, ImageChannelResult } from './imageChannelRegistry.js';
import type { resolveSubscriptionPoolProvider } from '../subscription-accounts/placement.js';
import type { acquireSubscriptionAccount } from '../subscription-accounts/runtime.js';
import type { getChatgptBridgeAuthForDispatch, invalidateChatgptBridgeAuth } from '../maker-host/anthropic-responses-bridge-host.js';

export interface CodexImageAuthBinding {
  acquireAuth?(providerId: string, modelId: string, remote: boolean): Promise<{
    getAuth: CodexImageAuthBinding['getAuth'];
    assertDispatchable(): void;
    onAuthFailure: CodexImageAuthBinding['onAuthFailure'];
    release(): void;
  }>;
  hasAuth?(providerId: string): boolean;
  hasPoolImageAuth?(providerId: string): boolean;
  getAuth(providerId?: string): Promise<{ accessToken: string; accountId: string | null }>;
  onAuthFailure(failure: {
    status: number;
    body: string;
    failedAccessToken: string;
  }, providerId?: string): unknown | Promise<unknown>;
}

let binding: CodexImageAuthBinding | null = null;

export function setCodexImageAuthBinding(next: CodexImageAuthBinding | null): void {
  binding = next;
}

export function getCodexImageAuthBinding(): CodexImageAuthBinding {
  if (!binding) {
    throw new Error('Codex image auth binding is not configured');
  }
  return binding;
}

export function createCodexImageAuthAcquirer(ports: {
  resolveSubscriptionPoolProvider: typeof resolveSubscriptionPoolProvider;
  acquireSubscriptionAccount: typeof acquireSubscriptionAccount;
  getChatgptBridgeAuthForDispatch: typeof getChatgptBridgeAuthForDispatch;
  invalidateChatgptBridgeAuth: typeof invalidateChatgptBridgeAuth;
}): NonNullable<CodexImageAuthBinding['acquireAuth']> {
  return async (providerId, modelId, remote) => {
    const ref = ports.resolveSubscriptionPoolProvider(providerId);
    const created = ref?.kind === 'openai' && ref.created === true;
    // The built-in OpenAI provider may serve local images from its subscription account pool
    // (for example when its default account lives outside Cindy's own codex-home).
    const builtinPool = !remote && ref?.kind === 'openai' && ref.providerId === 'openai' && !ref.apiKey
      && modelId === subscriptionImageModelId(providerId);
    // Accounts of created providers serve local requests only; remote (shared) requests use the built-in provider.
    if (created ? remote : !remote && !builtinPool) throw new Error('OpenAI image account is unavailable');
    const poolLocal = created || builtinPool;
    const lease = await ports.acquireSubscriptionAccount(providerId, modelId, [], false, { remote, capability: 'image.generate' });
    if (poolLocal && !lease) throw new Error('OpenAI image account is unavailable');
    let proof: (() => boolean) | undefined;
    return {
      async getAuth() {
        if (poolLocal) lease?.assertDispatchable();
        const auth = await ports.getChatgptBridgeAuthForDispatch(created ? 'openai' : providerId, lease?.account);
        if (poolLocal && (!auth.accessToken.trim() || !auth.accountId?.trim()))
          throw new Error('OpenAI image account credentials are unavailable');
        proof = auth.canDispatch;
        return auth;
      },
      assertDispatchable() {
        lease?.assertDispatchable();
        if (proof && !proof()) throw new Error('OpenAI authorization changed before dispatch');
      },
      async onAuthFailure(failure) {
        lease?.observeFailure({ errorStatus: failure.status, message: failure.body }, modelId, 'run');
        await ports.invalidateChatgptBridgeAuth(failure, providerId, lease?.account);
      },
      release() { lease?.release(); },
    };
  };
}

export function codexImageAccountKind(provider: Provider | undefined): 'pool' | 'legacy' | undefined {
  if (!provider || provider.id === 'openai' || isOrganizationManagedProvider(provider) ||
    !isOpenAiSubscriptionProvider(provider)) return undefined;
  if (provider.subscriptionPool === 'openai') return 'pool';
  if (provider.auth.native === 'codex') return 'legacy';
}

export type PoolCodexImageOptions = Pick<CreateCodexImageChannelOptions, 'beforeDispatch'> & {
  fetchImplementation?: (
    input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1], beforeDispatch?: () => void,
  ) => Promise<Response>;
};

/** Whether a local subscription account pool can currently serve images for this provider. */
export function hasPoolCodexImageAuth(providerId: string): boolean {
  return binding?.hasPoolImageAuth?.(providerId) === true;
}

/**
 * Leases one image-capable account from the provider's subscription pool and runs a single
 * Codex image request with it. `assertSource` re-checks before dispatch that the caller still
 * routes this provider through its pool.
 */
export async function runPoolCodexImage(
  providerId: string,
  model: string,
  options: PoolCodexImageOptions,
  assertSource: () => void,
  invoke: (channel: ImageChannel) => Promise<ImageChannelResult>,
): Promise<ImageChannelResult> {
  if (model !== subscriptionImageModelId(providerId)) throw new Error('OpenAI image source or model is unavailable');
  options.beforeDispatch?.(model);
  const lease = await getCodexImageAuthBinding().acquireAuth?.(providerId, model, false);
  if (!lease) throw new Error('OpenAI image account is unavailable');
  const assertDispatchable = () => {
    assertSource();
    options.beforeDispatch?.(model);
    lease.assertDispatchable();
  };
  const fetchImplementation = options.fetchImplementation;
  try {
    return await invoke(createCodexImageChannel({
      ...options,
      providerId,
      hasOAuthLogin: () => true,
      getAuth: lease.getAuth,
      onAuthFailure: async failure => { await lease.onAuthFailure(failure); },
      fetchImplementation: fetchImplementation
        ? (input, init) => fetchImplementation(input, init, assertDispatchable)
        : undefined,
      beforeDispatch: assertDispatchable,
    }));
  } finally {
    lease.release();
  }
}

export function createAccountCodexImageChannel(
  providerId: string,
  getProvider: () => Provider | undefined,
  options: PoolCodexImageOptions,
): ImageChannel {
  const modelId = subscriptionImageModelId(providerId);
  const kind = () => codexImageAccountKind(getProvider());
  const assertKind = (expected: 'pool' | 'legacy') => {
    if (kind() !== expected) throw new Error('OpenAI image source changed before dispatch');
  };
  const legacy = createCodexImageChannel({
    ...options,
    providerId,
    hasOAuthLogin: () => binding?.hasAuth?.(providerId) === true,
    getAuth: () => getCodexImageAuthBinding().getAuth(providerId),
    onAuthFailure: async failure => { await getCodexImageAuthBinding().onAuthFailure(failure, providerId); },
    beforeDispatch: model => { assertKind('legacy'); options.beforeDispatch?.(model); },
  });
  const run = async (
    { model, signal }: { model: string; signal?: AbortSignal },
    invoke: (channel: ImageChannel) => Promise<ImageChannelResult>,
  ) => {
    signal?.throwIfAborted();
    const current = kind();
    if (current === 'legacy') return invoke(legacy);
    if (current !== 'pool') throw new Error('OpenAI image source or model is unavailable');
    return runPoolCodexImage(providerId, model, options, () => assertKind('pool'), invoke);
  };
  return {
    imageProtocol: legacy.imageProtocol,
    ready: () => {
      const current = kind();
      return current === 'pool' ? hasPoolCodexImageAuth(providerId)
        : current === 'legacy' && legacy.ready();
    },
    isModelReady: model => model === modelId || kind() === 'legacy',
    generateImage: params => run(params, channel => channel.generateImage(params)),
    editImage: params => run(params, channel => channel.editImage(params)),
  };
}
