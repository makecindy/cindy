import { isOpenAiSubscriptionProvider, isOrganizationManagedProvider, type Provider } from '@cindy/model-providers';
import { subscriptionImageModelId } from '../cindy-media/sharedSubscriptionImage.js';
import { createCodexImageChannel, type CreateCodexImageChannelOptions } from './codexImageClient.js';
import type { ImageChannel, ImageChannelResult } from './imageChannelRegistry.js';
import type { resolveSubscriptionPoolProvider } from '../subscription-accounts/placement.js';
import { poolReserveHoldError } from '../subscription-accounts/poolSchedulingCore.js';
import type { acquireSubscriptionAccount, readSubscriptionAccountReserveHold } from '../subscription-accounts/runtime.js';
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
  readSubscriptionAccountReserveHold: typeof readSubscriptionAccountReserveHold;
  getChatgptBridgeAuthForDispatch: typeof getChatgptBridgeAuthForDispatch;
  invalidateChatgptBridgeAuth: typeof invalidateChatgptBridgeAuth;
  readRemoteReservePercent?: (providerId: string) => number;
}): NonNullable<CodexImageAuthBinding['acquireAuth']> {
  return async (providerId, modelId, remote) => {
    const ref = ports.resolveSubscriptionPoolProvider(providerId);
    const created = ref?.kind === 'openai' && ref.created;
    if (remote === created) throw new Error('OpenAI image account is unavailable');
    const reservePercent = remote ? (ports.readRemoteReservePercent?.(providerId) ?? 0) : 0;
    const lease = await ports.acquireSubscriptionAccount(providerId, modelId, [], false, {
      remote,
      capability: 'image.generate',
      ...(reservePercent > 0 ? { reservePercent } : {}),
    });
    if (created && !lease) throw new Error('OpenAI image account is unavailable');
    if (!lease && ref?.providerId === 'openai' && reservePercent > 0) {
      const hold = await ports.readSubscriptionAccountReserveHold('openai', 'default', modelId, reservePercent);
      if (hold) throw poolReserveHoldError([hold]);
    }
    let proof: (() => boolean) | undefined;
    return {
      async getAuth() {
        if (created) lease?.assertDispatchable();
        const auth = await ports.getChatgptBridgeAuthForDispatch(created ? 'openai' : providerId, lease?.account);
        if (created && (!auth.accessToken.trim() || !auth.accountId?.trim()))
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

export function createAccountCodexImageChannel(
  providerId: string,
  getProvider: () => Provider | undefined,
  options: Pick<CreateCodexImageChannelOptions, 'beforeDispatch'> & {
    fetchImplementation?: (
      input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1], beforeDispatch?: () => void,
    ) => Promise<Response>;
  },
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
    if (current !== 'pool' || model !== modelId) throw new Error('OpenAI image source or model is unavailable');
    options.beforeDispatch?.(model);
    const lease = await getCodexImageAuthBinding().acquireAuth?.(providerId, model, false);
    if (!lease) throw new Error('OpenAI image account is unavailable');
    const assertDispatchable = () => {
      assertKind('pool');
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
  };
  return {
    imageProtocol: legacy.imageProtocol,
    ready: () => {
      const current = kind();
      return current === 'pool' ? binding?.hasPoolImageAuth?.(providerId) === true
        : current === 'legacy' && legacy.ready();
    },
    isModelReady: model => model === modelId || kind() === 'legacy',
    generateImage: params => run(params, channel => channel.generateImage(params)),
    editImage: params => run(params, channel => channel.editImage(params)),
  };
}
