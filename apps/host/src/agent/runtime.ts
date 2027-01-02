import { withServicePath } from '../service-path.js';
import { reconcileOrcaRemoteWorkerBeforePublish } from '../../../desktop/src/main/maker-ipc/orcaSessionStartOptions.js';
import { checkSshDispatch } from '../ssh/task-dispatch.js';
import { applyProjectDirectoriesForTurn, prepareClaudeWorkerProjectDirectories } from '../../../desktop/src/main/projectDirectoryRuntime.js';
import { ensureLocalTurnCheckoutReady } from '../../../desktop/src/main/worktree/WorktreeManager.js';
import { createOneShotUsageRecorder } from '../../../desktop/src/main/usage/auxiliaryUsage.js';
import { getDesktopClaudeReadOnlyAllowedTools, getDesktopMcpToolApprovalPolicy } from '../../../desktop/src/main/maker-host/mcp-tool-approval-policy.js';
import { claudeSubagentUsageBridge } from '../../../desktop/src/main/maker-host/claude-subagent-usage-bridge.js';
import { createHostClaudeSubagentModelAccess } from './subagent-model-access.js';
import { retireHostCodexAccountUsage } from './codexAccountUsageCore.js';
import { createHostCodexAuthTokenReader } from './codex-token-reader.js';
import {
  readNativeCodexCatalog, findCodexCatalogModel, nativeCodexFallbackModel,
  patchCodexModelMaxContextWindow, prepareCodexGuestModelCatalog,
} from '../../../desktop/src/main/maker-host/codex-custom-context-catalog.js';
import { CODEX_PROVIDER_OAUTH_PLACEHOLDER_KEY } from '../../../desktop/src/main/maker-host/codex-gateway-config.js';
import { parseCodexAccountIdentity } from '../../../desktop/src/main/maker-host/codex-auth-identity.js';

import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { readModelGroupRoutedAccount } from '../../../desktop/src/main/model-groups/sessionBindings.js';
import type { SubscriptionAccountRouting } from '../../../desktop/src/main/subscription-accounts/agentCore.js';
import { effectiveSourceIdForModel } from '@cindy/model-providers';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { readHostMemorySettings } from './memory-settings.js';
import { withholdAccountMemoryIndexInSharedConversation } from '../../../desktop/src/main/maker-host/shared-conversation-memory.js';
import { isSessionSharedTaskActive } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { isSharedChannelSession, noteSessionStartAccountIndex } from '../../../desktop/src/main/im/shared/channelSessionLanes.js';
import { ClaudeCodeAgent } from '@cindy/maker-core/agents/claude-code';
import { CodexAgent } from '@cindy/maker-core/agents/codex';
import { hasProxyEnvConfig } from '@cindy/anthropic-compat-proxy';
import { Maker, PiAgent } from '@cindy/maker-core';
import { scanPiCustomizations } from '@cindy/maker-core/customization-scanner';
import type { AgentDeps, AgentKind, BaseAgent, AuthAdapter, AuthAdapterOptions, AuthLoginOptions, AuthState, ClaudeCommandGateAdapter, EngineKind, MakerDeps, MakerMemoryManager, Session } from '@cindy/maker-core';
import { pluginEngineStartFastMode } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { installPluginEnginesCore } from '../../../desktop/src/main/maker-host/acpHostCore.js';
import { getPluginHarnessRegistry } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import { createPluginHarnessModelProxyOpener } from '../../../desktop/src/main/maker-host/pluginHarnessModelProxy.js';
import { detectXaiBridgeAuthInvalidationReason } from '../../../desktop/src/main/maker-host/xai-bridge-auth-invalidation.js';
import { hostOutbound } from '../outbound.mjs';
import { builtinAgentKindOrNull } from '../../../desktop/src/main/maker-host/engineKind.js';
import { createPluginEngineSkillLister } from '../../../desktop/src/main/maker-host/pluginEngineSkills.js';

import { hasClaudeNativeLogin } from '../../../desktop/src/main/maker-host/claude-native-auth.ts';
import { peekClaudeCliLoginStatus } from '../../../desktop/src/main/maker-host/claude-native-cli-status.js';
import { ensureCliProxyBridge } from '../../../desktop/src/main/maker-host/cli-proxy-bridge.js';
import { HOST_PROFILE_IN_USE_BY_DESKTOP } from './profile-coexistence.js';
import {
  CODEX_POOL_RESET_PREFIX,
  resolveHostPooledCodexAuthEnv,
  resolveHostPooledCodexAuthState,
} from '../device-link-usage-plugins.js';
import { createMakerLogger } from '../../../desktop/src/main/maker-host/logger-adapter.js';
import { getHostOutboundPathSnapshotFor, resolveHostOutboundProxy } from '../outbound-proxy.ts';
import { readCodexLocalAuthState } from '../../../desktop/src/main/maker-host/codex-local-auth-state.js';
import { removeLegacyCodexAuthAlias } from '../../../desktop/src/main/maker-host/codex-auth-link.js';
import { codexSharedAuthLinkUnavailableReason } from '../../../desktop/src/shared/codexAuthReason.js';
import { commitHostCodexDisconnectBoundary, createHostCodexRecoveryVerifier, detachSuppressedLegacyCodexHardlink, finalizeHostCodexLoginRecoveryScope, readHostCodexDisconnectReason, readHostCodexInvalidation, readHostCodexRecoveryRequirement } from './codex-invalidation.js';
import { createHostCodexSystemLogin, detectHostCodexCredentialScope, resolveHostSystemCodexAuthPath } from './codex-system-login.js';
import { CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY, isAnthropicWireModel } from '../../../desktop/src/main/maker-host/claude-gateway-config.js';
import { createPiAuthAdapter } from '../../../desktop/src/main/maker-host/pi-auth.js';
import { createPiNativeCompatOverridesStore } from '../../../desktop/src/main/maker-host/piNativeCompatOverridesStoreCore.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { CLAUDE_ACCOUNT_RETIRED_REASON, isXaiSubscriptionProviderId, subscriptionAccountKind } from '../../../desktop/src/main/maker-host/subscription-account-kind.js';
import { getActiveCatalog, getLocalCatalogOverridesSnapshot } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { getSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import { assertSessionImageInputSupported } from '../../../desktop/src/main/maker-host/sessionImageInputCore.js';
import { readPoolExecutionRoute } from '../../../desktop/src/main/subscription-accounts/session.js';
import { resolvePiCindyGatewayModelApi, resolvePiCindyGatewayModelSpec } from '../../../desktop/src/main/maker-host/piNativeProvidersCore.js';
import { createHostPiNativeProviders } from './pi-native-providers.js';
import type { HostSharedGlobalSkills } from './shared-global-skills.js';
import { spawnHostPiSubagentRunner } from './pi-subagent-runner.js';
import { createHostPiPackages } from './pi-packages.js';
import { createHostPiKernelManager } from './pi-kernel.js';
import { deriveAvailableModels, refreshCatalogDerivedModels, resolveModelContextProviderId, resolvePiGatewayDescriptorProviderId, resolvePiRuntimeModelDescriptor } from '../../../desktop/src/main/maker-host/catalog-to-descriptors.js';
import { desktopCapabilityRoutingPolicyFor, withHostSuppressedSkillPaths } from '../../../desktop/src/main/maker-host/capability-routing.js';
import { createCodexCapabilityRouting } from '../../../desktop/src/main/maker-host/codexCapabilityRouting.js';
import { createPluginRegistry } from '../../../desktop/src/main/maker-host/plugins/index.js';
import { createClaudeModelResolvers, createCodexModelResolvers, createPiModelResolvers } from '../../../desktop/src/main/maker-host/engineModelResolvers.js';
import { isNativeProviderAuthBound, bindNativeProviderAuth, unbindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';

import { GatewayCodexRestartService } from '../../../desktop/src/main/maker-ipc/gatewayCodexRestart.js';
import { createHostDeferredCodexRestart } from './codex-deferred-restart.js';
import { createDeferredRestartSettledWake } from '../../../desktop/src/main/maker-ipc/deferredRestartQueueWiring.js';
import { refreshCodexGatewayRuntime } from '../../../desktop/src/main/maker-host/codexGatewayRefresh.js';
import { isLocalSessionBusy, prepareLocalCodexCredentialModeSwitch } from '../../../desktop/src/main/maker-host/codex-credential-switch.js';
import type { createHostProviderConfig } from './provider-config.js';
import type { createHostMcpRuntime } from './mcp-runtime.js';
import type { createHostSshCodex } from '../ssh/codex.js';
import type { createHostCodexRuntime } from './codex-runtime.js';
import type { createHostClaudeProxyRuntime } from './claude-proxy-runtime.js';
import { createHostModelContext } from './model-context.js';
import { readDisabledSkillPaths } from '../../../desktop/src/main/skillhub/activationPreferences.js';
import type { createHostCompanionStart } from './companion-start.js';
import { createHostStartOptions, type HostStartOptionsPorts } from './start-options.js';
import type { createHostSessionReader } from './companion-assembly.js';
import { consumeHostReviewerStart } from './create-runtime-session.js';
import { readNativeRewindPoint } from './m10/nativeRewindPoint.js';
import { assertHostTaskExecutionSupported, assertNoProviderGroupBinding, isDeviceAgentTask } from './send-preflight.js';
import { createBashConcurrencyHooks, mergeClaudeHooks } from '../../../desktop/src/main/maker-host/claude-hooks/bash-concurrency-hook.js';
import { createReadImageHook } from '../../../desktop/src/main/maker-host/claude-hooks/read-image-hook.js';
import { createDesktopInputShellGuardEvaluator } from '../../../desktop/src/main/maker-host/claude-hooks/desktop-input-shell-guard-hook.js';
import { createMacosHeadlessChromeShellGuardEvaluator } from '../../../desktop/src/main/maker-host/claude-hooks/macos-headless-chrome-shell-guard-hook.js';
import { sharedCodexCommandGate, sharedCommandGate } from '../../../desktop/src/main/maker-host/shared-command-gate.js';
import { captureKnownFileBefore, noteOpaqueTurnChange, recordKnownFilePreimage } from '../../../desktop/src/main/turn-change-set/store.js';
import { isCurrentCodexImport, readCodexHistoryHasProductPrompt, writeCodexHistoryHasProductPrompt } from '../../../desktop/src/main/maker-host/session-storage.js';
import { buildPiRuntimeConfig, claudeUpstreamEndpoint, createAgentRuntimeConfigs } from '../../../desktop/src/main/maker-host/runtimeConfigsCore.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import type { HostAuxiliaryModels } from './auxiliary-models.js';
import { createHostAutoReview } from './auto-review.js';
import { createClaudeAutoPermissionFallbackCoordinator, setClaudeAutoClassifierUnavailableListener } from '../../../desktop/src/main/maker-host/claude-auto-permission-fallback.js';
import { registerAgentProcess, registerCodexProcessRole } from '../../../desktop/src/main/process-monitor/codex-process-registry.js';
import { resolveSessionCcDebugFile, trackSessionCcDebugFile } from '../../../desktop/src/main/logger.js';
import { readCodexCompactionState } from '../../../desktop/src/main/maker-host/compaction-settings-store.js';
import { derivePersistedSessionRetentionTokenSecretHex } from '../../../desktop/src/main/maker-ipc/retentionTokenSecretCore.js';
import { explicitPorts } from './explicit-ports.js';
import {
  PORTS_ONLY_CLAUDE_AND_CODEX_READ, PORTS_ONLY_CLAUDE_AND_PI_READ, PORTS_ONLY_CLAUDE_READS, PORTS_ONLY_CODEX_READS,
  PORTS_ONLY_PI_READS,
} from './agent-deps-engines.js';

type HostProviderConfig = ReturnType<typeof createHostProviderConfig>;

export interface HostGateway { readonly endpoint?: string; readonly credential?: string | null }

export interface HostProviderRoute { anthropicBaseUrl: string; apiKey?: string | null }
export type HostProviderRouteResolver = (providerId: string, agent: AgentKind) => Promise<HostProviderRoute | null>;

import { createHostSharedModelTasks, type HostSharedModelScope } from '../assembly/shared-model-tasks.js';
import { createHostScheduleAgentStarter } from './scheduler-agent-starter.js';
import { createTurnProviderCheck } from './turnProviderCore.js';
import { isHostGroupAssigned } from './wave4/providerGroup/groupAssignedCore.js';
import type { createHostDeviceLink } from '../device-link.js';

import { closeDeviceShareSession, prepareDeviceShareSession, type DeviceShareSessionPorts } from '../../../desktop/src/main/device-link/deviceShareSessionCore.js';

export interface HostAgentGraphOptions {
  deviceShareSession?: DeviceShareSessionPorts;
  llamaCppPreflight?: import('./pi-native-providers.js').HostManagedModelPreflight;
  userDataDir: string;
  providerConfig: HostProviderConfig;
  deviceLink?: () => ReturnType<typeof createHostDeviceLink> | null;
  sharedModels?: HostSharedModelScope;
  readProviderGroupBinding?: Parameters<typeof createHostScheduleAgentStarter>[0]['readProviderGroupBinding'];
  isProviderGroupTask?: (sessionId: string, providerId: string, nativeId: string | null) => boolean;
  providerGroupDevices?: Pick<import('./wave4/providerGroup/deviceDispatchCore.js').ProviderGroupDeviceDispatch, 'admitsDevice' | 'guardStarter'>;
  mcpRuntime: ReturnType<typeof createHostMcpRuntime>;
  codexRuntime?: ReturnType<typeof createHostCodexRuntime> | null;
  fastPolicies?: HostStartOptionsPorts['fastPolicies'];
  sshCodex?: ReturnType<typeof createHostSshCodex>;
  claudeProxy?: ReturnType<typeof createHostClaudeProxyRuntime> | null;
  storage: MakerDeps['storage'];
  gateway?: HostGateway | null;
  resolveProviderRoute?: HostProviderRouteResolver;
  binaryPath?: (() => string) | null;
  codexBinaryPath?: () => string;
  piBinaryPath?: string;
  makerMemory?: MakerMemoryManager;
  mcpProviders?: NonNullable<AgentDeps['mcpProviders']>;
  companion?: ReturnType<typeof createHostCompanionStart>;
  resolveSessionEnvironment?: AgentDeps['resolveSessionEnvironment'];
  servicePath?: Promise<void>;
  orca?: Pick<import('./orca.js').HostOrca, 'prepareStart' | 'started'>;
  readSessionForRun?: ReturnType<typeof createHostSessionReader>;
  onSessionClose?: (id: string, close: { reason: string; transient: boolean }) => unknown;
  onWorktreeChanged?: (sessionId: string) => void;
  isSessionInTurn?: (id: string) => boolean;
  hasQueuedWorkerUserInput?: (id: string) => boolean;
  resolveLocalMcpDuplicateChoices?: AgentDeps['resolveLocalMcpDuplicateChoices'];
  wakeSession?: (id: string, reason: string) => void;
  ensureProviderCatalog?: () => Promise<unknown>;
  observeEngineTurn?: Parameters<typeof installPluginEnginesCore>[0]['observeEngineTurn'];
  getGhostRosterPrompt?: AgentDeps['getGhostRosterPrompt'];
  readInstalledPlugins?: () => readonly { id: string; enabled: boolean }[];
  toolLifecycleControl?: AgentDeps['toolLifecycleControl'];
  nativeRecoveryObserver?: AgentDeps['nativeRecoveryObserver'];
  getManagedSkills?: AgentDeps['getManagedSkills'];
  harnessRoot?: string;
  appVersion?: string;
  reportGatewayKeyRejected?: (key: string) => void;
  readAuthRealm?: () => string | null;
  onNativeModelsChanged?: (providerId: 'anthropic' | 'openai') => void;
  onPiPackagesChanged?: () => void;
  assertWritable?: () => void;
  isProfileHeld?: () => boolean;
  profileHoldGeneration?: () => number;
  sharedGlobalSkills?: Pick<HostSharedGlobalSkills, 'ensureSharedGlobalSkills' | 'beforeClaudeLaunch'> | null;
  expandRouteRef?: (routeId: string) => string[];
  auxiliary?: HostAuxiliaryModels;
  subagentRouteMembers?: (routeId: string) => readonly { providerId: string; model: string }[];
  piKernelOfficialBaseUrl?: string;
}

function withClaudeSkillPreparation<T extends AuthAdapter>(adapter: T, skills: HostAgentGraphOptions['sharedGlobalSkills']): T {
  if (!skills) return adapter;
  return {
    ...adapter,
    async getAuthEnv(options?: AuthAdapterOptions) {
      options?.nativeSubscriptionAccount?.assertCurrent();
      await skills.beforeClaudeLaunch();
      return adapter.getAuthEnv(options);
    },
  };
}

export const LOGGER = createMakerLogger('maker');

const missingRouteResolver: HostProviderRouteResolver = async () => { throw new Error('Provider credential resolver is unavailable'); };
const notHeld = () => false;
const LOGIN_STATE_UNKNOWN_WHILE_HELD: AuthState = Object.freeze({ authenticated: false, errorReason: HOST_PROFILE_IN_USE_BY_DESKTOP });

function bindAuthOwner<T extends AuthAdapter>(adapter: T): T {
  const owner = activeOwnerScopeKey();
  const current = () => activeOwnerScopeKey() === owner && !isAppSessionBoundaryPending();
  const check = () => { if (!current()) throw new Error('AUTH_OWNER_CHANGED'); };
  return {
    ...adapter,
    async getState(options?: AuthAdapterOptions) {
      if (!current()) return { authenticated: false, errorReason: 'owner_changed' };
      const state = await adapter.getState(options);
      return current() ? state : { authenticated: false, errorReason: 'owner_changed' };
    },
    ...(adapter.peekState ? {
      async peekState(options?: AuthAdapterOptions) {
        if (!current()) return { authenticated: false, errorReason: 'owner_changed' };
        const state = await adapter.peekState!(options);
        return current() ? state : { authenticated: false, errorReason: 'owner_changed' };
      },
    } : {}),
    async getAuthEnv(options?: AuthAdapterOptions) {
      check(); const env = await adapter.getAuthEnv(options); check(); return env;
    },
    async triggerLogin(options?: AuthLoginOptions) { check(); const state = await adapter.triggerLogin(options); check(); return state; },
    async logout() { check(); await adapter.logout(); check(); },
  };
}


function claudeAccountEnv(account: NonNullable<AuthAdapterOptions['nativeSubscriptionAccount']>): Record<string, string> {
  account.assertCurrent();
  return account.defaultProfile ? {} : { CLAUDE_CONFIG_DIR: account.configDir };
}

export function createClaudeSubscriptionAuth(gateway: HostGateway | null | undefined, resolveRoute: HostProviderRouteResolver = missingRouteResolver, cli?: HostProviderConfig['claudeNative'],
  isProfileHeld: () => boolean = notHeld) {
  const owner = activeOwnerScopeKey();
  const current = () => owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
  const canProbe = () => current() && !isProfileHeld();
  const resolveState = async (mode: 'strict' | 'peek', opts?: AuthAdapterOptions): Promise<AuthState> => {
    if (opts?.nativeSubscriptionAccount) return opts.nativeSubscriptionAccount.readState();
    if (opts?.providerId && !['xd', 'cindy', 'anthropic'].includes(opts.providerId)) {
      try { await resolveRoute(opts.providerId, 'claude-code'); return { authenticated: true, authSource: 'api-key', identity: opts.providerId }; }
      catch { return { authenticated: false, errorReason: 'not_connected' }; }
    }
    if (cli && isNativeProviderAuthBound('anthropic')) {
      const cached = peekClaudeCliLoginStatus();
      if (!isProfileHeld()) {
        await cli.readClaudeCliLoginStatus(
          mode === 'peek' && cached !== null
            ? { maxAgeMs: 30_000, staleWhileRevalidate: true }
            : mode === 'strict' && cached?.loggedIn === false
              ? { maxAgeMs: 0, force: true, canProbe }
              : { maxAgeMs: 30_000 },
        );
        if (!current()) return { authenticated: false, errorReason: 'owner_changed' };
        if (isProfileHeld() && !peekClaudeCliLoginStatus()) return { ...LOGIN_STATE_UNKNOWN_WHILE_HELD };
      } else if (!cached) return { ...LOGIN_STATE_UNKNOWN_WHILE_HELD };
    }
    return hasClaudeNativeLogin()
      ? { authenticated: true, authSource: 'oauth', identity: 'Claude subscription' }
      : { authenticated: false, errorReason: 'not_connected' };
  };
  return bindAuthOwner({
    getState: (opts?: AuthAdapterOptions) => resolveState('strict', opts),
    peekState: (opts?: AuthAdapterOptions) => resolveState('peek', opts),
    async triggerLogin(_options?: AuthLoginOptions) {
      if (!cli) throw new Error('Claude CLI is unavailable');
      const signal = cli.beginClaudeCliLogin();
      const result = await cli.runClaudeCliLogin(signal);
      if (!current() || signal.aborted) return { authenticated: false, errorReason: 'login_cancelled' };
      if (!result.ok) return { authenticated: false, errorReason: result.reason };
      bindNativeProviderAuth('anthropic', { sharedSystem: true });
      return { authenticated: true, authSource: 'oauth', identity: result.status.email };
    },
    cancelLogin() { cli?.cancelClaudeCliLogin(); },
    async logout() {
      cli?.cancelClaudeCliLogin();
      unbindNativeProviderAuth('anthropic', { revoked: true });
    },
    async getAuthEnv(opts?: AuthAdapterOptions) {
      const networkEnv = async () => (cli ? cli.claudeCliNetworkEnv() : {});
      if (opts?.nativeSubscriptionAccount) return { ...(await networkEnv()), ...claudeAccountEnv(opts.nativeSubscriptionAccount) };
      const custom = opts?.providerId && !['xd', 'cindy', 'anthropic'].includes(opts.providerId) ? await resolveRoute(opts.providerId, 'claude-code') : null;
      if (custom) {
        return {
          ANTHROPIC_BASE_URL: custom.anthropicBaseUrl,
          ANTHROPIC_API_KEY: custom.apiKey ?? 'cindy-keyless-provider',
        };
      }
      return networkEnv();
    },
  });
}

type ClaudeProxyAuthView = Pick<ReturnType<typeof createHostClaudeProxyRuntime>, 'isReady' | 'endpoint' | 'inboundSecret' | 'gatewayInboundSecret'>;
type GrokLoginView = Pick<HostProviderConfig['grok'], 'hasGrokOAuthLogin' | 'grokAccountIdentity'>;

function createClaudeProxyAuth(gateway: HostGateway | null | undefined, native: ReturnType<typeof createClaudeSubscriptionAuth>,
  proxy: ClaudeProxyAuthView, cli?: HostProviderConfig['claudeNative'], grok?: GrokLoginView, isProfileHeld: () => boolean = notHeld) {
  const gatewayKey = () => gateway?.credential || null;
  const viaProxy = (secret: string): Record<string, string> | null =>
    (proxy.isReady() ? { ANTHROPIC_API_KEY: secret, ANTHROPIC_BASE_URL: proxy.endpoint() } : null);
  const gatewayEnv = () => viaProxy(proxy.gatewayInboundSecret()) ?? { ANTHROPIC_API_KEY: gatewayKey()! };
  const providerEnv = () => viaProxy(proxy.inboundSecret()) ?? { ANTHROPIC_API_KEY: CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY };
  const owner = activeOwnerScopeKey();
  const current = () => owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
  const canProbe = () => current() && !isProfileHeld();
  const nativeLoginState = async (mode: 'strict' | 'peek' = 'strict'): Promise<AuthState> => {
    const bound = Boolean(cli) && isNativeProviderAuthBound('anthropic');
    const cached = peekClaudeCliLoginStatus();
    if (bound && isProfileHeld() && !cached) return { ...LOGIN_STATE_UNKNOWN_WHILE_HELD };
    const login = !bound ? null : isProfileHeld()
      ? cached
      : await cli!.readClaudeCliLoginStatus(
        mode === 'peek' && cached !== null
          ? { maxAgeMs: 60_000, staleWhileRevalidate: true }
          : mode === 'strict' && cached?.loggedIn === false
            ? { maxAgeMs: 0, force: true, canProbe }
            : { maxAgeMs: 60_000 },
      );
    if (!current()) return { authenticated: false, errorReason: 'owner_changed' };
    if (bound && isProfileHeld() && !peekClaudeCliLoginStatus()) return { ...LOGIN_STATE_UNKNOWN_WHILE_HELD };
    return login?.loggedIn
      ? { authenticated: true, identity: 'Claude.ai · OAuth', authSource: 'oauth' }
      : { authenticated: false, errorReason: 'no_oauth' };
  };
  const networkEnv = async () => (cli ? cli.claudeCliNetworkEnv() : {});
  const servesModel = (model: string | undefined) => model === undefined || isAnthropicWireModel(model);
  const resolveState = async (mode: 'strict' | 'peek', opts?: AuthAdapterOptions): Promise<AuthState> => {
    if (opts?.nativeSubscriptionAccount && opts.providerId === 'openai' && !proxy.isReady())
      return { authenticated: false, errorReason: 'proxy_not_ready' };
    if (opts?.nativeSubscriptionAccount) return opts.nativeSubscriptionAccount.readState();
    const kind = opts?.providerId ? subscriptionAccountKind(opts.providerId) : null;
    if (opts?.providerId && kind) {
      if (!proxy.isReady()) return { authenticated: false, errorReason: 'proxy_not_ready' };
      if (kind === 'claude') return { authenticated: false, errorReason: CLAUDE_ACCOUNT_RETIRED_REASON, authSource: 'oauth' };
      return { authenticated: grok?.hasGrokOAuthLogin(opts.providerId) ?? false,
        identity: grok?.grokAccountIdentity(opts.providerId), authSource: 'oauth' };
    }
    if (opts?.credentialMode === 'gateway-key') {
      return gatewayKey() ? { authenticated: true, identity: 'API Key · Cindy AI', authSource: 'api-key' }
        : { authenticated: false, errorReason: 'no_key' };
    }
    if (opts?.credentialMode === 'provider-oauth') {
      return proxy.isReady() ? { authenticated: true, identity: 'Provider · Proxy', authSource: 'api-key' }
        : { authenticated: false, errorReason: 'proxy_not_ready' };
    }
    if (opts?.credentialMode === 'oauth-bearer') return nativeLoginState(mode);
    if (gatewayKey()) return { authenticated: true };
    const login = await nativeLoginState(mode);
    if (login.errorReason === HOST_PROFILE_IN_USE_BY_DESKTOP) return login;
    if (!login.authenticated) return { authenticated: false, errorReason: 'no_key' };
    return servesModel(opts?.model) ? login : { authenticated: true };
  };
  return bindAuthOwner({
    getState: (opts?: AuthAdapterOptions) => resolveState('strict', opts),
    peekState: (opts?: AuthAdapterOptions) => resolveState('peek', opts),
    triggerLogin: (options?: AuthLoginOptions) => native.triggerLogin(options),
    cancelLogin: () => native.cancelLogin(),
    logout: () => native.logout(),
    async getOneShotAuth(): Promise<{ apiKey: string; baseURL?: string } | null> {
      const apiKey = gatewayKey();
      if (!apiKey) return null;
      if (hasClaudeNativeLogin()) return { apiKey, baseURL: claudeUpstreamEndpoint() };
      const route = viaProxy(proxy.gatewayInboundSecret());
      return route ? { apiKey: route.ANTHROPIC_API_KEY, baseURL: route.ANTHROPIC_BASE_URL } : null;
    },
    async getAuthEnv(opts?: AuthAdapterOptions): Promise<Record<string, string>> {
      if (opts?.nativeSubscriptionAccount) {
        return { ...(await networkEnv()), ...claudeAccountEnv(opts.nativeSubscriptionAccount) };
      }
      const env: Record<string, string> = {};
      if (opts?.providerId && subscriptionAccountKind(opts.providerId) === 'claude') {
      } else if (opts?.credentialMode === 'gateway-key') {
        if (gatewayKey()) Object.assign(env, gatewayEnv());
      } else if (opts?.credentialMode === 'provider-oauth') {
        Object.assign(env, providerEnv());
      } else if (opts?.credentialMode === 'oauth-bearer') {
        Object.assign(env, await networkEnv());
      } else {
        if (gatewayKey()) Object.assign(env, gatewayEnv());
        else if (hasClaudeNativeLogin()) {
          if (servesModel(opts?.model)) Object.assign(env, await networkEnv());
          else Object.assign(env, providerEnv());
        }
      }
      return env;
    },
  });
}

export function createClaudeGatewayAuth(gateway: HostGateway | null | undefined, resolveRoute: HostProviderRouteResolver = missingRouteResolver, cli?: HostProviderConfig['claudeNative'], proxy?: ClaudeProxyAuthView | null,
  grok?: GrokLoginView, isProfileHeld: () => boolean = notHeld) {
  const native = createClaudeSubscriptionAuth(null, resolveRoute, cli, isProfileHeld);
  if (proxy) return createClaudeProxyAuth(gateway, native, proxy, cli, grok, isProfileHeld);
  const resolveState = async (mode: 'strict' | 'peek', opts?: AuthAdapterOptions): Promise<AuthState> => {
    const readNative = (nativeOpts?: AuthAdapterOptions) => (
      mode === 'peek' && native.peekState ? native.peekState(nativeOpts) : native.getState(nativeOpts)
    );
    if (opts?.nativeSubscriptionAccount || opts?.providerId === 'anthropic' || opts?.credentialMode === 'oauth-bearer') return readNative(opts);
    if (!opts?.providerId && !opts?.credentialMode && !gateway?.credential) return readNative(opts);
    if (opts?.providerId && opts.providerId !== 'xd' && opts.providerId !== 'cindy') {
      try { await resolveRoute(opts.providerId, 'claude-code'); return { authenticated: true, authSource: 'api-key', identity: opts.providerId }; }
      catch { return { authenticated: false, errorReason: 'not_connected' }; }
    }
    return gateway?.credential ? { authenticated: true, authSource: 'api-key', identity: 'Cindy gateway' }
      : { authenticated: false, errorReason: 'no_key' };
  };
  return bindAuthOwner({
    getState: (opts?: AuthAdapterOptions) => resolveState('strict', opts),
    peekState: (opts?: AuthAdapterOptions) => resolveState('peek', opts),
    triggerLogin: (options?: AuthLoginOptions) => native.triggerLogin(options),
    cancelLogin: () => native.cancelLogin(),
    logout: () => native.logout(),
    async getAuthEnv(opts?: AuthAdapterOptions) {
      if (opts?.nativeSubscriptionAccount || opts?.providerId === 'anthropic' || opts?.credentialMode === 'oauth-bearer') return native.getAuthEnv(opts);
      const custom = opts?.providerId && !['xd', 'cindy'].includes(opts.providerId) ? await resolveRoute(opts.providerId, 'claude-code') : null;
      if (custom) {
        return {
          ANTHROPIC_BASE_URL: custom.anthropicBaseUrl,
          ANTHROPIC_API_KEY: custom.apiKey ?? 'cindy-keyless-provider',
        };
      }
      return gateway?.credential ? { ANTHROPIC_API_KEY: gateway.credential } : {};
    },
  });
}

export function createCodexLocalCliAuth(gateway: HostGateway | null | undefined, resolveRoute: HostProviderRouteResolver | undefined, codexHome: string,
  accounts?: HostProviderConfig['codexAccounts'], config?: HostProviderConfig,
  native?: {
    invalidate?: NonNullable<AuthAdapter['invalidate']>;
    onAuthBoundary?: () => void;
    afterLogin?: () => Promise<void>;
    afterLogout?: () => Promise<void>;
    systemLogin?: ReturnType<typeof createHostCodexSystemLogin>;
    isProfileHeld?: () => boolean;
    profileHoldGeneration?: () => number;
    assertNativeLoginUsable?: () => void;
  }) {
  const invalidate = native?.invalidate;
  const isProfileHeld = native?.isProfileHeld ?? notHeld;
  if (!codexHome || !path.isAbsolute(codexHome)) throw new Error('Codex requires an explicit isolated profile');
  const owner = activeOwnerScopeKey();
  const current = () => owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
  const systemLogin = native?.systemLogin ?? createHostCodexSystemLogin({ codexHome, systemAuthPath: null, loginActive: () => false });
  const systemAuthPath = systemLogin.systemAuthPath;
  let logoutOperation: Promise<void> | null = null;
  let logoutsStarted = 0;
  let loginOperationsInFlight = 0;
  const recoveryVerifier = createHostCodexRecoveryVerifier({
    codexHome,
    systemAuthPath,
    isCurrent: current,
    isProfileHeld,
    loginInProgress: () => loginOperationsInFlight > 0 || Boolean(accounts?.isCodexAccountLoginActive?.('openai')),
    logoutInProgress: () => logoutOperation !== null,
  });
  const runLogout = async (accountService: NonNullable<typeof accounts>) => {
    try {
      accountService.cancelCodexAccountLogin('openai');
      if (!current()) return;
      commitHostCodexDisconnectBoundary(codexHome, systemAuthPath);
      if (systemAuthPath && !isProfileHeld()) {
        removeLegacyCodexAuthAlias(systemAuthPath, path.join(codexHome, 'auth.json'));
      }
      await accountService.retireCodexAccount('openai');
      if (!current()) return;
      await native?.afterLogout?.();
      if (!current()) return;
      try { await rm(path.join(codexHome, 'models_cache.json'), { force: true }); } catch (error) {
        LOGGER.warn('remove stale Codex models_cache.json failed', { error: error instanceof Error ? error.message : String(error) });
      }
      if (!current()) return;
      commitHostCodexDisconnectBoundary(codexHome, systemAuthPath);
      if (systemAuthPath && !isProfileHeld()) {
        removeLegacyCodexAuthAlias(systemAuthPath, path.join(codexHome, 'auth.json'));
      }
      unbindNativeProviderAuth('openai', { revoked: true });
    } finally { if (current()) native?.onAuthBoundary?.(); }
  };
  const adapter = bindAuthOwner({
    ...(invalidate ? { invalidate } : {}),
    async getState(opts?: AuthAdapterOptions) {
      if (opts?.nativeSubscriptionAccount) return opts.nativeSubscriptionAccount.readState();
      if (opts?.credentialMode === 'provider-oauth' && !opts.providerId) {
        return { authenticated: true, identity: 'Provider OAuth · Proxy', authSource: 'api-key' };
      }
      if (opts?.providerId && !['xd', 'cindy', 'openai'].includes(opts.providerId)) {
        if (opts.providerId.startsWith(CODEX_POOL_RESET_PREFIX)) {
          return await resolveHostPooledCodexAuthState(opts.providerId);
        }
        if (accounts?.isCodexAccountProvider(opts.providerId)) return accounts.codexAccountState(opts.providerId);
        try {
          if (config) {
            const provider = (await config.publicViews(Boolean(gateway?.credential))).find(item => item.id === opts.providerId);
            if (!provider?.connected || !provider.routing?.codex) throw new Error('Provider requires connection');
          } else await resolveRoute!(opts.providerId, 'codex');
          return { authenticated: true, authSource: 'api-key', identity: opts.providerId };
        }
        catch { return { authenticated: false, errorReason: 'not_connected' }; }
      }
      const gatewayState: AuthState = gateway?.credential
        ? { authenticated: true, authSource: 'api-key', identity: 'Cindy AI' }
        : { authenticated: false, errorReason: 'no_key' };
      if (opts?.credentialMode === 'gateway-key' || (['xd', 'cindy'] as Array<string | null | undefined>).includes(opts?.providerId)) return gatewayState;
      const invalidated = readHostCodexInvalidation(codexHome, systemAuthPath);
      if (invalidated) {
        if (!isProfileHeld()) detachSuppressedLegacyCodexHardlink(codexHome, systemAuthPath);
        return { authenticated: false, errorReason: invalidated.reason, credentialScope: invalidated.credentialScope };
      }
      const held = isProfileHeld();
      if (!held) await systemLogin.reconcile(opts?.retrySharedLink ? { ignoreBackoff: true } : undefined);
      const sharedLinkReason = codexSharedAuthLinkUnavailableReason({
        linkUnavailable: systemLogin.sharedAuthLinkUnavailable(),
        systemAuthPresent: !!systemAuthPath && existsSync(systemAuthPath),
      });
      const recovery = readHostCodexRecoveryRequirement(codexHome, systemAuthPath);
      const local = await readCodexLocalAuthState(codexHome);
      const native = isNativeProviderAuthBound('openai') ? local : null;
      if (native?.authenticated && native.authSource === 'oauth') {
        const scoped = { ...native, credentialScope: detectHostCodexCredentialScope(codexHome, systemAuthPath) };
        return recovery ? { ...scoped, recoveryRequiredReason: recovery.reason, credentialScope: recovery.credentialScope } : scoped;
      }
      if (opts?.credentialMode !== 'oauth-bearer' && sharedLinkReason
        && local.authenticated && local.authSource === 'oauth' && !isNativeProviderAuthBound('openai')) {
        return gatewayState.authenticated ? gatewayState : { authenticated: false, errorReason: 'oauth_not_bound' };
      }
      if (opts?.providerId === 'openai' || opts?.credentialMode === 'oauth-bearer') {
        if (recovery) return { authenticated: false, errorReason: recovery.reason, credentialScope: recovery.credentialScope };
        if (opts?.credentialMode === 'oauth-bearer') {
          const local = native ?? await readCodexLocalAuthState(codexHome);
          const localReason = local.authenticated ? undefined
            : local.errorReason ?? readHostCodexDisconnectReason(codexHome, systemAuthPath);
          return { authenticated: false, errorReason: localReason ?? sharedLinkReason ?? 'no_oauth' };
        }
        return { authenticated: false, errorReason: native?.errorReason ?? sharedLinkReason ?? 'oauth_not_bound' };
      }
      if (!gatewayState.authenticated && !local.authenticated && sharedLinkReason) {
        return { ...local, errorReason: sharedLinkReason };
      }
      return gatewayState;
    },
    async triggerLogin(options?: AuthLoginOptions & { signal?: AbortSignal }) {
      if (!accounts) throw new Error('Codex account service is unavailable');
      if (logoutOperation) await logoutOperation.catch(() => undefined);
      const logoutsAtStart = logoutsStarted;
      const holdGeneration = native?.profileHoldGeneration?.();
      const writable = () => current() && !isProfileHeld() && holdGeneration === native?.profileHoldGeneration?.();
      loginOperationsInFlight += 1;
      try {
        const result = await accounts.loginCodexAccount('openai', writable, undefined, {
          mode: options?.mode === 'device-code' ? 'device-code' : 'browser', onProgress: options?.onProgress, signal: options?.signal,
        });
        if (!result.ok || !writable()) return { authenticated: false, errorReason: result.reason ?? 'owner_changed' };
        if (logoutsStarted !== logoutsAtStart) return { authenticated: false, errorReason: 'login_cancelled' };
        const invalidated = readHostCodexInvalidation(codexHome, systemAuthPath);
        if (invalidated) {
          result.rollbackCredentials?.();
          return { authenticated: false, errorReason: invalidated.reason, credentialScope: invalidated.credentialScope };
        }
        if (!finalizeHostCodexLoginRecoveryScope(codexHome, systemAuthPath)) {
          result.rollbackCredentials?.();
          return { authenticated: false, errorReason: 'login_finalize_error:failed_to_persist_auth_boundary' };
        }
        try { bindNativeProviderAuth('openai', { instanceIsolated: true }); }
        catch (error) { result.rollbackCredentials?.(); throw error; }
        if (current()) await systemLogin.reconcileAfterLogin();
        if (current()) await native?.afterLogin?.();
        const state = accounts.codexAccountState('openai');
        if (!state.authenticated) return state;
        const recovery = readHostCodexRecoveryRequirement(codexHome, systemAuthPath);
        return recovery ? { ...state, recoveryRequiredReason: recovery.reason, credentialScope: recovery.credentialScope } : state;
      } finally {
        loginOperationsInFlight -= 1;
        if (current()) native?.onAuthBoundary?.();
      }
    },
    cancelLogin() { accounts?.cancelCodexAccountLogin('openai'); },
    async logout() {
      if (!accounts) throw new Error('Codex account service is unavailable');
      if (!logoutOperation) {
        logoutsStarted += 1;
        const operation = runLogout(accounts).finally(() => { if (logoutOperation === operation) logoutOperation = null; });
        logoutOperation = operation;
      }
      return logoutOperation;
    },
    async getAuthEnv(opts?: AuthAdapterOptions) {
      if (opts?.providerId?.startsWith(CODEX_POOL_RESET_PREFIX)) {
        return resolveHostPooledCodexAuthEnv(opts.providerId);
      }
      if (opts?.providerId && opts.providerId !== 'openai' && accounts?.isCodexAccountProvider(opts.providerId)) {
        if (!accounts.codexAccountState(opts.providerId).authenticated) throw new Error('Codex account requires login');
        return { CODEX_HOME: accounts.codexAccountHome(opts.providerId) };
      }
      if (opts?.nativeSubscriptionAccount) {
        opts.nativeSubscriptionAccount.assertCurrent();
        return { CODEX_HOME: opts.nativeSubscriptionAccount.configDir };
      }
      await mkdir(codexHome, { recursive: true, mode: 0o700 });
      if (opts?.credentialMode === 'provider-oauth' && !opts.providerId) {
        return { CODEX_HOME: codexHome, XDT_CODEX_API_KEY: gateway?.credential || CODEX_PROVIDER_OAUTH_PLACEHOLDER_KEY };
      }
      const reconcileForSpawn = opts?.credentialMode !== 'gateway-key' && opts?.credentialMode !== 'provider-oauth'
        && !(opts?.providerId && accounts?.isCodexAccountProvider(opts.providerId));
      if (reconcileForSpawn && !isProfileHeld()) {
        if (readHostCodexInvalidation(codexHome, systemAuthPath)) detachSuppressedLegacyCodexHardlink(codexHome, systemAuthPath);
        else await systemLogin.reconcile(opts?.retrySharedLink ? { ignoreBackoff: true } : undefined);
      }
      if (opts?.providerId === 'openai' || opts?.credentialMode === 'oauth-bearer') {
        native?.assertNativeLoginUsable?.();
        return { CODEX_HOME: codexHome };
      }
      if (opts?.providerId && !['xd', 'cindy', 'openai'].includes(opts.providerId)) {
        return { CODEX_HOME: codexHome, XDT_CODEX_API_KEY: gateway?.credential || CODEX_PROVIDER_OAUTH_PLACEHOLDER_KEY };
      }
      return { CODEX_HOME: codexHome, ...(gateway?.credential ? { XDT_CODEX_API_KEY: gateway.credential } : {}) };
    },
  });
  return Object.assign(adapter, {
    async getSignedInAccountKey(opts?: AuthAdapterOptions): Promise<string | undefined> {
      const home = (await adapter.getAuthEnv(opts?.providerId === 'openai' ? { ...opts, providerId: null } : opts)).CODEX_HOME;
      const login = await readFile(path.join(home, 'auth.json'), 'utf8').catch(() => '');
      try { JSON.parse(login); } catch { return undefined; }
      return JSON.stringify([home, parseCodexAccountIdentity(login)?.principal ?? createHash('sha256').update(login).digest('hex')]);
    },
    verifyRecoveryWithAccountRpc: <T>(read: () => Promise<T>) => recoveryVerifier.verifyRecoveryWithAccountRpc(read),
  });
}

export function createHostMakerLifecycleHooks(
  startOptions: ReturnType<typeof createHostStartOptions>,
  options: Pick<HostAgentGraphOptions, 'deviceLink' | 'orca' | 'companion' | 'claudeProxy' | 'codexRuntime' | 'onSessionClose' | 'readSessionForRun' | 'makerMemory' | 'providerGroupDevices' | 'readProviderGroupBinding'> & {
    deviceShareSession?: DeviceShareSessionPorts;
    checkTurnProvider?: (session: Session) => Promise<void>;
    modelContext?: Pick<ReturnType<typeof createHostModelContext>, 'getSelectableCatalog' | 'resolveContextProviderId'>;
  },
) {
  return explicitPorts<MakerDeps['lifecycleHooks']>({
    beforeTurn: async (session, signal, start) => {
      if (checkSshDispatch(session.id, session)) return;
      await options.checkTurnProvider?.(session);
      await ensureLocalTurnCheckoutReady(session, signal);
      await applyProjectDirectoriesForTurn(session, start);
    },
    assertUserInputSupported: (session, message) => {
      assertSessionImageInputSupported(session, message, {
        getCatalog: () => options.modelContext?.getSelectableCatalog() ?? getActiveCatalog(),
        getSessionProvider: (sessionId) => readPoolExecutionRoute(sessionId)?.connectionId ?? getSessionProvider(sessionId),
        resolveContextProviderId: (catalog, agent, providerId, modelId) =>
          options.modelContext?.resolveContextProviderId(catalog, agent, providerId, modelId)
          ?? resolveModelContextProviderId(catalog, agent, providerId, modelId),
      });
    },
    prepareStartOptions: async (id, opts) => {
      const row = await options.readSessionForRun?.(id, { allowInactive: true });
      const privateReviewer = consumeHostReviewerStart(id, opts, row);
      const ssh = checkSshDispatch(id, opts);
      if (row) assertHostTaskExecutionSupported(ssh && row.remoteHostId === ssh.remoteHostId
        ? { ...row, remoteHostId: null } : row, Boolean(options.orca), row.companionReady || row.groupReady,
        Boolean(options.deviceLink) && row.agentDeviceId === opts.agentDeviceId && (isDeviceAgentTask(row)
          || options.providerGroupDevices?.admitsDevice(id, opts.agentDeviceId) === true), privateReviewer);
      const { readProviderGroupBinding, providerGroupDevices } = options;
      if (opts.agentDeviceId && readProviderGroupBinding && providerGroupDevices?.admitsDevice(id, opts.agentDeviceId) !== true)
        assertNoProviderGroupBinding({ readProviderGroupBinding }, id);
      await options.orca?.prepareStart(id, opts as import('../../../desktop/src/main/maker-ipc/sessionRequest.js').MakerSessionCreateOpts, row);
      await startOptions.prepareStartOptions(id, opts);
      if (options.deviceShareSession) await prepareDeviceShareSession(id, opts, options.deviceShareSession);
      await prepareClaudeWorkerProjectDirectories(id, opts);
      if (options.makerMemory && !opts.makerMemorySwitchOwned && !opts.botRuntimeProfile) {
        const local = !opts.remoteHostId && !opts.agentDeviceId;
        opts.makerMemoryEnabled = !opts.reviewMode && (local || opts.makerMemoryEnabled !== false)
          && options.makerMemory.isEnabled();
      }
      if (options.makerMemory) {
        await withholdAccountMemoryIndexInSharedConversation(id, opts, {
          isSharedSession: (sessionId) => isSharedChannelSession(sessionId) || isSessionSharedTaskActive(sessionId),
          noteStart: noteSessionStartAccountIndex,
          manager: options.makerMemory,
          warn: (message, fields) => LOGGER.warn(message, fields),
        });
      }
      if (opts.agentKind === 'claude-code' && opts.resumeSessionId && !opts.remoteHostId && !opts.agentDeviceId) {
        const uuid = readNativeRewindPoint(id, opts.resumeSessionId);
        if (uuid) opts.vendorOptions = { ...opts.vendorOptions,
          _cindyNativeRewindPoint: { sdkSessionId: opts.resumeSessionId, uuid } };
      }
    },
    onBeforeStart: startOptions.onBeforeStart,
    onStartFailed: async context => {
      closeDeviceShareSession(context.options);
      await startOptions.onStartFailed?.(context);
    },
    onStartCleanupSucceeded: startOptions.onStartCleanupSucceeded,
    getCodexHistoryHasProductPrompt: sessionId => readCodexHistoryHasProductPrompt(sessionId),
    onCodexProductPromptDelivery: async ({ sessionId, historyHasProductPrompt }) => {
      await writeCodexHistoryHasProductPrompt(sessionId, historyHasProductPrompt);
    },
    onClose: async (id, startOptionsSnapshot, close) => {
      closeDeviceShareSession(startOptionsSnapshot);
      await startOptions.onClose(id, startOptionsSnapshot);
      options.claudeProxy?.closeSession(id);
      try { await options.codexRuntime?.closeSession(id); }
      finally { await options.onSessionClose?.(id, close); }
    },
    beforeSessionPublish: async (session, opts) => {
      const createOpts = opts as import('../../../desktop/src/main/maker-ipc/sessionRequest.js').MakerSessionCreateOpts;
      await reconcileOrcaRemoteWorkerBeforePublish(session.id, createOpts, session);
      await options.orca?.started(session.id, createOpts);
    },
    onStartSucceeded: options.orca || options.companion ? async (id, opts) => {
      await options.companion?.started(id);
      const createOpts = opts as import('../../../desktop/src/main/maker-ipc/sessionRequest.js').MakerSessionCreateOpts;
      if (createOpts.vendorOptions?.orcaRemoteWorker !== true) await options.orca?.started(id, createOpts);
    } : undefined,
    isTransientCloseRequest: undefined,
  });
}

export function createHostAgentGraph(options: HostAgentGraphOptions) {
  const owner = activeOwnerScopeKey();
  const mcpProviders = options.mcpProviders ?? [];
  const codexAuth = createCodexLocalCliAuth(options.gateway, options.resolveProviderRoute, path.join(options.userDataDir, 'codex-home'), options.providerConfig.codexAccounts, options.providerConfig,
    options.codexRuntime ? {
      invalidate: (reason, context) => options.codexRuntime!.invalidateNative(reason, context),
      onAuthBoundary() {
        options.codexRuntime!.subscriptions.bridge.clearChatgptBridgeCredentialCache();
        options.providerConfig.subscriptionAccounts?.loginChanged('openai');
      },
      afterLogin: async () => {
        await options.codexRuntime!.authBoundary.afterLogin();
        options.providerConfig.nativeModelDiscovery?.authChanged('openai', true);
      },
      afterLogout: async () => {
        options.providerConfig.nativeModelDiscovery?.authChanged('openai', false);
        await options.codexRuntime!.authBoundary.afterLogout();
      },
      systemLogin: options.codexRuntime!.systemLogin,
      isProfileHeld: options.isProfileHeld, profileHoldGeneration: options.profileHoldGeneration,
      assertNativeLoginUsable: () => options.codexRuntime!.assertNativeLoginUsable(),
    } : { isProfileHeld: options.isProfileHeld });
  options.codexRuntime?.setLocalHostRetirement(async (reason, preserveSubscriptionAccounts) => {
    await codex?.forceDisposeLocalHostForAuthChange(reason, { preserveExternalAuth: true, preserveSubscriptionAccounts });
  });
  const config = options.providerConfig;
  const autoReview = createHostAutoReview({
    userDataDir: options.userDataDir, getMaker: () => maker, gateway: options.gateway,
    reportGatewayKeyRejected: options.reportGatewayKeyRejected, providerConfig: config,
    hasQueuedWorkerUserInput: options.hasQueuedWorkerUserInput,
    bridge: () => options.codexRuntime?.subscriptions.bridge ?? null,
    expandRouteRef: options.expandRouteRef,
    ...(options.auxiliary ? { auxiliary: options.auxiliary } : {}),
    logger: LOGGER,
  });
  const piAuth = bindAuthOwner(createPiAuthAdapter({
    subscriptionAccountKind,
    subscriptionAccountState: id => subscriptionAccountKind(id) === 'claude'
      ? { authenticated: false, errorReason: 'claude_account_retired', authSource: 'oauth' }
      : { authenticated: config.grok.hasGrokOAuthLogin(id), identity: config.grok.grokAccountIdentity(id), authSource: 'oauth' },
    isOpenAiSubscriptionProviderId: id => config.codexAccounts.isOpenAiSubscriptionProviderId(id),
    desktopCodexAuthAdapter: codexAuth,
    hasGrokOAuthLogin: config.grok.hasGrokOAuthLogin,
    listCustomProvidersWithSecureHeaders: () => config.list(),
    readCustomProviderKey: config.readKey,
    readCachedGenericOAuthAccessToken: config.oauth.readCachedGenericOAuthAccessToken,
    readClaudeApiKey: () => options.gateway?.credential ?? null,
  }));
  const modelContext = options.codexRuntime?.modelContext ?? createHostModelContext({
    readGatewayKey: () => options.gateway?.credential || null, hasCodexOAuthLogin: () => false,
    codexAccountState: id => options.providerConfig.codexAccounts.codexAccountState(id),
    projectCatalog: config.piGoogleAiUltra?.projectCatalog,
    readSubscriptionPoolCodexModels: config.nativeModelDiscovery?.readSubscriptionPoolCodexModels,
    readSubscriptionPoolClaudeModels: config.nativeModelDiscovery?.readSubscriptionPoolClaudeModels,
  });
  const startOptions = createHostStartOptions({
    onWorktreeChanged: options.onWorktreeChanged,
    assertWritable: options.assertWritable, profileHoldGeneration: options.profileHoldGeneration,
    modelContext, companion: options.companion, fastPolicies: options.fastPolicies ?? null, logger: LOGGER,
    ensureProviderCatalog: options.ensureProviderCatalog,
    refreshModels: () => refreshCatalogDerivedModels(maker, modelContext.getSelectableCatalog()),
    reloadCodexSkills: workingDir => codex ? codex.listAgentSkills({ workingDir, forceReload: true }) : Promise.resolve(),
    beforeLocalCodexSessionStart: async () => {
      const hadGatewayRestart = await gatewayRestart.flushBeforeLocalCodexSessionStart();
      const hadDeferredRestart = await codexDeferred.service.flushBeforeLocalCodexSessionStart();
      return hadGatewayRestart || hadDeferredRestart;
    },
  });
  const availableModels = (agent: AgentKind) => ({ availableModels: deriveAvailableModels(modelContext.getSelectableCatalog(), agent) });
  const codexCapabilityRouting = createCodexCapabilityRouting({
    getBridgeServerNames: () => options.mcpRuntime.getActiveCodexBridgeServerNames(),
    getDisabledRuntimePluginIds: workingDir => createPluginRegistry().getDisabledRuntimePluginIds(workingDir),
  });
  const claudeModelResolvers = createClaudeModelResolvers({
    getCatalog: modelContext.getSelectableCatalog, resolveContextProviderId: modelContext.resolveContextProviderId,
  });
  const resolveClaudeBinaryPath = options.binaryPath ?? null;
  const resolveCodexBinaryPath = options.codexBinaryPath ?? null;
  const tryResolveCodexBinaryPath = resolveCodexBinaryPath
    ? () => {
        try { return resolveCodexBinaryPath(); }
        catch { return undefined; }
      }
    : undefined;
  const harnessRoot = options.harnessRoot ?? hostRuntimeLayout().harnessRoot;
  const memoryOwner = getActiveAppSession().dataOwnerId;
  const memoryRoot = memoryOwner && ownerScopedPath(options.userDataDir, memoryOwner);
  const readMemorySettings = () =>
    (owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending() &&
      memoryRoot && memoryOwner && readHostMemorySettings(memoryRoot, memoryOwner)) ||
    { maker: false, claudeCode: false, codex: false, pi: false };
  const nativeMemory = (kind: 'claudeCode' | 'codex' | 'pi') => (): boolean => {
    if (kind === 'pi') return false;
    const settings = readMemorySettings();
    return Boolean(settings[kind] && !settings.maker);
  };
  const runtimeConfigs = createAgentRuntimeConfigs({
    readMemorySettings,
    userDataPath: () => options.userDataDir,
    ripgrepCandidates: key => [path.join(harnessRoot, 'ripgrep-bin', key)],
    codexBinaryPath: () => tryResolveCodexBinaryPath?.(),
    ...(options.subagentRouteMembers ? { subagentRouteMembers: options.subagentRouteMembers } : {}),
  });
  const hostEndpoint = (() => options.gateway?.endpoint || undefined) as () => string;
  const claudeProxy = options.claudeProxy;
  const engineEndpoint = claudeProxy ? () => claudeProxy.endpoint() : hostEndpoint;
  const codexModelResolvers = resolveCodexBinaryPath ? createCodexModelResolvers({
    getCatalog: modelContext.getSelectableCatalog, resolveContextProviderId: modelContext.resolveContextProviderId,
    getCodexHome: () => path.join(options.userDataDir, 'codex-home'), getCodexBinaryPath: resolveCodexBinaryPath,
  }) : null;
  const piModelResolvers = createPiModelResolvers({ getCatalog: modelContext.getSelectableCatalog, resolveContextProviderId: modelContext.resolveContextProviderId });
  const commandConcurrencyGate = sharedCommandGate();
  const claudeCommandGate: ClaudeCommandGateAdapter = {
    bindQuery: (queryScope) => ({
      hooks: mergeClaudeHooks(
        { PreToolUse: [{ matcher: 'Read', hooks: [createReadImageHook(LOGGER)] }] },
        createBashConcurrencyHooks(commandConcurrencyGate, LOGGER, {
          beforeAcquireGuards: [
            createDesktopInputShellGuardEvaluator(() => createPluginRegistry().isEnabled('computer'), LOGGER),
            createMacosHeadlessChromeShellGuardEvaluator(LOGGER),
          ],
          queryScope,
        }),
      ),
      releaseTool: (toolUseId, reason) =>
        commandConcurrencyGate.release(toolUseId, reason, queryScope.scopeId),
      releaseLaunchedTool: (toolUseId, reason) =>
        commandConcurrencyGate.releaseForeground(toolUseId, reason, queryScope.scopeId),
      moveToolToBackground: (toolUseId, reason) =>
        commandConcurrencyGate.moveToBackground(toolUseId, reason, queryScope.scopeId),
      releaseScope: (reason, options) =>
        commandConcurrencyGate.releaseSession(queryScope.scopeId, reason, options),
    }),
  };
  const readRuntimeDisabledSkillPaths = () => withHostSuppressedSkillPaths(readDisabledSkillPaths());
  const claudeAuth = createClaudeGatewayAuth(options.gateway, options.resolveProviderRoute, config.claudeNative, options.claudeProxy, config.grok,
    options.isProfileHeld);
  const claudeAgent = resolveClaudeBinaryPath ? new ClaudeCodeAgent(explicitPorts<AgentDeps>({
    ...PORTS_ONLY_CODEX_READS,
    ...PORTS_ONLY_PI_READS,
    resolveLocalMcpDuplicateChoices: options.resolveLocalMcpDuplicateChoices,
    claudeHooks: undefined,
    claudeCommandGate,
    auth: withServicePath(withClaudeSkillPreparation(claudeAuth, options.sharedGlobalSkills), options.servicePath),
    runtimeConfig: Object.assign(runtimeConfigs.buildClaudeRuntimeConfig(engineEndpoint, claudeProxy ? () => claudeProxy.resolveAgentEndpoint() : undefined),
      { readNativeMemoryEnabled: nativeMemory('claudeCode') }),
    get binaryPath() {
      return resolveClaudeBinaryPath();
    },
    logger: LOGGER,
    getMcpToolApprovalPolicy: getDesktopMcpToolApprovalPolicy,
    getMcpToolApprovalEvidence: undefined,
    claudeAllowedTools: getDesktopClaudeReadOnlyAllowedTools(),
    reviewAutoPermissionAction: autoReview.reviewAutoPermissionAction,
    toolLoopReviewer: autoReview.toolLoopReviewer,
    trackClaudeRequestSession: claudeProxy?.trackRequestSession,
    registerClaudeSubagentTask: (task) => claudeSubagentUsageBridge.registerTask(task),
    getClaudeSubagentTaskUsage: (taskId, sdkId) => claudeSubagentUsageBridge.getTaskUsage(taskId, sdkId),
    resolveClaudeSubagentModelAccess: createHostClaudeSubagentModelAccess({
      readGatewayKey: () => options.gateway?.credential ?? null,
      listProviderViews: () => config.publicViews(Boolean(options.gateway?.credential)),
    }),
    getDisabledSkillPaths: readRuntimeDisabledSkillPaths,
    nativeRecoveryObserver: options.nativeRecoveryObserver,
    getGhostRosterPrompt: options.getGhostRosterPrompt,
    getManagedSkills: options.getManagedSkills,
    get capabilityRouting() { return desktopCapabilityRoutingPolicyFor(options.readInstalledPlugins?.() ?? []); },
    capabilityAdditions: availableModels('claude-code'),
    toolLifecycleControl: options.toolLifecycleControl,
    turnChangeCapture: { beforeKnownFileWrite: captureKnownFileBefore, noteOpaqueWrite: noteOpaqueTurnChange },
    registerLocalAgentProcess: ({ pid, kind, role, sessionId }) =>
      registerAgentProcess(pid, kind, role, sessionId),
    resolveCcDebugFile: resolveSessionCcDebugFile,
    trackCcDebugFile: trackSessionCcDebugFile,
    ...claudeModelResolvers,
    mcpProviders: mcpProviders.length > 0 ? mcpProviders : undefined,
    makerMemory: options.makerMemory,
    getRemoteAgentFileOps: undefined,
    remoteCcQueryFactory: undefined,
    resolveRemoteClaudeRoute: undefined,
    resolveSessionEnvironment: options.resolveSessionEnvironment,
    scanLocalCustomizations: undefined,
  })) : null;
  const codexRuntimePorts = options.codexRuntime?.deps ?? {
    prepareCodexResumeSession: undefined, resolveCodexThreadStorage: undefined, recordCodexThreadLocation: undefined,
    prepareCodexExtraSpawnConfig: undefined, disableCodexPluginRuntime: undefined, onCodexLocalModelsListed: undefined,
    resolveCodexSubagentRoutingSignature: undefined, resolveCodexLocalAuthPolicy: undefined, isCodexAccountProvider: undefined,
    isolateCodexAccountSessions: undefined, registerCodexTextOnlyPolicy: undefined, registerCodexSystemPromptForThread: undefined,
    getCodexBudgetResponse: undefined,
    hasCodexUpstreamServerError: undefined,
    getRejectedCodexDownshiftModel: undefined,
    getObservedCodexUpstreamCapacity: undefined,
    subscribeCodexUpstreamCapacity: undefined,
    getCodexSubagentIdentity: undefined, armCodexHttpRecovery: undefined, registerCodexChildThreadForParent: undefined,
    registerCodexReviewerRouteContext: undefined,
  } satisfies { [K in keyof AgentDeps]?: undefined };
  const codex = resolveCodexBinaryPath && codexModelResolvers
    ? new CodexAgent(explicitPorts<AgentDeps>({
        codexReconnectSleepGate: undefined,
        getCodexLocalRequestBodyLimit: undefined,
        ...PORTS_ONLY_CLAUDE_READS,
        ...PORTS_ONLY_PI_READS,
        ...PORTS_ONLY_CLAUDE_AND_PI_READ,
        auth: withServicePath(codexAuth, options.servicePath),
        ...options.mcpRuntime.codexDeps,
        ...codexRuntimePorts,
        isCurrentCodexImport: input => isCurrentCodexImport(path.join(options.userDataDir, 'codex-home'), input),
        registerCodexDescendantMcpProbe: undefined,
        createCodexAuthTokenReader: createHostCodexAuthTokenReader({
          codexAuthAdapter: codexAuth,
          readOneShotCreds: providerId => options.codexRuntime?.native.readOneShotCreds(providerId) ?? null,
          isCodexAgentCurrent: () => options.codexRuntime?.isCurrent() ?? false,
          readAuthRealm: () => options.readAuthRealm?.() ?? null,
        }),
        ...codexModelResolvers,
        getDisabledSkillPaths: readRuntimeDisabledSkillPaths,
        getManagedSkills: options.getManagedSkills,
        get capabilityRouting() { return codexCapabilityRouting.capabilityRouting(); },
        resolveCapabilityRouting: codexCapabilityRouting.resolveCapabilityRouting,
        capabilityAdditions: availableModels('codex'),
        nativeRecoveryObserver: options.nativeRecoveryObserver,
        getGhostRosterPrompt: options.getGhostRosterPrompt,
        runtimeConfig: Object.assign(runtimeConfigs.buildCodexRuntimeConfig(), { readNativeMemoryEnabled: nativeMemory('codex') }),
        get binaryPath() {
          return resolveCodexBinaryPath();
        },
        logger: LOGGER,
        codexCommandGate: sharedCodexCommandGate(),
        registerLocalCodexAppServerProcess: ({ pid, role, child }) => registerCodexProcessRole(pid, role, child),
        getMcpToolApprovalPolicy: getDesktopMcpToolApprovalPolicy,
        getMcpToolApprovalEvidence: undefined,
        prepareCodexLocalCredentialModeSwitch: async (ctx) => {
          await prepareLocalCodexCredentialModeSwitch({
            maker,
            isSessionInTurn: options.isSessionInTurn,
            hostKey: ctx.hostKey,
            fromMode: ctx.fromMode,
            fromModeEffective: ctx.fromModeEffective,
            toMode: ctx.toMode,
          });
        },
        reviewAutoPermissionAction: autoReview.reviewAutoPermissionAction,
        mcpProviders,
        makerMemory: options.makerMemory,
        getCodexServerCompactionPreference: () => readCodexCompactionState().value.serverEnabled,
        getOutboundPathFact: ({ threadId }) => {
          if (!threadId) return null;
          const origin = options.codexRuntime?.proxy.getCodexThreadUpstreamOrigin(threadId);
          return origin ? getHostOutboundPathSnapshotFor([origin]) : null;
        },
        getRemoteAgentFileOps: options.sshCodex?.getRemoteAgentFileOps,
        getRemoteCodexTransport: options.sshCodex?.getRemoteCodexTransport,
        prepareCodexHostToolCatalog: async (modelId, contextWindow) => {
          if (!memoryRoot || !modelId || owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
            throw new Error('CODEX_HOST_TOOL_CATALOG_UNAVAILABLE');
          }
          const codexHome = path.join(options.userDataDir, 'codex-home');
          const binaryPath = resolveCodexBinaryPath();
          const native = await readNativeCodexCatalog(binaryPath, codexHome);
          const model = findCodexCatalogModel(native, modelId) ?? nativeCodexFallbackModel(modelId);
          const base = { ...native, models: [{ ...model, slug: modelId, apply_patch_tool_type: null, supports_search_tool: false }] };
          const baseCatalog = contextWindow === null ? base : patchCodexModelMaxContextWindow(base, modelId, contextWindow);
          const result = await prepareCodexGuestModelCatalog({
            binaryPath, codexHome, outputCodexHome: path.join(memoryRoot, 'local-agent'), modelIds: [modelId], baseCatalog,
          });
          if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('CODEX_HOST_TOOL_CATALOG_UNAVAILABLE');
          return result.catalogPath;
        },
        prepareCodexSkills: undefined,
        resolveSessionEnvironment: options.resolveSessionEnvironment,
        scanLocalCustomizations: undefined,
      }))
    : null;
  const piNativeCompatOverrides = createPiNativeCompatOverridesStore({ app: { getPath: () => options.userDataDir } });
  const piKernel = createHostPiKernelManager(options.userDataDir, {
    officialBaseUrl: options.piKernelOfficialBaseUrl,
    current: () => options.piBinaryPath,
  });
  const piPackages = createHostPiPackages({
    userDataDir: options.userDataDir,
    piBinaryPath: options.piBinaryPath ?? null,
    onChanged: options.onPiPackagesChanged,
    assertWritable: options.assertWritable,
    isProfileHeld: options.isProfileHeld,
  });
  const piNativeProviders = createHostPiNativeProviders({
    llamaCppPreflight: options.llamaCppPreflight,
    getCatalog: () => modelContext.getRoutingCatalog(),
    userDataDir: options.userDataDir, piBinaryPath: options.piBinaryPath ?? null, endpoint: engineEndpoint,
    claudeProxy, providerConfig: config,
    ensureSharedGlobalSkills: () => options.sharedGlobalSkills?.ensureSharedGlobalSkills() ?? Promise.resolve(),
  });
  const resolvePiNativeProviders = config.piGoogleAiUltra?.wrapProviders(piNativeProviders.resolvePiNativeProviders)
    ?? piNativeProviders.resolvePiNativeProviders;
  const { t } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const pi = options.piBinaryPath
    ? new PiAgent(explicitPorts<AgentDeps>({
        ...PORTS_ONLY_CLAUDE_READS,
        ...PORTS_ONLY_CODEX_READS,
        ...PORTS_ONLY_CLAUDE_AND_CODEX_READ,
        auth: withServicePath(config.piGoogleAiUltra?.wrapAuth(piAuth) ?? piAuth, options.servicePath),
        getLocalPiHttpsProxy: async env => hasProxyEnvConfig(env)
          ? undefined
          : ensureCliProxyBridge(resolveHostOutboundProxy),
        ...options.mcpRuntime.piDeps,
        runtimeConfig: Object.assign(buildPiRuntimeConfig({
          readMemorySettings,
          ripgrepPath: runtimeConfigs.getRipgrepBinaryPath(),
          userDataPath: options.userDataDir,
          endpoint: () => claudeProxy ? (claudeProxy.isReady() ? claudeProxy.endpoint() : undefined) : hostEndpoint(),
          remoteEndpoint: () => claudeUpstreamEndpoint(),
        }), { readNativeMemoryEnabled: nativeMemory('pi') }),
        binaryPath: options.piBinaryPath,
        logger: LOGGER,
        getMcpToolApprovalPolicy: getDesktopMcpToolApprovalPolicy,
        getMcpToolApprovalEvidence: undefined,
        reviewAutoPermissionAction: autoReview.reviewAutoPermissionAction,
        mcpProviders,
        resolvePiAgentHome: () => path.join(options.userDataDir, 'pi-agent-home'),
        resolvePiGlobalContextHome: (remoteHostId) => {
          if (remoteHostId) return '$HOME/.pi/agent';
          const override = process.env.PI_CODING_AGENT_DIR;
          return override
            ? path.resolve(override.replace(/^~(?=$|[\\/])/, () => os.homedir()))
            : path.join(os.homedir(), '.pi', 'agent');
        },
        resolvePiRuntimeModels: () => deriveAvailableModels(modelContext.getSelectableCatalog(), 'pi'),
        resolvePiRuntimeModelDescriptor: (providerId, modelId) =>
          resolvePiRuntimeModelDescriptor(modelContext.getSelectableCatalog(), providerId, modelId, {
            localOverrides: getLocalCatalogOverridesSnapshot(),
          }),
        resolvePiGatewayModelDescriptor: (providerId, modelId) => {
          return resolvePiRuntimeModelDescriptor(
            modelContext.getSelectableCatalog(),
            resolvePiGatewayDescriptorProviderId(providerId),
            modelId,
            { localOverrides: getLocalCatalogOverridesSnapshot() },
          );
        },
        registerPiProxySession: claudeProxy?.registerPiProxySession,
        resolvePiNativeCompatStorePath: remoteHostId => remoteHostId
          ? '$HOME/.xdt-server/v1/pi-agent-home/pi-native-compat-overrides.json'
          : path.join(options.userDataDir, 'pi-native-compat-overrides.json'),
        resolvePiNativeCompatOverride: (providerId, modelId, routeKey) =>
          piNativeCompatOverrides.readPiNativeCompatOverride(providerId, modelId, routeKey),
        resolvePiNativeProviders: (ctx) => resolvePiNativeProviders(ctx),
        isNativeProviderSourceConnected: piNativeProviders.subscriptionSourceConnected,
        spawnPiSubagentRunner: (request) => spawnHostPiSubagentRunner(request),
        resolvePiManagedPackageResources: piPackages.deps.resolvePiManagedPackageResources,
        resolvePiNativePackagePaths: piPackages.deps.resolvePiNativePackagePaths,
        mutatePiManagedPackage: piPackages.deps.mutatePiManagedPackage,
        onPiManagedPackageMutationSettled: piPackages.deps.onPiManagedPackageMutationSettled,
        resolvePiGatewayModelApi: resolvePiCindyGatewayModelApi,
        resolvePiGatewayModelSpec: resolvePiCindyGatewayModelSpec,
        ...piModelResolvers,
        getDisabledSkillPaths: readDisabledSkillPaths,
        capabilityAdditions: availableModels('pi'),
        getManagedSkills: options.getManagedSkills,
        turnChangeCapture: { beforeKnownFileWrite: captureKnownFileBefore, noteOpaqueWrite: noteOpaqueTurnChange },
        registerLocalAgentProcess: ({ pid, kind, role, sessionId }) =>
          registerAgentProcess(pid, kind, role, sessionId),
        toolLifecycleControl: options.toolLifecycleControl,
        nativeRecoveryObserver: options.nativeRecoveryObserver,
        getGhostRosterPrompt: options.getGhostRosterPrompt,
        getGhostRosterSnapshot: undefined,
        makerMemory: options.makerMemory,
        formatPiStartupCloudFileHint: (file) => t('logic.errors.piStartupCloudFile').replace('{{path}}', () => file),
        getPiExtensionUiStrings: () => ({
          confirm: t('settings.piPackages.extensionDialogConfirm'),
          cancel: t('settings.piPackages.cancel'),
          mutationFailed: t('settings.piPackages.operationFailed'),
          mutationFailure: {
            'source-unavailable': t('settings.piPackages.failure.sourceUnavailable'),
            'package-not-found': t('settings.piPackages.failure.packageNotFound'),
            'version-not-found': t('settings.piPackages.failure.versionNotFound'),
            'state-unavailable': t('settings.piPackages.failure.stateUnavailable'),
            'native-command-failed': t('settings.piPackages.failure.nativeCommandFailed'),
          },
          mutationSuccess: {
            install: t('settings.piPackages.success.install'),
            installEnabled: t('settings.piPackages.success.installEnabled'),
            update: t('settings.piPackages.success.update'),
            remove: t('settings.piPackages.success.remove'),
          },
        }),
        derivePiProxySessionToken: undefined,
        derivePiModelRequestRetentionSecret: (sessionId) => derivePersistedSessionRetentionTokenSecretHex(sessionId),
        getRemoteAgentFileOps: undefined,
        getRemotePiAgentProxyEnv: undefined,
        getRemotePiFileOps: undefined,
        getRemotePiTransport: undefined,
        probeRemotePiProviderEndpoint: undefined,
        remotePiSkipMcpBridge: undefined,
        resolveRemotePiBinaryPath: undefined,
        resolvePiProjectTrustInput: undefined,
        resolveSessionEnvironment: options.resolveSessionEnvironment,
        scanLocalCustomizations: undefined,
      }))
    : null;
  const { subscriptionAccounts } = config;
  subscriptionAccounts?.attachCodex(codex, codexAuth);
  const onAccounts = <T extends BaseAgent>(agent: T, routing: SubscriptionAccountRouting): T => subscriptionAccounts?.wrap(agent, {
    readProviderGroupBinding: options.readProviderGroupBinding, routedAccount: readModelGroupRoutedAccount, ...routing,
  }) ?? agent;
  const agent = claudeAgent && onAccounts(claudeAgent, { getState: claudeAuth.getState });
  const agents = {
    ...(agent ? { 'claude-code': agent } : {}),
    ...(codex ? { codex: onAccounts(codex, {
      getState: codexAuth.getState,
      resolveCodexHistoryHome: async threadId => (await options.codexRuntime?.codexHistory.readCodexThreadStorageReadOnly(threadId))?.historyHome,
      resolveDefaultProvider: async model => model
        ? effectiveSourceIdForModel(await config.publicViews(Boolean(options.gateway?.credential)), null, model, 'codex') : null,
    }) } : {}),
    ...(pi ? { pi: onAccounts(pi, { getState: piAuth.getState }) } : {}),
  };
  options.providerConfig.codexAccounts.setCodexAccountRetirement(id => retireHostCodexAccountUsage(id, async () => {
    if (id === 'openai') await codex?.disposeLocalHostForCredentialChange('Host OpenAI credentials changed');
    else await codex?.disposeAccountHosts(id);
    subscriptionAccounts?.loginChanged(id, false);
  }));
  const capabilitiesByAgent = Object.fromEntries(
    Object.entries(agents).map(([kind, instance]) => [kind, instance.capabilities]),
  );
  const checkSelectedProvider = createTurnProviderCheck({
    listProviderViews: options.providerConfig.currentViews,
    isGroupTask: options.isProviderGroupTask ?? (() => false),
  });
  const checkTurnProvider = config.piGoogleAiUltra?.guardTurn(checkSelectedProvider, () => maker) ?? checkSelectedProvider;
  const deviceStarter = options.deviceLink && createHostScheduleAgentStarter({
    link: options.deviceLink,
    readProviderGroupBinding: options.readProviderGroupBinding,
    ...(options.providerGroupDevices && options.readProviderGroupBinding
      ? { isGroupAssigned: (sessionId: string) => isHostGroupAssigned(options.readProviderGroupBinding?.(sessionId)) } : {}),
    rgPath: runtimeConfigs.getRipgrepBinaryPath,
    codexPath: tryResolveCodexBinaryPath,
    mcpProviders,
    prepareMcpBridge: options.mcpRuntime.piDeps.preparePiExtraSpawnConfig,
    makerMemory: options.makerMemory,
    managedSkills: options.getManagedSkills,
    disabledSkillPaths: readRuntimeDisabledSkillPaths,
    ghostRoster: options.getGhostRosterPrompt,
  });
  const sharedModelTasks = deviceStarter && options.sharedModels ? createHostSharedModelTasks(options.sharedModels, {
    deviceStarter,
    readProviderGroupBinding: options.readProviderGroupBinding,
    rgPath: runtimeConfigs.getRipgrepBinaryPath,
    codexPath: tryResolveCodexBinaryPath,
    mcpProviders,
    prepareMcpBridge: options.mcpRuntime.piDeps.preparePiExtraSpawnConfig,
    ...(options.makerMemory ? { makerMemory: () => options.makerMemory } : {}),
    ...(options.sharedModels.canInheritProjectMemory ? { canInheritProjectMemory: options.sharedModels.canInheritProjectMemory } : {}),
    ...(options.sharedModels.credentialConsentSkipped ? { skipCredentialConsent: options.sharedModels.credentialConsentSkipped } : {}),
    managedSkills: options.getManagedSkills,
    disabledSkillPaths: readRuntimeDisabledSkillPaths,
    ghostRoster: options.getGhostRosterPrompt,
    webFetch: hostOutbound.guardedOutboundFetch,
  }) : null;
  const remoteTaskStarter = sharedModelTasks?.startDeviceAgentSession ?? deviceStarter;
  const maker = new Maker(explicitPorts<MakerDeps>({
    createOneShotUsageRecorder,
    agents,
    storage: options.storage,
    listFallbackPluginEngineSkills: undefined,
    startDeviceAgentSession: remoteTaskStarter && (options.providerGroupDevices?.guardStarter ?? (starter => starter))(remoteTaskStarter),
    lifecycleHooks: createHostMakerLifecycleHooks(startOptions, { ...options, modelContext, checkTurnProvider }),
    logger: LOGGER,
    toolLoopReviewer: autoReview.toolLoopReviewer,
    makerMemory: options.makerMemory,
  }));
  const listPluginEngineSkills = createPluginEngineSkillLister({
    listManagedSkills: () => options.getManagedSkills?.() ?? Promise.resolve([]),
    scanCustomizations: (_engine, scanOpts) => scanPiCustomizations(scanOpts),
    readDisabledSkillPaths: readRuntimeDisabledSkillPaths,
  });
  const openHostModelProxy = createPluginHarnessModelProxyOpener({
    getHarness: (harnessKey) => getPluginHarnessRegistry().list().find((item) => item.key === harnessKey),
    getOwnerScope: activeOwnerScopeKey,
    isBoundaryPending: isAppSessionBoundaryPending,
    routeDeps: {
      isXaiSubscriptionProviderId,
      hasGrokOAuthLogin: (providerId) => options.providerConfig.grok.hasGrokOAuthLogin(providerId),
      getGrokAccessToken: (providerId) => options.providerConfig.grok.getGrokAccessToken(providerId),
      invalidateXaiAuth: async ({ status, body, requestHeaders }, providerId) => {
        const reason = detectXaiBridgeAuthInvalidationReason(status, body);
        if (!reason) return;
        const auth = requestHeaders.authorization;
        const failedAccessToken = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : undefined;
        if (!failedAccessToken) return;
        await options.providerConfig.grok.recoverGrokAuthAfterRejection(failedAccessToken, providerId);
      },
      getCustomProvider: async (providerId) => {
        const list = await options.providerConfig.list();
        return list.find((item) => item.id === providerId) ?? null;
      },
      readCustomProviderKey: (providerId, agent) => options.providerConfig.readKey(providerId, agent) ?? undefined,
      readCustomProviderHeaders: (providerId, agent) => options.providerConfig.readHeaders(providerId, agent) ?? undefined,
      readGenericOAuthToken: async (providerId) => {
        const list = await options.providerConfig.list();
        const provider = list.find((item) => item.id === providerId);
        if (!provider || provider.auth?.method !== 'oauth' || !provider.auth.oauth) return undefined;
        return (await options.providerConfig.oauth.readGenericOAuthAccessToken(providerId, provider.auth.oauth)) ?? undefined;
      },
    },
    outboundFetch: (...args) => hostOutbound.outboundFetch(...args),
    log: LOGGER,
  });
  const disposePluginEngines = installPluginEnginesCore({
    maker,
    logger: LOGGER,
    appVersion: options.appVersion ?? hostRuntimeLayout().version,
    mcpProviders,
    makerMemory: options.makerMemory,
    turnChangeCapture: {
      beforeKnownFileWrite: captureKnownFileBefore,
      recordKnownFilePreimage,
      noteOpaqueWrite: noteOpaqueTurnChange,
    },
    getGhostRosterPrompt: options.getGhostRosterPrompt,
    observeEngineTurn: options.observeEngineTurn,
    listSessionSkills: listPluginEngineSkills,
    resolveStartFastMode: pluginEngineStartFastMode,
    preparePiExtraSpawnConfig: options.mcpRuntime.piDeps.preparePiExtraSpawnConfig,
    reviewAutoPermissionAction: autoReview.reviewAutoPermissionAction,
    getMcpToolApprovalPolicy: getDesktopMcpToolApprovalPolicy,
    getMcpToolApprovalEvidence: undefined,
    openHostModelProxy,
  });
  const handleClassifierUnavailable = createClaudeAutoPermissionFallbackCoordinator({
    getSession: sessionId => maker.getSession(sessionId),
    getSessionMeta: sessionId => maker.getSessionMeta(sessionId),
    logger: LOGGER,
  });
  setClaudeAutoClassifierUnavailableListener(signal => { void handleClassifierUnavailable(signal); });
  const hostSessions = (key: string) => maker.listActiveSessions().filter(session => session.agentKind === 'codex'
    && !session.remoteHostId && (session.codexHostKey ?? 'local') === key);
  const gatewayRestart = new GatewayCodexRestartService({
    listHostKeys: () => codex?.getLocalHostKeysForCredentialMode('gateway-key') ?? [],
    restartHost: async (targetHostKey, stillValid) => {
      if (codex) await refreshCodexGatewayRuntime({ maker, agent: codex, targetHostKey, stillValid,
        isCurrent: () => owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending(),
        isSessionInTurn: options.isSessionInTurn ?? (() => false) });
    },
    hasBusySession: key => hostSessions(key).some(session => isLocalSessionBusy(session, options.isSessionInTurn)),
    listSessionIds: key => hostSessions(key).map(session => session.id),
    onQueueGateReleased: createDeferredRestartSettledWake({ wakeSession: options.wakeSession ?? (() => {}) }),
    logger: LOGGER,
  });
  const codexDeferred = createHostDeferredCodexRestart({
    maker,
    codex,
    isCurrent: () => owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending(),
    assertWritable: options.assertWritable,
    isSessionInTurn: options.isSessionInTurn ?? (() => false),
    wakeSession: options.wakeSession ?? (() => {}),
    prepareCodexMcp: mcpProviders.length > 0
      ? () => options.mcpRuntime.prepareCodexMcp({ mcpProviders, logger: LOGGER })
      : undefined,
    shutdownCodexEnvironment: () => options.mcpRuntime.shutdownCodexEnvironment(),
    onAfterFinalize: () => {
      options.codexRuntime?.proxy.clearCodexProxyAuthInjection();
      options.codexRuntime?.subscriptions.bridge.clearChatgptBridgeCredentialCache();
      if (owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending()) {
        options.codexRuntime?.publishRuntimeRoute();
      }
    },
    logger: LOGGER,
  });
  piPackages.attachMaker(maker);
  const contextRecovery = {
    resolveVerifiedWindow: (agentKind: string, modelId: string, providerId: string | null | undefined) => {
      const builtin = builtinAgentKindOrNull((agentKind === 'cc' ? 'claude-code' : agentKind) as EngineKind);
      if (!builtin) return null;
      return startOptions.resolveConfiguredContextWindow(getActiveCatalog(), builtin, providerId, modelId, undefined, 'required');
    },
    async resolveHandoffWindow(sessionId: string, route: {
      agentKind: string; model: string; providerId: string | null; agentDeviceId?: string | null;
    }) {
      if (route.agentDeviceId) return null;
      const builtin = builtinAgentKindOrNull((route.agentKind === 'cc' ? 'claude-code' : route.agentKind) as EngineKind);
      if (!builtin) return null;
      return startOptions.resolveConfiguredContextWindow(
        getActiveCatalog(), builtin, route.providerId, route.model,
        await startOptions.readStoredSessionContextWindowBudget(sessionId), 'required',
      );
    },
    piCompat: {
      read: piNativeCompatOverrides.readPiNativeCompatOverride,
      record: piNativeCompatOverrides.recordPiNativeCompatOverride,
    },
    codexHistory: options.codexRuntime?.codexHistory ?? null,
  };
  const modelWindow = {
    resolveConfiguredContextWindow: startOptions.resolveConfiguredContextWindow,
    readStoredSessionContextWindowBudget: startOptions.readStoredSessionContextWindowBudget,
    contextWindowBudgetChangesEffectiveWindow: startOptions.contextWindowBudgetChangesEffectiveWindow,
    resolveSessionContextWindowBounds: startOptions.resolveSessionContextWindowBounds,
  };
  const hasEngine = (kind: EngineKind): boolean => {
    if (kind !== 'acp') return Boolean(agents[kind]);
    try { maker.getCapabilities('acp'); return true; } catch { return false; }
  };
  const refreshNativeMemoryAfterHold = async () => {
    if (!codex || owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending() || options.isProfileHeld?.()) return;
    const holdGeneration = options.profileHoldGeneration?.();
    const readNativeMemory = nativeMemory('codex');
    const enabled = readNativeMemory();
    const beforeDispatch = () => {
      if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
        throwIpcError('OWNER_CHANGED', 'The Codex runtime account changed');
      }
      options.assertWritable?.();
      if (options.isProfileHeld?.() || holdGeneration !== options.profileHoldGeneration?.()) {
        throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed before applying Codex memory settings');
      }
      if (readNativeMemory() !== enabled) {
        throwIpcError('PRECONDITION_FAILED', 'Codex memory settings changed before application');
      }
    };
    for (const retryDelay of [250, 1_000, null]) {
      beforeDispatch();
      try {
        await codex.setMemory(enabled, { changedHostsOnly: true, beforeDispatch });
        return;
      } catch (error) {
        if (retryDelay === null) throw error;
        beforeDispatch();
        await delay(retryDelay);
      }
    }
  };
  const refreshModels = () => refreshCatalogDerivedModels(maker, modelContext.getSelectableCatalog());
  config.nativeModelDiscovery?.attachRuntime({
    maker,
    ...(agent ? { claudeAuth: () => claudeAuth.getState({ credentialMode: 'oauth-bearer' }) } : {}),
    ...(codex ? { codexAuth: () => codexAuth.getState({ credentialMode: 'oauth-bearer' }) } : {}),
    ...(subscriptionAccounts?.discoverCodexAccount ? { discoverPoolCodexAccount: subscriptionAccounts.discoverCodexAccount } : {}),
    onModelsChanged: providerId => {
      refreshModels();
      options.onNativeModelsChanged?.(providerId);
    },
  });
  return { getRipgrepBinaryPath: runtimeConfigs.getRipgrepBinaryPath, maker, agent, codex, pi, checkTurnProvider, gatewayRestart, deferredCodexRestart: codexDeferred.service, refreshNativeMemoryAfterHold,
    verifyCodexRecoveryWithAccountRpc: codexAuth.verifyRecoveryWithAccountRpc,
    applyCodexSpawnConfigChangeWithRestart: codexDeferred.applyCodexSpawnConfigChangeWithRestart,
    codexCustomProviderHostChange: codexDeferred.customProviderHostChange,
    refreshCodexMcpEnvironment: codexDeferred.refreshMcpEnvironment,
    capabilitiesByAgent, instances: agents, autoReview, piPackages, piKernel,
    contextRecovery, modelContext, modelWindow, disposePluginEngines, hasEngine, sharedModelTasks,
    listBotCreationCapabilities: options.companion?.listCreationCapabilities,
    refreshModels,
    ensureSharedGlobalSkills: () => options.sharedGlobalSkills?.ensureSharedGlobalSkills() ?? Promise.resolve(),
    agents: Object.keys(agents) as AgentKind[] };
}
