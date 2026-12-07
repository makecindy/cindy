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
import { createProviderGroupStore } from '../../../desktop/src/main/provider-group/storeCore.js';
import { createProviderGroupBindings } from '../../../desktop/src/main/provider-group/bindings.js';
import type { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { buildCodexGatewayBaseUrl, CODEX_OAUTH_UPSTREAM } from '../../../desktop/src/main/maker-host/codex-gateway-config.js';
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

/** The subscription Fast policies for one owner, shared by the Codex and Claude proxies. */
export function createHostSubscriptionFastPolicies(availabilityPolicy: ReturnType<typeof createAvailabilityPolicy>) {
  const groups = createProviderGroupStore(availabilityPolicy);
  const bindings = createProviderGroupBindings(groups);
  const policies = createSubscriptionFastPolicies({ ...groups, ...bindings });
  return { policies, requestPolicy: createSubscriptionFastRequestPolicy(policies) };
}

const log = createLogger('host-codex-runtime');

/**
 * The subscription bridge's native token read, as the desktop adapter's getAccessToken: the
 * native OpenAI login is reconciled with the system login before the token is read.
 */
export function createBridgeTokenReader(options: {
  check(): void;
  systemLogin: { reconcile(): Promise<void> };
  readAccessToken(providerId?: string): Promise<string | null> | string | null;
  /** Coexistence plan A: whether a Cindy desktop app running on its own uses this profile. */
  isProfileHeld?: () => boolean;
  /** Logins upstream rejected while held (createHeldLoginRefusals). */
  refusals?: ReturnType<typeof createHeldLoginRefusals>;
}) {
  return async (providerId?: string): Promise<string | null> => {
    options.check();
    const nativeLogin = !providerId || providerId === 'openai';
    // While a desktop uses this profile, the reconciliation is skipped: it can relink and rewrite
    // codex-home/auth.json, the login that desktop uses too (reviewer, 2026-11-17).
    const held = options.isProfileHeld?.() === true;
    if (nativeLogin && !held) await options.systemLogin.reconcile();
    options.check();
    const token = await options.readAccessToken(providerId);
    // Released, this read forgets what was remembered while held.
    if (nativeLogin && token) options.refusals?.assertUsable('openai', token);
    // The bridge renews a token that expires within its margin and writes the result back to
    // auth.json (anthropicResponsesBridgeHostCore.ts refreshIfNeeded). Two processes renewing one
    // login rotate each other's refresh token out, so while held the request fails instead, saying why.
    if (held && nativeLogin && token && expiresWithinBridgeMargin(token)) throw heldLoginExpired();
    return token;
  };
}

/** The bridge's own renewal margin (anthropicResponsesBridgeHostCore.ts REFRESH_MARGIN_SEC); a guard
 * test keeps the two equal. */
export const BRIDGE_REFRESH_MARGIN_SEC = 120;
/** As the bridge's isExpired: a token whose `exp` cannot be read is not renewed early. */
function expiresWithinBridgeMargin(token: string): boolean {
  const part = token.split('.')[1];
  if (!part) return false;
  try {
    const exp = (JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8')) as { exp?: unknown }).exp;
    return typeof exp === 'number' && Date.now() / 1000 >= exp - BRIDGE_REFRESH_MARGIN_SEC;
  } catch { return false; }
}
const heldLoginExpired = () => heldCredentialError('the ChatGPT sign-in has expired, and it is not renewed');

/**
 * Coexistence plan A (reviewer, 2026-11-17): a ChatGPT login the upstream rejected while a desktop
 * uses this profile. Nothing is marked, unbound or removed (that login is the desktop's too); the
 * rejection is remembered in this process, so later requests with the same token fail with the same
 * reason instead of reaching the upstream again. Once the profile is released everything is
 * forgotten: the next read reconciles, and a login that is really invalid takes the normal path.
 */
export function createHeldLoginRefusals(isProfileHeld: () => boolean) {
  const rejected = new Map<string, { token: string; reason: string }>();
  return {
    note(providerId: string, token: string | null, reason: string): void {
      if (token) rejected.set(providerId, { token, reason });
    },
    /** The first read after the profile is released forgets every remembered rejection. */
    forgetIfReleased(): void { if (!isProfileHeld()) rejected.clear(); },
    /** Throws the remembered refusal for this token while held; forgets a replaced login. */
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

/**
 * The login ports the Host gives the shared subscription bridge (anthropicResponsesBridgeHostCore.ts),
 * the default ChatGPT login and independently added Codex accounts alike. Released, they are the
 * runtime's own reads and invalidations. While a desktop uses this profile (its codex-home and
 * codex-accounts are that desktop's too): no reconciliation, no renewal of a token about to expire
 * (the bridge renews only after reading the account home, :322–330), and an upstream rejection
 * writes nothing (createHeldLoginRefusals).
 */
export function createHostBridgeLoginPorts(options: {
  check(): void;
  systemLogin: { reconcile(): Promise<void> };
  native: Pick<ReturnType<typeof createHostCodexCredentials>, 'readAccessToken' | 'captureDispatchProof'>;
  accounts: Pick<ReturnType<typeof createHostProviderConfig>['codexAccounts'], 'codexAccountHome' | 'codexAccountState' | 'invalidateCodexAccount'>;
  invalidateNative(reason: string): Promise<void>;
  isProfileHeld?: () => boolean;
  /** The rejections remembered while held, shared with the engine's ports (createHostEngineLoginPorts). */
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
      // The bridge has just matched the rejected token against getAccessToken above.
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

/**
 * The login ports the Host gives the Codex engine (runtime.ts createCodexLocalCliAuth): its
 * report that the server rejected the default login mid-turn (maker-core codex/index.ts
 * onAuthInvalidated → auth.invalidate), and a check before a task spawns on that login. Released,
 * the report is the runtime's invalidateNative. While a desktop uses this profile it writes nothing
 * (no suppression or invalidation marker, no unbinding, no removed auth.json) and is remembered in
 * the same refusals as the subscription bridge's: after either side saw a rejection, both the
 * bridge's requests and a native spawn fail with that reason until the token changes or the profile
 * is released.
 */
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
      // An independent account is never invalidated here (invalidateHostCodexLogin 'not-native').
      if (context?.providerId && context.providerId !== 'openai' && options.accounts.isCodexAccountProvider(context.providerId)) return;
      options.refusals.note('openai', options.native.readAccessToken('openai'), reason);
    },
    /** Before a task spawns on the default login: the remembered refusal, if any (forgotten once released). */
    assertNativeLoginUsable(): void {
      const token = options.native.readAccessToken('openai');
      if (token) options.refusals.assertUsable('openai', token);
    },
  };
}

/** Same Codex proxy and spawn policy as desktop, assembled with owner-bound Node IO. */
export function createHostCodexRuntime(options: {
  profileDir: string; binaryPath: string;
  sshCodex?: ReturnType<typeof createHostSshCodex>;
  config: ReturnType<typeof createHostProviderConfig>;
  modelAccess: ReturnType<typeof createHostModelAccess>;
  availabilityPolicy: ReturnType<typeof createAvailabilityPolicy>;
  mcp: ReturnType<typeof createHostMcpRuntime>;
  publish(channel: string, payload: unknown): void;
  /** Coexistence plan A: whether a Cindy desktop app running on its own uses this profile. */
  isProfileHeld?: () => boolean;
  /** Shared cross-Harness `will-model-request` proxy policy for local sessions. */
  runtimeModelRequestPolicy?: ReturnType<typeof import('../../../desktop/src/main/maker-ipc/runtimeModelRequestCore.js').createRuntimeModelRequestProxyPolicy>;
}) {
  const owner = activeOwnerScopeKey();
  let closed = false;
  const current = () => !closed && owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
  const check = () => { if (!current()) throw new Error('CODEX_RUNTIME_OWNER_CHANGED'); };
  const publish = (channel: string, payload: unknown) => { if (current()) options.publish(channel, payload); };
  const { policies, requestPolicy } = createHostSubscriptionFastPolicies(options.availabilityPolicy);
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
  // The desktop Codex adapter's reconciliation with the system login: only when installed
  // (codex-system-login.ts). One per runtime; an owner change builds a new runtime.
  const systemAuthPath = resolveHostSystemCodexAuthPath();
  const systemLogin = createHostCodexSystemLogin({
    codexHome: path.join(options.profileDir, 'codex-home'), systemAuthPath,
    loginActive: () => options.config.codexAccounts.isCodexAccountLoginActive('openai'),
    isProfileHeld: options.isProfileHeld,
    // The desktop's onOAuthBindingClaimed: a claimed credential is an auth boundary for Pi.
    onBindingClaimed: () => { if (current()) options.mcp.invalidatePiEnvironment(); },
  });
  // As the desktop's warmUp at startup: only an existing system login is reconciled.
  void systemLogin.reconcile().catch(() => undefined);
  // The Host's Codex loopback proxies require inbound credentials (codex-proxy-inbound.ts).
  const inbound = createCodexProxyInbound(current);
  const proxy = createCodexProxyHost({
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
  // The ChatGPT and SuperGrok subscription bridge the Claude and Pi proxy routes through
  // (desktop: anthropic-responses-bridge-host.ts, pi-subscription-websocket.ts), with this
  // profile's credentials. Ports resolve at call time.
  const accounts = options.config.codexAccounts;
  // One memory of the rejections seen while held, for the bridge and the engine alike.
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
    // The default login and independently added Codex accounts, with the coexistence hold.
    ...createHostBridgeLoginPorts({ check, systemLogin, native, accounts, invalidateNative: reason => invalidateNative(reason),
      isProfileHeld: options.isProfileHeld, refusals: heldLogins }),
    isOpenAiSubscriptionProviderId: (...args) => accounts.isOpenAiSubscriptionProviderId(...args),
    recordXaiRateLimitSnapshot: (...args) => usage.recordXaiRateLimitSnapshot(...args),
  });
  const piWebSocket = createPiSubscriptionWebSocket({
    subscriptionRequestAllowsFast: (...args) => requestPolicy.subscriptionRequestAllowsFast(...args),
    getChatgptBridgeAuthForDispatch: (...args) => bridge.getChatgptBridgeAuthForDispatch(...args),
    invalidateChatgptBridgeAuth: (...args) => bridge.invalidateChatgptBridgeAuth(...args),
    isOpenAiSubscriptionProviderId: (...args) => accounts.isOpenAiSubscriptionProviderId(...args),
  });
  // The desktop's Codex auth-boundary hooks (maker-host/index.ts) for this runtime: login,
  // logout and server-side invalidation of the profile's native login.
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
      // The account service's predicate, without the native connection (as runtime.ts gives CodexAgent).
      isCodexAccountProvider: id => id !== 'openai' && options.config.codexAccounts.isCodexAccountProvider(id),
      // The engine reports with a context; the subscription bridge reports without one.
      hostBound: context !== undefined,
      loginInProgress: () => options.config.codexAccounts.isCodexAccountLoginActive('openai'),
      // The desktop's isCodexDisconnectCurrent: this runtime's owner, without a pending boundary.
      isCurrent: current,
      // The desktop's invalidation runs logout(), whose cleanup calls onLogoutSuccess.
      disposeLocalHost: () => authBoundary.afterLogout(),
      onInvalidated: credentialScope => authBoundary.afterInvalidation(reason, credentialScope) });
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
    codexAccountState: id => options.config.codexAccounts.codexAccountState(id), check });
  // The spawn config reads proxy endpoints through this view, so only endpoints of running
  // proxies of this runtime are recorded; a gateway fallback endpoint never is.
  const spawnProxy: typeof proxy = {
    ...proxy,
    getCodexProxyEndpoint: () => inbound.track(proxy.getCodexProxyEndpoint(), proxy.isCodexProxyHandleReady()),
    getCodexControlPlaneProxyEndpoint: mode =>
      inbound.track(proxy.getCodexControlPlaneProxyEndpoint(mode), proxy.isCodexControlPlaneProxyHandleReady(mode)),
    getCodexCustomContextProxyEndpoint: key =>
      inbound.track(proxy.getCodexCustomContextProxyEndpoint(key), proxy.isCodexCustomContextProxyHandleReady(key)),
  };
  const prepare = createCodexSpawnConfig({
    binaryPath: options.binaryPath, proxy: spawnProxy,
    getCodexHome: () => { check(); return path.join(options.profileDir, 'codex-home'); },
    getCodexExtraSpawnConfig: options.mcp.prepareCodexMcp,
    broadcastCodexRuntimeRoute: async () => publish(MAKER_PUSH.CODEX_RUNTIME_ROUTE_CHANGED, readRoute()),
    readClaudeApiKey: credential, isReplacedCindyGatewayKey: options.modelAccess.isReplacedKey,
    hasCodexOAuthLogin: async () => native.hasLogin(),
    listProviders: () => options.config.publicViews(Boolean(credential())),
    getDesktopSelectableCatalog: modelContext.getSelectableCatalog,
    resolveDesktopModelContextProviderId: modelContext.resolveContextProviderId,
    // The desktop reads subagent OAuth through the same bridge (maker-host/index.ts readSubagentOAuth).
    readSubagentOAuth: (...args) => bridge.getChatgptBridgeAuthForDispatch(...args),
    prepareRemote: async (_providers, { remoteHostId }) => {
      if (!remoteHostId || !options.sshCodex) throw new Error('SSH Codex transport is not configured in this Host');
      return options.sshCodex.prepareRemote(remoteHostId);
    },
  });
  const threadStorage = createHostCodexThreadStorage({ profileDir: options.profileDir, accounts, check });
  // Typed by its literal (checked against AgentDeps) so the Codex bag in runtime.ts sees exactly these ports.
  const deps = {
    ...threadStorage.deps,
    prepareCodexExtraSpawnConfig: async (...args) => { check(); const value = inbound.withToken(await prepare(...args)); check(); return value; },
    disableCodexPluginRuntime: true,
    onCodexLocalModelsListed: createCodexLocalModelSink(options.config.list),
    resolveCodexSubagentRoutingSignature: createCodexRoutingSignature(() => options.config.publicViews(Boolean(credential()))),
    resolveCodexLocalAuthPolicy: captureCodexLocalAuthPolicy,
    isCodexAccountProvider: id => id !== 'openai' && options.config.codexAccounts.isCodexAccountProvider(id),
    isolateCodexAccountSessions: true,
    registerCodexTextOnlyPolicy,
    // As the desktop (maker-host/index.ts): the smart subagent routes of this thread carry the
    // parent task's current reasoning effort.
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
          // 共享的 app-server 目录不带档位。只给这条线程的智能路由盖上父任务当前档位，
          // 避免恢复后子代理掉回目录默认 low。优先用登记时带上的活档位：冷恢复
          // 这一刻 session store 还没从数据库 hydrate。
          // 空字符串是「不用推理」的显式哨兵，不能再去 store 里找一个默认档。
          // 字段缺席是「这一轮没有已选档位」（agent 不把目录默认 high 登记过来），
          // 同样不盖章：store 在任务从没存过档位时也会被填成目录默认，读它
          // 会把子代理自己选的 low 盖掉。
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
    getRejectedCodexDownshiftModel: proxy.getRejectedCodexDownshiftModel,
    getObservedCodexUpstreamCapacity: proxy.getObservedCodexUpstreamCapacity,
    subscribeCodexUpstreamCapacity: proxy.subscribeCodexUpstreamCapacity,
    armCodexHttpRecovery: proxy.armCodexHttpRecovery,
    registerCodexChildThreadForParent: ({ parentThreadId, childThreadId }) => { check(); proxy.registerChildThread(parentThreadId, childThreadId); },
  } satisfies Partial<AgentDeps>;
  return { deps, proxy, native, readRoute, publishRuntimeRoute: () => publish(MAKER_PUSH.CODEX_RUNTIME_ROUTE_CHANGED, readRoute()), modelContext,
    /** This runtime's native Codex history, read only (context recovery's history classification). */
    codexHistory: {
      readCodexThreadStorageReadOnly: threadStorage.readCodexThreadStorageReadOnly,
      locateCodexChild: threadStorage.locateCodexChild,
      classifyCodexHistoryOversized: threadStorage.classifyCodexHistoryOversized,
    },
    /** Whether this runtime still belongs to the current owner (the agent graph's Codex token reader). */
    isCurrent: current, fastPolicies: policies, fastRequestPolicy: requestPolicy, closeSession: proxy.unregister,
    // The engine's ports (createHostEngineLoginPorts): its rejection report and the spawn check.
    ...engineLogins(), authBoundary, systemAuthPath, systemLogin,
    /** What this runtime's Codex processes carry to its proxies (tests; never logged). */
    inboundToken: () => inbound.token(),
    /** How this runtime retires the local Codex hosts (the agent graph's CodexAgent). */
    setLocalHostRetirement(handler: (reason: string, preserveSubscriptionAccounts?: boolean) => Promise<void>) { retireLocalHosts = handler; },
    /** For the Claude and Pi proxy; also cleared on every Codex login and logout, as on the desktop. */
    subscriptions: { bridge, piWebSocket },
    async close() { closed = true; await proxy.disposeCodexProxy(); },
  };
}
