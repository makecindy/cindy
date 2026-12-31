import { createCodexLocalModelSink } from '../../../desktop/src/main/maker-host/codexLocalModelSink.js';
import { hostBlobStore, hostMediaIngest, hostMediaJournal } from '../media-store.js';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentDeps } from '@cindy/maker-core';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { createCodexProxyHost } from '../../../desktop/src/main/maker-host/codex-proxy-host.js';
import { createCodexSpawnConfig, createCodexRoutingSignature } from '../../../desktop/src/main/maker-host/codexSpawnConfigCore.js';
import { createAttachmentRecoveryService } from '../../../desktop/src/main/maker-host/oversizedAttachmentRecoveryCore.js';
import { createSilentEncryptedRetryStore } from '../../../desktop/src/main/maker-host/silentEncryptedRetryCore.js';
import { createXaiAuthInvalidationHost } from '../../../desktop/src/main/maker-host/xaiAuthInvalidationCore.js';
import { createXaiRateLimitPublisher } from '../../../desktop/src/main/usage/xaiRateLimits.js';
import { createSubscriptionFastPolicies } from '../../../desktop/src/main/maker-host/subscriptionFastPolicyCore.js';
import { createSubscriptionFastRequestPolicy } from '../../../desktop/src/main/maker-host/subscriptionFastRequestCore.js';
import type { createHostGroupStorage } from '../assembly/provider-group-storage.js';
import { buildCodexGatewayBaseUrl, CODEX_OAUTH_UPSTREAM } from '../../../desktop/src/main/maker-host/codex-gateway-config.js';
import { setCodexImageAuthBinding } from '../../../desktop/src/main/cindy-brain/codexImageAuthBinding.js';
import * as routes from '../../../desktop/src/main/maker-host/codex-custom-provider-route.js';
import { isClaudeSubscriptionProviderId, isXaiSubscriptionProviderId } from '../../../desktop/src/main/maker-host/subscription-account-kind.js';
import { bearerKeyFromHeaders } from '../../../desktop/src/main/model-access/gatewayKeyRejectionCore.js';
import { captureCodexLocalAuthPolicy } from '../../../desktop/src/main/maker-host/provider-route.js';
import { registerCodexTextOnlyPolicy } from '../../../desktop/src/main/maker-host/codex-text-only-policy.js';
import { withParentReasoningEffort } from '../../../desktop/src/main/maker-host/codex-smart-subagent-routing.js';
import { createAnthropicResponsesBridgeHost } from '../../../desktop/src/main/maker-host/anthropicResponsesBridgeHostCore.js';
import { createPiSubscriptionWebSocket } from '../../../desktop/src/main/maker-host/piSubscriptionWebSocketCore.js';
import { chatgptAccountIdFromTokens } from '../../../desktop/src/main/maker-host/codexCredentialRead.js';
import { createHostCodexCredentials } from './codex-credentials.js';
import { createHostCodexThreadStorage } from './codex-thread-storage.js';
import { invalidateHostCodexLogin } from './codex-invalidation.js';
import { createHostCodexSystemLogin, resolveHostSystemCodexAuthPath } from './codex-system-login.js';
import { HOST_PROFILE_IN_USE_BY_DESKTOP } from './profile-coexistence.js';
import { heldCredentialError } from './held-credentials.js';
import { createCodexAuthBoundary } from './codex-auth-boundary.js';
import { createCodexProxyInbound } from './codex-proxy-inbound.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { createHostModelContext } from './model-context.js';
import { hostOutbound, resolveHostOutboundProxy } from '../outbound.mjs';
import type { createHostProviderConfig } from './provider-config.js';
import type { createHostModelAccess } from './model-access.js';
import type { createHostSshCodex } from '../ssh/codex.js';
import type { createHostMcpRuntime } from './mcp-runtime.js';

type HostGroupStorage = ReturnType<typeof createHostGroupStorage>;
export interface HostProviderGroupReads {
  readonly groups: Pick<HostGroupStorage['groups'], 'readProviderGroup'>;
  readonly bindings: Pick<HostGroupStorage['bindings'], 'readProviderGroupBinding'>;
}

export function createHostSubscriptionFastPolicies(storage: HostProviderGroupReads) {
  const policies = createSubscriptionFastPolicies({
    readProviderGroup: storage.groups.readProviderGroup,
    readProviderGroupBinding: storage.bindings.readProviderGroupBinding,
  });
  return { policies, requestPolicy: createSubscriptionFastRequestPolicy(policies) };
}

const log = createLogger('host-codex-runtime');

export function createBridgeTokenReader(options: {
  check(): void;
  systemLogin: { reconcile(): Promise<void> };
  readAccessToken(providerId?: string): Promise<string | null> | string | null;
  isProfileHeld?: () => boolean;
  refusals?: ReturnType<typeof createHeldLoginRefusals>;
}) {
  return async (providerId?: string): Promise<string | null> => {
    options.check();
    const nativeLogin = !providerId || providerId === 'openai';
    const held = options.isProfileHeld?.() === true;
    if (nativeLogin && !held) await options.systemLogin.reconcile();
    options.check();
    const token = await options.readAccessToken(providerId);
    if (nativeLogin && token) options.refusals?.assertUsable('openai', token);
    if (held && nativeLogin && token && expiresWithinBridgeMargin(token)) throw heldLoginExpired();
    return token;
  };
}

export const BRIDGE_REFRESH_MARGIN_SEC = 120;
function expiresWithinBridgeMargin(token: string): boolean {
  const part = token.split('.')[1];
  if (!part) return false;
  try {
    const exp = (JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8')) as { exp?: unknown }).exp;
    return typeof exp === 'number' && Date.now() / 1000 >= exp - BRIDGE_REFRESH_MARGIN_SEC;
  } catch { return false; }
}
const heldLoginExpired = () => heldCredentialError('the ChatGPT sign-in has expired, and it is not renewed');

export function createHeldLoginRefusals(isProfileHeld: () => boolean) {
  const rejected = new Map<string, { token: string; reason: string }>();
  return {
    note(providerId: string, token: string | null, reason: string): void {
      if (token) rejected.set(providerId, { token, reason });
    },
    forgetIfReleased(): void { if (!isProfileHeld()) rejected.clear(); },
    assertUsable(providerId: string, token: string): void {
      if (!isProfileHeld()) { rejected.clear(); return; }
      const entry = rejected.get(providerId);
      if (!entry) return;
      if (entry.token !== token) { rejected.delete(providerId); return; }
      throw new Error(`${HOST_PROFILE_IN_USE_BY_DESKTOP}: OpenAI rejected this ChatGPT sign-in (${entry.reason}). It is not marked `
        + 'invalid while a Cindy desktop app running on its own uses this data. Quit that app, then try again.');
    },
  };
}

export function createHostBridgeLoginPorts(options: {
  check(): void;
  systemLogin: { reconcile(): Promise<void> };
  native: Pick<ReturnType<typeof createHostCodexCredentials>, 'readAccessToken' | 'captureDispatchProof'>;
  accounts: Pick<ReturnType<typeof createHostProviderConfig>['codexAccounts'], 'codexAccountHome' | 'codexAccountState' | 'invalidateCodexAccount'>;
  invalidateNative(reason: string): Promise<void>;
  isProfileHeld?: () => boolean;
  refusals?: ReturnType<typeof createHeldLoginRefusals>;
}) {
  const held = () => options.isProfileHeld?.() === true;
  const refusals = options.refusals ?? createHeldLoginRefusals(held);
  const accountToken = (home: string): string | null => {
    try {
      const token = JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8')).tokens?.access_token;
      return typeof token === 'string' && token ? token : null;
    } catch { return null; }
  };
  return {
    desktopCodexAuthAdapter: {
      getAccessToken: createBridgeTokenReader({ check: options.check, systemLogin: options.systemLogin,
        readAccessToken: providerId => options.native.readAccessToken(providerId), isProfileHeld: options.isProfileHeld, refusals }),
      invalidate: async (reason: string) => {
        if (held()) { refusals.note('openai', options.native.readAccessToken('openai'), reason); return; }
        await options.invalidateNative(reason);
      },
      captureOAuthDispatchProof: (accessToken: string, accountId: string | null, providerId?: string) =>
        options.native.captureDispatchProof(accessToken, accountId, providerId),
    },
    codexAccountHome: (providerId: string) => {
      const home = options.accounts.codexAccountHome(providerId);
      refusals.forgetIfReleased();
      if (held()) {
        const token = accountToken(home);
        if (token) {
          refusals.assertUsable(providerId, token);
          if (expiresWithinBridgeMargin(token)) throw heldLoginExpired();
        }
      }
      return home;
    },
    codexAccountState: (providerId: string) => options.accounts.codexAccountState(providerId),
    invalidateCodexAccount: async (providerId: string, reason: string, failedAccessToken: string) => {
      if (held()) { refusals.note(providerId, failedAccessToken, reason); return; }
      await options.accounts.invalidateCodexAccount(providerId, reason, failedAccessToken);
    },
  };
}

export function createHostEngineLoginPorts(options: {
  native: Pick<ReturnType<typeof createHostCodexCredentials>, 'readAccessToken'>;
  accounts: Pick<ReturnType<typeof createHostProviderConfig>['codexAccounts'], 'isCodexAccountProvider'>;
  invalidateNative(reason: string, context?: { providerId?: string; credentialGeneration?: string | null; credentialAttribution?: 'unproven' }): Promise<unknown>;
  isProfileHeld?: () => boolean;
  refusals: ReturnType<typeof createHeldLoginRefusals>;
}) {
  const held = () => options.isProfileHeld?.() === true;
  return {
    async invalidate(reason: string, context?: { providerId?: string; credentialGeneration?: string | null; credentialAttribution?: 'unproven' }): Promise<void> {
      if (!held()) { await options.invalidateNative(reason, context); return; }
      if (context?.providerId && context.providerId !== 'openai' && options.accounts.isCodexAccountProvider(context.providerId)) return;
      options.refusals.note('openai', options.native.readAccessToken('openai'), reason);
    },
    assertNativeLoginUsable(): void {
      const token = options.native.readAccessToken('openai');
      if (token) options.refusals.assertUsable('openai', token);
    },
  };
}

export function createHostCodexRuntime(options: {
  profileDir: string; binaryPath: () => string;
  sshCodex?: ReturnType<typeof createHostSshCodex>;
  config: ReturnType<typeof createHostProviderConfig>;
  modelAccess: ReturnType<typeof createHostModelAccess>;
  groupStorage: HostProviderGroupReads;
  mcp: ReturnType<typeof createHostMcpRuntime>;
  publish(channel: string, payload: unknown): void;
  isProfileHeld?: () => boolean;
  runtimeModelRequestPolicy?: ReturnType<typeof import('../../../desktop/src/main/maker-ipc/runtimeModelRequestCore.js').createRuntimeModelRequestProxyPolicy>;
}) {
  const owner = activeOwnerScopeKey();
  let closed = false;
  const current = () => !closed && owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
  const check = () => { if (!current()) throw new Error('CODEX_RUNTIME_OWNER_CHANGED'); };
  const publish = (channel: string, payload: unknown) => { if (current()) options.publish(channel, payload); };
  const { policies, requestPolicy } = createHostSubscriptionFastPolicies(options.groupStorage);
  const xai = createXaiAuthInvalidationHost(options.config.grok);
  const usage = createXaiRateLimitPublisher(publish);
  xai.setXaiAuthInvalidatedHandler(id => {
    usage.clearXaiRateLimitSnapshot(id);
    publish(MAKER_PUSH.PROVIDER_CHANGED, { providerId: id });
  });
  const getUserDataDir = () => { check(); return options.profileDir; };
  const credential = () => { check(); return options.modelAccess.gateway.credential || null; };
  const endpoint = () => { check(); return options.modelAccess.gateway.endpoint; };
  const native = createHostCodexCredentials(options.profileDir, options.config.codexAccounts);
  const systemAuthPath = resolveHostSystemCodexAuthPath();
  const systemLogin = createHostCodexSystemLogin({
    codexHome: path.join(options.profileDir, 'codex-home'), systemAuthPath,
    loginActive: () => options.config.codexAccounts.isCodexAccountLoginActive('openai'),
    isProfileHeld: options.isProfileHeld,
    onBindingClaimed: () => { if (current()) options.mcp.invalidatePiEnvironment(); },
  });
  void systemLogin.reconcile().catch(() => undefined);
  const inbound = createCodexProxyInbound(current);
  const proxy = createCodexProxyHost({
    isRequestDeltaEnabled: () => options.modelAccess.gateway.requestDeltaEnabled,
    authorizeInbound: ctx => inbound.authorizeInbound(ctx),
    bearerKeyFromHeaders, reportCindyGatewayKeyRejected: options.modelAccess.reportRejectedKey,
    ...createAttachmentRecoveryService({ getUserDataDir, media: { ...hostBlobStore, ...hostMediaIngest, ...hostMediaJournal } }), ...requestPolicy,
    ...(options.runtimeModelRequestPolicy ? {
      withRuntimeModelRequestPolicy: (...args: Parameters<ReturnType<typeof import('../../../desktop/src/main/maker-ipc/runtimeModelRequestCore.js').createRuntimeModelRequestProxyPolicy>['withRuntimeModelRequestPolicy']>) =>
        options.runtimeModelRequestPolicy!.withRuntimeModelRequestPolicy(...args),
      transformWebSocketModelRequest: (...args: Parameters<ReturnType<typeof import('../../../desktop/src/main/maker-ipc/runtimeModelRequestCore.js').createRuntimeModelRequestProxyPolicy>['transformWebSocketModelRequest']>) =>
        options.runtimeModelRequestPolicy!.transformWebSocketModelRequest(...args),
    } : {}),
    peekGrokAccessToken: options.config.grok.peekGrokAccessToken,
    isClaudeSubscriptionProviderId, isXaiSubscriptionProviderId,
    buildCodexGatewayBaseUrl: () => buildCodexGatewayBaseUrl(endpoint()), CODEX_OAUTH_UPSTREAM,
    claudeUpstreamEndpoint: endpoint,
    isOpenAiSubscriptionProviderId: options.config.codexAccounts.isOpenAiSubscriptionProviderId,
    createXaiProxyAuthInvalidationObserver: xai.createXaiProxyAuthInvalidationObserver,
    resolveDesktopOutboundProxy: resolveHostOutboundProxy, outboundFetch: hostOutbound.outboundFetch,
    ...createSilentEncryptedRetryStore({ getUserDataDir }), ...usage, ...routes,
    setAppliedCustomProviderRoutes: routes.setCodexAppliedCustomProviderRoutes,
  });
  const accounts = options.config.codexAccounts;
  const heldLogins = createHeldLoginRefusals(() => options.isProfileHeld?.() === true);
  const bridge = createAnthropicResponsesBridgeHost({
    subscriptionRequestAllowsFast: (...args) => requestPolicy.subscriptionRequestAllowsFast(...args),
    isXaiSubscriptionProviderId: (...args) => isXaiSubscriptionProviderId(...args),
    app: { getPath: () => getUserDataDir() },
    outboundFetch: (...args) => hostOutbound.outboundFetch(...args),
    getGrokAccessToken: (...args) => options.config.grok.getGrokAccessToken(...args),
    peekGrokAccessToken: (...args) => options.config.grok.peekGrokAccessToken(...args),
    invalidateXaiBridgeAuth: (...args) => xai.invalidateXaiBridgeAuth(...args),
    chatgptAccountIdFromTokens: (...args) => chatgptAccountIdFromTokens(...args),
    ...createHostBridgeLoginPorts({ check, systemLogin, native, accounts, invalidateNative: reason => invalidateNative(reason),
      isProfileHeld: options.isProfileHeld, refusals: heldLogins }),
    isOpenAiSubscriptionProviderId: (...args) => accounts.isOpenAiSubscriptionProviderId(...args),
    recordXaiRateLimitSnapshot: (...args) => usage.recordXaiRateLimitSnapshot(...args),
  });
  setCodexImageAuthBinding({
    hasAuth: providerId => providerId === 'openai' && current() && native.hasLogin(),
    getAuth: () => bridge.getChatgptBridgeAuth(),
    onAuthFailure: failure => bridge.invalidateChatgptBridgeAuth(failure),
  });
  const piWebSocket = createPiSubscriptionWebSocket({
    subscriptionRequestAllowsFast: (...args) => requestPolicy.subscriptionRequestAllowsFast(...args),
    getChatgptBridgeAuthForDispatch: (...args) => bridge.getChatgptBridgeAuthForDispatch(...args),
    invalidateChatgptBridgeAuth: (...args) => bridge.invalidateChatgptBridgeAuth(...args),
    isOpenAiSubscriptionProviderId: (...args) => accounts.isOpenAiSubscriptionProviderId(...args),
  });
  let retireLocalHosts: ((reason: string, preserveSubscriptionAccounts?: boolean) => Promise<void>) | null = null;
  const authBoundary = createCodexAuthBoundary({
    retireLocalHosts: async (reason, preserveSubscriptionAccounts) => { await retireLocalHosts?.(reason, preserveSubscriptionAccounts); },
    clearProxyAuthInjection: () => proxy.clearCodexProxyAuthInjection(),
    publishRuntimeRoute: () => publish(MAKER_PUSH.CODEX_RUNTIME_ROUTE_CHANGED, readRoute()),
    clearBridgeCredentialCache: () => bridge.clearChatgptBridgeCredentialCache(),
    invalidatePiEnvironment: () => options.mcp.invalidatePiEnvironment(),
    publish, warn: (message, fields) => log.warn(message, fields),
  });
  const invalidateNative = async (reason: string, context?: { providerId?: string; credentialGeneration?: string | null; credentialAttribution?: 'unproven' }) => {
    check();
    await invalidateHostCodexLogin({ codexHome: path.join(options.profileDir, 'codex-home'), systemAuthPath, reason, ...context,
      isCodexAccountProvider: id => id !== 'openai' && options.config.codexAccounts.isCodexAccountProvider(id),
      hostBound: context !== undefined,
      loginInProgress: () => options.config.codexAccounts.isCodexAccountLoginActive('openai'),
      isCurrent: current,
      disposeLocalHost: () => authBoundary.afterLogout(),
      onInvalidated: credentialScope => {
        options.config.nativeModelDiscovery?.authChanged('openai', false);
        authBoundary.afterInvalidation(reason, credentialScope);
      } });
  };
  const engineLogins = () => {
    const ports = createHostEngineLoginPorts({ native, accounts, invalidateNative, isProfileHeld: options.isProfileHeld, refusals: heldLogins });
    return { invalidateNative: ports.invalidate, assertNativeLoginUsable: ports.assertNativeLoginUsable };
  };
  const readRoute = () => {
    check();
    return { authInjection: proxy.getCodexProxyAuthInjectionState() ?? (native.hasLogin() ? 'oauth-bearer' : 'env-key') };
  };
  const modelContext = createHostModelContext({ readGatewayKey: credential, hasCodexOAuthLogin: native.hasLogin,
    codexAccountState: id => options.config.codexAccounts.codexAccountState(id),
    projectCatalog: options.config.piGoogleAiUltra?.projectCatalog,
    readSubscriptionPoolCodexModels: options.config.nativeModelDiscovery?.readSubscriptionPoolCodexModels,
    readSubscriptionPoolClaudeModels: options.config.nativeModelDiscovery?.readSubscriptionPoolClaudeModels,
    check });
  const spawnProxy: typeof proxy = {
    ...proxy,
    getCodexProxyEndpoint: () => inbound.track(proxy.getCodexProxyEndpoint(), proxy.isCodexProxyHandleReady()),
    getCodexControlPlaneProxyEndpoint: mode =>
      inbound.track(proxy.getCodexControlPlaneProxyEndpoint(mode), proxy.isCodexControlPlaneProxyHandleReady(mode)),
    getCodexCustomContextProxyEndpoint: key =>
      inbound.track(proxy.getCodexCustomContextProxyEndpoint(key), proxy.isCodexCustomContextProxyHandleReady(key)),
  };
  const prepare = createCodexSpawnConfig({
    get binaryPath() { return options.binaryPath(); }, proxy: spawnProxy,
    getCodexHome: () => { check(); return path.join(options.profileDir, 'codex-home'); },
    getCodexExtraSpawnConfig: options.mcp.prepareCodexMcp,
    broadcastCodexRuntimeRoute: async () => publish(MAKER_PUSH.CODEX_RUNTIME_ROUTE_CHANGED, readRoute()),
    readClaudeApiKey: credential, isReplacedCindyGatewayKey: options.modelAccess.isReplacedKey,
    hasCodexOAuthLogin: async () => native.hasLogin(),
    listProviders: () => options.config.publicViews(Boolean(credential())),
    getDesktopSelectableCatalog: modelContext.getSelectableCatalog,
    resolveDesktopModelContextProviderId: modelContext.resolveContextProviderId,
    readSubagentOAuth: (...args) => bridge.getChatgptBridgeAuthForDispatch(...args),
    prepareRemote: async (_providers, { remoteHostId }) => {
      if (!remoteHostId || !options.sshCodex) throw new Error('SSH Codex transport is not configured in this Host');
      return options.sshCodex.prepareRemote(remoteHostId);
    },
  });
  const threadStorage = createHostCodexThreadStorage({ profileDir: options.profileDir, accounts, check });
  const codexLocalModelSink = createCodexLocalModelSink(options.config.list);
  const deps = {
    ...threadStorage.deps,
    prepareCodexExtraSpawnConfig: async (...args) => {
      check();
      if (!args[1]?.remoteHostId) options.binaryPath();
      const value = inbound.withToken(await prepare(...args));
      check();
      return value;
    },
    disableCodexPluginRuntime: true,
    onCodexLocalModelsListed: async (models, providerId) => {
      if (!providerId && options.config.nativeModelDiscovery) {
        options.config.nativeModelDiscovery.noteCodexModels(models);
        return;
      }
      await codexLocalModelSink(models, providerId);
    },
    resolveCodexSubagentRoutingSignature: createCodexRoutingSignature(() => options.config.publicViews(Boolean(credential()))),
    resolveCodexLocalAuthPolicy: captureCodexLocalAuthPolicy,
    isCodexAccountProvider: id => id !== 'openai' && options.config.codexAccounts.isCodexAccountProvider(id),
    isolateCodexAccountSessions: true,
    registerCodexTextOnlyPolicy,
    registerCodexSystemPromptForThread: ({
      sessionId,
      threadId,
      text,
      subagentRoute,
      smartSubagentRoutes,
      reasoningEffort,
    }) => {
      check();
      proxy.registerComposed(sessionId, threadId, text, {
          ...(subagentRoute ? { subagentRoute } : {}),
          ...(smartSubagentRoutes
            ? {
                smartSubagentRoutes: withParentReasoningEffort(
                  smartSubagentRoutes,
                  reasoningEffort !== undefined ? reasoningEffort : null,
                ),
              }
            : {}),
        });
    },
    getCodexSubagentIdentity: ({ childThreadId }) => proxy.getObservedCodexSubagentIdentity(childThreadId),
    getCodexBudgetResponse: proxy.getCodexBudgetResponse,
    hasCodexUpstreamServerError: proxy.hasCodexUpstreamServerError,
    getRejectedCodexDownshiftModel: proxy.getRejectedCodexDownshiftModel,
    getObservedCodexUpstreamCapacity: proxy.getObservedCodexUpstreamCapacity,
    subscribeCodexUpstreamCapacity: proxy.subscribeCodexUpstreamCapacity,
    armCodexHttpRecovery: proxy.armCodexHttpRecovery,
    registerCodexChildThreadForParent: ({ parentThreadId, childThreadId }) => { check(); proxy.registerChildThread(parentThreadId, childThreadId); },
    registerCodexReviewerRouteContext: ({ sessionId, threadId, model }) => { check(); proxy.registerReviewerRouteContext(sessionId, threadId, model); },
  } satisfies Partial<AgentDeps>;
  return { deps, proxy, native, readRoute, publishRuntimeRoute: () => publish(MAKER_PUSH.CODEX_RUNTIME_ROUTE_CHANGED, readRoute()), modelContext,
    codexHistory: {
      readCodexThreadStorageReadOnly: threadStorage.readCodexThreadStorageReadOnly,
      locateCodexChild: threadStorage.locateCodexChild,
      classifyCodexHistoryOversized: threadStorage.classifyCodexHistoryOversized,
    },
    isCurrent: current, fastPolicies: policies, fastRequestPolicy: requestPolicy, closeSession: proxy.unregister,
    ...engineLogins(), authBoundary, systemAuthPath, systemLogin,
    inboundToken: () => inbound.token(),
    setLocalHostRetirement(handler: (reason: string, preserveSubscriptionAccounts?: boolean) => Promise<void>) { retireLocalHosts = handler; },
    subscriptions: { bridge, piWebSocket },
    async close() { closed = true; await proxy.disposeCodexProxy(); },
  };
}
