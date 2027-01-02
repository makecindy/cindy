import { onceWebContentsEvent } from '../webContentsEventHubCore.js';
import { createProviderOAuthOwners, runProviderQuotaAction, type ProviderOAuthRendererSender } from './providerCredentialCommandsCore.js';
import { captureProviderDiscovery } from '../maker-host/providerProbeCommandsCore.js';
import { isGlmApiBase, isGlmPresetRoute } from '../../shared/glmRealtimeDiscovery.js';
import { createGlmFlashProbeBatch } from '../voice-conversation/glmFlashProbe.js';
import { realtimeHeaders } from '../voice-conversation/realtimeProtocol.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import type { ProviderPickerVisibilityScope } from '../maker-host/model-visibility-mirror.js';
import { bindGeminiImageConnection, geminiImageConnectionId } from '../maker-host/gemini-image-connection.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { remoteProviderDisableKey } from '@cindy/model-providers';
import { withoutProviderHeaderCredentials } from '../maker-host/provider-public-view.js';
import { withAvailabilityPolicyMutation } from '../device-link/providerShareAvailabilityPolicy.js';
import { createModelDisableAvailabilityGate, type ModelDisableWriteKind } from './modelDisableAvailabilityCore.js';
import { bindModelSourceSnapshot, modelSourceRequestSignature, issueModelSourceSnapshot } from '../maker-host/model-source-snapshots.js';
import { buildModelsFetchRequest } from '../maker-host/provider-model-fetch.js';
import { getProviderRouteCredentialRevision } from '../maker-host/provider-route.js';
import { cloudManagementExecution } from '../host-settings/managementCalls.js';
import { presentManagementDeviceCode } from '../host-settings/managementAuthorization.js';
import { isProviderConnectionIcon, isProviderConnectionImage } from '@cindy/model-providers/branding';
import { readProviderConnectionIcons, readProviderPresentation, setProviderConnectionIcon, setProviderPresentation, retainProviderPresentationAfterAuthChange } from '../maker-host/provider-presentation-store.js';
import type { DeploymentDetectionResult } from '../../shared/providerDetection.js';
import { pruneProviderGroupBindings } from '../provider-group/bindings.desktop.js';
import { captureProviderManagementScope } from '../provider-group/managementScope.js';
import {
  serveProviderUseSetCell,
  serveProviderUseKeysAct,
  serveProviderUseSetEnabled,
  type ProviderUseService,
} from '../provider-sync/providerUseIpcCore.js';
import { writeProviderGroup } from '../provider-group/store.js';
import { detachRemovedProviders } from '../subscription-accounts/placement.js';

import type { CodexContextWindowInfo } from '@cindy/maker-core';
import {
  PI_MODEL_APIS,
  mergeDiscoveredRuntimeModels,
  isLoopbackProviderUrl,
  isProviderRequestPath,
  runtimeCustomProviderId,
  storedCustomProviderId,
  type AgentKind,
  type AuthMethod,
  type CustomProviderConfig,
  type ProviderView,
} from '@cindy/model-providers';

import { PI_GOOGLE_AI_ULTRA_PROVIDER, supportsRemoteProviderInvocation } from '../../shared/piGoogleAiUltra.js';
import { canWriteReasoningOverride, isReasoningOverride, type ReasoningOverride } from '../../shared/modelReasoningOverride.js';
import type { LocalCliDetection } from '../../shared/localCliDetect.js';
import {
  MODEL_DISCOVERY_CONTEXT_CHANGED,
  isCompleteModelListing,
  type CustomProviderUpdateOptions,
  type CustomProviderUpdateResult,
} from '../../shared/customProviderUpdate.js';
import { notifyManagedOllamaRemoved } from '../local-model-runtime/ipc.js';
import { stopManagedLlamaCppService } from '../local-model-runtime/llamaCppService.js';
import { isIpcError, isModelContextLimitPressureCode } from '../../shared/ipc-errors.js';
import type {
  ModelPriceOverrideDesiredQuote,
  ModelPriceOverrideTarget,
  ModelPriceOverrideView,
} from '../../shared/modelPriceOverride.js';
import type { MoneyCurrency } from '../../shared/regionalMoney.js';
import {
  MAX_MODEL_COMPACTION_PCT,
  MIN_MODEL_COMPACTION_PCT,
} from '../../shared/modelContextLimit.js';
import {
  MAX_PROVIDER_ORDER_ID_LENGTH,
  MAX_PROVIDER_ORDER_ITEMS,
} from '../../shared/providerOrder.js';
import { createProviderModelRefreshCore, type ProviderModelRefreshPorts } from './providerModelRefreshCore.js';

import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  createCustomProvider,
  customProviderExists,
  deleteCustomProvider,
  getCustomProvider,
  listCustomProviders,
  updateCustomProvider,
  updateCustomProviderIfUnchanged,
  validateCustomProviderConfig,
} from '../maker-host/custom-provider-store.js';
import {
  CUSTOM_PROVIDER_RUNTIME_AGENTS,
  splitCustomProviderHeaders,
} from '../maker-host/custom-provider-header-secrets.js';
import type {
  ProviderProbeSpec,
  ProviderTestInput,
  ProviderTestResult,
} from '../maker-host/provider-diagnostics.js';
import {
  createProbeDiagnosticThrottle,
  mergeStoredProbeHeaders,
  probeSavedKeyReadDiagnosticCode,
} from '../../shared/providerConnectionTest.js';
import {
  beginProviderImportConfirm,
  assertProviderImportModels,
  importKeysForCurrentConfig,
  finishProviderImportConfirm,
  isLocalProviderImport,
  needsLocalProviderDestinationConsent,
  checkLocalProviderImportSource,
  localProviderImportDraft,
  equivalentLocalProvider,
  completeEquivalentLocalImport,
  localProviderImportItem,
} from '../provider-import/providerImport.js';
import { localSourceContext, readLocalProviderSource, SOURCE_IDS, type LocalSourceContext } from '../provider-import/local/sources.js';
import { createProviderImportCommands } from '../provider-import/providerImportCommandsCore.js';
import {
  builtinApiKeyStore,
  builtinApiKeyPresentationId,
  type BuiltinApiKeyBridgeDeps,
} from '../secrets/builtinApiKeyBridge.js';
import type {
  ProviderModelsFetchResult,
  ProviderModelsFetchSpec,
} from '../maker-host/provider-model-fetch.js';
import type {
  ProviderAccountUsageRequest,
  ProviderAccountUsageResult,
} from '../../shared/providerAccountUsage.js';
import { MAKER_INVOKE, MAKER_PUSH } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';
import {
  createProviderMutationCore,
  parseCustomProviderUpdateOptions,
  parseRuntimeKeys,
  VALID_AGENTS,
  type ProviderMutationDeps,
  type RuntimeKeys,
} from './providerMutationCore.js';

const log = createLogger('maker-ipc:provider');

const VALID_ADHOC_AUTH_METHODS: readonly string[] = ['apiKey', 'oauth', 'none'];
const PROVIDER_OAUTH_OWNER_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;



function providerOAuthOptions(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throwIpcError('INVALID_PARAMS', 'provider OAuth options must be an object');
  }
  return value as Record<string, unknown>;
}

function requireProviderOAuthOwnerId(value: unknown, required = false): string | undefined {
  if (value === undefined) {
    if (required) throwIpcError('INVALID_PARAMS', 'ownerId is required');
    return undefined;
  }
  if (typeof value !== 'string' || !PROVIDER_OAUTH_OWNER_ID_PATTERN.test(value)) {
    throwIpcError('INVALID_PARAMS', 'ownerId must be a valid opaque OAuth owner token');
  }
  return value;
}

function requireProviderOAuthLoginOptions(value: unknown): {
  ownerId?: string;
  method?: 'browser' | 'device' | 'local';
} {
  if (value === undefined) return {};
  const options = providerOAuthOptions(value);
  if (options.method !== undefined && options.method !== 'browser' && options.method !== 'device' && options.method !== 'local')
    throwIpcError('INVALID_PARAMS', 'method must be browser, device or local');
  return {
    ownerId: requireProviderOAuthOwnerId(options.ownerId),
    method: options.method as 'browser' | 'device' | 'local' | undefined,
  };
}

function requireProviderOAuthCancelOptions(value: unknown): {
  releaseOwner: boolean;
  ownerId?: string;
} {
  if (value === undefined) return { releaseOwner: false };
  const options = providerOAuthOptions(value);
  if (options.releaseOwner !== undefined && typeof options.releaseOwner !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'releaseOwner must be a boolean');
  }
  const releaseOwner = options.releaseOwner === true;
  const ownerId = requireProviderOAuthOwnerId(options.ownerId, releaseOwner);
  if (!releaseOwner && ownerId) {
    throwIpcError('INVALID_PARAMS', 'ownerId requires releaseOwner');
  }
  return { releaseOwner, ownerId };
}

function providerOAuthRendererSender(event: unknown): ProviderOAuthRendererSender | null {
  if (!event || typeof event !== 'object') return null;
  const sender = (event as { sender?: unknown }).sender;
  if (!sender || typeof sender !== 'object') return null;
  const id = (sender as { id?: unknown }).id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return null;
  const once = (sender as { once?: unknown }).once;
  const removeListener = (sender as { removeListener?: unknown }).removeListener;
  if (once !== undefined && typeof once !== 'function') return null;
  if (removeListener !== undefined && typeof removeListener !== 'function') return null;
  return sender as ProviderOAuthRendererSender;
}

export interface ProviderHandlerDeps extends ProviderMutationDeps {
  localProviderSourceContext?: () => LocalSourceContext;
  registerCloudCredentialReplacement?(handler: import('./ipcHandlerRegistry.js').IpcHandler): void;
  getModelVisibilityOverrides(providers: readonly ProviderView[], trusted: boolean, pickerScope?: ProviderPickerVisibilityScope): Record<string, boolean> | Promise<Record<string, boolean>>;
  listProviderIds(): string[];
  setProviderOrder(providerIds: readonly string[]): boolean;
  getProviderOrder(): string[];
  testConnection(input: ProviderTestInput, signal?: AbortSignal): Promise<ProviderTestResult>;
  bailianQuotaConnection?(providerId: string, action: 'connect' | 'confirm' | 'disconnect', confirmationId?: string): Promise<ProviderAccountUsageResult>;
  accountUsage(input: ProviderAccountUsageRequest, allowLocalBailian?: boolean): Promise<ProviderAccountUsageResult>;
  qianfanQuotaConnection?(providerId: string, action: 'connect' | 'disconnect'): Promise<ProviderAccountUsageResult>;
  fetchModels(spec: ProviderModelsFetchSpec): Promise<ProviderModelsFetchResult>;
  selectProviderImportFile?(event: unknown): Promise<string | null>;
  confirmLocalProviderDestination?(event: unknown, destination: string): Promise<boolean>;
  detectProvider?(spec: ProviderModelsFetchSpec, signal: AbortSignal): Promise<DeploymentDetectionResult>;
  refreshBuiltinModels: ProviderModelRefreshPorts['refreshBuiltinModels'];
  requestModelsAutoRefresh: ProviderModelRefreshPorts['requestModelsAutoRefresh'];
  requestByokPickerRefresh?(): void;
  rediscoverModels: ProviderModelRefreshPorts['rediscoverModels'];
  assertTrustedSender?(event: unknown): void;
  isTrustedSender?(event: unknown): boolean;
  isRemoteContextRead?(): boolean;
  isSilentSwitchPreviewSettled?(providerId: string, agent: AgentKind, modelId: string): boolean;
  oauthLogin(
    providerId: string,
    isCurrent: () => boolean,
    onBrowserUrl?: (url: string | null) => void,
    method?: 'browser' | 'device' | 'local',
    onDeviceCode?: (code: { userCode: string; verificationUrl: string; expiresAt: number }) => void,
  ): Promise<{
    ok: boolean;
    reason?: string;
    rollbackCredentials?: () => boolean;
    commitAccountCapabilities?: () => Promise<boolean>;
    afterCommit?: () => Promise<void>;
  }>;
  oauthLogout(providerId: string): Promise<void>;
  builtinApiKeyDeps?: BuiltinApiKeyBridgeDeps;
  readSavedProviderRoute(
    providerId: string,
    agent: AgentKind,
  ): { baseUrl: string; modelsUrl: string | null; catalogPresetId?: string; authMethod?: AuthMethod } | null;
  scanLocalCli(includeLocalPi?: boolean): Promise<LocalCliDetection[]>;
  setModelsDisabled(providerId: string, modelIds: readonly string[], disabled: boolean): void;
  setProviderDisabled(providerId: string, disabled: boolean): void;
  getDisabledProviders?(): Record<string, boolean>;
  setProviderHidden?(providerId: string, hidden: boolean): void;
  getHiddenProviders?(): Record<string, boolean>;
  listRemoteProviders?(deviceId: string): Promise<ProviderView[]>;
  listRemotePluginEngines?(deviceId: string): Promise<readonly { providerId: string }[]>;
  getRemoteProviderInvocationEnabled?(providerId: string): boolean;
  setRemoteProviderInvocationEnabled?(providerId: string, enabled: boolean): void | Promise<void>;
  getProviderRunLocation?(providerId: string): string | undefined;
  setProviderRunLocation?(providerId: string, location: string | null): void;
  providerUse?: ProviderUseService;
  clearProviderDisableOverrides?(providerId: string): void;
  getLedgerCurrency(): MoneyCurrency;
  readModelPriceOverride(target: ModelPriceOverrideTarget): ModelPriceOverrideView;
  writeModelPriceOverride(
    target: ModelPriceOverrideTarget,
    desired: ModelPriceOverrideDesiredQuote,
  ): void;
  clearModelPriceOverride(target: ModelPriceOverrideTarget): void;
  readCodexContextWindowInfo?(target: ModelPriceOverrideTarget, sessionId?: string): Promise<CodexContextWindowInfo | null>;
  readModelContextLimits?(): Record<string, number>;
  readModelContextLimit?(target: ModelPriceOverrideTarget & { agentDeviceId?: string }): ModelContextLimitView;
  readModelImageInputOverride?(target: ModelPriceOverrideTarget): boolean | null;
  writeModelReasoningOverride?(targets: readonly ModelPriceOverrideTarget[], value: ReasoningOverride | null, assertWritable: () => void): Promise<void>;
  writeModelImageInputOverride?(targets: readonly ModelPriceOverrideTarget[], value: boolean | null): Promise<void>;
  validateModelContextLimit?(targets: readonly (ModelPriceOverrideTarget & { agentDeviceId?: string })[], limit: number): Promise<void>;
  writeModelContextLimit?(targets: readonly (ModelPriceOverrideTarget & { agentDeviceId?: string })[], limit: number | null): void | Promise<void>;
  readModelCompaction?(target: ModelPriceOverrideTarget & { agentDeviceId?: string }): { pct: number; isCustomized: boolean };
  writeModelCompaction?(targets: readonly (ModelPriceOverrideTarget & { agentDeviceId?: string })[], pct: number | null): Promise<void>;
}

export interface ModelContextLimitView {
  compaction?: import('../../shared/modelContextLimit').ModelContextLimitView['compaction'];
  mixed?: boolean;
  limit: number | null;
  isCustomized: boolean;
}

function parseAccountUsageInput(input: unknown): ProviderAccountUsageRequest | null {
  if (!input || typeof input !== 'object') return null;
  const i = input as Record<string, unknown>;
  if (typeof i.providerId !== 'string' || i.providerId.length === 0) return null;
  if (i.forceRefresh !== undefined && typeof i.forceRefresh !== 'boolean') return null;
  if (
    i.agent !== undefined
    && (typeof i.agent !== 'string' || !(VALID_AGENTS as readonly string[]).includes(i.agent))
  ) {
    return null;
  }
  return {
    providerId: i.providerId,
    forceRefresh: i.forceRefresh ?? undefined,
    agent: i.agent as AgentKind | undefined,
  };
}

function parseTestInput(input: unknown): ProviderTestInput | null {
  if (!input || typeof input !== 'object') return null;
  const i = input as Record<string, unknown>;
  if (i.requestId !== undefined && (typeof i.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(i.requestId))) return null;
  if (i.strategy !== undefined && i.strategy !== 'auto') return null;
  const options = { ...(i.requestId ? { requestId: i.requestId as string } : {}), ...(i.strategy === 'auto' ? { strategy: 'auto' as const } : {}) };
  if (i.strategy === 'auto' && (!i.requestId || i.kind !== 'adhoc')) return null;
  if (i.kind === 'saved') {
    if (typeof i.providerId !== 'string' || i.providerId.length === 0) return null;
    if (typeof i.agent !== 'string' || !VALID_AGENTS.includes(i.agent)) return null;
    return { kind: 'saved', providerId: i.providerId, agent: i.agent as AgentKind, ...options };
  }
  if (i.kind === 'adhoc') {
    const s = i.spec;
    if (!s || typeof s !== 'object') return null;
    if (i.savedProviderId !== undefined) {
      if (typeof i.savedProviderId !== 'string' || !/^[a-z0-9_-]+$/.test(i.savedProviderId))
        return null;
    }
    if (i.savedModelsUrl !== undefined && (typeof i.savedModelsUrl !== 'string' || i.savedModelsUrl.length > 4096)) return null;
    const spec = s as Record<string, unknown>;
    if (typeof spec.agent !== 'string' || !VALID_AGENTS.includes(spec.agent)) return null;
    if (typeof spec.authMethod !== 'string' || !VALID_ADHOC_AUTH_METHODS.includes(spec.authMethod))
      return null;
    if (typeof spec.baseUrl !== 'string' || spec.baseUrl.length === 0 || spec.baseUrl.length > 4096) return null;
    try {
      const u = new URL(spec.baseUrl);
      if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    } catch {
      return null;
    }
    if (spec.authMethod === 'none' && !isLoopbackProviderUrl(spec.baseUrl)) return null;
    if (typeof spec.modelId !== 'string' || spec.modelId.length === 0) return null;
    if (spec.apiKey !== undefined && spec.apiKey !== null && typeof spec.apiKey !== 'string')
      return null;
    if (spec.headers !== undefined) {
      if (!spec.headers || typeof spec.headers !== 'object' || Array.isArray(spec.headers))
        return null;
      if (Object.values(spec.headers as Record<string, unknown>).some((v) => typeof v !== 'string'))
        return null;
    }
    if (spec.wireProtocol !== undefined) {
      const allowed =
        ['openai-responses', 'openai-chat', 'anthropic-messages', 'google-generative-ai'];
      if (typeof spec.wireProtocol !== 'string' || !allowed.includes(spec.wireProtocol))
        return null;
    }
    if (spec.api !== undefined && (typeof spec.api !== 'string' || !(PI_MODEL_APIS as readonly string[]).includes(spec.api))) return null;
    if (spec.catalogPresetId !== undefined && typeof spec.catalogPresetId !== 'string') return null;
    if (spec.requestPath !== undefined && !isProviderRequestPath(spec.requestPath)) return null;
    if ((typeof spec.apiKey === 'string' && spec.apiKey.length > 16384) || (spec.modelId as string).length > 1024
      || Object.keys(spec.headers ?? {}).length > 64
      || Object.entries(spec.headers ?? {}).some(([k, v]) => k.length > 256 || (v as string).length > 16384)) return null;
    if (i.strategy === 'auto' && (spec.agent !== 'pi' || spec.catalogPresetId || spec.api || spec.requestPath || spec.authMethod === 'oauth')) return null;
    return {
      kind: 'adhoc', ...options,
      ...(typeof i.savedProviderId === 'string' ? { savedProviderId: i.savedProviderId } : {}),
      ...(typeof i.savedModelsUrl === 'string' ? { savedModelsUrl: i.savedModelsUrl } : {}),
      spec: {
        agent: spec.agent as AgentKind,
        baseUrl: spec.baseUrl,
        modelId: spec.modelId,
        authMethod: spec.authMethod as ProviderProbeSpec['authMethod'],
        wireProtocol: spec.wireProtocol as ProviderProbeSpec['wireProtocol'],
        ...(spec.api ? { api: spec.api as ProviderProbeSpec['api'] } : {}),
        ...(spec.catalogPresetId ? { catalogPresetId: spec.catalogPresetId as string } : {}),
        requestPath: spec.agent === 'pi' ? undefined : (spec.requestPath as string | undefined),
        apiKey: (spec.apiKey as string | null | undefined) ?? null,
        headers: spec.headers as Record<string, string> | undefined,
      },
    };
  }
  return null;
}

function parseModelsFetchInput(input: unknown): ProviderModelsFetchSpec | null {
  if (!input || typeof input !== 'object') return null;
  const spec = input as Record<string, unknown>;
  if (spec.allowEmpty !== undefined && typeof spec.allowEmpty !== 'boolean') return null;
  if (spec.redirect !== undefined && spec.redirect !== 'error') return null;
  if (typeof spec.agent !== 'string' || !VALID_AGENTS.includes(spec.agent)) return null;
  if (typeof spec.authMethod !== 'string' || !VALID_ADHOC_AUTH_METHODS.includes(spec.authMethod))
    return null;
  if (typeof spec.baseUrl !== 'string' || spec.baseUrl.length === 0) return null;
  const httpUrlOk = (v: string): boolean => {
    try {
      const u = new URL(v);
      return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password;
    } catch {
      return false;
    }
  };
  if (!httpUrlOk(spec.baseUrl)) return null;
  if (spec.modelsUrl !== undefined && spec.modelsUrl !== null) {
    if (typeof spec.modelsUrl !== 'string' || !httpUrlOk(spec.modelsUrl)) return null;
  }
  if (
    spec.authMethod === 'none' &&
    (!isLoopbackProviderUrl(spec.baseUrl) ||
      (typeof spec.modelsUrl === 'string' &&
        spec.modelsUrl.trim().length > 0 &&
        !isLoopbackProviderUrl(spec.modelsUrl)))
  )
    return null;
  if (spec.apiKey !== undefined && spec.apiKey !== null && typeof spec.apiKey !== 'string')
    return null;
  if (spec.wireProtocol !== undefined) {
    const allowed =
      ['openai-responses', 'openai-chat', 'anthropic-messages', 'google-generative-ai'];
    if (typeof spec.wireProtocol !== 'string' || !allowed.includes(spec.wireProtocol)) return null;
  }
  if (spec.headers !== undefined) {
    if (!spec.headers || typeof spec.headers !== 'object' || Array.isArray(spec.headers))
      return null;
    if (Object.values(spec.headers as Record<string, unknown>).some((v) => typeof v !== 'string'))
      return null;
  }
  if (spec.savedProviderId !== undefined) {
    if (typeof spec.savedProviderId !== 'string' || !/^[a-z0-9_-]+$/.test(spec.savedProviderId))
      return null;
  }
  return {
    agent: spec.agent as AgentKind,
    baseUrl: spec.baseUrl,
    authMethod: spec.authMethod as ProviderModelsFetchSpec['authMethod'],
    modelsUrl: (spec.modelsUrl as string | null | undefined) ?? null,
    ...(spec.allowEmpty === true ? { allowEmpty: true } : {}),
    ...(spec.redirect === 'error' ? { redirect: 'error' as const } : {}),
    apiKey: (spec.apiKey as string | null | undefined) ?? null,
    headers: spec.headers as Record<string, string> | undefined,
    ...(typeof spec.catalogPresetId === 'string' && /^[a-z0-9-]{1,80}$/.test(spec.catalogPresetId)
      ? { catalogPresetId: spec.catalogPresetId } : {}),
    ...(typeof spec.refreshBatch === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(spec.refreshBatch) ? { refreshBatch: spec.refreshBatch } : {}),
    ...(typeof spec.savedProviderId === 'string' ? { savedProviderId: spec.savedProviderId } : {}),
    ...(typeof spec.wireProtocol === 'string'
      ? { wireProtocol: spec.wireProtocol as ProviderModelsFetchSpec['wireProtocol'] }
      : {}),
  };
}

const MAIN_PROCESS_SENDER = Symbol('main-process-provider-mutation');
let mainProcessProviderCreate:
  | ((input: unknown, keys: unknown) => Promise<CustomProviderUpdateResult>)
  | null = null;

export function createCustomProviderFromMain(
  input: unknown,
  keys: Record<string, string>,
): Promise<CustomProviderUpdateResult> {
  if (!mainProcessProviderCreate) throw new Error('provider handlers are not registered');
  return mainProcessProviderCreate(input, keys);
}

let mainProcessProviderUpdate:
  | ((input: unknown, keys: unknown) => Promise<CustomProviderUpdateResult>)
  | null = null;

export function updateCustomProviderFromMain(
  input: unknown,
  keys: Record<string, string>,
): Promise<CustomProviderUpdateResult> {
  if (!mainProcessProviderUpdate) throw new Error('provider handlers are not registered');
  return mainProcessProviderUpdate(input, keys);
}

export function registerProviderHandlers(
  registry: IpcHandlerRegistry,
  deps: ProviderHandlerDeps,
) {
  const providerMutations = createProviderMutationCore(deps, {
    store: {
      customProviderExists: (...args) => customProviderExists(...args),
      createCustomProvider: (...args) => createCustomProvider(...args),
      deleteCustomProvider: (...args) => deleteCustomProvider(...args),
      getCustomProvider: (...args) => getCustomProvider(...args),
      updateCustomProvider: (...args) => updateCustomProvider(...args),
      updateCustomProviderIfUnchanged: (...args) => updateCustomProviderIfUnchanged(...args),
    },
    customProviderRuntimeAgents: CUSTOM_PROVIDER_RUNTIME_AGENTS,
    splitCustomProviderHeaders: (...args) => splitCustomProviderHeaders(...args),
    buildModelsFetchRequest: (...args) => buildModelsFetchRequest(...args),
    withAvailabilityPolicyMutation: (providerId, work) => withAvailabilityPolicyMutation(providerId, work),
    enqueueDisableWrite: run => enqueueDisableWrite(run),
    bindGeminiImageConnection: (...args) => bindGeminiImageConnection(...args),
    geminiImageConnectionId: () => geminiImageConnectionId(),
    notifyManagedOllamaRemoved: () => notifyManagedOllamaRemoved(),
    stopManagedLlamaCppService: deleteConnection => stopManagedLlamaCppService(deleteConnection),
    readProviderConnectionIcons: () => readProviderConnectionIcons(),
    setProviderConnectionIcon: (...args) => setProviderConnectionIcon(...args),
    readProviderPresentation: (...args) => readProviderPresentation(...args),
    setProviderPresentation: (...args) => setProviderPresentation(...args),
    writeProviderGroup: (...args) => writeProviderGroup(...args),
    pruneProviderGroupBindings: (...args) => pruneProviderGroupBindings(...args),
    detachRemovedProviders: (...args) => detachRemovedProviders(...args),
  });
  const {
    providerConfigMutationCounts,
    oauthMutationGeneration,
    modelSourceConfigGenerations,
    issueListingReceipt,
    beginOAuthMutation,
    isOAuthMutationCurrent,
    finishOAuthMutation,
    assertProviderConfigStable,
    withProviderConfigMutation,
    planProviderHeaderMutations,
    captureProviderOwnerSession,
    providerMutationOwnerMatches,
    assertProviderMutationOwner,
    refreshCatalogAfterCommit,
    afterChange,
    prepareCodexCustomProviderChange,
    clearCredentialModelSources,
  } = providerMutations;
  const probeGlmFlash = createGlmFlashProbeBatch();
  const modelDiscoveryRequests = new Map<string, symbol>();
  const { acceptingOAuthGenerations, providerOAuthOwners, removeProviderOAuthOwner, cancelOwnedProviderOAuth,
    registerProviderOAuthOwner, clearProviderOAuthOwners } = createProviderOAuthOwners({
    current: isOAuthMutationCurrent, begin: beginOAuthMutation, finish: finishOAuthMutation,
    cancel: id => deps.oauthCancel(id),
    cancelFailed: providerId => log.warn('failed to cancel owned provider OAuth login during teardown', { providerId }),
  });
  type ProviderOAuthOwner = ReturnType<typeof registerProviderOAuthOwner>;
  const assertRequestedProviderOwner = (
    requestedDataOwnerId: string | null,
    requestedOwnerGeneration: number,
  ): void => {
    const current = deps.currentOwnerSession?.();
    if (
      current &&
      (current.dataOwnerId !== requestedDataOwnerId ||
        current.generation !== requestedOwnerGeneration)
    ) {
      throwIpcError('INTERNAL', 'active account changed during provider mutation');
    }
  };

  const assertOptionalRequestedOwner = (input: unknown): void => {
    if (input === undefined) return;
    if (!input || typeof input !== 'object' || Array.isArray(input)) throwIpcError('INVALID_PARAMS', 'Invalid owner scope');
    const scope = input as Record<string, unknown>;
    if ((scope.dataOwnerId !== null && typeof scope.dataOwnerId !== 'string') || !Number.isSafeInteger(scope.ownerGeneration)) throwIpcError('INVALID_PARAMS', 'Invalid owner scope');
    assertRequestedProviderOwner(scope.dataOwnerId as string | null, scope.ownerGeneration as number);
  };

  const modelSettingsList = async (trusted: boolean = false): Promise<{
      dataOwnerId: string | null;
      ownerGeneration: number;
      providers: ProviderView[];
      providerOrder: string[];
      modelVisibilityOverrides: Record<string, boolean>;
      disabledProviders?: Record<string, boolean>;
      hiddenProviders?: Record<string, boolean>;
      deferredProviderIds?: string[];
    }> => {
      const ownerAtIngress = captureProviderOwnerSession();
      const dataOwnerId = ownerAtIngress?.dataOwnerId ?? null;
      const invokeContext = getDeviceLinkInvokeContext();
      const scope = invokeContext?.providerPicker;
      let deferredProviderIds: string[] = [];
      let catalogOrder: string[] = [];
      const providers = await deps.listProviders({
        ...(scope ? { picker: { scope, describe: (order, deferred) => {
          catalogOrder = order;
          deferredProviderIds = deferred;
        } } } : {}),
        allowSideEffects: trusted,
        ...(trusted && !invokeContext ? { includeSubscriptionDisplayModels: true } : {}),
      });
      assertProviderMutationOwner(ownerAtIngress);
      let modelVisibilityOverrides: Record<string, boolean>;
      try {
        modelVisibilityOverrides = scope
          ? await deps.getModelVisibilityOverrides(providers, trusted, { deferredProviderIds, retainedModel: scope === 'available' ? undefined : scope })
          : await deps.getModelVisibilityOverrides(providers, trusted);
      } catch (error) {
        if (isIpcError(error) && error.code === 'MODEL_VISIBILITY_NOT_READY') {
          throwIpcError('MODEL_VISIBILITY_NOT_READY', 'Model preferences are still synchronizing. Retry shortly.');
        }
        throw error;
      }
      assertProviderMutationOwner(ownerAtIngress);
      const providerOrder = deps.getProviderOrder();
      const geminiImageSettingsConnectionId = trusted && providers.some(provider => provider.id === 'gemini')
        ? geminiImageConnectionId() : null;
      const remoteAccess = deps.getRemoteProviderInvocationEnabled
        ? (providerId: string) => deps.getRemoteProviderInvocationEnabled!(providerId)
        : null;
      return {
        dataOwnerId,
        ownerGeneration: ownerAtIngress?.generation ?? 0,
        ...(scope === 'available' ? { deferredProviderIds } : {}),
        providers: providers.map((provider) => {
          const safe = withoutProviderHeaderCredentials(provider);
          const view = {
            ...safe,
            ...(safe.id === 'gemini' && geminiImageSettingsConnectionId !== null
              ? { geminiImageSettingsConnectionId } : {}),
            ...(safe.models ? {
              models: Object.fromEntries(
                Object.entries(safe.models).map(([agent, models]) => [
                  agent,
                  models?.map((model) => ({
                    ...model,
                    ...(invokeContext && !safe.suspended && deps.isSilentSwitchPreviewSettled?.(safe.id, agent as AgentKind, model.id)
                      ? { silentSwitch: true as const } : {}),
                    effortsUnknown: model.effortsUnknown === true,
                  })),
                ]),
              ),
            } : {}),
          };
          const runLocation = deps.getProviderRunLocation?.(provider.id);
          const located = runLocation ? { ...view, runLocation } : view;
          return remoteAccess
            ? { ...located, remoteInvocationEnabled: remoteAccess(provider.id) }
            : located;
        }),
        providerOrder: scope === 'available' ? [...new Set([...providerOrder, ...catalogOrder])] : providerOrder,
        modelVisibilityOverrides,
        ...(trusted ? { disabledProviders: deps.getDisabledProviders?.() ?? {} } : {}),
        ...(trusted ? { hiddenProviders: deps.getHiddenProviders?.() ?? {} } : {}),
      };
    };
  registry.handle(MAKER_INVOKE.PROVIDER_LIST, async (event) => {
    return modelSettingsList(deps.isTrustedSender?.(event) === true);
  });

  const modelRefresh = createProviderModelRefreshCore(deps, log);
  registry.handle(MAKER_INVOKE.PROVIDER_MODELS_REFRESH, async (event, providerId: unknown) => {
    assertTrustedProviderMutationSender(event);
    return modelRefresh.refresh(providerId);
  });
  registry.handle(MAKER_INVOKE.PROVIDER_MODELS_AUTO_REFRESH, async (event, trigger: unknown) => {
    const remote = deps.isRemoteContextRead?.() === true;
    if (!remote) {
      assertTrustedProviderMutationSender(event);
      if (trigger === 'model-selector-open' && deps.isTrustedSender?.(event)) deps.requestByokPickerRefresh?.();
    }
    return modelRefresh.autoRefresh(trigger, { remote });
  });

  const providerImportScope = (): { dataOwnerId: string | null; generation: number } =>
    captureProviderOwnerSession() ?? { dataOwnerId: null, generation: 0 };

  const imports = createProviderImportCommands();
  const equivalentStoredLocalImport = async (id: string): Promise<string | undefined> => {
    const draft = localProviderImportDraft(id, providerImportScope());
    for (const stored of await listCustomProviders()) {
      if (stored.auth?.method === 'oauth') continue;
      if (draft.kind !== 'custom' || Object.keys(draft.config.runtimes).sort().join() !== Object.keys(stored.runtimes).sort().join()
        || CUSTOM_PROVIDER_RUNTIME_AGENTS.some(agent => {
          const a = draft.config.runtimes[agent], b = stored.runtimes[agent];
          return a && b && (a.baseUrl !== b.baseUrl || a.wireProtocol !== b.wireProtocol
            || a.requestPath !== b.requestPath || a.modelsUrl !== b.modelsUrl);
        })) continue;
      if (providerConfigMutationCounts.has(stored.id)) continue;
      const keys: Partial<Record<AgentKind, string>> = {};
      const config = { ...stored, runtimes: { ...stored.runtimes } };
      let readable = true;
      for (const agent of CUSTOM_PROVIDER_RUNTIME_AGENTS) {
        const runtime = config.runtimes[agent];
        if (!runtime) continue;
        try {
          const key = deps.readCustomProviderKeyForMutation(stored.id, agent);
          const headers = deps.readCustomProviderHeadersForMutation(stored.id, agent);
          if ((key !== null && typeof key !== 'string') || (headers !== null && typeof headers !== 'object')) { readable = false; break; }
          if (typeof key === 'string') keys[agent] = key;
          config.runtimes[agent] = { ...runtime, ...(headers ? { headers: headers as Record<string, string> } : {}) };
        } catch { readable = false; break; }
      }
      if (readable && !providerConfigMutationCounts.has(stored.id) && equivalentLocalProvider(draft, config, keys)) return stored.id;
    }
  };

  registry.handle(MAKER_INVOKE.PROVIDER_IMPORT_LOCAL_SCAN, async (event, ...args: unknown[]) => {
    assertTrustedProviderMutationSender(event);
    if (args.length) throwIpcError('INVALID_PARAMS', 'local scan is already running or invalid');
    const owner = providerImportScope();
    return imports.scan(owner, deps.localProviderSourceContext?.() ?? localSourceContext(), SOURCE_IDS,
      readLocalProviderSource, equivalentStoredLocalImport, () => {
        assertTrustedProviderMutationSender(event);
        assertProviderMutationOwner(owner);
      });
  });
  registry.handle(MAKER_INVOKE.PROVIDER_IMPORT_LOCAL_EDIT, async (event, id: unknown, input: unknown, ...extra: unknown[]) => {
    assertTrustedProviderMutationSender(event);
    if (extra.length) throwIpcError('INVALID_PARAMS', 'invalid local edit');
    const owner = providerImportScope();
    try {
      return await imports.edit(id, input, owner, equivalentStoredLocalImport, () => assertProviderMutationOwner(owner));
    } catch { throwIpcError('INVALID_PARAMS', 'local configuration is invalid or expired'); }
  });

  registry.handle(MAKER_INVOKE.PROVIDER_IMPORT_FILE, async (event, ...args: unknown[]) => {
    assertTrustedProviderMutationSender(event);
    if (args.length) throwIpcError('INVALID_PARAMS', 'file import takes no arguments');
    if (!deps.selectProviderImportFile) throwIpcError('INTERNAL', 'file picker unavailable');
    const owner = providerImportScope();
    let filePath: string | null;
    try {
      filePath = await deps.selectProviderImportFile(event);
    } catch {
      throwIpcError('PROVIDER_IMPORT_FILE_READ_FAILED', 'could not select provider import file');
    }
    if (!filePath) return null;
    assertTrustedProviderMutationSender(event);
    assertProviderMutationOwner(owner);
    return imports.file(filePath, owner, () => {
      assertTrustedProviderMutationSender(event);
      assertProviderMutationOwner(owner);
    });
  });

  registry.handle(
    MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW,
    async (event, importId: unknown, target?: unknown) => {
      assertTrustedProviderMutationSender(event);
      const ownerAtIngress = providerImportScope();
      try {
        const providers = await deps.listProviders({ allowSideEffects: false });
        assertProviderMutationOwner(ownerAtIngress);
        return imports.preview(
          importId,
          ownerAtIngress,
          providers,
          target,
          deps.listPresets(),
        );
      } catch (err) {
        log.warn('provider import preview rejected');
        throwIpcError('INVALID_PARAMS', 'provider import is invalid or expired');
      }
    },
  );

  registry.handle(MAKER_INVOKE.PROVIDER_IMPORT_CANCEL, (event, importId: unknown) => {
    assertTrustedProviderMutationSender(event);
    imports.cancel(importId, providerImportScope());
    return { ok: true };
  });

  const confirmProviderImport = async (
      event: unknown,
      importId: unknown,
      target?: unknown,
      interrupt?: unknown,
      destinationPromptReserved = false,
    ): Promise<import('../../shared/providerImport.js').ProviderImportConfirmResult> => {
      assertTrustedProviderMutationSender(event);
      if (interrupt !== undefined && interrupt !== true)
        throwIpcError('INVALID_PARAMS', 'invalid interruption consent');
      const ownerAtIngress = providerImportScope();
      let started = false;
      try {
        if (isLocalProviderImport(importId)) {
          if (target !== undefined) throwIpcError('INVALID_PARAMS', 'local imports create connections only');
          let completed: string | undefined;
          try { completed = await checkLocalProviderImportSource(importId, ownerAtIngress); }
          catch (error) {
            assertProviderMutationOwner(ownerAtIngress);
            if (localProviderImportItem(importId as string, ownerAtIngress).issue === 'changed')
              throwIpcError('PRECONDITION_FAILED', 'saved API source changed; scan again');
            throw error;
          }
          assertProviderMutationOwner(ownerAtIngress);
          const existing = completed ?? await equivalentStoredLocalImport(importId as string);
          assertProviderMutationOwner(ownerAtIngress);
          if (existing) {
            if (!completed) completeEquivalentLocalImport(importId as string, existing, ownerAtIngress);
            return { ok: true, providerId: existing, authMethod: 'apiKey' };
          }
        }
        const providers = await deps.listProviders({ allowSideEffects: false });
        assertProviderMutationOwner(ownerAtIngress);
        const { draft, resolution, destinationToConfirm } = beginProviderImportConfirm(
          importId,
          ownerAtIngress,
          providers,
          target,
        );
        started = true;
        if (destinationToConfirm) {
          if (!destinationPromptReserved || !deps.confirmLocalProviderDestination)
            throwIpcError('MUTATION_CANCELLED', 'Saved credential confirmation is unavailable');
          const approve = deps.confirmLocalProviderDestination;
          await imports.confirmDestination(importId, ownerAtIngress, () => approve(event, destinationToConfirm), () => {
            assertTrustedProviderMutationSender(event);
            assertProviderMutationOwner(ownerAtIngress);
          });
        }
        if (draft.kind === 'builtin') {
          if (!deps.builtinApiKeyDeps)
            throwIpcError('INTERNAL', 'built-in API-key bridge unavailable');
          builtinApiKeyStore(deps.builtinApiKeyDeps, draft.provider, draft.apiKey);
          finishProviderImportConfirm(importId as string, true);
          const visibleProviderId = builtinApiKeyPresentationId(draft.provider);
          await retainProviderPresentationAfterAuthChange(visibleProviderId);
          const currentOwner = providerImportScope();
          if (currentOwner.dataOwnerId === ownerAtIngress.dataOwnerId && currentOwner.generation === ownerAtIngress.generation) {
            deps.broadcastChanged();
          }
          return { ok: true, providerId: visibleProviderId, authMethod: 'apiKey' };
        }

        const options: CustomProviderUpdateOptions = {
          source: 'manual-settings',
          ...(interrupt === true ? { codexImageGenerationRestartPolicy: 'interrupt' } : {}),
        };
        const authMethod = draft.config.auth?.method ?? 'apiKey';
        const providerId = resolution.providerId;
        let result: CustomProviderUpdateResult;
        let modelsPending = false;
        if (resolution.action === 'update') {
          const id = storedCustomProviderId(providerId);
          const current = await getCustomProvider(id);
          assertProviderMutationOwner(ownerAtIngress);
          if (!current) throwIpcError('NOT_FOUND', 'selected provider no longer exists');
          const keepLatestConfig = (latest: CustomProviderConfig): CustomProviderConfig => {
            assertProviderMutationOwner(ownerAtIngress);
            importKeysForCurrentConfig(draft, latest);
            return latest;
          };
          keepLatestConfig(current);
          result = await updateProviderFromInput(
            event,
            current,
            draft.keys,
            options,
            keepLatestConfig,
          );
        } else {
          const config: CustomProviderConfig = {
            ...draft.config,
            id: providerId,
            runtimes: { ...draft.config.runtimes },
          };
          const validation = validateCustomProviderConfig(config);
          if (!validation.ok) throwIpcError(validation.code, validation.message);
          for (const agent of VALID_AGENTS as readonly AgentKind[]) {
            const runtime = config.runtimes[agent];
            if (authMethod === 'oauth' || !runtime || runtime.models.length) continue;
            try {
              const fetched = await deps.fetchModels({
                agent,
                baseUrl: runtime.baseUrl,
                authMethod,
                wireProtocol: runtime.wireProtocol,
                modelsUrl: runtime.modelsUrl ?? null,
                apiKey: draft.keys[agent] ?? null,
                headers: runtime.headers,
                redirect: 'error',
                responseByteLimit: 1024 * 1024,
              });
              if (fetched.ok && fetched.models?.length) {
                assertProviderImportModels(fetched.models);
                config.runtimes[agent] = { ...runtime, models: mergeDiscoveredRuntimeModels([], fetched.models) };
              } else modelsPending = true;
            } catch {
              modelsPending = true;
            }
            assertProviderMutationOwner(ownerAtIngress);
          }
          result = await createProviderFromInput(event, config, draft.keys, options);
        }
        assertProviderMutationOwner(ownerAtIngress);
        if (!result.ok) {
          finishProviderImportConfirm(importId as string, false);
          return result;
        }
        finishProviderImportConfirm(importId as string, true);
        return { ok: true, providerId, authMethod, ...(modelsPending ? { modelsPending } : {}) };
      } catch (err) {
        if (started && typeof importId === 'string') finishProviderImportConfirm(importId, false);
        if (isIpcError(err)) throw err;
        log.warn('provider import confirmation rejected');
        throwIpcError(
          'INVALID_PARAMS',
          'provider import changed, is invalid or expired; preview again',
        );
      }
    };
  registry.handle(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, async (event, id, target, interrupt) => {
    assertTrustedProviderMutationSender(event);
    const owner = providerImportScope();
    const local = isLocalProviderImport(id);
    const prompt = local && needsLocalProviderDestinationConsent(id);
    return imports.confirm(local, prompt, () => {
      assertTrustedProviderMutationSender(event);
      assertProviderMutationOwner(owner);
    }, () => confirmProviderImport(event, id, target, interrupt, prompt));
  });

  function assertTrustedProviderMutationSender(event: unknown): void {
    if (event === MAIN_PROCESS_SENDER) return;
    if (!deps.assertTrustedSender) {
      throwIpcError('PERMISSION_DENIED', 'sender trust guard unavailable');
    }
    deps.assertTrustedSender(event);
  }

  const modelSettingsPresentation = async (input: unknown) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throwIpcError('INVALID_PARAMS', 'Invalid presentation');
    const value = input as Record<string, unknown>;
    if (typeof value.ownerGeneration !== 'number' || !Number.isSafeInteger(value.ownerGeneration) || (value.dataOwnerId !== null && typeof value.dataOwnerId !== 'string')) {
      throwIpcError('INVALID_PARAMS', 'Owner required');
    }
    const providerId = value.providerId ?? 'openai';
    if (typeof providerId !== 'string') throwIpcError('INVALID_PARAMS', 'Invalid provider');
    assertRequestedProviderOwner(value.dataOwnerId as string | null, value.ownerGeneration);
    const provider = (await deps.listProviders()).find((p) => p.id === providerId);
    assertRequestedProviderOwner(value.dataOwnerId as string | null, value.ownerGeneration);
    if (!provider || provider.id === 'xd') {
      throwIpcError('INVALID_PARAMS', 'Provider does not support presentation overrides');
    }
    if (provider.source === 'organization') {
      throwIpcError('PERMISSION_DENIED', 'Enterprise connections are managed by your organization');
    }
    if (value.action === 'rename' || value.action === 'appearance') {
      const name = typeof value.name === 'string' ? value.name.trim() : undefined;
      const icon = value.icon;
      if ((value.name !== undefined || value.action === 'rename') && (!name || name.length > 128)) {
        throwIpcError('INVALID_PARAMS', 'Invalid provider name');
      }
      if (value.action === 'appearance' && provider.source !== 'user' || icon !== undefined &&
          (value.action !== 'appearance' || icon !== null && !isProviderConnectionIcon(icon) && !isProviderConnectionImage(icon))) {
        throwIpcError('INVALID_PARAMS', 'Invalid connection artwork');
      }
      if (provider.source === 'builtin') {
        await setProviderPresentation(providerId, { name });
      } else {
        const id = storedCustomProviderId(providerId);
        await withProviderConfigMutation(id, async () => {
          assertOptionalRequestedOwner(value);
          const current = await getCustomProvider(id);
          assertOptionalRequestedOwner(value);
          if (!current) throwIpcError('NOT_FOUND', 'Provider not found');
          const icons = icon === undefined ? {} : readProviderConnectionIcons();
          const previousIcon = Object.hasOwn(icons, providerId) ? icons[providerId] : null;
          if (icon !== undefined) await setProviderConnectionIcon(providerId, icon);
          if (!name || current.name === name) return;
          try {
            assertOptionalRequestedOwner(value);
            if (!await updateCustomProvider(id, { ...current, name })) throwIpcError('NOT_FOUND', 'Provider not found');
          } catch (error) {
            assertOptionalRequestedOwner(value);
            if (icon !== undefined) await setProviderConnectionIcon(providerId, previousIcon ?? null);
            throw error;
          }
          assertOptionalRequestedOwner(value);
          if (provider.auth?.method === 'oauth') {
            await setProviderPresentation(providerId, { name }).catch(() => {
              log.warn('Failed to record OAuth provider presentation name', { providerId });
            });
            assertOptionalRequestedOwner(value);
          }
          await refreshCatalogAfterCommit();
        });
      }
    } else if (value.action === 'resetName' && provider.source === 'builtin') {
      await setProviderPresentation(providerId, { name: null });
    } else if (value.action === 'remove' && provider.source === 'builtin') {
      if (provider.connected) throwIpcError('INVALID_PARAMS', 'Disconnect the provider first');
      await setProviderPresentation(providerId, { removed: true });
    } else if (value.action === 'restore' && provider.source === 'builtin') {
      await setProviderPresentation(providerId, { removed: false });
    } else {
      throwIpcError('INVALID_PARAMS', 'Invalid presentation action');
    }
    assertRequestedProviderOwner(value.dataOwnerId as string | null, value.ownerGeneration);
    deps.broadcastChanged();
  };
  registry.handle(MAKER_INVOKE.PROVIDER_PRESENTATION_SET, async (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    return modelSettingsPresentation(input);
  });

  const modelSettingsOrder = (input: unknown) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throwIpcError('INVALID_PARAMS', 'invalid provider order input');
    }
    const value = input as Record<string, unknown>;
    const keys = Object.keys(value);
    const requestedDataOwnerId = value.dataOwnerId;
    const requestedOwnerGeneration = value.ownerGeneration;
    const ids = value.providerIds;
    if (
      keys.length !== 3 ||
      (requestedDataOwnerId !== null && typeof requestedDataOwnerId !== 'string') ||
      typeof requestedOwnerGeneration !== 'number' ||
      !Number.isSafeInteger(requestedOwnerGeneration) ||
      requestedOwnerGeneration < 0 ||
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > MAX_PROVIDER_ORDER_ITEMS ||
      ids.some(
        (id) =>
          typeof id !== 'string' || id.length === 0 || id.length > MAX_PROVIDER_ORDER_ID_LENGTH,
      ) ||
      new Set(ids).size !== ids.length
    ) {
      throwIpcError('INVALID_PARAMS', 'providerIds must be a bounded unique non-empty string[]');
    }
    return enqueueDisableWrite(() => {
      assertRequestedProviderOwner(requestedDataOwnerId as string | null, requestedOwnerGeneration);
      const catalogIds = new Set(deps.listProviderIds());
      const requestedIds = ids as string[];
      if (requestedIds.some((id) => !catalogIds.has(id))) {
        throwIpcError('INVALID_PARAMS', 'providerIds must belong to the current provider catalog');
      }
      try {
        const changed = deps.setProviderOrder(requestedIds);
        if (changed) deps.broadcastChanged();
      } catch (err) {
        log.warn('provider display order persist failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        throwIpcError('INTERNAL', 'failed to persist provider order');
      }
      return { ok: true };
    });
  };
  registry.handle(MAKER_INVOKE.PROVIDER_ORDER_SET, (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    return modelSettingsOrder(input);
  });

  const MAX_DISABLE_ID_LENGTH = 256;
  const MAX_DISABLE_MODEL_IDS = 512;
  const modelDisableAvailabilityGate = createModelDisableAvailabilityGate();
  let modelDisableMutationTail: Promise<unknown> = Promise.resolve();
  const enqueueDisableWrite = <T>(run: () => T | Promise<T>): Promise<T> => {
    const previous = modelDisableMutationTail;
    const result = previous.catch(() => undefined).then(run);
    modelDisableMutationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  const modelSettingsVisibility = async (input: unknown) => {
    if (!input || typeof input !== 'object') throwIpcError('INVALID_PARAMS', 'invalid input');
    const i = input as Record<string, unknown>;
    if (
      typeof i.providerId !== 'string' ||
      i.providerId.length === 0 ||
      i.providerId.length > MAX_DISABLE_ID_LENGTH
    ) {
      throwIpcError('INVALID_PARAMS', 'providerId required');
    }
    if (
      i.kind !== 'model' && i.kind !== 'provider' && i.kind !== 'provider-hidden' && i.kind !== 'reset'
    ) {
      throwIpcError('INVALID_PARAMS', 'kind must be "model", "provider", "provider-hidden" or "reset"');
    }
    if (i.remoteDeviceId !== undefined && (
      (i.kind !== 'provider' && i.kind !== 'provider-hidden') || typeof i.remoteDeviceId !== 'string' ||
      !i.remoteDeviceId || i.remoteDeviceId.length > MAX_DISABLE_ID_LENGTH ||
      isProviderShareAgentDeviceId(i.remoteDeviceId)
    )) throwIpcError('INVALID_PARAMS', 'invalid remote provider disable target');
    const disableKey = typeof i.remoteDeviceId === 'string'
      ? remoteProviderDisableKey(i.remoteDeviceId, i.providerId as string)
      : i.providerId as string;
    if (i.kind === 'provider-hidden') {
      if (typeof i.hidden !== 'boolean') throwIpcError('INVALID_PARAMS', 'hidden required');
    } else if (i.kind !== 'reset' && typeof i.disabled !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'disabled required');
    }
    if (
      i.kind === 'model' &&
      (!Array.isArray(i.modelIds) ||
        i.modelIds.length === 0 ||
        i.modelIds.length > MAX_DISABLE_MODEL_IDS ||
        i.modelIds.some(
          (id) => typeof id !== 'string' || id.length === 0 || id.length > MAX_DISABLE_ID_LENGTH,
        ))
    ) {
      throwIpcError('INVALID_PARAMS', 'modelIds must be a bounded non-empty string[]');
    }
    const requireCatalogProvider = async (providerId: string): Promise<ProviderView> => {
      const catalog = typeof i.remoteDeviceId === 'string'
        ? await deps.listRemoteProviders?.(i.remoteDeviceId) ?? []
        : await deps.listProviders();
      const provider = catalog.find((p) => p.id === providerId);
      if (!provider) throwIpcError('INVALID_PARAMS', `unknown providerId "${providerId}"`);
      return provider;
    };
    const requireCatalogProviderOrRemotePlugin = async (providerId: string): Promise<void> => {
      if (typeof i.remoteDeviceId === 'string' && pluginEngineKeyFromProviderId(providerId)) {
        const engines = await deps.listRemotePluginEngines?.(i.remoteDeviceId) ?? [];
        if (!engines.some((engine) => engine.providerId === providerId)) {
          throwIpcError('INVALID_PARAMS', `unknown providerId "${providerId}"`);
        }
        return;
      }
      await requireCatalogProvider(providerId);
    };
    const persist = (write: () => void): void => {
      try {
        write();
      } catch (err) {
        log.warn('model disable override persist failed', {
          providerId: i.providerId,
          kind: i.kind,
          error: err instanceof Error ? err.message : String(err),
        });
        throwIpcError('INTERNAL', 'failed to persist model disable override');
      }
    };
    const assertManagementScope = captureProviderManagementScope();
    const ownerAtIngress = captureProviderOwnerSession();
    const assertSameOwner = (): void => {
      assertManagementScope();
      assertProviderMutationOwner(
        ownerAtIngress,
        'active account changed before persisting model disable override',
      );
    };
    const run = async (context: {
      activeModelIds: readonly string[];
      isSuperseded(): boolean;
      commitSupersede(): void;
    }) => {
      if (i.kind === 'reset') {
        if (!deps.clearProviderDisableOverrides) {
          throwIpcError('INTERNAL', 'disable override reset is not wired');
        }
        assertSameOwner();
        persist(() => deps.clearProviderDisableOverrides?.(i.providerId as string));
        context.commitSupersede();
        deps.broadcastChanged();
        return { ok: true };
      }
      if (i.kind === 'provider-hidden') {
        if (!deps.setProviderHidden) throwIpcError('INTERNAL', 'provider visibility is not wired');
        if (i.hidden) await requireCatalogProviderOrRemotePlugin(i.providerId as string);
        assertSameOwner();
        persist(() => deps.setProviderHidden?.(disableKey, i.hidden as boolean));
        deps.broadcastChanged();
        return { ok: true };
      }
      if (i.kind === 'model') {
        const modelIds = i.modelIds as string[];
        if (i.disabled) {
          const provider = await requireCatalogProvider(i.providerId as string);
          const known = new Set<string>();
          for (const list of Object.values(provider.models)) {
            for (const m of list ?? []) known.add(m.id);
          }
          for (const m of provider.byokPluginModels ?? []) known.add(m.id);
          for (const m of provider.byokMediaModels ?? []) known.add(m.id);
          for (const m of provider.imageModels ?? []) known.add(m.id);
          for (const m of provider.videoModels ?? []) known.add(m.id);
          for (const m of provider.audioModels ?? []) known.add(m.id);
          for (const m of provider.evaluationModels ?? []) known.add(m.id);
          for (const m of provider.embeddingModels ?? []) known.add(m.id);
          const unknown = modelIds.filter((id) => !known.has(id));
          if (unknown.length > 0) {
            throwIpcError(
              'INVALID_PARAMS',
              `unknown modelIds for provider "${i.providerId}": ${unknown.slice(0, 5).join(', ')}`,
            );
          }
        }
        assertSameOwner();
        if (context.isSuperseded()) return { ok: true };
        const targetModelIds = i.disabled ? context.activeModelIds : modelIds;
        persist(() =>
          deps.setModelsDisabled(i.providerId as string, targetModelIds, i.disabled as boolean),
        );
        context.commitSupersede();
      } else {
        if (i.disabled) await requireCatalogProviderOrRemotePlugin(i.providerId as string);
        assertSameOwner();
        if (context.isSuperseded()) return { ok: true };
        persist(() => deps.setProviderDisabled(disableKey, i.disabled as boolean));
        context.commitSupersede();
      }
      deps.broadcastChanged();
      return { ok: true };
    };
    return modelDisableAvailabilityGate.run({
      request: {
        kind: i.kind as ModelDisableWriteKind,
        providerId: i.providerId as string,
        disableKey,
        ...(typeof i.disabled === 'boolean' ? { disabled: i.disabled } : {}),
        ...(Array.isArray(i.modelIds) ? { modelIds: i.modelIds as string[] } : {}),
        ...(typeof i.remoteDeviceId === 'string' ? { remoteDeviceId: i.remoteDeviceId } : {}),
      },
      enqueue: enqueueDisableWrite,
      withAvailabilityPolicyMutation,
      execute: run,
    });
  };
  registry.handle(MAKER_INVOKE.MODEL_DISABLE_SET, async (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    return modelSettingsVisibility(input);
  });

  registry.handle(MAKER_INVOKE.PROVIDER_REMOTE_ACCESS_SET, async (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    const ownerAtIngress = captureProviderOwnerSession();
    if (!deps.getRemoteProviderInvocationEnabled || !deps.setRemoteProviderInvocationEnabled) {
      throwIpcError('INTERNAL', 'remote provider access is not wired');
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throwIpcError('INVALID_PARAMS', 'invalid input');
    }
    const value = input as Record<string, unknown>;
    if (typeof value.providerId !== 'string' || value.providerId.length === 0 || value.providerId.length > 256) {
      throwIpcError('INVALID_PARAMS', 'providerId required');
    }
    if (typeof value.enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled required');
    const providers = await deps.listProviders({ allowSideEffects: false });
    assertProviderMutationOwner(ownerAtIngress);
    const provider = providers.find((item) => item.id === value.providerId);
    if (!provider) throwIpcError('INVALID_PARAMS', `unknown providerId "${value.providerId}"`);
    if (provider.subscriptionPoolAlias) throwIpcError('PRECONDITION_FAILED', 'provider is merged into an account pool');
    if (value.enabled && !supportsRemoteProviderInvocation(provider.id)) {
      throwIpcError('PRECONDITION_FAILED', 'provider does not support remote access');
    }
    assertProviderMutationOwner(ownerAtIngress, 'active account changed before persisting remote provider access');
    try {
      await deps.setRemoteProviderInvocationEnabled(value.providerId, value.enabled);
    } catch (err) {
      log.warn('remote provider access persist failed', {
        providerId: value.providerId,
        error: err instanceof Error ? err.message : String(err),
      });
      throwIpcError('INTERNAL', 'failed to persist remote provider access');
    }
    deps.broadcastChanged();
    return { ok: true, enabled: value.enabled };
  });

  registry.handle(MAKER_INVOKE.PROVIDER_RUN_LOCATION_SET, async (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    const ownerAtIngress = captureProviderOwnerSession();
    if (!deps.setProviderRunLocation) throwIpcError('INTERNAL', 'provider run location is not wired');
    if (!input || typeof input !== 'object' || Array.isArray(input)) throwIpcError('INVALID_PARAMS', 'invalid input');
    const value = input as Record<string, unknown>;
    if (typeof value.providerId !== 'string' || value.providerId.length === 0 || value.providerId.length > 256) {
      throwIpcError('INVALID_PARAMS', 'providerId required');
    }
    if (value.location !== null && (typeof value.location !== 'string' || !value.location || value.location.length > 256)) {
      throwIpcError('INVALID_PARAMS', 'location must be a computer id, "local" or null');
    }
    assertProviderMutationOwner(ownerAtIngress, 'active account changed before persisting provider run location');
    deps.setProviderRunLocation(value.providerId, value.location as string | null);
    deps.broadcastChanged();
    return { ok: true };
  });

  registry.handle(MAKER_INVOKE.PROVIDER_USE_VIEW, async (event) => {
    assertTrustedProviderMutationSender(event);
    if (!deps.providerUse) throwIpcError('INTERNAL', 'provider use is not wired');
    return deps.providerUse.view();
  });

  registry.handle(MAKER_INVOKE.PROVIDER_USE_SET_CELL, async (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    if (!deps.providerUse) throwIpcError('INTERNAL', 'provider use is not wired');
    return serveProviderUseSetCell(deps.providerUse, input);
  });

  registry.handle(MAKER_INVOKE.PROVIDER_USE_SET_ENABLED, async (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    if (!deps.providerUse) throwIpcError('INTERNAL', 'provider use is not wired');
    return serveProviderUseSetEnabled(deps.providerUse, input);
  });

  registry.handle(MAKER_INVOKE.PROVIDER_USE_KEYS_ACT, async (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    if (!deps.providerUse) throwIpcError('INTERNAL', 'provider use is not wired');
    return serveProviderUseKeysAct(deps.providerUse, input);
  });

  const parsePriceTarget = (value: unknown): ModelPriceOverrideTarget => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throwIpcError('INVALID_PARAMS', 'price override target must be an object');
    }
    const target = value as Record<string, unknown>;
    if (
      typeof target.providerId !== 'string' ||
      target.providerId.length === 0 ||
      target.providerId.length > MAX_DISABLE_ID_LENGTH ||
      !VALID_AGENTS.includes(String(target.agent)) ||
      typeof target.modelId !== 'string' ||
      target.modelId.length === 0 ||
      target.modelId.length > MAX_DISABLE_ID_LENGTH
    ) {
      throwIpcError('INVALID_PARAMS', 'invalid price override target');
    }
    return {
      providerId: target.providerId,
      agent: target.agent as AgentKind,
      modelId: target.modelId,
    };
  };
  const parseDesiredPrice = (value: unknown): ModelPriceOverrideDesiredQuote => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throwIpcError('INVALID_PARAMS', 'price override quote must be an object');
    }
    const quote = value as Record<string, unknown>;
    const validNumber = (candidate: unknown): candidate is number =>
      typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0;
    const validNullableNumber = (candidate: unknown): boolean =>
      candidate === undefined || candidate === null || validNumber(candidate);
    if (
      (quote.currency !== 'USD' && quote.currency !== 'CNY') ||
      !validNumber(quote.inputPerMtok) ||
      !validNumber(quote.outputPerMtok) ||
      !validNullableNumber(quote.cacheReadPerMtok) ||
      !validNullableNumber(quote.cacheCreatePerMtok)
    ) {
      throwIpcError('INVALID_PARAMS', 'invalid price override quote');
    }
    let timeOfUse: ModelPriceOverrideDesiredQuote['timeOfUse'];
    if (quote.timeOfUse === null) {
      timeOfUse = null;
    } else if (quote.timeOfUse !== undefined) {
      if (!quote.timeOfUse || typeof quote.timeOfUse !== 'object' || Array.isArray(quote.timeOfUse)) {
        throwIpcError('INVALID_PARAMS', 'invalid time-of-use price override');
      }
      const rawTimeOfUse = quote.timeOfUse as Record<string, unknown>;
      const rawOffPeak = rawTimeOfUse.offPeak;
      if (
        rawTimeOfUse.schedule !== 'deepseek-official' ||
        !rawOffPeak ||
        typeof rawOffPeak !== 'object' ||
        Array.isArray(rawOffPeak)
      ) {
        throwIpcError('INVALID_PARAMS', 'invalid time-of-use price override');
      }
      const offPeak = rawOffPeak as Record<string, unknown>;
      if (
        !validNumber(offPeak.inputPerMtok) ||
        !validNumber(offPeak.outputPerMtok) ||
        !validNullableNumber(offPeak.cacheReadPerMtok) ||
        !validNullableNumber(offPeak.cacheCreatePerMtok)
      ) {
        throwIpcError('INVALID_PARAMS', 'invalid time-of-use price override');
      }
      timeOfUse = {
        schedule: 'deepseek-official',
        offPeak: {
          inputPerMtok: offPeak.inputPerMtok,
          outputPerMtok: offPeak.outputPerMtok,
          ...(offPeak.cacheReadPerMtok === null || validNumber(offPeak.cacheReadPerMtok)
            ? { cacheReadPerMtok: offPeak.cacheReadPerMtok }
            : {}),
          ...(offPeak.cacheCreatePerMtok === null || validNumber(offPeak.cacheCreatePerMtok)
            ? { cacheCreatePerMtok: offPeak.cacheCreatePerMtok }
            : {}),
        },
      };
    }
    return {
      currency: quote.currency,
      inputPerMtok: quote.inputPerMtok,
      outputPerMtok: quote.outputPerMtok,
      ...(quote.cacheReadPerMtok === null || validNumber(quote.cacheReadPerMtok)
        ? { cacheReadPerMtok: quote.cacheReadPerMtok }
        : {}),
      ...(quote.cacheCreatePerMtok === null || validNumber(quote.cacheCreatePerMtok)
        ? { cacheCreatePerMtok: quote.cacheCreatePerMtok }
        : {}),
      ...(timeOfUse !== undefined ? { timeOfUse } : {}),
    };
  };
  const requirePriceTargetModel = async (
    target: ModelPriceOverrideTarget,
  ): Promise<ProviderView> => {
    const provider = (await deps.listProviders({ allowSideEffects: false })).find(
      (candidate) => candidate.id === target.providerId,
    );
    const known = provider?.models[target.agent]?.some((model) => model.id === target.modelId);
    if (!provider || !known) {
      throwIpcError('INVALID_PARAMS', 'price override target is not in the active catalog');
    }
    return provider;
  };
  let priceMutationTail: Promise<unknown> = Promise.resolve();
  const enqueuePriceMutation = <T>(run: () => T | Promise<T>): Promise<T> => {
    const result = priceMutationTail.catch(() => undefined).then(run);
    priceMutationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const modelSettingsGetPrice = async (input: unknown) => {
    const target = parsePriceTarget(input);
    await requirePriceTargetModel(target);
    return deps.readModelPriceOverride(target);
  };
  registry.handle(MAKER_INVOKE.MODEL_PRICE_OVERRIDE_GET, async (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    return modelSettingsGetPrice(input);
  });

  const modelSettingsSetPrice = async (targetInput: unknown, quoteInput: unknown) => {
      const target = parsePriceTarget(targetInput);
      const desired = parseDesiredPrice(quoteInput);
      if (target.providerId === 'xd') {
        throwIpcError('INVALID_PARAMS', 'Cindy AI Gateway pricing is server-controlled');
      }
      if (deps.isOrganizationManagedProviderId(target.providerId)) {
        throwIpcError('PERMISSION_DENIED', 'Enterprise pricing is managed by your organization');
      }
      if (desired.currency === 'CNY' && deps.getLedgerCurrency() === 'USD') {
        throwIpcError('INVALID_PARAMS', 'CNY price overrides cannot project into a USD ledger');
      }
      const ownerAtIngress = captureProviderOwnerSession();
      return withProviderConfigMutation(target.providerId, () =>
        enqueuePriceMutation(async () => {
          await requirePriceTargetModel(target);
          assertProviderMutationOwner(
            ownerAtIngress,
            'active account changed before persisting price override',
          );
          try {
            deps.writeModelPriceOverride(target, desired);
          } catch (err) {
            if (err instanceof Error && err.name === 'ModelPriceTimeOfUseUnsupportedError') {
              throwIpcError('INVALID_PARAMS', err.message);
            }
            log.warn('model price override persist failed', {
              providerId: target.providerId,
              agent: target.agent,
              modelId: target.modelId,
              error: err instanceof Error ? err.message : String(err),
            });
            throwIpcError('INTERNAL', 'failed to persist model price override');
          }
          deps.broadcastPricingChanged();
          return deps.readModelPriceOverride(target);
        }),
      );
    };
  registry.handle(MAKER_INVOKE.MODEL_PRICE_OVERRIDE_SET, async (event, targetInput: unknown, quoteInput: unknown) => {
    assertTrustedProviderMutationSender(event);
    return modelSettingsSetPrice(targetInput, quoteInput);
  });

  const modelSettingsResetPrice = async (input: unknown) => {
    const target = parsePriceTarget(input);
    if (deps.isOrganizationManagedProviderId(target.providerId)) {
      throwIpcError('PERMISSION_DENIED', 'Enterprise pricing is managed by your organization');
    }
    const ownerAtIngress = captureProviderOwnerSession();
    return withProviderConfigMutation(target.providerId, () =>
      enqueuePriceMutation(async () => {
        assertProviderMutationOwner(
          ownerAtIngress,
          'active account changed before resetting price override',
        );
        try {
          deps.clearModelPriceOverride(target);
        } catch (err) {
          log.warn('model price override reset failed', {
            providerId: target.providerId,
            agent: target.agent,
            modelId: target.modelId,
            error: err instanceof Error ? err.message : String(err),
          });
          throwIpcError('INTERNAL', 'failed to reset model price override');
        }
        deps.broadcastPricingChanged();
        return deps.readModelPriceOverride(target);
      }),
    );
  };
  registry.handle(MAKER_INVOKE.MODEL_PRICE_OVERRIDE_RESET, async (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    return modelSettingsResetPrice(input);
  });

  const parseOptionalAgentDeviceId = (value: unknown): string | undefined => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') throwIpcError('INVALID_PARAMS', 'invalid context agentDeviceId');
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (trimmed.length > 256) throwIpcError('INVALID_PARAMS', 'invalid context agentDeviceId');
    return trimmed;
  };
  const parseContextTargets = (input: unknown): Array<ModelPriceOverrideTarget & { agentDeviceId?: string }> => {
    const target = parsePriceTarget(input);
    const agentDeviceId = parseOptionalAgentDeviceId((input as { agentDeviceId?: unknown }).agentDeviceId);
    const scope = agentDeviceId ? { agentDeviceId } : {};
    const related = (input as { relatedTargets?: unknown }).relatedTargets;
    if (related === undefined) return [{ ...target, ...scope }];
    if (!Array.isArray(related) || related.length > 2) {
      throwIpcError('INVALID_PARAMS', 'invalid related context targets');
    }
    const targets = [target, ...related.map(parsePriceTarget)].map((entry) => ({ ...entry, ...scope }));
    if (targets.some((t) => t.providerId !== target.providerId) ||
        new Set(targets.map((t) => t.agent)).size !== targets.length) {
      throwIpcError('INVALID_PARAMS', 'context targets must name distinct harnesses of one provider');
    }
    return targets;
  };
  const assertContextOwner = (input: unknown): void => {
    const owner = input as { dataOwnerId?: unknown; ownerGeneration?: unknown } | null;
    if (!owner || (owner.dataOwnerId !== null && typeof owner.dataOwnerId !== 'string') ||
        !Number.isInteger(owner.ownerGeneration) || (owner.ownerGeneration as number) < 0) {
      throwIpcError('INVALID_PARAMS', 'context mutation requires an owner stamp');
    }
    assertRequestedProviderOwner(owner.dataOwnerId as string | null, owner.ownerGeneration as number);
  };
  const readContextTargets = (targets: Array<ModelPriceOverrideTarget & { agentDeviceId?: string }>): ModelContextLimitView => {
    const { read } = requireContextLimitDeps();
    const views = targets.map(read);
    const policy = deps.readModelCompaction?.(targets[0]!);
    return {
      ...(policy ? { compaction: policy } : {}),
      limit: views.find((v) => v.limit !== null)?.limit ?? null,
      isCustomized: views.some((v) => v.isCustomized),
      mixed: views.some((v) => v.limit !== views[0]!.limit),
    };
  };
  const requireContextLimitDeps = (): {
    read: NonNullable<ProviderHandlerDeps['readModelContextLimit']>;
    write: NonNullable<ProviderHandlerDeps['writeModelContextLimit']>;
  } => {
    if (!deps.readModelContextLimit || !deps.writeModelContextLimit) {
      throwIpcError('INTERNAL', 'model context limit override is not wired');
    }
    return { read: deps.readModelContextLimit, write: deps.writeModelContextLimit };
  };

  const modelSettingsSetReasoning = async (input: unknown, value: unknown, ownerInput: unknown) => {
    assertContextOwner(ownerInput);
    const targets = parseContextTargets(input);
    if (value !== null && !isReasoningOverride(value)) throwIpcError('INVALID_PARAMS', 'Invalid reasoning levels');
    const write = deps.writeModelReasoningOverride;
    if (!write) throwIpcError('INTERNAL', 'Model reasoning override unavailable');
    const owner = captureProviderOwnerSession();
    const assertWritable = () => {
      assertProviderMutationOwner(owner, 'active account changed while setting reasoning');
      if (deps.isOrganizationManagedProviderId(targets[0]!.providerId)) {
        throwIpcError('PERMISSION_DENIED', 'Model capabilities are managed by your organization');
      }
    };
    return enqueuePriceMutation(async () => {
      assertWritable();
      const provider = await requirePriceTargetModel(targets[0]!);
      assertWritable();
      if (!targets.every(target => canWriteReasoningOverride(provider, target, value))) {
        throwIpcError('INVALID_PARAMS', 'Reasoning override unavailable for this model');
      }
      await write(targets, value, assertWritable);
      assertWritable();
      deps.broadcastChanged();
      return { ok: true as const };
    });
  };
  registry.handle(MAKER_INVOKE.MODEL_REASONING_SET, async (event, input: unknown, value: unknown, ownerInput: unknown) => {
    assertTrustedProviderMutationSender(event);
    return modelSettingsSetReasoning(input, value, ownerInput);
  });

  const readImageInputTargets = (targets: ModelPriceOverrideTarget[]) => {
    if (!deps.readModelImageInputOverride) throwIpcError('INTERNAL', 'model image input override unavailable');
    const values = targets.map((target) => deps.readModelImageInputOverride!(target));
    return { value: values[0]!, mixed: values.some((value) => value !== values[0]) };
  };
  const modelSettingsGetImageInput = async (input: unknown) => {
    return readImageInputTargets(parseContextTargets(input));
  };
  registry.handle(MAKER_INVOKE.MODEL_IMAGE_INPUT_GET, async (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    return modelSettingsGetImageInput(input);
  });
  const modelSettingsSetImageInput = async (input: unknown, value: unknown, ownerInput: unknown) => {
    assertContextOwner(ownerInput);
    const targets = parseContextTargets(input);
    if (value !== null && typeof value !== 'boolean') throwIpcError('INVALID_PARAMS', 'image input must be boolean or null');
    if (!deps.writeModelImageInputOverride) throwIpcError('INTERNAL', 'model image input override unavailable');
    if (deps.isOrganizationManagedProviderId(targets[0]!.providerId)) {
      throwIpcError('PERMISSION_DENIED', 'Model capabilities are managed by your organization');
    }
    const owner = captureProviderOwnerSession();
    return enqueuePriceMutation(async () => {
      if (value !== null) for (const target of targets) await requirePriceTargetModel(target);
      assertProviderMutationOwner(owner, 'active account changed before setting image input');
      await deps.writeModelImageInputOverride!(targets, value as boolean | null);
      assertProviderMutationOwner(owner, 'active account changed after setting image input');
      deps.broadcastChanged();
      return readImageInputTargets(targets);
    });
  };
  registry.handle(MAKER_INVOKE.MODEL_IMAGE_INPUT_SET, async (event, input: unknown, value: unknown, ownerInput: unknown) => {
    assertTrustedProviderMutationSender(event);
    return modelSettingsSetImageInput(input, value, ownerInput);
  });

  const modelSettingsGetContext = async (input: unknown) => {
    const owner = captureProviderOwnerSession();
    const targets = parseContextTargets(input);
    const view = readContextTargets(targets);
    if (!targets[0]?.agentDeviceId && targets.length === 1 && targets[0]!.agent === 'codex') {
      const sessionId = (input as { sessionId?: unknown }).sessionId;
      if (sessionId !== undefined && (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 200)) {
        throwIpcError('INVALID_PARAMS', 'invalid context session id');
      }
      const codexContext = await deps.readCodexContextWindowInfo?.(targets[0]!, sessionId as string | undefined) ?? null;
      assertProviderMutationOwner(owner, 'active account changed during context read');
      return { ...view, codexContext };
    }
    return view;
  };
  registry.handle(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_GET, async (event, input: unknown) => {
    if (!deps.isRemoteContextRead?.()) assertTrustedProviderMutationSender(event);
    return modelSettingsGetContext(input);
  });

  const modelSettingsSetCompaction = async (input: unknown, pctInput: unknown, ownerInput: unknown) => {
      assertContextOwner(ownerInput);
      const targets = parseContextTargets(input);
      const isRemoteScope = Boolean(targets[0]?.agentDeviceId);
      if (
        pctInput !== null &&
        (typeof pctInput !== 'number' ||
          !Number.isInteger(pctInput) ||
          pctInput < MIN_MODEL_COMPACTION_PCT ||
          pctInput > MAX_MODEL_COMPACTION_PCT)
      ) {
        throwIpcError(
          'INVALID_PARAMS',
          `compaction percentage must be ${MIN_MODEL_COMPACTION_PCT}–${MAX_MODEL_COMPACTION_PCT} or null`,
        );
      }
      if (!deps.writeModelCompaction) throwIpcError('INTERNAL', 'model compaction settings unavailable');
      const ownerAtIngress = captureProviderOwnerSession();
      return withProviderConfigMutation(targets[0]!.providerId, () => enqueuePriceMutation(async () => {
        if (pctInput !== null && !isRemoteScope) for (const target of targets) await requirePriceTargetModel(target);
        assertProviderMutationOwner(ownerAtIngress, 'active account changed before setting compaction');
        await deps.writeModelCompaction!(targets, pctInput as number | null);
        assertProviderMutationOwner(ownerAtIngress, 'active account changed after setting compaction');
        deps.broadcastChanged();
        return readContextTargets(targets);
      }));
    };
  registry.handle(MAKER_INVOKE.MODEL_COMPACTION_SET, async (event, input: unknown, pctInput: unknown, ownerInput: unknown) => {
    assertTrustedProviderMutationSender(event);
    return modelSettingsSetCompaction(input, pctInput, ownerInput);
  });

  const rethrowContextLimitPressure = (error: unknown, owner: ReturnType<typeof captureProviderOwnerSession>) => {
    if (!isIpcError(error) || !isModelContextLimitPressureCode(error.code)) return;
    assertProviderMutationOwner(owner);
    throwIpcError(error.code, 'Model settings refresh requires context window confirmation');
  };

  const modelSettingsSetContext = async (targetInput: unknown, limitInput: unknown, ownerInput: unknown) => {
      assertContextOwner(ownerInput);
      const targets = parseContextTargets(targetInput);
      const target = targets[0]!;
      const isRemoteScope = Boolean(target.agentDeviceId);
      const { write } = requireContextLimitDeps();
      if (
        limitInput !== null &&
        (typeof limitInput !== 'number' || !Number.isSafeInteger(limitInput) || limitInput < 1_000 || limitInput > 100_000_000)
      ) {
        throwIpcError('INVALID_PARAMS', 'context limit must be a positive number or null');
      }
      const limit = limitInput as number | null;
      const ownerAtIngress = captureProviderOwnerSession();
      return withProviderConfigMutation(target.providerId, () =>
        enqueuePriceMutation(async () => {
          if (limit !== null && !isRemoteScope) for (const t of targets) await requirePriceTargetModel(t);
          if (limit !== null && !isRemoteScope) await deps.validateModelContextLimit?.(targets, limit);
          assertProviderMutationOwner(
            ownerAtIngress,
            'active account changed before persisting context limit override',
          );
          try {
            await write(targets, limit);
          } catch (err) {
            rethrowContextLimitPressure(err, ownerAtIngress);
            log.warn('model context limit persist failed', {
              providerId: target.providerId,
              agent: target.agent,
              modelId: target.modelId,
              error: err instanceof Error ? err.message : String(err),
            });
            throwIpcError('INTERNAL', 'failed to persist model context limit');
          }
          deps.broadcastChanged();
          return readContextTargets(targets);
        }),
      );
    };
  registry.handle(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_SET, async (event, targetInput: unknown, limitInput: unknown, ownerInput: unknown) => {
    assertTrustedProviderMutationSender(event);
    return modelSettingsSetContext(targetInput, limitInput, ownerInput);
  });

  const modelSettingsResetContext = async (input: unknown, ownerInput: unknown) => {
      assertContextOwner(ownerInput);
      const targets = parseContextTargets(input);
      const target = targets[0]!;
      const { write } = requireContextLimitDeps();
      const ownerAtIngress = captureProviderOwnerSession();
      return withProviderConfigMutation(target.providerId, () =>
        enqueuePriceMutation(async () => {
          assertProviderMutationOwner(
            ownerAtIngress,
            'active account changed before resetting context limit override',
          );
          try {
            await write(targets, null);
          } catch (err) {
            rethrowContextLimitPressure(err, ownerAtIngress);
            log.warn('model context limit reset failed', {
              providerId: target.providerId,
              agent: target.agent,
              modelId: target.modelId,
              error: err instanceof Error ? err.message : String(err),
            });
            throwIpcError('INTERNAL', 'failed to reset model context limit');
          }
          deps.broadcastChanged();
          return readContextTargets(targets);
        }),
      );
    };
  registry.handle(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_RESET, async (event, input: unknown, ownerInput: unknown) => {
    assertTrustedProviderMutationSender(event);
    return modelSettingsResetContext(input, ownerInput);
  });

  async function createProviderFromInput(
    event: unknown,
    input: unknown,
    keyInput?: unknown,
    optionsInput?: unknown,
    assertActionCurrent?: () => Promise<void>,
  ): Promise<CustomProviderUpdateResult> {
    assertTrustedProviderMutationSender(event);
    const v = validateCustomProviderConfig(input);
    if (!v.ok) throwIpcError(v.code, v.message);
    const keys = parseRuntimeKeys(keyInput);
    if (!keys) throwIpcError('INVALID_PARAMS', 'invalid provider runtime keys');
    const options = parseCustomProviderUpdateOptions(optionsInput, true);
    if (!options) throwIpcError('INVALID_PARAMS', 'invalid custom provider create options');
    return providerMutations.createCustomProvider(input as CustomProviderConfig, keys, options, assertActionCurrent);
  }
  registry.handle(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, (event, input, keys, options) =>
    createProviderFromInput(event, input, keys, options));
  mainProcessProviderCreate = (input, keys) => createProviderFromInput(MAIN_PROCESS_SENDER, input, keys);

  async function updateProviderFromInput(
    event: unknown,
    input: unknown,
    keyInput?: unknown,
    optionsInput?: unknown,
    resolveLatest?: (current: CustomProviderConfig) => CustomProviderConfig,
    assertActionCurrent?: () => Promise<void>,
  ): Promise<CustomProviderUpdateResult> {
    assertTrustedProviderMutationSender(event);
    const v = validateCustomProviderConfig(input, { allowLegacyXai: true });
    if (!v.ok) throwIpcError(v.code, v.message);
    const keys = parseRuntimeKeys(keyInput);
    if (!keys) throwIpcError('INVALID_PARAMS', 'invalid provider runtime keys');
    const options = parseCustomProviderUpdateOptions(optionsInput);
    if (!options) throwIpcError('INVALID_PARAMS', 'invalid custom provider update options');
    return providerMutations.updateCustomProvider(input as CustomProviderConfig, keys, options, resolveLatest, assertActionCurrent);
  }
  mainProcessProviderUpdate = (input, keys) => updateProviderFromInput(MAIN_PROCESS_SENDER, input, keys);
  deps.registerCloudCredentialReplacement?.(async (event, providerId, keys) => {
    assertTrustedProviderMutationSender(event);
    const id = storedCustomProviderId(requireProviderId(providerId));
    const current = await getCustomProvider(id);
    if (!current || current.auth?.method === 'oauth') throwIpcError('INVALID_PARAMS', 'API-key connection required');
    return updateProviderFromInput(event, current, keys, { source: 'manual-settings' }, latest => {
      if (latest.auth?.method === 'oauth') throwIpcError('INVALID_PARAMS', 'connection changed');
      return latest;
    });
  });
  registry.handle(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, (event, input, keys, options) =>
    updateProviderFromInput(event, input, keys, options),
  );

  const deleteProviderFromInput = async (event: unknown, providerId: unknown, ownerScope?: unknown, optionsInput?: unknown,
    assertActionCurrent?: () => Promise<void>, expectedConfig?: CustomProviderConfig): Promise<CustomProviderUpdateResult> => {
    assertTrustedProviderMutationSender(event);
    assertOptionalRequestedOwner(ownerScope);
    const options = parseCustomProviderUpdateOptions(optionsInput);
    if (!options) throwIpcError('INVALID_PARAMS', 'Invalid provider change options');
    if (typeof providerId !== 'string' || providerId.length === 0) {
      throwIpcError('INVALID_PARAMS', 'providerId required');
    }
    return providerMutations.deleteCustomProvider(providerId, options, assertActionCurrent, expectedConfig);
  };
  registry.handle(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, (event, providerId, ownerScope, options) =>
    deleteProviderFromInput(event, providerId, ownerScope, options));

  registry.handle(
    MAKER_INVOKE.PROVIDER_PRESETS_LIST,
    async () => ({ presets: deps.listPresets(), modelRegistry: deps.getModelCatalog().modelRegistry }),
  );

  if (deps.bailianQuotaConnection) registry.handle(MAKER_INVOKE.PROVIDER_BAILIAN_QUOTA_CONNECTION, async (event, input: unknown) => {
    if (deps.isTrustedSender?.(event) !== true) throwIpcError('PERMISSION_DENIED', 'local renderer required');
    assertTrustedProviderMutationSender(event);
    const data = input as { providerId?: unknown; action?: unknown; confirmationId?: unknown } | null;
    if (typeof data?.providerId !== 'string' || !data.providerId || data.providerId.length > 256 || (data.action !== 'connect' && data.action !== 'confirm' && data.action !== 'disconnect')) {
      throwIpcError('INVALID_PARAMS', 'invalid Bailian quota connection input');
    }
    if (data.action === 'confirm' && (typeof data.confirmationId !== 'string' || !/^[0-9a-f-]{36}$/.test(data.confirmationId))) {
      throwIpcError('INVALID_PARAMS', 'invalid Bailian quota confirmation');
    }
    const { providerId, action } = data;
    const owner = captureProviderOwnerSession();
    return runProviderQuotaAction(() => assertProviderMutationOwner(owner), deps.isTrustedSender?.(event) === true,
      () => deps.bailianQuotaConnection!(providerId, action, action === 'confirm' ? data.confirmationId as string : undefined));
  });

  if (deps.qianfanQuotaConnection) registry.handle(MAKER_INVOKE.PROVIDER_QIANFAN_QUOTA_CONNECTION, async (event, input: unknown) => {
    if (deps.isTrustedSender?.(event) !== true) throwIpcError('PERMISSION_DENIED', 'local renderer required');
    assertTrustedProviderMutationSender(event);
    const data = input as { providerId?: unknown; action?: unknown } | null;
    if (typeof data?.providerId !== 'string' || !data.providerId || data.providerId.length > 256 || (data.action !== 'connect' && data.action !== 'disconnect')) {
      throwIpcError('INVALID_PARAMS', 'invalid Qianfan quota connection input');
    }
    const { providerId, action } = data;
    const owner = captureProviderOwnerSession();
    return runProviderQuotaAction(() => assertProviderMutationOwner(owner), deps.isTrustedSender?.(event) === true,
      () => deps.qianfanQuotaConnection!(providerId, action));
  });

  registry.handle(MAKER_INVOKE.PROVIDER_ACCOUNT_USAGE, async (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    const parsed = parseAccountUsageInput(input);
    if (!parsed) throwIpcError('INVALID_PARAMS', 'invalid account-usage input');
    return deps.accountUsage(parsed, deps.isTrustedSender?.(event) === true);
  });

  const connectionTests = new Map<ProviderOAuthRendererSender, { id: string; controller: AbortController }>();
  const shouldWarnProbeKeyRead = createProbeDiagnosticThrottle();
  const warnProbeKeyReadFailure = (agent: AgentKind, code: string) => {
    const decision = shouldWarnProbeKeyRead(`probe-saved-key-check:${agent}:${code}`);
    if (!decision.emit) return;
    log.warn('read saved custom provider key for connection probe failed', {
      operation: 'provider-connection-probe',
      stage: 'probe-saved-key-check',
      agent,
      code,
      ...(decision.suppressed ? { suppressed: decision.suppressed } : {}),
    });
  };
  registry.handle(MAKER_INVOKE.PROVIDER_TEST_CONNECTION, async (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    const sender = providerOAuthRendererSender(event);
    const value = input as Record<string, unknown> | null;
    if (value?.kind === 'cancel') {
      if (!sender || typeof value.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value.requestId)) throwIpcError('INVALID_PARAMS', 'invalid test cancellation');
      const previous = connectionTests.get(sender);
      if (previous?.id === value.requestId) previous.controller.abort();
      return { ok: false, latencyMs: 0, decision: 'cancelled' };
    }
    const parsed = parseTestInput(input);
    if (!parsed) throwIpcError('INVALID_PARAMS', 'invalid test-connection input');
    if (parsed.kind === 'saved') assertProviderConfigStable(parsed.providerId);
    if (parsed.kind === 'adhoc' && parsed.savedProviderId) {
      assertProviderConfigStable(parsed.savedProviderId);
      let storedHeaders: Record<string, string> | null = null;
      try {
        const route = deps.readSavedProviderRoute(runtimeCustomProviderId(parsed.savedProviderId), parsed.spec.agent);
        if (route?.authMethod === 'apiKey' && parsed.spec.authMethod === 'apiKey'
            && route.baseUrl.trim() === parsed.spec.baseUrl.trim()
            && (route.modelsUrl?.trim() || '') === (parsed.savedModelsUrl ?? '')) {
          const snapshot = deps.readCustomProviderHeadersForMutation(
            storedCustomProviderId(parsed.savedProviderId),
            parsed.spec.agent,
          );
          storedHeaders = typeof snapshot === 'symbol' ? null : snapshot;
        }
      } catch {
        storedHeaders = null;
      }
      if (storedHeaders && typeof storedHeaders === 'object' && Object.keys(storedHeaders).length > 0) {
        let retainCredentialHeaders = false;
        if (!parsed.spec.apiKey?.trim()) {
          try {
            const savedKey = deps.readCustomProviderKeyForMutation(
              storedCustomProviderId(parsed.savedProviderId),
              parsed.spec.agent,
            );
            retainCredentialHeaders =
              savedKey === null || (typeof savedKey === 'string' && !savedKey.trim());
          } catch (error) {
            if (!(error instanceof Error && error.message === 'existing provider credential is unreadable')) {
              warnProbeKeyReadFailure(parsed.spec.agent, probeSavedKeyReadDiagnosticCode(error));
            }
            retainCredentialHeaders = false;
          }
        }
        const merged = mergeStoredProbeHeaders(storedHeaders, parsed.spec.headers, {
          retainCredentialHeaders,
        });
        if (merged) parsed.spec.headers = merged;
      }
    }
    if (!parsed.requestId) {
      const owner = captureProviderOwnerSession();
      try {
        const result = await deps.testConnection(parsed);
        if (!providerMutationOwnerMatches(owner)) return { ok: false, latencyMs: 0, decision: 'cancelled' };
        return result;
      }
      catch { throwIpcError('INVALID_PARAMS', 'invalid saved provider connection'); }
    }
    if (!sender) throwIpcError('INVALID_PARAMS', 'missing test owner');
    if (connectionTests.has(sender)) throwIpcError('PRECONDITION_FAILED', 'connection test already running');
    const controller = new AbortController();
    const operation = { id: parsed.requestId, controller };
    connectionTests.set(sender, operation);
    const owner = captureProviderOwnerSession();
    const abort = () => controller.abort();
    const offDestroyed = onceWebContentsEvent(sender, 'destroyed', abort);
    try {
      const result = await deps.testConnection(parsed, controller.signal);
      if (controller.signal.aborted || !providerMutationOwnerMatches(owner)) return { ok: false, latencyMs: 0, decision: 'cancelled' };
      return result;
    } catch {
      if (controller.signal.aborted) return { ok: false, latencyMs: 0, decision: 'cancelled' };
      throwIpcError('INVALID_PARAMS', 'invalid provider connection test');
    }
    finally {
      offDestroyed();
      if (connectionTests.get(sender) === operation) connectionTests.delete(sender);
    }
  });

  const detections = new Map<ProviderOAuthRendererSender, { id: string; controller: AbortController }>();
  registry.handle(MAKER_INVOKE.PROVIDER_DETECT, async (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    const sender = providerOAuthRendererSender(event);
    if (!sender || !input || typeof input !== 'object') throwIpcError('INVALID_PARAMS', 'invalid detection input');
    const value = input as Record<string, unknown>;
    if (typeof value.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value.requestId)) throwIpcError('INVALID_PARAMS', 'invalid detection id');
    const previous = detections.get(sender);
    if (value.cancel === true) {
      if (previous?.id === value.requestId) previous.controller.abort();
      return { candidates: [], reason: 'insufficient_evidence' };
    }
    const parsed = parseModelsFetchInput(value);
    if (!parsed || parsed.savedProviderId || parsed.authMethod === 'oauth' || parsed.baseUrl.length > 4096
      || (parsed.apiKey?.length ?? 0) > 16384 || Object.entries(parsed.headers ?? {}).some(([k,v]) => k.length > 256 || v.length > 16384)
      || Object.keys(parsed.headers ?? {}).length > 64) throwIpcError('INVALID_PARAMS', 'invalid detection input');
    previous?.controller.abort();
    const controller = new AbortController();
    const operation = { id: value.requestId, controller };
    detections.set(sender, operation);
    const owner = captureProviderOwnerSession();
    const abort = () => controller.abort();
    const offDestroyed = onceWebContentsEvent(sender, 'destroyed', abort);
    try {
      const result = await deps.detectProvider?.(parsed, controller.signal);
      if (controller.signal.aborted || !providerMutationOwnerMatches(owner)) return { candidates: [], reason: 'insufficient_evidence' };
      return result ?? { candidates: [], reason: 'insufficient_evidence' };
    } finally {
      offDestroyed();
      if (detections.get(sender) === operation) detections.delete(sender);
    }
  });

  const fetchModelsFromInput = async (event: unknown, input: unknown): Promise<ProviderModelsFetchResult> => {
    assertTrustedProviderMutationSender(event);
    const parsed = parseModelsFetchInput(input);
    if (!parsed) throwIpcError('INVALID_PARAMS', 'invalid models-fetch input');
    if (parsed.savedProviderId) assertProviderConfigStable(parsed.savedProviderId);
    let allowGlmProbe = !parsed.savedProviderId && (!parsed.catalogPresetId || parsed.catalogPresetId === 'zhipu-glm-cn');
    if (parsed.savedProviderId) {
      let savedRoute: { baseUrl: string; modelsUrl: string | null; catalogPresetId?: string } | null = null;
      try {
        savedRoute = deps.readSavedProviderRoute(parsed.savedProviderId, parsed.agent);
      } catch {
        savedRoute = null;
      }
      if (savedRoute) {
        parsed.catalogPresetId = savedRoute.catalogPresetId;
        allowGlmProbe = !savedRoute.catalogPresetId || savedRoute.catalogPresetId === 'zhipu-glm-cn';
        parsed.baseUrl = savedRoute.baseUrl;
        parsed.modelsUrl = savedRoute.modelsUrl;
        let storedHeaders: Record<string, string> | null = null;
        try {
          const snapshot = deps.readCustomProviderHeadersForMutation(
            parsed.savedProviderId,
            parsed.agent,
          );
          storedHeaders = typeof snapshot === 'symbol' ? null : snapshot;
        } catch {
          storedHeaders = null;
        }
        if (storedHeaders && Object.keys(storedHeaders).length > 0) {
          parsed.headers = { ...storedHeaders, ...parsed.headers };
        }
      }
    }
    const owner = captureProviderOwnerSession();
    const id = parsed.savedProviderId ? storedCustomProviderId(parsed.savedProviderId) : null;
    const requestKey = `${id ?? parsed.baseUrl}::${parsed.agent}`;
    const configGeneration = id ? modelSourceConfigGenerations.get(id) : undefined;
    const { revision, current } = captureProviderDiscovery(modelDiscoveryRequests, requestKey,
      () => providerMutationOwnerMatches(owner), () => id ? getProviderRouteCredentialRevision(id) : 0,
      () => id ? modelSourceConfigGenerations.get(id) : undefined);
    if (allowGlmProbe && parsed.authMethod === 'apiKey' && parsed.apiKey?.trim() && (isGlmApiBase(parsed.baseUrl) || isGlmPresetRoute(parsed.baseUrl, parsed.catalogPresetId))) {
      const headers = realtimeHeaders(parsed.apiKey.trim(), parsed.catalogPresetId === 'zhipu-glm-cn' ? undefined : parsed.headers);
      const batch = parsed.refreshBatch ? JSON.stringify([owner, id, revision, parsed.refreshBatch]) : undefined;
      parsed.probeGlmFlash = () => current() ? probeGlmFlash(headers, current, batch) : Promise.resolve('unknown');
    }
    if (id) providerMutations.invalidateListing(id, parsed.agent);
    let result = await deps.fetchModels(parsed);
    if (!current()) return { ok: false, code: 'UNKNOWN', detail: MODEL_DISCOVERY_CONTEXT_CHANGED };
    const knownGateway = id && (deps.getModelCatalog().providers ?? []).some(provider =>
      provider.id === runtimeCustomProviderId(id) && Object.values(provider.models).some(models =>
        models?.some(model => model.opaqueModelId || model.discoveredSource)));
    if (knownGateway && result.ok && result.models && !result.models.some(model => model.discoverySnapshotId)) {
      const request = buildModelsFetchRequest(parsed);
      result = { ...result, models: issueModelSourceSnapshot(
        result.models.map(model => ({ ...model, opaqueModelId: true as const })), parsed.agent,
        modelSourceRequestSignature(request.url, request.init), true) };
    }
    if (!current() || (id && providerConfigMutationCounts.has(id))) return { ok: false, code: 'UNKNOWN', detail: MODEL_DISCOVERY_CONTEXT_CHANGED };
    if (id && !result.ok) {
      log.warn('saved provider model refresh failed', {
        agent: parsed.agent,
        code: result.code ?? 'UNKNOWN',
        ...(result.status !== undefined ? { status: result.status } : {}),
      });
    }
    bindModelSourceSnapshot(result.models, id ?? undefined, current);
    return id && result.ok
      ? { ...result, listingReceipt: issueListingReceipt(id, parsed.agent, revision, configGeneration, {
        complete: isCompleteModelListing(result), ids: new Set(result.models?.map(model => model.id)),
      }) }
      : result;
  };
  registry.handle(MAKER_INVOKE.PROVIDER_MODELS_FETCH, fetchModelsFromInput);

  registry.handle(MAKER_INVOKE.PROVIDER_LOCAL_CLI_SCAN, async event => {
    try {
      return { detections: await deps.scanLocalCli(deps.isTrustedSender?.(event) === true) };
    } catch {
      return { detections: [] as LocalCliDetection[] };
    }
  });

  registry.handle(MAKER_INVOKE.PROVIDER_MODELS_REDISCOVER, async (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    return modelRefresh.rediscover(input);
  });

  function requireProviderId(input: unknown): string {
    if (typeof input !== 'string' || input.length === 0) {
      throwIpcError('INVALID_PARAMS', 'providerId required');
    }
    return input;
  }
  registry.handle(
    MAKER_INVOKE.PROVIDER_OAUTH_LOGIN,
    async (event, providerId: unknown, rawOptions?: unknown) => {
      assertTrustedProviderMutationSender(event);
      const id = requireProviderId(providerId);
      if (deps.isOrganizationManagedProviderId(id)) {
        throwIpcError('PERMISSION_DENIED', 'Enterprise connections are managed by your organization');
      }
      const { ownerId, method } = requireProviderOAuthLoginOptions(rawOptions);
      const sender = providerOAuthRendererSender(event);
      const management = cloudManagementExecution();
      if (method === 'local' && (id !== PI_GOOGLE_AI_ULTRA_PROVIDER || !ownerId || !sender || management))
        throwIpcError('PERMISSION_DENIED', 'Local Pi sign-in requires its initiating window');
      if (method === 'device' && !ownerId && !management)
        throwIpcError('INVALID_PARAMS', 'device login requires an initiating window');
      if (ownerId && !sender) {
        throwIpcError('INVALID_PARAMS', 'ownerId requires an Electron sender');
      }
      if (ownerId && providerOAuthOwners.has(ownerId)) {
        throwIpcError('INVALID_PARAMS', 'ownerId is already bound to another OAuth operation');
      }
      if (providerConfigMutationCounts.has(id)) {
        return { ok: false, reason: 'provider_update_in_progress' };
      }
      const ownerAtIngress = captureProviderOwnerSession();
      const finishRouteMutation = deps.beginRouteMutation(id);
      const generation = beginOAuthMutation(id);
      const isCurrent = () => isOAuthMutationCurrent(id, generation) && providerMutationOwnerMatches(ownerAtIngress);
      let owner: ProviderOAuthOwner | null = null;
      let codexHostPrepared = false;
      try {
        if (ownerId && sender) {
          owner = registerProviderOAuthOwner(id, generation, sender, ownerId, () => providerMutationOwnerMatches(ownerAtIngress));
        }
        const preparation = await prepareCodexCustomProviderChange(
          deps.hasAppliedCodexCustomProviderImageGeneration?.(id) === true,
          {},
          ownerAtIngress,
        );
        codexHostPrepared = preparation.prepared;
        if (!isCurrent()) return { ok: false, reason: 'login_cancelled' };
        const result = await deps.oauthLogin(id, isCurrent, (url) => {
          if (!ownerId || !sender || !isCurrent()) return;
          try {
            sender.send?.(MAKER_PUSH.PROVIDER_OAUTH_PROGRESS, {
              providerId: id, ownerId, phase: 'browser-url', url,
            });
          } catch { }
        }, method, (code) => {
          if (management && isCurrent()) presentManagementDeviceCode(code);
          if (!ownerId || !sender || !isCurrent()) return;
          try {
            sender.send?.(MAKER_PUSH.PROVIDER_OAUTH_PROGRESS, {
              providerId: id, phase: 'device-code', ...code,
            });
          } catch { }
        });
        if (isCurrent()) {
          if (result.ok) {
            if (result.commitAccountCapabilities) {
              acceptingOAuthGenerations.add(generation);
              let committed = false;
              try { committed = await result.commitAccountCapabilities(); } catch { }
              if (!committed || !isCurrent()) {
                if (!result.rollbackCredentials?.()) {
                  finishRouteMutation.commit?.();
                  throwIpcError('INTERNAL', 'failed to restore credentials after account capability update');
                }
                return { ok: false, reason: 'login_cancelled' };
              }
            }
            finishRouteMutation.commit?.();
            await clearCredentialModelSources(id, isCurrent);
            try {
              await result.afterCommit?.();
            } catch {
              log.warn('provider presentation refresh failed after committed OAuth login');
            }
            if (codexHostPrepared) {
              if (!deps.finalizeCodexCustomProviderHostChange) {
                throwIpcError('INTERNAL', 'local Codex Host reload is unavailable');
              }
              await deps.finalizeCodexCustomProviderHostChange();
            }
          }
          if (!providerMutationOwnerMatches(ownerAtIngress)) return { ok: false, reason: 'login_cancelled' };
          return { ok: result.ok, ...(result.reason ? { reason: result.reason } : {}) };
        }
        if (result.ok && result.rollbackCredentials && !result.rollbackCredentials()) {
          finishRouteMutation.commit?.();
          throwIpcError('INTERNAL', 'failed to remove credentials from cancelled OAuth login');
        }
        return { ok: false, reason: 'login_cancelled' };
      } catch (err) {
        if (isIpcError(err)) throw err;
        throwIpcError('INVALID_PARAMS', err instanceof Error ? err.message : String(err));
      } finally {
        acceptingOAuthGenerations.delete(generation);
        if (codexHostPrepared) deps.cancelCodexCustomProviderHostChange?.();
        if (ownerId && owner) removeProviderOAuthOwner(ownerId, sender ?? undefined, owner);
        finishOAuthMutation(id, generation);
        finishRouteMutation();
      }
    },
  );
  registry.handle(MAKER_INVOKE.PROVIDER_CUSTOM_DISCONNECT, async (event, providerId: unknown, ownerScope?: unknown, optionsInput?: unknown) => {
    assertTrustedProviderMutationSender(event);
    assertOptionalRequestedOwner(ownerScope);
    const options = parseCustomProviderUpdateOptions(optionsInput);
    if (!options) throwIpcError('INVALID_PARAMS', 'Invalid provider change options');
    const id = storedCustomProviderId(requireProviderId(providerId));
    return providerMutations.disconnectCustomProvider(id, options);
  });
  registry.handle(MAKER_INVOKE.PROVIDER_OAUTH_LOGOUT, async (event, providerId: unknown, ownerScope?: unknown, optionsInput?: unknown) => {
    assertTrustedProviderMutationSender(event);
    assertOptionalRequestedOwner(ownerScope);
    const options = parseCustomProviderUpdateOptions(optionsInput);
    if (!options) throwIpcError('INVALID_PARAMS', 'Invalid provider change options');
    const id = requireProviderId(providerId);
    if (deps.isOrganizationManagedProviderId(id)) {
      throwIpcError('PERMISSION_DENIED', 'Enterprise connections are managed by your organization');
    }
    const ownerAtIngress = captureProviderOwnerSession();
    let generation: symbol | null = null;
    try {
      return await withProviderConfigMutation(id, async (commitRouteMutation) => {
        let codexHostPrepared = false;
        try {
          const preparation = await prepareCodexCustomProviderChange(
            deps.hasAppliedCodexCustomProviderImageGeneration?.(id) === true,
            options,
            ownerAtIngress,
          );
          if (preparation.confirmation) return preparation.confirmation;
          generation = beginOAuthMutation(id);
          codexHostPrepared = preparation.prepared;
          deps.oauthCancel(id);
          try {
            await deps.oauthLogout(id);
          } catch (err) {
            commitRouteMutation();
            if (codexHostPrepared) {
              if (!deps.finalizeCodexCustomProviderHostChange) {
                throwIpcError('INTERNAL', 'local Codex Host reload is unavailable');
              }
              await deps.finalizeCodexCustomProviderHostChange();
              codexHostPrepared = false;
            }
            throw err;
          }
          await clearCredentialModelSources(id, () => providerMutationOwnerMatches(ownerAtIngress));
          await afterChange(codexHostPrepared, commitRouteMutation);
          return { ok: true };
        } catch (err) {
          throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
        } finally {
          if (codexHostPrepared) deps.cancelCodexCustomProviderHostChange?.();
        }
      });
    } finally {
      if (generation !== null) finishOAuthMutation(id, generation);
    }
  });
  registry.handle(
    MAKER_INVOKE.PROVIDER_OAUTH_CANCEL,
    async (event, providerId: unknown, rawOptions?: unknown) => {
      assertTrustedProviderMutationSender(event);
      const id = requireProviderId(providerId);
      const { releaseOwner, ownerId } = requireProviderOAuthCancelOptions(rawOptions);
      if (releaseOwner) {
        const sender = providerOAuthRendererSender(event);
        if (!sender) {
          throwIpcError('INVALID_PARAMS', 'owner release requires an Electron sender');
        }
        const expectedOwner = providerOAuthOwners.get(ownerId!);
        if (!expectedOwner || expectedOwner.sender !== sender || expectedOwner.providerId !== id) {
          return { ok: true };
        }
        const owner = removeProviderOAuthOwner(ownerId!, sender, expectedOwner);
        if (owner) cancelOwnedProviderOAuth(owner);
        return { ok: true };
      }
      const currentGeneration = oauthMutationGeneration.get(id);
      if (currentGeneration && acceptingOAuthGenerations.has(currentGeneration)) return { ok: true };
      clearProviderOAuthOwners(id);
      const generation = beginOAuthMutation(id);
      try {
        deps.oauthCancel(id);
        return { ok: true };
      } finally {
        finishOAuthMutation(id, generation);
      }
    },
  );
  return { readContextLimits: deps.readModelContextLimits ?? (() => ({})), list: modelSettingsList, presentation: modelSettingsPresentation, order: modelSettingsOrder, visibility: modelSettingsVisibility, getPrice: modelSettingsGetPrice, setPrice: modelSettingsSetPrice, resetPrice: modelSettingsResetPrice, getImageInput: modelSettingsGetImageInput, setImageInput: modelSettingsSetImageInput, setReasoning: modelSettingsSetReasoning, getContext: modelSettingsGetContext, setCompaction: modelSettingsSetCompaction, setContext: modelSettingsSetContext, resetContext: modelSettingsResetContext, rediscover: modelRefresh.rediscover,
    broadcastChanged: () => deps.broadcastChanged(),
    owner: () => { const owner = captureProviderOwnerSession(); return { dataOwnerId: owner?.dataOwnerId ?? null, ownerGeneration: owner?.generation ?? 0 }; },
    connections: {
      presets: () => deps.listPresets(),
      get: (id: string) => getCustomProvider(storedCustomProviderId(id)),
      checkHostChange: (next: CustomProviderConfig | null, previous: CustomProviderConfig | null, keysChanged = false) => {
        const before = previous ? deps.codexCustomProviderConfigSignature?.(previous) ?? '' : '';
        const after = next ? deps.codexCustomProviderConfigSignature?.(next) ?? '' : '';
        return (before !== after || (keysChanged && !!(before || after)))
          ? deps.listBusyLocalCodexSessionIds?.().length ?? 0 : 0;
      },
      create: (config: CustomProviderConfig, keys: RuntimeKeys, guard: () => Promise<void>, interrupt = false) =>
        createProviderFromInput(MAIN_PROCESS_SENDER, config, keys,
          { source: 'manual-settings', ...(interrupt ? { codexImageGenerationRestartPolicy: 'interrupt' } : {}) }, guard),
      update: (config: CustomProviderConfig, keys: RuntimeKeys, guard: () => Promise<void>,
        resolveLatest: (current: CustomProviderConfig) => CustomProviderConfig, interrupt = false) =>
        updateProviderFromInput(MAIN_PROCESS_SENDER, config, keys,
          { source: 'manual-settings', ...(interrupt ? { codexImageGenerationRestartPolicy: 'interrupt' } : {}) }, resolveLatest, guard),
      remove: (config: CustomProviderConfig, guard: () => Promise<void>, interrupt = false) =>
        deleteProviderFromInput(MAIN_PROCESS_SENDER, config.id, undefined,
          { source: 'manual-settings', ...(interrupt ? { codexImageGenerationRestartPolicy: 'interrupt' } : {}) }, guard, config),
      async fetch(config: CustomProviderConfig, agent: AgentKind) {
        assertProviderConfigStable(config.id);
        const runtime = config.runtimes[agent];
        if (!runtime) throwIpcError('INVALID_PARAMS', 'runtime unavailable');
        const key = deps.readCustomProviderKeyForMutation(config.id, agent);
        if (typeof key === 'symbol') throwIpcError('PRECONDITION_FAILED', 'credential unavailable');
        return fetchModelsFromInput(MAIN_PROCESS_SENDER, {
          agent, savedProviderId: config.id, baseUrl: runtime.baseUrl, modelsUrl: runtime.modelsUrl,
          wireProtocol: runtime.wireProtocol, authMethod: config.auth?.method ?? 'apiKey', apiKey: key,
        });
      },
      test: (providerId: string, agent: AgentKind) => {
        assertProviderConfigStable(providerId);
        return deps.testConnection({ kind: 'saved', providerId, agent });
      },
    },
  };

}
