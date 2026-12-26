import { readMemorySettings } from './memory-settings-store.js';
import { createPiAuthAdapter } from './pi-auth.js';
import { piGoogleAiUltraAuthFile, resolvePiGoogleAiUltraAuth } from './pi-google-ai-ultra.desktop.js';
import { buildPiGoogleAiUltraProvider, withPiGoogleAiUltra } from './pi-google-ai-ultra-catalog.js';
import { PI_GOOGLE_AI_ULTRA_NAME, PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../shared/piGoogleAiUltra.js';
import { hasProxyEnvConfig } from '@cindy/anthropic-compat-proxy';
import { ensureCliProxyBridge } from './cli-proxy-bridge.js';
import { resolveDesktopOutboundProxy } from './outbound-proxy-resolver.js';
import { piNativeKeyEnvVar, wireProtocolToPiApi, resolvePiBundledModelById, urlOrigin, officialPiRouteMatches, piModelCatalog, anthropicRootForV1Endpoint, type PiCatalogModel } from './pi-native-catalog.js';
export { buildPiNativeProvidersFromConfigs, type PiBundledModelCatalog, type PiBundledModelInfo, piNativeKeyEnvVar, resolvePiBundledModelById } from './pi-native-catalog.js';
import { listCindyManagedSkills } from './managed-skills.js';
import { scanLocalCustomizations } from '../skillhub/customizationScanHost';
import { resolveCompanionRuntimeEnvironment } from '../bot-import/runtime.js';
import { readCachedGenericOAuthAccessToken } from './generic-oauth.desktop.js';
import { providerPresetModelRecord, providerModelAdapterId, providerBaseUrlForApi } from '@cindy/model-providers';
import { readDisabledSkillPaths } from '../skillhub/activationPreferences';
import { subscriptionAccountKind, subscriptionAccountState } from './subscription-account-auth.js';

import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';

import { createPiModelResolvers } from './engineModelResolvers.js';

import {
  PiAgent,
  type AgentDeps,
  type AuthAdapter,
  type AuthState,
} from '@cindy/maker-core';
import type {
  AgentRuntimeConfig,
  AuthAdapterOptions,
  PiMcpServerRef,
} from '@cindy/maker-core';
import {
  resolvePiModelRoute,
  runtimeCustomProviderId,
  storedCustomProviderId,
} from '@cindy/model-providers';
import {
  providerCatalogForPi,
  providerModelRecord,
  providerModelGenerationRecord,
  resolveModelImageInputSupport,
} from '@cindy/model-providers';
import type {
  ModelCost,
  ProviderWireProtocol,
} from '@cindy/model-providers';

import { getReadyBinaryPath } from '../agent-binaries/index.js';
import { t } from '../i18n.desktop.js';
import { spawnPiSubagentRunner } from '../cindy-brain/piSubagentRunnerHost.js';
import { getPiExtraSpawnConfig } from '../mcp-integrations/piEnvironment.desktop.js';
import { listCustomProvidersWithSecureHeaders } from './custom-provider-header-secrets.js';
import {
  matchesManagedOllamaFingerprint,
} from '../../shared/localModelRuntime.js';
import { ensureManagedOllamaReadyForSession } from '../local-model-runtime/preflight.js';
import {
  applyQwen38NativeOverlay,
  shouldApplyQwen38Overlay,
} from '../local-model-runtime/qwenProfile.js';
import { readCustomProviderKey } from '../secrets/providerSecretStore.js';
import {
  desktopClaudeAuthAdapter,
  desktopCodexAuthAdapter,
  readClaudeApiKey,
} from './auth-adapters.js';
import {
  getClaudeEndpoint,
  isAnthropicCompatProxyHandleReady,
  ensureAnthropicCompatProxyReady,
} from './anthropic-compat-proxy-host.js';
import { hostCredentialEndpointAllowed } from './pi-provider-transport.js';
import { hasGrokOAuthLogin } from './grok-oauth-login.desktop.js';
import { codexAccountState, isOpenAiSubscriptionProviderId } from './codex-account-auth.desktop.js';
import { hasConnectedSubscriptionPool } from '../subscription-accounts/runtime.js';
import { getDesktopProviderModelAccessCatalog } from './subscriptionPoolCatalog.desktop.js';
import { withProviderAppAttribution } from './provider-app-attribution.js';
import { createLogger } from '../logger.js';
import { registerPiProxySession } from './pi-proxy-session-auth.js';
import { derivePiProxySessionToken } from './pi-proxy-session-token.js';
import {
  getDesktopMcpToolApprovalEvidence,
  getDesktopMcpToolApprovalPolicy,
} from './mcp-tool-approval-policy.js';
import { getRipgrepBinaryPath, claudeUpstreamEndpoint } from './runtime-configs.js';
import { buildPiRuntimeConfig } from './runtimeConfigsCore.js';
import { withCloudPluginOauthPrompt } from '../plugin-oauth/prompt.js';
import {
  getActiveCatalog,
} from './active-catalog.js';
import { resolveModelContextProviderId } from './catalog-to-descriptors.js';
import { readPiNativeCompatOverride } from './pi-native-compat-overrides-store.js';
import {
  resolveManagedPiNativePackagePaths,
  resolveManagedPiPackageResources,
} from './pi-package-store.js';
import { mutateAuthorizedPiManagedPackage } from './pi-managed-package-mutation.js';
import {
  createPiNativeProviderResolver,
  createPiSubscriptionConnectionReader,
  getCachedPiGoogleAiUltraModels,
  readPiBundledModels,
  readPiGoogleAiUltraModels,
  resolvePiCindyGatewayModelApi,
  resolvePiCindyGatewayModelSpec,
} from './piNativeProvidersCore.js';
export {
  buildPiSubscriptionNativeProviders,
  createPiSubscriptionConnectionReader,
  getCachedPiGoogleAiUltraModels,
  listedPiModelIds,
  mergePiNativeProviderResults,
  parsePiBundledGoogleAiUltraModel,
  parsePiListModels,
  PI_XAI_COMPAT_FORWARD_PORT,
  piNativeModelId,
  pruneAnthropicCompatForGateway,
  readPiBundledModels,
  readPiGoogleAiUltraModels,
  resolvePiBundledApiByModelId,
  resolvePiCindyGatewayModelApi,
  resolvePiCindyGatewayModelSpec,
  type PiListedModelIds,
} from './piNativeProvidersCore.js';

const log = createLogger('pi-host');




export function resolvePiBinaryPath(): string | null {
  return getReadyBinaryPath('pi') ?? null;
}

const subscriptionSourceConnected = createPiSubscriptionConnectionReader({
  getActiveCatalog: () => getActiveCatalog(),
  hasGrokOAuthLogin: (...args) => hasGrokOAuthLogin(...args),
  codexAccountState: (...args) => codexAccountState(...args),
  hasCodexOAuthLoginReadOnly: () => desktopCodexAuthAdapter.hasCodexOAuthLoginReadOnly(),
  hasConnectedSubscriptionPool: (...args) => hasConnectedSubscriptionPool(...args),
  onReadFailure: (providerId, error) => log.warn(
    'pi: subscription connection read failed; keeping the source listed',
    {
      providerId,
      message: error instanceof Error ? error.message : String(error),
    },
  ),
});

const piNativeProviderResolver = createPiNativeProviderResolver({
  getCatalog: () => getDesktopProviderModelAccessCatalog(),
  getClaudeEndpoint: () => getClaudeEndpoint(),
  isAnthropicCompatProxyHandleReady: () => isAnthropicCompatProxyHandleReady(),
  ensureAnthropicCompatProxyReady: () => ensureAnthropicCompatProxyReady(),
  resolvePiBinaryPath: () => resolvePiBinaryPath(),
  isOpenAiSubscriptionProviderId: (...args) => isOpenAiSubscriptionProviderId(...args),
  hasGrokOAuthLogin: (...args) => hasGrokOAuthLogin(...args),
  listCustomProvidersWithSecureHeaders: () => listCustomProvidersWithSecureHeaders(),
  readCustomProviderKey: (...args) => readCustomProviderKey(...args),
  ensureSharedGlobalSkills: () => desktopClaudeAuthAdapter.ensureSharedGlobalSkills(),
  ensureManagedOllamaReadyForSession: (input) => ensureManagedOllamaReadyForSession(input),
  readPiBundledModels: (...args) => readPiBundledModels(...args),
  getUserDataDir: () => app.getPath('userData'),
});

export async function buildXaiPiNativeProvider(
  ...args: Parameters<typeof piNativeProviderResolver.buildXaiPiNativeProvider>
): ReturnType<typeof piNativeProviderResolver.buildXaiPiNativeProvider> {
  return piNativeProviderResolver.buildXaiPiNativeProvider(...args);
}

export async function resolvePiNativeProviders(
  ...args: Parameters<typeof piNativeProviderResolver.resolvePiNativeProviders>
): ReturnType<typeof piNativeProviderResolver.resolvePiNativeProviders> {
  const [ctx] = args;
  if (ctx.providerId === PI_GOOGLE_AI_ULTRA_PROVIDER) {
    const auth = ctx.remoteHostId ? undefined : resolvePiGoogleAiUltraAuth();
    const piBinaryPath = ctx.runtimeBinaryPath ?? resolvePiBinaryPath();
    const bundledModels = auth && piBinaryPath
      ? await readPiGoogleAiUltraModels(piBinaryPath, { cachedOnly: ctx.purpose === 'preview' })
      : undefined;
    return {
      providers: auth ? [buildPiGoogleAiUltraProvider(auth, bundledModels, getActiveCatalog())] : [],
      env: {},
    };
  }
  return piNativeProviderResolver.resolvePiNativeProviders(...args);
}

const defaultPiAuthAdapter = createPiAuthAdapter({ subscriptionAccountKind, subscriptionAccountState, isOpenAiSubscriptionProviderId, desktopCodexAuthAdapter, hasGrokOAuthLogin, listCustomProvidersWithSecureHeaders, readCustomProviderKey, readCachedGenericOAuthAccessToken, readClaudeApiKey });

export const desktopPiAuthAdapter: AuthAdapter = {
  getState: options => options?.providerId === PI_GOOGLE_AI_ULTRA_PROVIDER
    ? Promise.resolve(piGoogleAiUltraAuthFile()
      ? { authenticated: true, authSource: 'oauth', identity: PI_GOOGLE_AI_ULTRA_NAME }
      : { authenticated: false, errorReason: 'pi_google_ai_ultra_sign_in_required' })
    : defaultPiAuthAdapter.getState(options),
  getAuthEnv: options => options?.providerId === PI_GOOGLE_AI_ULTRA_PROVIDER
    ? Promise.resolve({}) : defaultPiAuthAdapter.getAuthEnv(options),
  triggerLogin: options => defaultPiAuthAdapter.triggerLogin(options),
  logout: () => defaultPiAuthAdapter.logout(),
};

export { composePiSystemPrompt } from './runtimeConfigsCore.js';

function buildDesktopPiRuntimeConfig(): AgentRuntimeConfig {
  return withCloudPluginOauthPrompt(buildPiRuntimeConfig({
    readMemorySettings,
    ripgrepPath: getRipgrepBinaryPath(),
    userDataPath: app.getPath('userData'),
    endpoint: () => isAnthropicCompatProxyHandleReady() ? getClaudeEndpoint() : undefined,
    remoteEndpoint: () => claudeUpstreamEndpoint(),
  }));
}

export interface BuildPiAgentOpts {
  logger: AgentDeps['logger'];
  turnChangeCapture?: AgentDeps['turnChangeCapture'];
  toolLifecycleControl?: AgentDeps['toolLifecycleControl'];
  nativeRecoveryObserver?: AgentDeps['nativeRecoveryObserver'];
  registerLocalAgentProcess?: AgentDeps['registerLocalAgentProcess'];
  capabilityAdditions?: AgentDeps['capabilityAdditions'];
  reviewAutoPermissionAction?: AgentDeps['reviewAutoPermissionAction'];
  mcpProviders?: AgentDeps['mcpProviders'];
  makerMemory?: AgentDeps['makerMemory'];
  onPiManagedPackageMutationCommitted?: () => Promise<void>;
  onPiManagedPackageMutationSettled?: AgentDeps['onPiManagedPackageMutationSettled'];
  resolvePiRuntimeModelDescriptor?: AgentDeps['resolvePiRuntimeModelDescriptor'];
  resolvePiRuntimeModels?: AgentDeps['resolvePiRuntimeModels'];
  resolvePiGatewayModelDescriptor?: AgentDeps['resolvePiGatewayModelDescriptor'];
  getGhostRosterPrompt?: AgentDeps['getGhostRosterPrompt'];
  getGhostRosterSnapshot?: AgentDeps['getGhostRosterSnapshot'];
  resolvePiProjectTrustInput?: AgentDeps['resolvePiProjectTrustInput'];
  getRemotePiTransport?: AgentDeps['getRemotePiTransport'];
  probeRemotePiProviderEndpoint?: AgentDeps['probeRemotePiProviderEndpoint'];
  getRemotePiFileOps?: AgentDeps['getRemotePiFileOps'];
  getRemoteAgentFileOps?: AgentDeps['getRemoteAgentFileOps'];
  resolveRemotePiBinaryPath?: AgentDeps['resolveRemotePiBinaryPath'];
  remotePiSkipMcpBridge?: AgentDeps['remotePiSkipMcpBridge'];
  rewriteRemotePiMcpBridgeUrl?: (
    remoteHostId: string,
    localUrl: string,
  ) => Promise<{ url: string; close: () => void }>;
  getRemotePiAgentProxyEnv?: AgentDeps['getRemotePiAgentProxyEnv'];
}



export function buildPiAgent(opts: BuildPiAgentOpts): PiAgent | null {
  const binaryPath = resolvePiBinaryPath();
  if (!binaryPath) {
    log.warn('pi binary unavailable after managed prepare; pi agent disabled for this launch');
    return null;
  }
  log.info('pi agent enabled', { binaryPath });
  return new PiAgent({
    getLocalPiHttpsProxy: async env => hasProxyEnvConfig(env)
      ? undefined
      : ensureCliProxyBridge(resolveDesktopOutboundProxy),
    resolveSessionEnvironment: resolveCompanionRuntimeEnvironment,
    getDisabledSkillPaths: readDisabledSkillPaths,
    resolvePiNativeCompatStorePath: remoteHostId => remoteHostId
      ? '$HOME/.xdt-server/v1/pi-agent-home/pi-native-compat-overrides.json'
      : path.join(app.getPath('userData'), 'pi-native-compat-overrides.json'),
    resolvePiNativeCompatOverride: (providerId, modelId, routeKey) =>
      readPiNativeCompatOverride(providerId, modelId, routeKey),
    getManagedSkills: listCindyManagedSkills,
    scanLocalCustomizations,
    ...createPiModelResolvers({
      getCatalog: () => withPiGoogleAiUltra(getActiveCatalog(), getCachedPiGoogleAiUltraModels(resolvePiBinaryPath())),
      resolveContextProviderId: resolveModelContextProviderId,
    }),
    auth: desktopPiAuthAdapter,
    runtimeConfig: buildDesktopPiRuntimeConfig(),
    get binaryPath() { return resolvePiBinaryPath() ?? binaryPath; },
    logger: opts.logger,
    turnChangeCapture: opts.turnChangeCapture,
    toolLifecycleControl: opts.toolLifecycleControl,
    nativeRecoveryObserver: opts.nativeRecoveryObserver,
    registerLocalAgentProcess: opts.registerLocalAgentProcess,
    spawnPiSubagentRunner,
    derivePiProxySessionToken,
    capabilityAdditions: opts.capabilityAdditions,
    reviewAutoPermissionAction: opts.reviewAutoPermissionAction,
    mcpProviders: opts.mcpProviders,
    makerMemory: opts.makerMemory,
    getMcpToolApprovalPolicy: getDesktopMcpToolApprovalPolicy,
    getMcpToolApprovalEvidence: getDesktopMcpToolApprovalEvidence,
    resolvePiAgentHome: (remoteHostId) => {
      if (remoteHostId) return '$HOME/.xdt-server/v1/pi-agent-home';
      return path.join(app.getPath('userData'), 'pi-agent-home');
    },
    resolvePiGlobalContextHome: (remoteHostId) => {
      if (remoteHostId) return '$HOME/.pi/agent';
      const override = process.env.PI_CODING_AGENT_DIR;
      return override
        ? path.resolve(override.replace(/^~(?=$|[\\/])/, () => os.homedir()))
        : path.join(os.homedir(), '.pi', 'agent');
    },
    resolvePiManagedPackageResources: resolveManagedPiPackageResources,
    resolvePiNativePackagePaths: resolveManagedPiNativePackagePaths,
    mutatePiManagedPackage: (request) => mutateAuthorizedPiManagedPackage(
      request,
      undefined,
      opts.onPiManagedPackageMutationCommitted
        ? { onRuntimeInvalidationPublished: opts.onPiManagedPackageMutationCommitted }
        : undefined,
    ),
    onPiManagedPackageMutationSettled: opts.onPiManagedPackageMutationSettled,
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
    preparePiExtraSpawnConfig: async (providers, ctx) => {
      const extra = await getPiExtraSpawnConfig(providers, opts.logger, ctx);
      if (!extra?.mcpBridge || extra.mcpBridge.servers.length === 0) return extra;
      const remoteHostId = ctx?.remoteHostId;
      const rewriter = opts.rewriteRemotePiMcpBridgeUrl;
      if (remoteHostId && rewriter) {
        let servers;
        const forwardClosers: Array<() => void> = [];
        const settled = await Promise.allSettled(
          extra.mcpBridge.servers.map(async (s) => {
            if (s.remote) return s;
            const rewritten = await rewriter(remoteHostId, s.url);
            forwardClosers.push(rewritten.close);
            const ref: PiMcpServerRef = {
              name: s.name,
              ...(s.displayName ? { displayName: s.displayName } : {}),
              url: rewritten.url,
            };
            return ref;
          }),
        );
        const failed = settled.find((r) => r.status === 'rejected');
        if (failed) {
          for (const close of forwardClosers) {
            try {
              close();
            } catch {
            }
          }
          try {
            extra.disposeSessionCtx?.();
          } catch {
          }
          const reason = (failed as PromiseRejectedResult).reason;
          throw reason instanceof Error ? reason : new Error(String(reason));
        }
        servers = settled.map((r) => (r as PromiseFulfilledResult<PiMcpServerRef>).value);
        const baseDispose = extra.disposeSessionCtx;
        return {
          ...extra,
          mcpBridge: { ...extra.mcpBridge, servers },
          disposeSessionCtx: () => {
            for (const close of forwardClosers) {
              try {
                close();
              } catch {
              }
            }
            baseDispose?.();
          },
        };
      }
      return extra;
    },
    registerPiProxySession,
    resolvePiNativeProviders: (ctx) => resolvePiNativeProviders(ctx),
    readModelImageInput: (providerId, modelId) =>
      getActiveCatalog()
        .providers.find((provider) => provider.id === providerId)
        ?.models.pi?.find((model) => model.id === modelId)?.supportsImageInput,
    readModelCatalogImageCapability: (providerId, modelId) => {
      const model = getActiveCatalog()
        .providers.find((provider) => provider.id === providerId)
        ?.models.pi?.find((entry) => entry.id === modelId);
      return resolveModelImageInputSupport(model);
    },
    readModelCatalogThinkingTiers: (providerId, modelId) => {
      const model = getActiveCatalog()
        .providers.find((provider) => provider.id === providerId)
        ?.models.pi?.find((entry) => entry.id === modelId);
      if (!model) return undefined;
      return [...model.efforts];
    },
    isNativeProviderSourceConnected: subscriptionSourceConnected,
    resolvePiRuntimeModelDescriptor: opts.resolvePiRuntimeModelDescriptor,
    resolvePiRuntimeModels: opts.resolvePiRuntimeModels,
    resolvePiGatewayModelDescriptor: opts.resolvePiGatewayModelDescriptor,
    resolvePiGatewayModelApi: resolvePiCindyGatewayModelApi,
    resolvePiGatewayModelSpec: resolvePiCindyGatewayModelSpec,
    getGhostRosterPrompt: opts.getGhostRosterPrompt,
    getGhostRosterSnapshot: opts.getGhostRosterSnapshot,
    resolvePiProjectTrustInput: opts.resolvePiProjectTrustInput,
    getRemotePiTransport: opts.getRemotePiTransport,
    probeRemotePiProviderEndpoint: opts.probeRemotePiProviderEndpoint,
    getRemotePiFileOps: opts.getRemotePiFileOps,
    getRemoteAgentFileOps: opts.getRemoteAgentFileOps,
    resolveRemotePiBinaryPath: opts.resolveRemotePiBinaryPath,
    remotePiSkipMcpBridge: opts.remotePiSkipMcpBridge,
    getRemotePiAgentProxyEnv: opts.getRemotePiAgentProxyEnv,
  });
}
