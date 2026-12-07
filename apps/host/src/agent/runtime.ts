import { applyProjectDirectoriesForTurn } from '../../../desktop/src/main/projectDirectoryRuntime.js';
import { createOneShotUsageRecorder } from '../../../desktop/src/main/usage/auxiliaryUsage.js';
import { getDesktopClaudeReadOnlyAllowedTools, getDesktopMcpToolApprovalPolicy } from '../../../desktop/src/main/maker-host/mcp-tool-approval-policy.js';
import { claudeSubagentUsageBridge } from '../../../desktop/src/main/maker-host/claude-subagent-usage-bridge.js';
import { createHostClaudeSubagentModelAccess } from './subagent-model-access.js';
import { createHostCodexAuthTokenReader } from './codex-token-reader.js';
import { CODEX_PROVIDER_OAUTH_PLACEHOLDER_KEY } from '../../../desktop/src/main/maker-host/codex-gateway-config.js';
/** Node assembly of the shared Maker agents, provider configuration and MCP transports.
 * Native login, settings and platform integrations are assembled by the owning runtime. */

import os from 'node:os';
import path from 'node:path';
import { mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { readHostMemorySettings } from './memory-settings.js';
import { withholdAccountMemoryIndexInSharedConversation } from '../../../desktop/src/main/maker-host/shared-conversation-memory.js';
import { isSharedChannelSession, noteSessionStartAccountIndex } from '../../../desktop/src/main/im/shared/channelSessionLanes.js';
import { ClaudeCodeAgent } from '@cindy/maker-core/agents/claude-code';
import { CodexAgent } from '@cindy/maker-core/agents/codex';
import { hasProxyEnvConfig } from '@cindy/anthropic-compat-proxy';
import { Maker, PiAgent } from '@cindy/maker-core';
import { scanPiCustomizations } from '@cindy/maker-core/customization-scanner';
import type { AgentDeps, AgentKind, AuthAdapter, AuthAdapterOptions, AuthLoginOptions, AuthState, EngineKind, MakerDeps, MakerMemoryManager } from '@cindy/maker-core';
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
import { commitHostCodexDisconnectBoundary, detachSuppressedLegacyCodexHardlink, readHostCodexDisconnectReason, readHostCodexInvalidation, readHostCodexRecoveryRequirement } from './codex-invalidation.js';
import { createHostCodexSystemLogin, detectHostCodexCredentialScope, resolveHostSystemCodexAuthPath } from './codex-system-login.js';
import { CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY, isAnthropicWireModel } from '../../../desktop/src/main/maker-host/claude-gateway-config.js';
import { createPiAuthAdapter } from '../../../desktop/src/main/maker-host/pi-auth.js';
import { createPiNativeCompatOverridesStore } from '../../../desktop/src/main/maker-host/piNativeCompatOverridesStoreCore.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { CLAUDE_ACCOUNT_RETIRED_REASON, isXaiSubscriptionProviderId, subscriptionAccountKind } from '../../../desktop/src/main/maker-host/subscription-account-kind.js';
import { getActiveCatalog, getLocalCatalogOverridesSnapshot } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { resolvePiCindyGatewayModelApi, resolvePiCindyGatewayModelSpec } from '../../../desktop/src/main/maker-host/piNativeProvidersCore.js';
import { createHostPiNativeProviders } from './pi-native-providers.js';
import type { HostSharedGlobalSkills } from './shared-global-skills.js';
import { spawnHostPiSubagentRunner } from './pi-subagent-runner.js';
import { createHostPiPackages } from './pi-packages.js';
import { createHostPiKernelManager } from './pi-kernel.js';
import { deriveAvailableModels, refreshCatalogDerivedModels, resolveModelContextProviderId, resolvePiGatewayDescriptorProviderId, resolvePiRuntimeModelDescriptor } from '../../../desktop/src/main/maker-host/catalog-to-descriptors.js';
import { DESKTOP_CAPABILITY_ROUTING_POLICY, withHostSuppressedSkillPaths } from '../../../desktop/src/main/maker-host/capability-routing.js';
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
import { createHostStartOptions } from './start-options.js';
import type { createHostSessionReader } from './companion-assembly.js';
import { assertHostTaskExecutionSupported, isScheduledDeviceAgentTask } from './send-preflight.js';
import { createBashConcurrencyHooks, mergeClaudeHooks } from '../../../desktop/src/main/maker-host/claude-hooks/bash-concurrency-hook.js';
import { createReadImageHook } from '../../../desktop/src/main/maker-host/claude-hooks/read-image-hook.js';
import { createDesktopInputShellGuardHooks } from '../../../desktop/src/main/maker-host/claude-hooks/desktop-input-shell-guard-hook.js';
import { readAgentResourceSettings } from '../../../desktop/src/main/maker-host/agent-resource-settings-store.js';
import { createCommandConcurrencyGate } from '../../../desktop/src/main/maker-host/command-concurrency-gate.js';
import { captureKnownFileBefore, noteOpaqueTurnChange, recordKnownFilePreimage } from '../../../desktop/src/main/turn-change-set/store.js';
import { readCodexHistoryHasProductPrompt, writeCodexHistoryHasProductPrompt } from '../../../desktop/src/main/maker-host/session-storage.js';
import { buildPiRuntimeConfig, claudeUpstreamEndpoint, createAgentRuntimeConfigs } from '../../../desktop/src/main/maker-host/runtimeConfigsCore.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostAutoReview } from './auto-review.js';
import { createClaudeAutoPermissionFallbackCoordinator, setClaudeAutoClassifierUnavailableListener } from '../../../desktop/src/main/maker-host/claude-auto-permission-fallback.js';
import { registerAgentProcess, registerCodexProcessRole } from '../../../desktop/src/main/process-monitor/codex-process-registry.js';
import { resolveSessionCcDebugFile, trackSessionCcDebugFile } from '../../../desktop/src/main/logger.js';
import { readCodexCompactionState } from '../../../desktop/src/main/maker-host/compaction-settings-store.js';
import { explicitPorts } from './explicit-ports.js';
import {
  PORTS_ONLY_CLAUDE_AND_CODEX_READ, PORTS_ONLY_CLAUDE_AND_PI_READ, PORTS_ONLY_CLAUDE_READS, PORTS_ONLY_CODEX_READS,
  PORTS_ONLY_PI_READS,
} from './agent-deps-engines.js';

type HostProviderConfig = ReturnType<typeof createHostProviderConfig>;

/** The live gateway view from model-access.ts; it never retains a replaced key. */
export interface HostGateway { readonly endpoint?: string; readonly credential?: string | null }

/** A selected custom provider's route (provider-credentials.mjs). */
export interface HostProviderRoute { anthropicBaseUrl: string; apiKey?: string | null }
export type HostProviderRouteResolver = (providerId: string, agent: AgentKind) => Promise<HostProviderRoute | null>;

import { createHostScheduleAgentStarter } from './scheduler-agent-starter.js';
import type { createHostDeviceLink } from '../device-link.js';

export interface HostAgentGraphOptions {
  userDataDir: string;
  providerConfig: HostProviderConfig;
  deviceLink?: () => ReturnType<typeof createHostDeviceLink> | null;
  mcpRuntime: ReturnType<typeof createHostMcpRuntime>;
  codexRuntime?: ReturnType<typeof createHostCodexRuntime> | null;
  sshCodex?: ReturnType<typeof createHostSshCodex>;
  /** The Claude and Pi loopback proxy (claude-proxy-runtime.ts). Without it the engines reach the gateway directly. */
  claudeProxy?: ReturnType<typeof createHostClaudeProxyRuntime> | null;
  storage: MakerDeps['storage'];
  gateway?: HostGateway | null;
  resolveProviderRoute?: HostProviderRouteResolver;
  binaryPath?: string | null;
  codexBinaryPath?: string;
  piBinaryPath?: string;
  makerMemory?: MakerMemoryManager;
  mcpProviders?: NonNullable<AgentDeps['mcpProviders']>;
  companion?: ReturnType<typeof createHostCompanionStart>;
  orca?: Pick<import('./orca.js').HostOrca, 'prepareStart' | 'started'>;
  readSessionForRun?: ReturnType<typeof createHostSessionReader>;
  onSessionClose?: (id: string, close: { reason: string; transient: boolean }) => unknown;
  isSessionInTurn?: (id: string) => boolean;
  /** The window's MCP duplicate choices for Claude (mcp-duplicate-choices.ts), as the desktop constructor. */
  resolveLocalMcpDuplicateChoices?: AgentDeps['resolveLocalMcpDuplicateChoices'];
  wakeSession?: (id: string, reason: string) => void;
  /** Applies the account's provider models to the active catalog before a task starts. */
  ensureProviderCatalog?: () => Promise<unknown>;
  /** The plugin roster section from the Host plugin gateway. */
  getGhostRosterPrompt?: AgentDeps['getGhostRosterPrompt'];
  toolLifecycleControl?: AgentDeps['toolLifecycleControl'];
  /** Built-in and approved plugin Skills (Desktop listCindyManagedSkills). All three engines get
   * it as on the desktop; Codex only reads it to switch off its own copy when the computer that
   * runs the task supplies managed Skills. Codex's Skill projection itself is release row 25. */
  getManagedSkills?: AgentDeps['getManagedSkills'];
  /** Directory holding the bundled harnesses, including `ripgrep-bin`. Defaults to the Host layout. */
  harnessRoot?: string;
  /** Host application version reported to plugin ACP engines during initialize. */
  appVersion?: string;
  /** The account gateway's rejected-key report (model-access.ts), for the one-shot review requests. */
  reportGatewayKeyRejected?: (key: string) => void;
  /** The account realm (main.ts), as the desktop's getActiveAuthRealm for the Codex token reader. */
  readAuthRealm?: () => string | null;
  /** Notified when managed Pi packages change (local or cross-process), for client push fanout. */
  onPiPackagesChanged?: () => void;
  /** Re-checked before and inside Pi package mutation locks (Coexistence Plan A). */
  assertWritable?: () => void;
  /** Coexistence plan A: whether a desktop uses this profile. While it does, reading a login state
   * writes nothing the desktop shares and starts no CLI: Codex skips its reconciliation with the
   * system login, Claude answers from the CLI status already read. */
  isProfileHeld?: () => boolean;
  /** Advances when the profile enters a new hold. */
  profileHoldGeneration?: () => number;
  /** Shared global Skill preparation (agent/shared-global-skills.ts, release table row 25): before
   * each Claude CLI start (the desktop's Claude getAuthEnv) and before local Pi (piNativeProviders). */
  sharedGlobalSkills?: Pick<HostSharedGlobalSkills, 'ensureSharedGlobalSkills' | 'beforeClaudeLaunch'> | null;
  /** Expands a Smart Routing auxiliary ref (`route:<id>`) into local catalog pins. */
  expandRouteRef?: (routeId: string) => string[];
  /** Resolves a Smart Routing Claude subagent route (`route:<id>`) into local CC candidate pairs. */
  subagentRouteMembers?: (routeId: string) => readonly { providerId: string; model: string }[];
  /** CDN base used by Host Pi kernel management; kept separate from the model gateway. */
  piKernelOfficialBaseUrl?: string;
}

/** The desktop's Claude getAuthEnv opens with the shared Skill preparation; the Host adapter keeps its own body. */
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
/** A login state that cannot be read while a desktop uses this profile: unknown, not "not signed in". */
const LOGIN_STATE_UNKNOWN_WHILE_HELD: AuthState = Object.freeze({ authenticated: false, errorReason: HOST_PROFILE_IN_USE_BY_DESKTOP });

/** A credential adapter retained by an outgoing task cannot authenticate a new owner. */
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
    async getAuthEnv(options?: AuthAdapterOptions) {
      check(); const env = await adapter.getAuthEnv(options); check(); return env;
    },
    async triggerLogin(options?: AuthLoginOptions) { check(); const state = await adapter.triggerLogin(options); check(); return state; },
    async logout() { check(); await adapter.logout(); check(); },
  };
}


/**
 * Subscription-only view: state comes from the shared verdict, and the lane
 * injects no credentials because the CLI authenticates itself.
 */
export function createClaudeSubscriptionAuth(gateway: HostGateway | null | undefined, resolveRoute: HostProviderRouteResolver = missingRouteResolver, cli?: HostProviderConfig['claudeNative'],
  isProfileHeld: () => boolean = notHeld) {
  const owner = activeOwnerScopeKey();
  const current = () => owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
  return bindAuthOwner({
    async getState(opts?: AuthAdapterOptions) {
      if (opts?.providerId && !['xd', 'cindy', 'anthropic'].includes(opts.providerId)) {
        try { await resolveRoute(opts.providerId, 'claude-code'); return { authenticated: true, authSource: 'api-key', identity: opts.providerId }; }
        catch { return { authenticated: false, errorReason: 'not_connected' }; }
      }
      if (cli && isNativeProviderAuthBound('anthropic')) {
        // While a desktop uses this profile no `claude auth status` runs: whether that CLI call
        // refreshes and writes back its own login cannot be read from this repository, so it is
        // treated as a write. The status read before answers; with none, the state is unknown.
        if (!isProfileHeld()) await cli.readClaudeCliLoginStatus({ maxAgeMs: 30_000 });
        else if (!peekClaudeCliLoginStatus()) return { ...LOGIN_STATE_UNKNOWN_WHILE_HELD };
      }
      return hasClaudeNativeLogin()
        ? { authenticated: true, authSource: 'oauth', identity: 'Claude subscription' }
        : { authenticated: false, errorReason: 'not_connected' };
    },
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
      const custom = opts?.providerId && !['xd', 'cindy', 'anthropic'].includes(opts.providerId) ? await resolveRoute(opts.providerId, 'claude-code') : null;
      if (custom) {
        return {
          ANTHROPIC_BASE_URL: custom.anthropicBaseUrl,
          ANTHROPIC_API_KEY: custom.apiKey ?? 'cindy-keyless-provider',
        };
      }
      return cli ? cli.claudeCliNetworkEnv() : {};
    },
  });
}

/** The loopback proxy facts the Claude adapter reads (claude-proxy-runtime.ts). */
type ClaudeProxyAuthView = Pick<ReturnType<typeof createHostClaudeProxyRuntime>, 'isReady' | 'endpoint' | 'inboundSecret' | 'gatewayInboundSecret'>;
/** SuperGrok connection state, read for subscription accounts (desktop subscriptionAccountState). */
type GrokLoginView = Pick<HostProviderConfig['grok'], 'hasGrokOAuthLogin' | 'grokAccountIdentity'>;

/**
 * Claude through the loopback proxy, branch for branch the desktop Claude adapter
 * (auth-adapters.ts DesktopClaudeAuthAdapter getState/getAuthEnv): gateway sessions carry
 * the gateway key; an explicit non-gateway source carries only a placeholder, and the
 * proxy routes it with that source's credential. The Host's placeholder is the proxy
 * runtime's secret. Claude subscription sessions use the CLI's own login. Subscription
 * accounts route through the responses bridge (claude-proxy-runtime.ts).
 * Not here, by design: the desktop's safeStorage check (the Host keeps its own
 * credential store), shared Skill projection (release row 25) and the desktop-only
 * legacy config migration.
 */
function createClaudeProxyAuth(gateway: HostGateway | null | undefined, native: ReturnType<typeof createClaudeSubscriptionAuth>,
  proxy: ClaudeProxyAuthView, cli?: HostProviderConfig['claudeNative'], grok?: GrokLoginView, isProfileHeld: () => boolean = notHeld) {
  const gatewayKey = () => gateway?.credential || null;
  // A proxy secret travels only with the loopback address it was read with, so it can never be
  // sent to the upstream. While the proxy is not ready (getClaudeEndpoint falls back to the
  // upstream) the CLI carries what the desktop CLI carries.
  const viaProxy = (secret: string): Record<string, string> | null =>
    (proxy.isReady() ? { ANTHROPIC_API_KEY: secret, ANTHROPIC_BASE_URL: proxy.endpoint() } : null);
  // Gateway sessions: the proxy swaps the secret for the key current when each request arrives.
  const gatewayEnv = () => viaProxy(proxy.gatewayInboundSecret()) ?? { ANTHROPIC_API_KEY: gatewayKey()! };
  // Explicit sources: the proxy routes the secret as the desktop routes the provider placeholder.
  const providerEnv = () => viaProxy(proxy.inboundSecret()) ?? { ANTHROPIC_API_KEY: CLAUDE_PROVIDER_AUTH_PLACEHOLDER_KEY };
  // The desktop's claudeNativeLoginState (CLAUDE_CLI_STATUS_MAX_AGE_MS = 60 s).
  // While a desktop uses this profile, the status read before (as the subscription adapter above).
  const nativeLoginState = async (): Promise<AuthState> => {
    const bound = Boolean(cli) && isNativeProviderAuthBound('anthropic');
    if (bound && isProfileHeld() && !peekClaudeCliLoginStatus()) return { ...LOGIN_STATE_UNKNOWN_WHILE_HELD };
    const login = !bound ? null : isProfileHeld() ? peekClaudeCliLoginStatus() : await cli!.readClaudeCliLoginStatus({ maxAgeMs: 60_000 });
    return login?.loggedIn
      ? { authenticated: true, identity: 'Claude.ai · OAuth', authSource: 'oauth' }
      : { authenticated: false, errorReason: 'no_oauth' };
  };
  const networkEnv = async () => (cli ? cli.claudeCliNetworkEnv() : {});
  const servesModel = (model: string | undefined) => model === undefined || isAnthropicWireModel(model);
  return bindAuthOwner({
    async getState(opts?: AuthAdapterOptions): Promise<AuthState> {
      if (opts?.nativeSubscriptionAccount && opts.providerId === 'openai' && !proxy.isReady())
        return { authenticated: false, errorReason: 'proxy_not_ready' };
      if (opts?.nativeSubscriptionAccount) return opts.nativeSubscriptionAccount.readState();
      const kind = opts?.providerId ? subscriptionAccountKind(opts.providerId) : null;
      if (opts?.providerId && kind) {
        if (!proxy.isReady()) return { authenticated: false, errorReason: 'proxy_not_ready' };
        // The desktop's subscriptionAccountState: SuperGrok accounts read their own login;
        // independently added Claude accounts are retired.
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
      if (opts?.credentialMode === 'oauth-bearer') return nativeLoginState();
      if (gatewayKey()) return { authenticated: true };
      const login = await nativeLoginState();
      if (login.errorReason === HOST_PROFILE_IN_USE_BY_DESKTOP) return login;
      if (!login.authenticated) return { authenticated: false, errorReason: 'no_key' };
      return servesModel(opts?.model) ? login : { authenticated: true };
    },
    triggerLogin: (options?: AuthLoginOptions) => native.triggerLogin(options),
    cancelLogin: () => native.cancelLogin(),
    logout: () => native.logout(),
    // As the desktop's DesktopClaudeAuthAdapter.getOneShotAuth: with a Claude Code login connected,
    // the Host's own one-shot requests use the gateway key on the gateway endpoint, never the
    // subscription and not through the loopback proxy's routing.
    async getOneShotAuth(): Promise<{ apiKey: string; baseURL?: string } | null> {
      const apiKey = gatewayKey();
      if (!apiKey) return null;
      if (hasClaudeNativeLogin()) return { apiKey, baseURL: claudeUpstreamEndpoint() };
      // Without a login the desktop's one-shot request takes the gateway key from getAuthEnv and
      // the engine endpoint (the proxy). Here the secret and its address come as one pair; while
      // the proxy is not ready, null leaves the desktop's own fallback (the key, the upstream).
      const route = viaProxy(proxy.gatewayInboundSecret());
      return route ? { apiKey: route.ANTHROPIC_API_KEY, baseURL: route.ANTHROPIC_BASE_URL } : null;
    },
    async getAuthEnv(opts?: AuthAdapterOptions): Promise<Record<string, string>> {
      if (opts?.nativeSubscriptionAccount) {
        const account = opts.nativeSubscriptionAccount;
        account.assertCurrent();
        return { ...(await networkEnv()), ...(!account.defaultProfile ? { CLAUDE_CONFIG_DIR: account.configDir } : {}) };
      }
      const env: Record<string, string> = {};
      if (opts?.providerId && subscriptionAccountKind(opts.providerId) === 'claude') {
        // A retired independent Claude account carries no credential.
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

/** Gateway-key lane: the key is injected as ANTHROPIC_API_KEY for the CLI spawn. */
export function createClaudeGatewayAuth(gateway: HostGateway | null | undefined, resolveRoute: HostProviderRouteResolver = missingRouteResolver, cli?: HostProviderConfig['claudeNative'], proxy?: ClaudeProxyAuthView | null,
  grok?: GrokLoginView, isProfileHeld: () => boolean = notHeld) {
  const native = createClaudeSubscriptionAuth(null, resolveRoute, cli, isProfileHeld);
  if (proxy) return createClaudeProxyAuth(gateway, native, proxy, cli, grok, isProfileHeld);
  return bindAuthOwner({
    async getState(opts?: AuthAdapterOptions) {
      if (opts?.providerId === 'anthropic' || opts?.credentialMode === 'oauth-bearer') return native.getState(opts);
      if (!opts?.providerId && !opts?.credentialMode && !gateway?.credential) return native.getState(opts);
      if (opts?.providerId && opts.providerId !== 'xd' && opts.providerId !== 'cindy') {
        try { await resolveRoute(opts.providerId, 'claude-code'); return { authenticated: true, authSource: 'api-key', identity: opts.providerId }; }
        catch { return { authenticated: false, errorReason: 'not_connected' }; }
      }
      return gateway?.credential ? { authenticated: true, authSource: 'api-key', identity: 'Cindy gateway' }
        : { authenticated: false, errorReason: 'no_key' };
    },
    triggerLogin: (options?: AuthLoginOptions) => native.triggerLogin(options),
    cancelLogin: () => native.cancelLogin(),
    logout: () => native.logout(),
    async getAuthEnv(opts?: AuthAdapterOptions) {
      if (opts?.providerId === 'anthropic' || opts?.credentialMode === 'oauth-bearer') return native.getAuthEnv(opts);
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

/**
 * Codex reads the explicitly selected Host profile and the shared durable
 * invalidation rules. It never falls back to the system CLI authentication home.
 */
export function createCodexLocalCliAuth(gateway: HostGateway | null | undefined, resolveRoute: HostProviderRouteResolver | undefined, codexHome: string,
  accounts?: HostProviderConfig['codexAccounts'], config?: HostProviderConfig,
  native?: {
    /** Server-side invalidation of the native login (codex-runtime.ts invalidateNative). */
    invalidate?: NonNullable<AuthAdapter['invalidate']>;
    /** After every login and logout, as the desktop's auth handler (maker-ipc/auth.ts). */
    onAuthBoundary?: () => void;
    /** The desktop adapter's onLoginSuccess and onLogoutSuccess (codex-auth-boundary.ts). */
    afterLogin?: () => Promise<void>;
    afterLogout?: () => Promise<void>;
    /** The runtime's reconciliation with the system Codex login (codex-system-login.ts). */
    systemLogin?: ReturnType<typeof createHostCodexSystemLogin>;
    /** Coexistence plan A: while a desktop uses this profile, reading the state does not reconcile. */
    isProfileHeld?: () => boolean;
    /** Before a spawn on the default login: a rejection remembered while held (codex-runtime.ts). */
    assertNativeLoginUsable?: () => void;
  }) {
  const invalidate = native?.invalidate;
  const isProfileHeld = native?.isProfileHeld ?? notHeld;
  if (!codexHome || !path.isAbsolute(codexHome)) throw new Error('Codex requires an explicit isolated profile');
  const owner = activeOwnerScopeKey();
  const current = () => owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
  // The desktop adapter's reconciliation with the system Codex login (codex-system-login.ts);
  // without the Codex runtime there is none.
  const systemLogin = native?.systemLogin ?? createHostCodexSystemLogin({ codexHome, systemAuthPath: null, loginActive: () => false });
  const systemAuthPath = systemLogin.systemAuthPath;
  // The desktop's explicit logout (auth-adapters.ts logout, runLogout, disconnectCodexOAuth), one
  // operation at a time: a later logout joins the running one, and a login waits for it.
  let logoutOperation: Promise<void> | null = null;
  let logoutsStarted = 0;
  const runLogout = async (accountService: NonNullable<typeof accounts>) => {
    try {
      // Stop the login in progress; it settles below, before the local host is retired.
      accountService.cancelCodexAccountLogin('openai');
      if (!current()) return;
      // The durable disconnect marker over the current file. auth.json stays: an explicit
      // disconnect only stops Cindy's use of it (a shared login's link stays in place too),
      // except an unmigrated legacy hardlink whose nlink>1 would block native Codex writes.
      commitHostCodexDisconnectBoundary(codexHome, systemAuthPath);
      if (systemAuthPath && !isProfileHeld()) {
        removeLegacyCodexAuthAlias(systemAuthPath, path.join(codexHome, 'auth.json'));
      }
      // Waits for the cancelled login and retires the local Codex host (the account service).
      await accountService.retireCodexAccount('openai');
      if (!current()) return;
      // The desktop's onLogoutSuccess.
      await native?.afterLogout?.();
      if (!current()) return;
      // The account-less models cache goes with the login, as on the desktop.
      try { await rm(path.join(codexHome, 'models_cache.json'), { force: true }); } catch (error) {
        LOGGER.warn('remove stale Codex models_cache.json failed', { error: error instanceof Error ? error.message : String(error) });
      }
      if (!current()) return;
      // Again at the end: an invalidation in between may have rewritten the marker.
      commitHostCodexDisconnectBoundary(codexHome, systemAuthPath);
      if (systemAuthPath && !isProfileHeld()) {
        removeLegacyCodexAuthAlias(systemAuthPath, path.join(codexHome, 'auth.json'));
      }
      // Last, as on the desktop: the marker already disconnects if a step above fails.
      unbindNativeProviderAuth('openai', { revoked: true });
    } finally { if (current()) native?.onAuthBoundary?.(); }
  };
  const adapter = bindAuthOwner({
    // maker-core reports a server-rejected login here (codex/index.ts), as on the desktop.
    ...(invalidate ? { invalidate } : {}),
    async getState(opts?: AuthAdapterOptions) {
      if (opts?.nativeSubscriptionAccount) return opts.nativeSubscriptionAccount.readState();
      // The desktop's provider-oauth readState: a task on a third-party source passes by its mode; the
      // Codex proxy injects that source's credential, and the default Codex login plays no part.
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
      // As the desktop's readState: a server-invalidated login reports why until it is replaced.
      const invalidated = readHostCodexInvalidation(codexHome, systemAuthPath);
      if (invalidated) {
        if (!isProfileHeld()) detachSuppressedLegacyCodexHardlink(codexHome, systemAuthPath);
        return { authenticated: false, errorReason: invalidated.reason, credentialScope: invalidated.credentialScope };
      }
      // Then the reconciliation with the system login, as readState does before reading auth.json.
      // Not while a desktop uses this profile: it can relink codex-home/auth.json and bind the login
      // to the account (codex-system-login.ts), both shared with that desktop. The state then comes
      // from the files as they are.
      const held = isProfileHeld();
      if (!held) await systemLogin.reconcile();
      // The desktop's codexSharedAuthLinkUnavailableReason: the system login is signed in but
      // this runtime could not link to it, so the credential is unreachable, not absent.
      const sharedLinkReason = codexSharedAuthLinkUnavailableReason({
        linkUnavailable: systemLogin.sharedAuthLinkUnavailable(),
        systemAuthPresent: !!systemAuthPath && existsSync(systemAuthPath),
      });
      const recovery = readHostCodexRecoveryRequirement(codexHome, systemAuthPath);
      const local = await readCodexLocalAuthState(codexHome);
      // The desktop reads the token through getAccessToken, which reconciles again before its
      // binding check, so a claim the first pass abandoned is made for the current session.
      if (!held && local.authenticated && local.authSource === 'oauth') await systemLogin.reconcile();
      const native = isNativeProviderAuthBound('openai') ? local : null;
      if (native?.authenticated && native.authSource === 'oauth') {
        const scoped = { ...native, credentialScope: detectHostCodexCredentialScope(codexHome, systemAuthPath) };
        // The desktop's withCodexRecoveryRequirement.
        return recovery ? { ...scoped, recoveryRequiredReason: recovery.reason, credentialScope: recovery.credentialScope } : scoped;
      }
      // The desktop's binding gate (auth-adapters.ts:1560-1567), narrowed to the one state where
      // the two reasons would otherwise invert: the shared link just failed AND the profile still
      // holds a readable OAuth file that is not bound to this owner. That is a binding problem —
      // a credential left behind by another owner — so report it as one instead of blaming link
      // privileges the user cannot fix by reconnecting. The desktop's own oauth-bearer branch
      // returns before its binding gate, so this must sit after it; the default path below also
      // needs it, because otherwise it would fall back to the generic gateway reason
      // (codex-code-review P1).
      if (opts?.credentialMode !== 'oauth-bearer' && sharedLinkReason
        && local.authenticated && local.authSource === 'oauth' && !isNativeProviderAuthBound('openai')) {
        return gatewayState.authenticated ? gatewayState : { authenticated: false, errorReason: 'oauth_not_bound' };
      }
      if (opts?.providerId === 'openai' || opts?.credentialMode === 'oauth-bearer') {
        // The desktop's codexRecoveryRequiredErrorState.
        if (recovery) return { authenticated: false, errorReason: recovery.reason, credentialScope: recovery.credentialScope };
        if (opts?.credentialMode === 'oauth-bearer') {
          const local = native ?? await readCodexLocalAuthState(codexHome);
          const localReason = local.authenticated ? undefined
            : local.errorReason ?? readHostCodexDisconnectReason(codexHome, systemAuthPath);
          return { authenticated: false, errorReason: localReason ?? sharedLinkReason ?? 'no_oauth' };
        }
        return { authenticated: false, errorReason: native?.errorReason ?? sharedLinkReason ?? 'oauth_not_bound' };
      }
      // As the desktop's default readState (auth-adapters.ts:1589-1590): with neither a gateway
      // credential nor an OAuth login, say the signed-in system login is unreachable instead of
      // "no gateway key" — the generic reason sends users to enter a key they never had. A valid
      // gateway credential keeps winning, exactly as readClaudeApiKey() does on the desktop, so
      // only the unauthenticated fallback changes. `getState()` with no arguments is the entry
      // BaseAgent.getAuthState() uses, so this is the branch that decides what a failing implicit
      // session reports (codex-code-review P1). A readable local file (the desktop's
      // withCodexRecoveryRequirement path above) keeps its own outcome.
      if (!gatewayState.authenticated && !local.authenticated && sharedLinkReason) {
        return { ...local, errorReason: sharedLinkReason };
      }
      return gatewayState;
    },
    async triggerLogin(options?: AuthLoginOptions) {
      if (!accounts) throw new Error('Codex account service is unavailable');
      // As the desktop: a login started during a logout waits for it.
      if (logoutOperation) await logoutOperation.catch(() => undefined);
      const logoutsAtStart = logoutsStarted;
      try {
        const result = await accounts.loginCodexAccount('openai', current, undefined, {
          mode: options?.mode === 'device-code' ? 'device-code' : 'browser', onProgress: options?.onProgress,
        });
        if (!result.ok || !current()) return { authenticated: false, errorReason: result.reason ?? 'owner_changed' };
        // As the desktop's late cancel: a logout that started during this login wins; its marker
        // covers the file this login wrote.
        if (logoutsStarted !== logoutsAtStart) return { authenticated: false, errorReason: 'login_cancelled' };
        try { bindNativeProviderAuth('openai', { instanceIsolated: true }); }
        catch (error) { result.rollbackCredentials?.(); throw error; }
        // The desktop's reconcileWithSystemCodexAfterLogin.
        if (current()) await systemLogin.reconcileAfterLogin();
        if (current()) await native?.afterLogin?.();
        return accounts.codexAccountState('openai');
      } finally { if (current()) native?.onAuthBoundary?.(); }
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
      // As the desktop's getAuthEnv, an independent Codex account first: its task runs in the
      // account's own home whatever credential mode it carries, never in the default codex-home.
      // (The desktop also projects Skills into that home here; release row 25.)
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
      // The desktop's provider-oauth getAuthEnv: the gateway key, else the placeholder the proxy replaces.
      if (opts?.credentialMode === 'provider-oauth' && !opts.providerId) {
        return { CODEX_HOME: codexHome, XDT_CODEX_API_KEY: gateway?.credential || CODEX_PROVIDER_OAUTH_PLACEHOLDER_KEY };
      }
      // As the desktop's getAuthEnv: reconcile unless the login is invalidated, except for the
      // gateway-key and provider-oauth spawns and independent accounts, which it never reconciles for.
      const reconcileForSpawn = opts?.credentialMode !== 'gateway-key' && opts?.credentialMode !== 'provider-oauth'
        && !(opts?.providerId && accounts?.isCodexAccountProvider(opts.providerId));
      // Coexistence plan A: not while a desktop uses this profile (the reconciliation can relink
      // auth.json and bind the login, both that desktop's too); the spawn uses the files as they are.
      if (reconcileForSpawn && !isProfileHeld()) {
        if (readHostCodexInvalidation(codexHome, systemAuthPath)) detachSuppressedLegacyCodexHardlink(codexHome, systemAuthPath);
        else await systemLogin.reconcile();
      }
      if (opts?.providerId === 'openai' || opts?.credentialMode === 'oauth-bearer') {
        // Coexistence plan A: a login the upstream rejected while held fails with that reason.
        native?.assertNativeLoginUsable?.();
        return { CODEX_HOME: codexHome };
      }
      if (opts?.providerId && !['xd', 'cindy', 'openai'].includes(opts.providerId)) {
        // The proxy injects the selected provider's exact credential and headers.
        // Do not place a different provider's key into the shared native process.
        return { CODEX_HOME: codexHome, XDT_CODEX_API_KEY: gateway?.credential || CODEX_PROVIDER_OAUTH_PLACEHOLDER_KEY };
      }
      return { CODEX_HOME: codexHome, ...(gateway?.credential ? { XDT_CODEX_API_KEY: gateway.credential } : {}) };
    },
  });
  return adapter;
}

export function createHostMakerLifecycleHooks(
  startOptions: ReturnType<typeof createHostStartOptions>,
  options: Pick<HostAgentGraphOptions, 'deviceLink' | 'orca' | 'companion' | 'claudeProxy' | 'codexRuntime' | 'onSessionClose' | 'readSessionForRun' | 'makerMemory'>,
) {
  return explicitPorts<MakerDeps['lifecycleHooks']>({
    beforeTurn: applyProjectDirectoriesForTurn,
    prepareStartOptions: async (id, opts) => {
      const row = await options.readSessionForRun?.(id, { allowInactive: true });
      if (row) assertHostTaskExecutionSupported(row, Boolean(options.orca), row.companionReady || row.groupReady,
        Boolean(options.deviceLink) && isScheduledDeviceAgentTask(row) && row.agentDeviceId === opts.agentDeviceId);
      await options.orca?.prepareStart(id, opts as import('../../../desktop/src/main/maker-ipc/sessionRequest.js').MakerSessionCreateOpts, row);
      await startOptions.prepareStartOptions(id, opts);
      // A stale window mirror cannot enable memory for an ordinary account task.
      // Companions and owner-delegated scopes have their own authorization policy.
      if (options.makerMemory && !opts.makerMemorySwitchOwned && !opts.botRuntimeProfile) {
        const local = !opts.remoteHostId && !opts.agentDeviceId;
        opts.makerMemoryEnabled = !opts.reviewMode && (local || opts.makerMemoryEnabled !== false)
          && options.makerMemory.isEnabled();
      }
      if (options.makerMemory) {
        await withholdAccountMemoryIndexInSharedConversation(id, opts, {
          isSharedSession: isSharedChannelSession,
          noteStart: noteSessionStartAccountIndex,
          manager: options.makerMemory,
          warn: (message, fields) => LOGGER.warn(message, fields),
        });
      }
    },
    onBeforeStart: startOptions.onBeforeStart,
    onStartFailed: startOptions.onStartFailed,
    onStartCleanupSucceeded: startOptions.onStartCleanupSucceeded,
    // Codex product prompt delivery, persisted on the task row as on the desktop.
    getCodexHistoryHasProductPrompt: sessionId => readCodexHistoryHasProductPrompt(sessionId),
    onCodexProductPromptDelivery: async ({ sessionId, historyHasProductPrompt }) => {
      await writeCodexHistoryHasProductPrompt(sessionId, historyHasProductPrompt);
    },
    onClose: async (id, startOptionsSnapshot, close) => {
      await startOptions.onClose(id, startOptionsSnapshot);
      options.claudeProxy?.closeSession(id);
      try { await options.codexRuntime?.closeSession(id); }
      finally { await options.onSessionClose?.(id, close); }
    },
    onStartSucceeded: options.orca || options.companion ? async (id, opts) => {
      await options.companion?.started(id);
      await options.orca?.started(id, opts as import('../../../desktop/src/main/maker-ipc/sessionRequest.js').MakerSessionCreateOpts);
    } : undefined,
    // Lets onClose skip what a transient rebuild must keep (temporary attachments, the worktree pool);
    // the Host's onClose has none of those (it clears pricing and releases the lease, which the desktop
    // also does on every close), and those rebuilds still close with the reason runtime-refresh.
    isTransientCloseRequest: undefined,
  });
}

export function createHostAgentGraph(options: HostAgentGraphOptions) {
  const owner = activeOwnerScopeKey();
  const mcpProviders = options.mcpProviders ?? [];
  const codexAuth = createCodexLocalCliAuth(options.gateway, options.resolveProviderRoute, path.join(options.userDataDir, 'codex-home'), options.providerConfig.codexAccounts, options.providerConfig,
    options.codexRuntime ? {
      invalidate: (reason, context) => options.codexRuntime!.invalidateNative(reason, context),
      onAuthBoundary: () => options.codexRuntime!.subscriptions.bridge.clearChatgptBridgeCredentialCache(),
      afterLogin: () => options.codexRuntime!.authBoundary.afterLogin(),
      afterLogout: () => options.codexRuntime!.authBoundary.afterLogout(),
      systemLogin: options.codexRuntime!.systemLogin,
      isProfileHeld: options.isProfileHeld,
      assertNativeLoginUsable: () => options.codexRuntime!.assertNativeLoginUsable(),
    } : { isProfileHeld: options.isProfileHeld });
  // Match Desktop: default-auth invalidation preserves separately selected subscription accounts.
  options.codexRuntime?.setLocalHostRetirement(async (reason, preserveSubscriptionAccounts) => {
    await codex?.forceDisposeLocalHostForAuthChange(reason, { preserveExternalAuth: true, preserveSubscriptionAccounts });
  });
  const config = options.providerConfig;
  // The desktop's Auto-review and tool-loop review (maker-host/index.ts), handed to the same
  // engines under the same keys (auto-review.ts).
  const autoReview = createHostAutoReview({
    userDataDir: options.userDataDir, getMaker: () => maker, gateway: options.gateway,
    reportGatewayKeyRejected: options.reportGatewayKeyRejected, providerConfig: config,
    bridge: () => options.codexRuntime?.subscriptions.bridge ?? null,
    expandRouteRef: options.expandRouteRef,
    logger: LOGGER,
  });
  const piAuth = bindAuthOwner(createPiAuthAdapter({
    subscriptionAccountKind,
    subscriptionAccountState: id => subscriptionAccountKind(id) === 'claude'
      ? { authenticated: false, errorReason: 'claude_account_retired', authSource: 'oauth' }
      : { authenticated: config.grok.hasGrokOAuthLogin(id), identity: config.grok.grokAccountIdentity(id), authSource: 'oauth' },
    // The desktop's predicate (codex-account-auth.ts): openai, or a user-added provider with a native Codex login.
    isOpenAiSubscriptionProviderId: id => config.codexAccounts.isOpenAiSubscriptionProviderId(id),
    desktopCodexAuthAdapter: codexAuth,
    hasGrokOAuthLogin: config.grok.hasGrokOAuthLogin,
    // A plain read: only a provider call a hold stopped asks the list for a pure projection.
    listCustomProvidersWithSecureHeaders: () => config.list(),
    readCustomProviderKey: config.readKey,
    readCachedGenericOAuthAccessToken: config.oauth.readCachedGenericOAuthAccessToken,
    readClaudeApiKey: () => options.gateway?.credential ?? null,
  }));
  // The same per-model resolvers the desktop gives each engine (engineModelResolvers.ts).
  const modelContext = options.codexRuntime?.modelContext ?? createHostModelContext({
    readGatewayKey: () => options.gateway?.credential || null, hasCodexOAuthLogin: () => false,
    codexAccountState: id => options.providerConfig.codexAccounts.codexAccountState(id),
  });
  // The desktop start hook's steps that apply to a task the Host runs (start-options.ts).
  const startOptions = createHostStartOptions({
    modelContext, companion: options.companion, fastPolicies: options.codexRuntime?.fastPolicies ?? null, logger: LOGGER,
    ensureProviderCatalog: options.ensureProviderCatalog,
    // Engines read these lists at start; refresh them against the catalog just applied.
    refreshModels: () => refreshCatalogDerivedModels(maker, modelContext.getSelectableCatalog()),
    reloadCodexSkills: workingDir => codex ? codex.listAgentSkills({ workingDir, forceReload: true }) : Promise.resolve(),
    // Assembled below; no session starts before the graph is returned.
    beforeLocalCodexSessionStart: async () => {
      const hadGatewayRestart = await gatewayRestart.flushBeforeLocalCodexSessionStart();
      const hadDeferredRestart = await codexDeferred.service.flushBeforeLocalCodexSessionStart();
      return hadGatewayRestart || hadDeferredRestart;
    },
  });
  // Model lists derived from the selectable catalog, as the desktop injects them.
  const availableModels = (agent: AgentKind) => ({ availableModels: deriveAvailableModels(modelContext.getSelectableCatalog(), agent) });
  const codexCapabilityRouting = createCodexCapabilityRouting({
    getBridgeServerNames: () => options.mcpRuntime.getActiveCodexBridgeServerNames(),
    getDisabledRuntimePluginIds: workingDir => createPluginRegistry().getDisabledRuntimePluginIds(workingDir),
  });
  const claudeModelResolvers = createClaudeModelResolvers({
    getCatalog: modelContext.getSelectableCatalog, resolveContextProviderId: modelContext.resolveContextProviderId,
  });
  const codexBinaryPath = options.codexBinaryPath;
  // The desktop runtime configs (runtimeConfigsCore.ts): product system prompt, answer
  // delivery prompt, behavior flags, memory settings, compaction and subagent model.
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
    codexBinaryPath: () => codexBinaryPath,
    ...(options.subagentRouteMembers ? { subagentRouteMembers: options.subagentRouteMembers } : {}),
  });
  // Without an account gateway the Host keeps the endpoint unset, as before.
  const hostEndpoint = (() => options.gateway?.endpoint || undefined) as () => string;
  // Claude and Pi reach the account through the loopback proxy, as on the desktop
  // (getClaudeEndpoint: the proxy once ready, else the upstream).
  const claudeProxy = options.claudeProxy;
  const engineEndpoint = claudeProxy ? () => claudeProxy.endpoint() : hostEndpoint;
  const codexModelResolvers = codexBinaryPath ? createCodexModelResolvers({
    getCatalog: modelContext.getSelectableCatalog, resolveContextProviderId: modelContext.resolveContextProviderId,
    getCodexHome: () => path.join(options.userDataDir, 'codex-home'), getCodexBinaryPath: () => codexBinaryPath,
  }) : null;
  // Pi resolves against the full active catalog with the plain route resolver, as on the desktop.
  const piModelResolvers = createPiModelResolvers({ getCatalog: getActiveCatalog, resolveContextProviderId: resolveModelContextProviderId });
  // The desktop's Claude hooks (maker-host/index.ts claudeHooks), from the same modules: the
  // read-image resize, the Bash concurrency gate (one per runtime, as the desktop has one per
  // Maker; its limit read from the agent resource settings at every admission) and the
  // desktop-input shell guard while the computer plugin is enabled.
  const commandConcurrencyGate = createCommandConcurrencyGate({
    readMaxConcurrent: () => readAgentResourceSettings().maxConcurrentCommands,
    log: LOGGER.child('command-gate'),
  });
  const claudeHooks = mergeClaudeHooks(
    { PreToolUse: [{ matcher: 'Read', hooks: [createReadImageHook(LOGGER)] }] },
    createBashConcurrencyHooks(commandConcurrencyGate, LOGGER),
    // As the desktop's getPluginRegistry(): the owner's registry, read at each check.
    createDesktopInputShellGuardHooks(() => createPluginRegistry().isEnabled('computer'), LOGGER),
  );
  const readRuntimeDisabledSkillPaths = () => withHostSuppressedSkillPaths(readDisabledSkillPaths());
  const agent = options.binaryPath ? new ClaudeCodeAgent(explicitPorts<AgentDeps>({
    ...PORTS_ONLY_CODEX_READS,
    ...PORTS_ONLY_PI_READS,
    resolveLocalMcpDuplicateChoices: options.resolveLocalMcpDuplicateChoices,
    claudeHooks,
    auth: withClaudeSkillPreparation(
      createClaudeGatewayAuth(options.gateway, options.resolveProviderRoute, config.claudeNative, options.claudeProxy, config.grok,
        options.isProfileHeld),
      options.sharedGlobalSkills),
    runtimeConfig: Object.assign(runtimeConfigs.buildClaudeRuntimeConfig(engineEndpoint, claudeProxy ? () => claudeProxy.resolveAgentEndpoint() : undefined),
      { readNativeMemoryEnabled: nativeMemory('claudeCode') }),
    binaryPath: options.binaryPath,
    logger: LOGGER,
    getMcpToolApprovalPolicy: getDesktopMcpToolApprovalPolicy,
    getMcpToolApprovalEvidence: undefined,
    // As the desktop: first-party read-only tools go through the SDK allowedTools.
    claudeAllowedTools: getDesktopClaudeReadOnlyAllowedTools(),
    reviewAutoPermissionAction: autoReview.reviewAutoPermissionAction,
    toolLoopReviewer: autoReview.toolLoopReviewer,
    // The process-wide usage bridge the loopback proxy (anthropicCompatProxyHostCore) fills, as on
    // the desktop: concurrent external-model subagents report their real usage.
    registerClaudeSubagentTask: (task) => claudeSubagentUsageBridge.registerTask(task),
    getClaudeSubagentTaskUsage: (taskId, sdkId) => claudeSubagentUsageBridge.getTaskUsage(taskId, sdkId),
    // As the desktop: an explicit Agent/Task model is checked against the live account facts at
    // each call; only an authoritative XD snapshot can deny it.
    resolveClaudeSubagentModelAccess: createHostClaudeSubagentModelAccess({
      readGatewayKey: () => options.gateway?.credential ?? null,
      listProviderViews: () => config.publicViews(Boolean(options.gateway?.credential)),
    }),
    // Skills the user disabled in Cindy, plus host-suppressed desktop-driver Skills.
    getDisabledSkillPaths: readRuntimeDisabledSkillPaths,
    // The native recovery topic is only published by the Desktop assembly.
    nativeRecoveryObserver: undefined,
    getGhostRosterPrompt: options.getGhostRosterPrompt,
    getManagedSkills: options.getManagedSkills,
    capabilityRouting: DESKTOP_CAPABILITY_ROUTING_POLICY,
    capabilityAdditions: availableModels('claude-code'),
    // Plugin tool interception (will-tool-call / did-tool-result; the desktop passes
    // ghostToolLifecycleControl): not connected on the Host yet (release table row 33, 8i, 甲). Unset,
    // the agent adds no tool lifecycle hooks: every tool call goes ahead without asking a plugin.
    toolLifecycleControl: options.toolLifecycleControl,
    // The turn change record the desktop keeps for Claude and Pi (turn-change-set/store.ts).
    turnChangeCapture: { beforeKnownFileWrite: captureKnownFileBefore, noteOpaqueWrite: noteOpaqueTurnChange },
    // As the desktop: the process registry (read by the quit-time Codex reaper and, from M2, the
    // process monitor) and each session's cc-debug raw file under the profile's logs directory.
    registerLocalAgentProcess: ({ pid, kind, role, sessionId }) =>
      registerAgentProcess(pid, kind, role, sessionId),
    resolveCcDebugFile: resolveSessionCcDebugFile,
    trackCcDebugFile: trackSessionCcDebugFile,
    ...claudeModelResolvers,
    mcpProviders: mcpProviders.length > 0 ? mcpProviders : undefined,
    makerMemory: options.makerMemory,
    // Remote execution: send-preflight refuses tasks with a remote host or device (release table section 7, row 18).
    getRemoteAgentFileOps: undefined,
    remoteCcQueryFactory: undefined,
    resolveRemoteClaudeRoute: undefined,
    // Teammate tasks are refused here too; their session environment comes with them (section 4, M3).
    resolveSessionEnvironment: undefined,
    // SkillHub discovery isolation is M2 (section 4); without it the agent scans the native locations.
    scanLocalCustomizations: undefined,
  })) : null;
  // main.ts builds the Codex runtime whenever it has the Codex binary; only test graphs build Codex
  // without it, and then these ports stay unbound.
  const codexRuntimePorts = options.codexRuntime?.deps ?? {
    prepareCodexResumeSession: undefined, resolveCodexThreadStorage: undefined, recordCodexThreadLocation: undefined,
    prepareCodexExtraSpawnConfig: undefined, disableCodexPluginRuntime: undefined, onCodexLocalModelsListed: undefined,
    resolveCodexSubagentRoutingSignature: undefined, resolveCodexLocalAuthPolicy: undefined, isCodexAccountProvider: undefined,
    isolateCodexAccountSessions: undefined, registerCodexTextOnlyPolicy: undefined, registerCodexSystemPromptForThread: undefined,
    getRejectedCodexDownshiftModel: undefined,
    getObservedCodexUpstreamCapacity: undefined,
    subscribeCodexUpstreamCapacity: undefined,
    getCodexSubagentIdentity: undefined, armCodexHttpRecovery: undefined, registerCodexChildThreadForParent: undefined,
  } satisfies { [K in keyof AgentDeps]?: undefined };
  // codexModelResolvers exists exactly when there is a Codex binary (above).
  const codex = codexBinaryPath && codexModelResolvers
    ? new CodexAgent(explicitPorts<AgentDeps>({
        ...PORTS_ONLY_CLAUDE_READS,
        ...PORTS_ONLY_PI_READS,
        ...PORTS_ONLY_CLAUDE_AND_PI_READ,
        auth: codexAuth,
        ...options.mcpRuntime.codexDeps,
        ...codexRuntimePorts,
        // As the desktop (maker-host/index.ts): each read is fenced to the owner, the realm and
        // this agent's runtime, and takes the login's own credentials only from an authenticated
        // oauth-bearer state of this agent's auth adapter.
        createCodexAuthTokenReader: createHostCodexAuthTokenReader({
          codexAuthAdapter: codexAuth,
          readOneShotCreds: providerId => options.codexRuntime?.native.readOneShotCreds(providerId) ?? null,
          isCodexAgentCurrent: () => options.codexRuntime?.isCurrent() ?? false,
          readAuthRealm: () => options.readAuthRealm?.() ?? null,
        }),
        ...codexModelResolvers,
        getDisabledSkillPaths: readRuntimeDisabledSkillPaths,
        getManagedSkills: options.getManagedSkills,
        // A getter, as on the desktop: evaluated after the MCP bridge is prepared.
        get capabilityRouting() { return codexCapabilityRouting.capabilityRouting(); },
        resolveCapabilityRouting: codexCapabilityRouting.resolveCapabilityRouting,
        capabilityAdditions: availableModels('codex'),
        nativeRecoveryObserver: undefined,
        getGhostRosterPrompt: options.getGhostRosterPrompt,
        runtimeConfig: Object.assign(runtimeConfigs.buildCodexRuntimeConfig(), { readNativeMemoryEnabled: nativeMemory('codex') }),
        binaryPath: codexBinaryPath,
        logger: LOGGER,
        // As the desktop: Host exit reaps the tool trees below these app-servers (main.ts stop).
        registerLocalCodexAppServerProcess: ({ pid, role, child }) => registerCodexProcessRole(pid, role, child),
        getMcpToolApprovalPolicy: getDesktopMcpToolApprovalPolicy,
        getMcpToolApprovalEvidence: undefined,
        // As the desktop: a credential-mode switch of the shared local app-server refuses busy
        // sessions and soft-closes idle ones first.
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
        // As the desktop (maker-host/index.ts): the user's Codex server-compaction choice, from the same
        // file in this owner's profile; null keeps the native policy.
        getCodexServerCompactionPreference: () => readCodexCompactionState().value.serverEnabled,
        // As the desktop (maker-host/index.ts): the exit origin the Codex proxy recorded for this
        // thread, then the outbound resolver's judgement for that origin (outbound-proxy.ts). Without
        // a recorded origin (no Codex proxy, or Codex reaching the upstream directly) the generic
        // error text stays (release table section 7).
        getOutboundPathFact: ({ threadId }) => {
          if (!threadId) return null;
          const origin = options.codexRuntime?.proxy.getCodexThreadUpstreamOrigin(threadId);
          return origin ? getHostOutboundPathSnapshotFor([origin]) : null;
        },
        getRemoteAgentFileOps: options.sshCodex?.getRemoteAgentFileOps,
        getRemoteCodexTransport: options.sshCodex?.getRemoteCodexTransport,
        // Only for the local-agent service's host-tools-only sessions, which the Host does not have (row 29).
        prepareCodexHostToolCatalog: undefined,
        // Cindy Skill projection into the Codex home is not on the Host yet (row 25).
        prepareCodexSkills: undefined,
        // Teammate tasks are refused here too (section 4, M3).
        resolveSessionEnvironment: undefined,
        // SkillHub discovery isolation is M2 (section 4).
        scanLocalCustomizations: undefined,
      }))
    : null;
  // The desktop's learned Pi cache compatibility (pi-native-compat-overrides-store.ts), on this
  // profile; the Pi bridge writes the file and the runtime reads it back.
  const piNativeCompatOverrides = createPiNativeCompatOverridesStore({ app: { getPath: () => options.userDataDir } });
  // As the desktop (pi-host.ts, maker-host/index.ts): Pi packages from this profile's pi-package-home.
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
    getCatalog: () => modelContext.getRoutingCatalog(),
    userDataDir: options.userDataDir, piBinaryPath: options.piBinaryPath ?? null, endpoint: engineEndpoint,
    claudeProxy, providerConfig: config,
    ensureSharedGlobalSkills: () => options.sharedGlobalSkills?.ensureSharedGlobalSkills() ?? Promise.resolve(),
  });
  // The desktop's main-process strings (i18n.desktop.ts) in the system language, as
  // plugins/authorization.ts does; the window's language choice does not reach the Host.
  const { t } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const pi = options.piBinaryPath
    ? new PiAgent(explicitPorts<AgentDeps>({
        ...PORTS_ONLY_CLAUDE_READS,
        ...PORTS_ONLY_CODEX_READS,
        ...PORTS_ONLY_CLAUDE_AND_CODEX_READ,
        auth: piAuth,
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
        // As the desktop (pi-host.ts): the user's own Pi context root (AGENTS.md and the like),
        // separate from Cindy's models and auth runtime home.
        resolvePiGlobalContextHome: (remoteHostId) => {
          if (remoteHostId) return '$HOME/.pi/agent';
          const override = process.env.PI_CODING_AGENT_DIR;
          return override
            ? path.resolve(override.replace(/^~(?=$|[\\/])/, () => os.homedir()))
            : path.join(os.homedir(), '.pi', 'agent');
        },
        // As the desktop (maker-host/index.ts buildPiAgentForDesktop), over the Host's selectable
        // catalog: the live model list, and the descriptors for a resumed retired model and the gateway block.
        resolvePiRuntimeModels: () => deriveAvailableModels(modelContext.getSelectableCatalog(), 'pi'),
        resolvePiRuntimeModelDescriptor: (providerId, modelId) =>
          resolvePiRuntimeModelDescriptor(modelContext.getSelectableCatalog(), providerId, modelId, {
            localOverrides: getLocalCatalogOverridesSnapshot(),
          }),
        resolvePiGatewayModelDescriptor: (providerId, modelId) => {
          // `cindy` 始终是 XD Gateway 路由；其成员、能力与显式 API 都由 Model Access
          // 决定，不能随当前订阅/BYOM provider 命中同 id 的另一条目录记录。
          return resolvePiRuntimeModelDescriptor(
            modelContext.getSelectableCatalog(),
            resolvePiGatewayDescriptorProviderId(providerId),
            modelId,
            { localOverrides: getLocalCatalogOverridesSnapshot() },
          );
        },
        // Pi's loopback requests carry a per-session token the proxy checks (pi-host.ts).
        registerPiProxySession: claudeProxy?.registerPiProxySession,
        // As the desktop (pi-host.ts): 执行端动态学习；SSH 独立存储，避免把本机线路结论带到远端。
        resolvePiNativeCompatStorePath: remoteHostId => remoteHostId
          ? '$HOME/.xdt-server/v1/pi-agent-home/pi-native-compat-overrides.json'
          : path.join(options.userDataDir, 'pi-native-compat-overrides.json'),
        resolvePiNativeCompatOverride: (providerId, modelId, routeKey) =>
          piNativeCompatOverrides.readPiNativeCompatOverride(providerId, modelId, routeKey),
        // As the desktop (pi-host.ts): the shared resolver with the Host's ports (pi-native-providers.ts),
        // and the Cindy gateway block's API and compat from the same probe state.
        resolvePiNativeProviders: (ctx) => piNativeProviders.resolvePiNativeProviders(ctx),
        // #12298: the Host's own subscription connection state (read-only), so subagent
        // routes skip a source the Host knows is disconnected.
        isNativeProviderSourceConnected: piNativeProviders.subscriptionSourceConnected,
        // As the desktop (pi-host.ts): durable Subagent runners, forked as Node child processes (pi-subagent-runner.ts).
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
        // Plugin tool interception: not connected yet (as the Claude bag above; row 33, 8i, 甲).
        toolLifecycleControl: options.toolLifecycleControl,
        nativeRecoveryObserver: undefined,
        getGhostRosterPrompt: options.getGhostRosterPrompt,
        makerMemory: options.makerMemory,
        // As the desktop (pi-host.ts): the cloud-file startup hint and the extension dialog strings.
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
        // Remote execution: send-preflight refuses tasks with a remote host or device (release table section 7, row 18). The derived proxy token is for
        // remote Pi sessions only; local ones take a fresh random token.
        derivePiProxySessionToken: undefined,
        getRemoteAgentFileOps: undefined,
        getRemotePiAgentProxyEnv: undefined,
        getRemotePiFileOps: undefined,
        getRemotePiTransport: undefined,
        probeRemotePiProviderEndpoint: undefined,
        remotePiSkipMcpBridge: undefined,
        resolveRemotePiBinaryPath: undefined,
        // Not bound on the desktop either (pi-host.ts takes it as an option, maker-host/index.ts passes none):
        // approved project resources stay unavailable to Pi on both.
        resolvePiProjectTrustInput: undefined,
        // Teammate tasks are refused here too (section 4, M3).
        resolveSessionEnvironment: undefined,
        // SkillHub discovery isolation is M2 (section 4).
        scanLocalCustomizations: undefined,
      }))
    : null;
  const agents = {
    ...(agent ? { 'claude-code': agent } : {}),
    ...(codex ? { codex } : {}),
    ...(pi ? { pi } : {}),
  };
  options.providerConfig.codexAccounts.setCodexAccountRetirement(async id => {
    if (id === 'openai') await codex?.disposeLocalHostForCredentialChange('Host OpenAI credentials changed');
    else await codex?.disposeAccountHosts(id);
  });
  const capabilitiesByAgent = Object.fromEntries(
    Object.entries(agents).map(([kind, instance]) => [kind, instance.capabilities]),
  );
  const maker = new Maker(explicitPorts<MakerDeps>({
    createOneShotUsageRecorder,
    agents,
    storage: options.storage,
    startDeviceAgentSession: options.deviceLink && createHostScheduleAgentStarter({
      link: options.deviceLink,
      rgPath: runtimeConfigs.getRipgrepBinaryPath,
      codexPath: codexBinaryPath,
      mcpProviders,
      prepareMcpBridge: options.mcpRuntime.piDeps.preparePiExtraSpawnConfig,
      makerMemory: options.makerMemory,
      managedSkills: options.getManagedSkills,
      disabledSkillPaths: readRuntimeDisabledSkillPaths,
      ghostRoster: options.getGhostRosterPrompt,
    }),
    lifecycleHooks: createHostMakerLifecycleHooks(startOptions, options),
    logger: LOGGER,
    // Pi and Codex sessions read the tool-loop reviewer from Maker, as on the desktop.
    toolLoopReviewer: autoReview.toolLoopReviewer,
    makerMemory: options.makerMemory,
  }));
  // Plugin-provided ACP engines (docs/plans/acp-plugin-bridge.md): registered only once an
  // enabled, approved plugin provides a harness; built-in engines stay untouched either way.
  const listPluginEngineSkills = createPluginEngineSkillLister({
    listManagedSkills: () => options.getManagedSkills?.() ?? Promise.resolve([]),
    // SkillHub discovery isolation is M2 (release table section 4), matching Claude/Codex/Pi above;
    // once M2 adds Host's isolated customization scanner, wire it here too.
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
    listSessionSkills: listPluginEngineSkills,
    preparePiExtraSpawnConfig: options.mcpRuntime.piDeps.preparePiExtraSpawnConfig,
    reviewAutoPermissionAction: autoReview.reviewAutoPermissionAction,
    getMcpToolApprovalPolicy: getDesktopMcpToolApprovalPolicy,
    getMcpToolApprovalEvidence: undefined,
    openHostModelProxy,
  });
  // As the desktop (register.ts): when the loopback proxy sees Claude's native Auto classifier
  // fail, the task stays on Auto and its later approvals go to the Cindy reviewer above.
  // The latest graph owns the process-wide listener.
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
  // What context recovery reads from this graph (context-recovery-assembly.ts): the configured
  // verified window of a route, as in Desktop; the learned Pi cache
  // compatibility of this profile; and the Codex runtime's native history.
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
  // What a model change reads of windows (runtime-selection.ts, handleSetModel's ports): the desktop's
  // model-context-settings functions, through start-options as the runtime's own start reads them.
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
    // Claude and Pi read the policy when building the next session. Existing
    // Codex app-servers also need the updated enablement before they are reused.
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
  return { maker, agent, codex, pi, gatewayRestart, deferredCodexRestart: codexDeferred.service, refreshNativeMemoryAfterHold,
    applyCodexSpawnConfigChangeWithRestart: codexDeferred.applyCodexSpawnConfigChangeWithRestart,
    codexCustomProviderHostChange: codexDeferred.customProviderHostChange,
    refreshCodexMcpEnvironment: codexDeferred.refreshMcpEnvironment,
    capabilitiesByAgent, instances: agents, autoReview, piPackages, piKernel,
    contextRecovery, modelContext, modelWindow, disposePluginEngines, hasEngine,
    refreshModels: () => refreshCatalogDerivedModels(maker, modelContext.getSelectableCatalog()),
    agents: Object.keys(agents) as AgentKind[] };
}
