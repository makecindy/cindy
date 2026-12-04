import { clearGlmFlashDiscovery, GLM_REALTIME_FLASH, hasGlmFlashDiscovery, isGlmApiBase, isGlmPresetRoute } from '../../shared/glmRealtimeDiscovery.js';
import { createGlmFlashProbeBatch } from '../voice-conversation/glmFlashProbe.js';
import { realtimeHeaders } from '../voice-conversation/realtimeProtocol.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import type { ProviderListOptions } from '../maker-host/provider-service.js';
import type { ProviderPickerVisibilityScope } from '../maker-host/model-visibility-mirror.js';
import { isGeminiChatEndpoint } from '../../shared/geminiApiConnection.js';
import { bindGeminiImageConnection, geminiImageConnectionId } from '../maker-host/gemini-image-connection.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { remoteProviderDisableKey } from '@cindy/model-providers';
import { withoutProviderHeaderCredentials } from '../maker-host/provider-public-view.js';
import { withAvailabilityPolicyMutation } from '../device-link/providerShareAvailabilityPolicy.js';
import { bindModelSourceSnapshot, acceptsModelSourceSnapshot, modelSourceRequestSignature, issueModelSourceSnapshot } from '../maker-host/model-source-snapshots.js';
import { buildModelsFetchRequest } from '../maker-host/provider-model-fetch.js';
import { randomUUID } from 'node:crypto';
import { getProviderRouteCredentialRevision } from '../maker-host/provider-route.js';
import { appendSpeechModels, missingSpeechReference } from '../../shared/speechProviderSetup.js';
import { cloudManagementExecution } from '../host-settings/managementCalls.js';
import { presentManagementDeviceCode } from '../host-settings/managementAuthorization.js';
import { isProviderConnectionIcon, isProviderConnectionImage } from '@cindy/model-providers/branding';
import { readProviderConnectionIcons, readProviderPresentation, setProviderConnectionIcon, setProviderPresentation, retainProviderPresentationAfterAuthChange } from '../maker-host/provider-presentation-store.js';
import type { DeploymentDetectionResult } from '../../shared/providerDetection.js';
import { pruneProviderGroupBindings } from '../provider-group/bindings.desktop.js';
import { writeProviderGroup } from '../provider-group/store.js';
import { ModelCatalogOverrideLossError } from '../maker-host/model-catalog-override-store.js';
/**
 * provider:* IPC handlers。
 *
 *   - PROVIDER_LIST（只读：目录元数据 + 各供应商实时连接状态）。
 *   - PROVIDER_CUSTOM_CREATE / UPDATE / DELETE（自定义供应商配置 + API key CRUD）。
 *
 * 内置三家（Anthropic / OpenAI / XD）的「连接 / 断开」**复用各 agent 已有的鉴权通道**，不另立通道。
 * 自定义供应商用 CRUD 替代连接/断开。
 *
 * create / update / delete 的密钥与配置在同一 provider mutation queue 内暂存 / 回滚，
 * 避免多个窗口并发编辑时出现“配置 A + 密钥 B”或旧回滚覆盖新写入。
 *
 * 副作用（CRUD 成功后刷新 active-catalog + 广播 PROVIDER_CHANGED）经 deps 注入，
 * handler body 可脱 Electron 用 IpcHarness + 内存 db 直接 invoke 单测（规则 14）。
 */

import type { CodexContextWindowInfo } from '@cindy/maker-core';
import {
  PI_MODEL_APIS,
  mergeDiscoveredRuntimeModels,
  isByokProviderId,
  isLoopbackProviderUrl,
  isProviderRequestPath,
  runtimeCustomProviderId,
  storedCustomProviderId,
  type AgentKind,
  type Catalog,
  type CustomProviderConfig,
  type Effort,
  type ProviderModelDiscoveryFailure,
  type ProviderPreset,
  type ProviderView,
} from '@cindy/model-providers';

import type { LocalCliDetection } from '../../shared/localCliDetect.js';
import { MANAGED_OLLAMA_PROVIDER_ID, isManagedSidecarProviderId } from '../../shared/localModelRuntime.js';
import type {
  CodexImageGenerationRestartPolicy,
  CustomProviderUpdateOptions,
  CustomProviderUpdateResult,
} from '../../shared/customProviderUpdate.js';
import { notifyManagedOllamaRemoved } from '../local-model-runtime/ipc.js';
import { stopManagedLlamaCppService } from '../local-model-runtime/llamaCppService.js';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../../shared/llamaCpp.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import type {
  ModelPriceOverrideDesiredQuote,
  ModelPriceOverrideTarget,
  ModelPriceOverrideView,
} from '../../shared/modelPriceOverride.js';
import type { ModelCatalogThinkingView } from '../../shared/modelCatalogThinking.js';
import type { MoneyCurrency } from '../../shared/regionalMoney.js';
import {
  MAX_MODEL_COMPACTION_PCT,
  MIN_MODEL_COMPACTION_PCT,
} from '../../shared/modelContextLimit.js';
import {
  MAX_PROVIDER_ORDER_ID_LENGTH,
  MAX_PROVIDER_ORDER_ITEMS,
} from '../../shared/providerOrder.js';
import {
  BUILTIN_REFRESHABLE_PROVIDER_IDS,
  isBuiltinRefreshableProviderId,
  isProviderModelAutoRefreshRendererTrigger,
  PROVIDER_MODEL_AUTO_REFRESH_RENDERER_TRIGGERS,
  type BuiltinRefreshableProviderId,
  type ProviderModelAutoRefreshRendererTrigger,
  type ProviderModelAutoRefreshResult,
  type ProviderModelRefreshResult,
} from '../../shared/providerModelRefresh.js';

import { createLogger } from '../logger.js';
import type { UnrecoverableProviderCredential } from '../secrets/providerSecretStore.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  createCustomProvider,
  customProviderExists,
  deleteCustomProvider,
  getCustomProvider,
  listCustomProviders,
  removeConfirmedWithdrawnModels,
  updateCustomProvider,
  updateCustomProviderIfUnchanged,
  validateCustomProviderConfig,
} from '../maker-host/custom-provider-store.js';
import {
  CUSTOM_PROVIDER_RUNTIME_AGENTS,
  splitCustomProviderHeaders,
  type CustomProviderHeaderSecrets,
} from '../maker-host/custom-provider-header-secrets.js';
import type {
  ProviderProbeSpec,
  ProviderTestInput,
  ProviderTestResult,
} from '../maker-host/provider-diagnostics.js';
import {
  beginProviderImportConfirm,
  assertProviderImportModels,
  importKeysForCurrentConfig,
  cancelProviderImport,
  finishProviderImportConfirm,
  previewProviderImport,
  createProviderImportDraftsFromFile,
  createLocalProviderImport,
  editLocalProviderImport,
  isLocalProviderImport,
  needsLocalProviderDestinationConsent,
  checkLocalProviderImportSource,
  localProviderImportDraft,
  equivalentLocalProvider,
  completeEquivalentLocalImport,
  localProviderImportItem,
} from '../provider-import/providerImport.js';
import { localSourceContext, readLocalProviderSource, SOURCE_IDS, type LocalSourceContext } from '../provider-import/local/sources.js';
import type { LocalProviderImportScan, LocalProviderImportItem } from '../../shared/localProviderImport.js';
import { readProviderImportFile } from '../provider-import/providerImportFile.js';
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

const log = createLogger('maker-ipc:provider');

const VALID_AGENTS: readonly string[] = ['claude-code', 'codex', 'pi'];
const LOCAL_DESTINATION_RETRY_DELAY_MS = 5_000;
const VALID_ADHOC_AUTH_METHODS: readonly string[] = ['apiKey', 'oauth', 'none'];
const PROVIDER_OAUTH_OWNER_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
type RuntimeKeys = Partial<Record<AgentKind, string>>;

type ProviderOAuthRendererSender = {
  readonly id: number;
  send?: (channel: string, payload: unknown) => void;
  once?: (event: 'destroyed', listener: () => void) => unknown;
  removeListener?: (event: 'destroyed', listener: () => void) => unknown;
};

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
  method?: 'browser' | 'device';
} {
  if (value === undefined) return {};
  const options = providerOAuthOptions(value);
  if (options.method !== undefined && options.method !== 'browser' && options.method !== 'device')
    throwIpcError('INVALID_PARAMS', 'method must be browser or device');
  return {
    ownerId: requireProviderOAuthOwnerId(options.ownerId),
    method: options.method as 'browser' | 'device' | undefined,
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

function parseRuntimeKeys(input: unknown): RuntimeKeys | null {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.some(([agent, value]) => !VALID_AGENTS.includes(agent) || typeof value !== 'string'))
    return null;
  return Object.fromEntries(entries) as RuntimeKeys;
}

function parseCustomProviderUpdateOptions(input: unknown, creating = false): CustomProviderUpdateOptions | null {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  if ('bindGeminiImages' in input) {
    return creating && Object.keys(input).length === 1 && input.bindGeminiImages === true ? { bindGeminiImages: true } : null;
  }
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.some(([key]) => key !== 'source' && key !== 'codexImageGenerationRestartPolicy' && key !== 'appendSpeechModelsOnly' && key !== 'appendRealtimeModelsOnly' && key !== 'speechReferenceRefreshAgents' && key !== 'removeWithdrawnModels' && key !== 'listingReceipts'))
    return null;
  const source = (input as Record<string, unknown>).source;
  if (source !== undefined && source !== 'manual-settings') return null;
  const policy = (input as Record<string, unknown>).codexImageGenerationRestartPolicy;
  const append = (input as Record<string, unknown>).appendSpeechModelsOnly;
  const realtime = (input as Record<string, unknown>).appendRealtimeModelsOnly;
  const refreshAgents = (input as Record<string, unknown>).speechReferenceRefreshAgents;
  if (refreshAgents !== undefined && (!Array.isArray(refreshAgents) ||
    refreshAgents.length === 0 || refreshAgents.length > VALID_AGENTS.length ||
    refreshAgents.some(agent => !VALID_AGENTS.includes(agent)) ||
    new Set(refreshAgents).size !== refreshAgents.length)) return null;
  if (append !== undefined && append !== true) return null;
  if (realtime !== undefined && realtime !== true) return null;
  if (realtime && entries.length !== 1) return null;
  if (policy !== undefined && policy !== 'interrupt') return null;
  if (append && (source || policy || refreshAgents)) return null;
  const withdrawn = (input as Record<string, unknown>).removeWithdrawnModels;
  if (withdrawn !== undefined && (!Array.isArray(withdrawn) || withdrawn.length === 0 || withdrawn.length > 8192
    || withdrawn.some(target => !target || typeof target !== 'object' || Array.isArray(target)
      || Object.keys(target).some(key => key !== 'agent' && key !== 'modelId')
      || !VALID_AGENTS.includes((target as { agent?: unknown }).agent as AgentKind)
      || typeof (target as { modelId?: unknown }).modelId !== 'string'
      || !(target as { modelId: string }).modelId))) return null;
  // Any ID the store can persist must be removable; bound the payload as a whole instead.
  if (withdrawn && (withdrawn as { modelId: string }[]).reduce((sum, target) => sum + target.modelId.length, 0) > 4_000_000) return null;
  if (withdrawn && (append || refreshAgents)) return null;
  const receipts = (input as Record<string, unknown>).listingReceipts;
  if (receipts !== undefined && (!receipts || typeof receipts !== 'object' || Array.isArray(receipts)
    || Object.entries(receipts).some(([agent, value]) => !VALID_AGENTS.includes(agent as AgentKind)
      || typeof value !== 'string' || !value || value.length > 128))) return null;
  return {
    ...(source === 'manual-settings' ? { source } : {}),
    ...(policy ? { codexImageGenerationRestartPolicy: policy } : {}),
    ...(append ? { appendSpeechModelsOnly: true as const } : {}),
    ...(realtime ? { appendRealtimeModelsOnly: true as const } : {}),
    ...(refreshAgents ? { speechReferenceRefreshAgents: refreshAgents as AgentKind[] } : {}),
    ...(withdrawn ? { removeWithdrawnModels: (withdrawn as { agent: AgentKind; modelId: string }[])
      .map(({ agent, modelId }) => ({ agent, modelId })) } : {}),
    ...(receipts ? { listingReceipts: { ...(receipts as Partial<Record<AgentKind, string>>) } } : {}),
  };
}

function sortedStringRecord(
  value: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!value) return undefined;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
}

function oauthDescriptorSignature(config: CustomProviderConfig | null): string | null {
  if (config?.auth?.method !== 'oauth') return null;
  if (config.auth.native) return `native:${config.auth.native}`;
  const oauth = config.auth.oauth;
  const common = {
    tokenUrl: oauth.tokenUrl,
    clientId: oauth.clientId,
    scopes: oauth.scopes,
    modelsDiscoveryUrl: oauth.modelsDiscoveryUrl,
  };
  return oauth.flow === 'device-code'
    ? JSON.stringify({
        ...common,
        flow: 'device-code',
        deviceAuthorizationUrl: oauth.deviceAuthorizationUrl,
        extraDeviceParams: sortedStringRecord(oauth.extraDeviceParams),
      })
    : JSON.stringify({
        ...common,
        flow: 'authorization-code',
        authorizeUrl: oauth.authorizeUrl,
        redirectPort: oauth.redirectPort,
        extraAuthParams: sortedStringRecord(oauth.extraAuthParams),
      });
}

function oauthRuntimeEndpointSignature(config: CustomProviderConfig | null): string | null {
  if (config?.auth?.method !== 'oauth') return null;
  return JSON.stringify((['claude-code', 'codex', 'pi'] as const).map((agent) => {
    const runtime = config.runtimes?.[agent];
    return { agent, baseUrl: runtime?.baseUrl ?? null, modelsUrl: runtime?.modelsUrl ?? null };
  }));
}


export interface ProviderHandlerDeps {
  /** Test seam: production reads known locations on this desktop, never renderer paths. */
  localProviderSourceContext?: () => LocalSourceContext;
  registerCloudCredentialReplacement?(handler: import('./ipcHandlerRegistry.js').IpcHandler): void;
  /**
   * 当前供应商视图（含实时连接状态）；见 createDesktopProviderService。
   *
   * `allowSideEffects` 控制是否允许顺带做本机绑定自愈与随之而来的清单拉取。这条通道同时
   * 服务 device-link（合成 event）与可能不受信的渲染上下文，所以默认纯读，只有确认 sender
   * 是本机主页面时才放行副作用（PR #548 review）。
   */
  listProviders(opts?: Partial<ProviderListOptions>): Promise<ProviderView[]>;
  /** Synchronous catalog ownership check; injected to keep this IPC module free of Host cycles. */
  isOrganizationManagedProviderId(providerId: string): boolean;
  /**
   * 「模型显示/隐藏」override 快照(renderer → main 镜像,生产 = getModelVisibilityMirrorSnapshot)。
   * PROVIDER_LIST 附带回传,供 device-link 控制端(手机)按被控端用户开关过滤模型列表;
   * key = `${agent}:${providerId}:${modelId}`,与 renderer modelVisibilityPrefs.keyOf 一致。
   */
  getModelVisibilityOverrides(providers: readonly ProviderView[], trusted: boolean, pickerScope?: ProviderPickerVisibilityScope): Record<string, boolean> | Promise<Record<string, boolean>>;
  /** CRUD 成功后重算 active-catalog（生产 = refreshCustomProvidersIntoCatalog）。 */
  refreshCatalog(): Promise<void>;
  /**
   * 配置、secret 与 active catalog 切换期间暂停该 provider 的新请求；返回幂等 release。
   * 生产 = beginProviderRouteMutation。
   */
  beginRouteMutation(providerId: string): (() => void) & { commit?: () => void };
  /** CRUD 成功后广播变更（生产 = 向所有窗口 send PROVIDER_CHANGED）。 */
  broadcastChanged(): void;
  /**
   * 自定义供应商删除后立即让供应商组转分享同步；删除组配置本身是异步落盘，不能等下一轮轮询。
   * 生产接线为 providerGroupReshare.kick，单测可注入内存桩。
   */
  kickProviderGroupReshare?(reason: string): void;
  /** Non-sensitive spawn-config signature for one custom Provider config. */
  codexCustomProviderConfigSignature?(config: CustomProviderConfig): string;
  /** Force-retire the shared local Codex Host and hold its change guard before mutation. */
  prepareCodexCustomProviderHostChange?(): Promise<void>;
  retireCodexAccount?(providerId: string): Promise<void>;
  /** Release the prepared Host guard after catalog/credential mutation commits. */
  finalizeCodexCustomProviderHostChange?(): Promise<void>;
  /** Release a prepared Host guard when persistence fails. */
  cancelCodexCustomProviderHostChange?(): void;
  /** Whether the running Host snapshot already contains this custom Provider identity. */
  hasAppliedCodexCustomProviderImageGeneration?(providerId: string): boolean;
  /** Busy local Codex turns only; remote Codex and other agents are excluded. */
  listBusyLocalCodexSessionIds?(): string[];
  /** Current selectable catalog ids, used to validate visible provider order entries. */
  listProviderIds(): string[];
  /** Merge the currently visible order into the persisted observed-provider order. */
  setProviderOrder(providerIds: readonly string[]): boolean;
  /** Persisted Settings display order, returned as metadata without reordering ProviderView[]. */
  getProviderOrder(): string[];
  stageClearProviderOrder(providerId: string): () => boolean;
  /** 目录 presets 段（生产 = () => getActiveCatalog().presets ?? []）。 */
  listPresets(): ProviderPreset[];
  /** Current Registry and presets for classifying freshly discovered custom models. */
  getModelCatalog(): Pick<Catalog, 'modelRegistry' | 'presets'> & Partial<Pick<Catalog, 'providers'>>;
  /** 测试连接（生产 = testProviderConnection；单测注入 stub 不联网）。 */
  testConnection(input: ProviderTestInput, signal?: AbortSignal): Promise<ProviderTestResult>;
  /** 账户余额查询（生产 = readProviderAccountUsage；单测注入 stub 不联网）。 */
  bailianQuotaConnection?(providerId: string, action: 'connect' | 'disconnect'): Promise<ProviderAccountUsageResult>;
  accountUsage(input: ProviderAccountUsageRequest, allowLocalBailian?: boolean): Promise<ProviderAccountUsageResult>;
  /** 获取模型列表（生产 = fetchProviderModels；单测注入 stub 不联网）。 */
  fetchModels(spec: ProviderModelsFetchSpec): Promise<ProviderModelsFetchResult>;
  /** Main's native file picker; no renderer-supplied paths or file contents. */
  selectProviderImportFile?(event: unknown): Promise<string | null>;
  confirmLocalProviderDestination?(event: unknown, destination: string): Promise<boolean>;
  detectProvider?(spec: ProviderModelsFetchSpec, signal: AbortSignal): Promise<DeploymentDetectionResult>;
  /** 内置四家的模型真源刷新；生产按 providerId 分派到既有 discovery 机制。 */
  refreshBuiltinModels(providerId: BuiltinRefreshableProviderId): Promise<void>;
  /** Renderer 自动刷新提示；Main 侧负责静默失败、冷却和跨窗口去重。 */
  requestModelsAutoRefresh(trigger: ProviderModelAutoRefreshRendererTrigger): Promise<void>;
  /**
   * 重新发现某供应商的动态清单（生产 = anthropic 的 refreshAnthropicModelsFromHttp）。
   * 返回本次结束后的失败归因，成功为 null。不认识的 providerId 直接返回 null（没有
   * 动态发现通道 = 没什么可重试的），不抛错。
   */
  rediscoverModels(providerId: string): Promise<ProviderModelDiscoveryFailure | null>;
  /**
   * sender 归属校验（生产 = security/trustedAppRenderer 的 assertTrustedAppRendererEvent，
   * 不通过时抛 PERMISSION_DENIED）。经 deps 注入而非直接 import：本文件的 handler body
   * 刻意不依赖 Electron，好让内存 registry 直接 invoke 单测（规则 14）。
   *
   * 类型上可选、语义上必需：未注入时 rediscover 直接拒绝，而不是放行。
   */
  assertTrustedSender?(event: unknown): void;
  /**
   * sender 是否是本机主页面（生产 = isTrustedAppRendererEvent）。与 assertTrustedSender
   * 的区别：**不抛**，只用于决定「这次读取要不要放行本机副作用」。device-link 的合成
   * event 与不受信的子 frame 都会得到 false，于是退化为纯读。缺省视为不可信。
   */
  isTrustedSender?(event: unknown): boolean;
  /** Main-owned Device Link context; only same-account linked reads, never mutations. */
  isRemoteContextRead?(): boolean;
  /**
   * 通用 OAuth 登录 / 登出 / 取消（生产接 generic-oauth Runner + 目录描述符解析；
   * login 成功后由生产 deps 负责模型发现与 PROVIDER_CHANGED 广播）。
   */
  oauthLogin(
    providerId: string,
    isCurrent: () => boolean,
    onBrowserUrl?: (url: string | null) => void,
    method?: 'browser' | 'device',
    onDeviceCode?: (code: { userCode: string; verificationUrl: string; expiresAt: number }) => void,
  ): Promise<{
    ok: boolean;
    reason?: string;
    rollbackCredentials?: () => boolean;
    /** Required account-state commit. False or failure must roll credentials back. */
    commitAccountCapabilities?: () => Promise<boolean>;
    /** Publish identity/model changes only after the login is accepted, outside rollback. */
    afterCommit?: () => Promise<void>;
  }>;
  oauthLogout(providerId: string): Promise<void>;
  oauthCancel(providerId: string): void;
  /**
   * 可回滚地移除 OAuth 凭证。null 表示持久删除失败；返回闭包供配置写失败时恢复旧 blob。
   */
  removeOAuthCredentials(providerId: string): (() => boolean) | null;
  /**
   * 自定义 provider API key 的严格快照读取：不存在返回 null，密文存在但解不开返回
   * UNRECOVERABLE_PROVIDER_CREDENTIAL，暂时不可读（owner / 加密不可用、文件读取失败）时抛错。
   * 与配置 CRUD 共用 per-provider mutation queue。
   */
  readCustomProviderKeyForMutation(
    providerId: string,
    agent: AgentKind,
  ): string | null | UnrecoverableProviderCredential;
  storeCustomProviderKey(providerId: string, agent: AgentKind, value: string): boolean;
  removeCustomProviderKey(
    providerId: string,
    agent: AgentKind,
  ): { success: boolean; error?: string };
  /** Main-only encrypted runtime header blobs, transacted with config + API keys. */
  readCustomProviderHeadersForMutation(
    providerId: string,
    agent: AgentKind,
  ): Record<string, string> | null | UnrecoverableProviderCredential;
  storeCustomProviderHeaders(
    providerId: string,
    agent: AgentKind,
    headers: Record<string, string>,
  ): boolean;
  removeCustomProviderHeaders(
    providerId: string,
    agent: AgentKind,
  ): { success: boolean; error?: string };
  /** Built-in API-key imports reuse the Settings allowlist, secret store and change broadcast. */
  builtinApiKeyDeps?: BuiltinApiKeyBridgeDeps;
  /**
   * 读取已存自定义供应商在该 agent 下的**请求目标端点**(baseUrl + 可选 modelsUrl),
   * 来自 active-catalog 的 routing。models-fetch 用它把 savedProviderId 请求的目标钉回
   * 已存端点,确保 main-only 密文头只可能发往该供应商自己的端点——不存在 / 无该 runtime
   * 返回 null(此时不合并密文头)。安全边界在 main:renderer 传的 baseUrl/modelsUrl 不可信。
   */
  readSavedProviderRoute(
    providerId: string,
    agent: AgentKind,
  ): { baseUrl: string; modelsUrl: string | null; catalogPresetId?: string } | null;
  /**
   * 本机 agent CLI 安装 / 登录态扫描(生产 = scanLocalCliAuth(createLocalCliScanDeps());
   * 单测注入 stub 不碰真实 home)。只 stat 不读内容(规则 23)。
   */
  scanLocalCli(): Promise<LocalCliDetection[]>;
  /**
   * 「模型 / 供应商停用」override 写入(生产 = model-disable-store 的 setModelsDisabled /
   * setProviderDisabled)。写成功后由 handler 统一广播 PROVIDER_CHANGED。
   */
  setModelsDisabled(providerId: string, modelIds: readonly string[], disabled: boolean): void;
  setProviderDisabled(providerId: string, disabled: boolean): void;
  getDisabledProviders?(): Record<string, boolean>;
  /** 供应商级「在模型选择器中隐藏」(生产 = model-disable-store 的 setProviderHidden)。 */
  setProviderHidden?(providerId: string, hidden: boolean): void;
  getHiddenProviders?(): Record<string, boolean>;
  listRemoteProviders?(deviceId: string): Promise<ProviderView[]>;
  listRemotePluginEngines?(deviceId: string): Promise<readonly { providerId: string }[]>;
  /** Per-provider opt-in for remote Agent use; absent means disabled. */
  getRemoteProviderInvocationEnabled?(providerId: string): boolean;
  setRemoteProviderInvocationEnabled?(providerId: string, enabled: boolean): void | Promise<void>;
  /** 供应商「运行于」：用户改选过的电脑(deviceId 或 'local')。 */
  getProviderRunLocation?(providerId: string): string | undefined;
  setProviderRunLocation?(providerId: string, location: string | null): void;
  /**
   * 「恢复默认」= 删除该供应商的整组停用 override(供应商级 + 全部逐模型条目,含
   * 指向已下架模型的陈旧条目)。语义遵循 docs/dev-rules/configuration-and-overrides.md
   * §4:删 override 跟随默认,不写静态快照。生产 = clearProviderDisableOverrides。
   */
  clearProviderDisableOverrides?(providerId: string): void;
  /**
   * 自定义供应商删除事务内的停用 override 清理(供应商级 + 逐模型):同步清掉并
   * 返回恢复函数 —— 后续删除步骤失败时把停用状态原样写回;清理自身抛错 = 事务未
   * 产生破坏,删除整体中止。否则同 id 重建的新供应商会带着旧停用状态复活
   * (PR #744 review 第十九、二十轮)。
   */
  stageClearProviderDisableOverrides?(providerId: string): () => boolean;
  /**
   * 当前数据归属会话(生产 = getActiveAppSession)。provider handler 内有异步窗口
   * (串行队列排队 + 目录读取 await),必须同时比较 owner id 与单调 generation；只比 id
   * 会漏掉 A→B→A 往返，让旧操作在第二个 A 会话里继续返回或落盘。
   * 可选:未注入(单测最小桩)= 不做归属校验。
   */
  currentOwnerSession?(): { dataOwnerId: string | null; generation: number };
  /** Active account ledger currency; used to reject unsupported reverse-FX overrides. */
  getLedgerCurrency(): MoneyCurrency;
  readModelPriceOverride(target: ModelPriceOverrideTarget): ModelPriceOverrideView;
  writeModelPriceOverride(
    target: ModelPriceOverrideTarget,
    desired: ModelPriceOverrideDesiredQuote,
  ): void;
  clearModelPriceOverride(target: ModelPriceOverrideTarget): void;
  stageClearProviderModelPriceOverrides?(providerId: string): () => boolean;
  broadcastPricingChanged(): void;
  /**
   * 单模型上下文上限 override。与价格 override 共用 target 形状 (providerId, agent, modelId)。
   * read 返回 `{ limit, isCustomized }`:limit=null 表示跟随路由窗口;isCustomized 让 UI
   * 能区分「跟随默认」与「设了一个刚好等于默认的值」。write 传 null = 恢复默认(删 override)。
   * 可选 —— 未注入(单测最小桩)时对应 handler 报 INTERNAL 而不是静默成功。
   */
  readCodexContextWindowInfo?(target: ModelPriceOverrideTarget, sessionId?: string): Promise<CodexContextWindowInfo | null>;
  readModelContextLimits?(): Record<string, number>;
  readModelContextLimit?(target: ModelPriceOverrideTarget): ModelContextLimitView;
  readModelImageInputOverride?(target: ModelPriceOverrideTarget): boolean | null;
  writeModelImageInputOverride?(targets: readonly ModelPriceOverrideTarget[], value: boolean | null): Promise<void>;
  validateModelContextLimit?(targets: readonly ModelPriceOverrideTarget[], limit: number): Promise<void>;
  writeModelContextLimit?(targets: readonly ModelPriceOverrideTarget[], limit: number | null): void | Promise<void>;
  /**
   * 单模型图片输入能力的本地目录 override。value=null 删除 override(回到跟随目录)；
   * isCustomized 让 UI 区分「跟随目录」与「显式声明了一个等于目录的值」。
   * 可选 —— 未注入(单测最小桩)时对应 handler 报 INTERNAL 而不是静默成功。
   */
  /**
   * 单模型思考档位的本地目录 override。tiers=null 删除 override(回到跟随目录)；
   * isCustomized 让 UI 区分「跟随目录」与「显式声明了一个等于目录的值」。
   * 可选 —— 未注入(单测最小桩)时对应 handler 报 INTERNAL 而不是静默成功。
   */
  readModelCatalogThinking?(target: ModelPriceOverrideTarget): ModelCatalogThinkingView;
  /**
   * 写入该行**全部引擎**的 id(桥接两端 id 不同：运行期消费 thinking 档位的 pi 侧与主展示
   * 引擎不同，只写一边会让声明对运行期完全无效)。单次调用内原子写所有 key。
   */
  writeModelCatalogThinking?(
    targets: readonly ModelPriceOverrideTarget[],
    tiers: readonly Effort[] | null,
    defaultEffort?: Effort | null,
  ): void | Promise<void>;
  readModelCatalogImageInput?(target: ModelPriceOverrideTarget): ModelCatalogImageInputView;
  /**
   * 写入该行**全部引擎**的 id(桥接两端 id 不同：运行期消费能力的 pi 侧与主展示引擎不同，
   * 只写一边会让声明对运行期完全无效)。单次调用内原子写所有 key。
   */
  writeModelCatalogImageInput?(
    targets: readonly ModelPriceOverrideTarget[],
    value: boolean | null,
  ): void | Promise<void>;
  /** 写入后把 override 文件重新注入 active-catalog(写盘不会自动生效)。 */
  syncLocalCatalogOverrides?(): void;
  readModelCompaction?(target: ModelPriceOverrideTarget): { pct: number; isCustomized: boolean };
  writeModelCompaction?(targets: readonly ModelPriceOverrideTarget[], pct: number | null): Promise<void>;
  stageClearProviderModelCompaction?(providerId: string): () => boolean;
}

/** 图片输入能力的读回视图。 */
export interface ModelCatalogImageInputView {
  /** null = 没有本地声明(跟随目录)。 */
  value: boolean | null;
  isCustomized: boolean;
}

/** 上下文上限的读回视图(与写入返回同形，UI 一次拿齐当前值与是否自定义)。 */
export interface ModelContextLimitView {
  compaction?: import('../../shared/modelContextLimit').ModelContextLimitView['compaction'];
  mixed?: boolean;
  limit: number | null;
  isCustomized: boolean;
}

/** 校验 PROVIDER_ACCOUNT_USAGE 入参形状（确定性代码校验，非法直接 INVALID_PARAMS）。 */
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

/** 校验 PROVIDER_TEST_CONNECTION 入参形状（确定性代码校验，非法直接 INVALID_PARAMS）。 */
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

/** 校验 PROVIDER_MODELS_FETCH 入参形状（确定性代码校验，非法直接 INVALID_PARAMS）。 */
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

/** Marks a create that Main itself started; never reachable from an IPC event. */
const MAIN_PROCESS_SENDER = Symbol('main-process-provider-mutation');
let mainProcessProviderCreate:
  | ((input: unknown, keys: unknown) => Promise<CustomProviderUpdateResult>)
  | null = null;

/**
 * New-computer setup (docs/product-rules/new-device-setup-migration.md) creates a connection
 * together with the keys copied from the other computer. Same validation, owner checks, locks
 * and key/header storage as the settings page; the keys never pass through a renderer.
 */
export function createCustomProviderFromMain(
  input: unknown,
  keys: Record<string, string>,
): Promise<CustomProviderUpdateResult> {
  if (!mainProcessProviderCreate) throw new Error('provider handlers are not registered');
  return mainProcessProviderCreate(input, keys);
}

export function registerProviderHandlers(
  registry: IpcHandlerRegistry,
  deps: ProviderHandlerDeps,
) {
  const probeGlmFlash = createGlmFlashProbeBatch();
  const modelDiscoveryRequests = new Map<string, symbol>();
  // The dispatch revision is intentionally Codex-specific for config-only edits.
  // Keep a discovery-only stamp for other runtimes, including edit-away/edit-back.
  const modelSourceConfigGenerations = new Map<string, symbol>();
  // #11298 listing receipts: which credential/config generation a saved-provider fetch saw.
  const listingReceipts = new Map<string, { providerId: string; agent: AgentKind; revision: number; configGeneration: symbol | undefined }>();
  const issueListingReceipt = (providerId: string, agent: AgentKind, revision: number, configGeneration: symbol | undefined) => {
    const receipt = randomUUID();
    listingReceipts.set(receipt, { providerId, agent, revision, configGeneration });
    while (listingReceipts.size > 64) listingReceipts.delete(listingReceipts.keys().next().value!);
    return receipt;
  };
  // Not single-use: a save retried after a reload confirmation reuses it. Any successful
  // save bumps the config generation, which voids every receipt issued before it.
  const consumeListingReceipt = (receipt: string, providerId: string, agent: AgentKind): boolean => {
    const entry = listingReceipts.get(receipt);
    const id = storedCustomProviderId(providerId);
    return !!entry && entry.providerId === id && entry.agent === agent
      && getProviderRouteCredentialRevision(id) === entry.revision
      && modelSourceConfigGenerations.get(id) === entry.configGeneration;
  };
  const sanitizeModelSources = (
    config: CustomProviderConfig, previous: CustomProviderConfig | null,
    keys: Record<string, string>, headers: CustomProviderHeaderSecrets,
    credentialAgents: ReadonlySet<string> = new Set(),
    // #11298: runtimes whose newly submitted listing markers are proven current.
    markerAgents: ReadonlySet<string> | 'all' = new Set(),
  ): CustomProviderConfig => ({ ...config, runtimes: Object.fromEntries(
    Object.entries(config.runtimes).map(([agent, runtime]) => {
      if (!runtime) return [agent, runtime];
      const prior = previous?.runtimes[agent as AgentKind];
      const context = (r: typeof runtime, auth: typeof config.auth) =>
        JSON.stringify([r.baseUrl, r.modelsUrl, r.wireProtocol, r.requestPath, r.headers,
          auth?.method === 'apiKey' || !auth ? null : auth]);
      const sameContext = !!prior && !credentialAgents.has(agent)
        && context(prior, previous?.auth) === context(runtime, config.auth);
      let signatures: string[] = [];
      if (runtime.models.some(model => model.discoverySnapshotId || model.discoveredSource?.snapshotId)
        && (!previous || config.auth?.method !== 'oauth')) {
        try {
          const storedKey = previous ? deps.readCustomProviderKeyForMutation(config.id, agent as AgentKind) : null;
          const storedHeaders = previous ? deps.readCustomProviderHeadersForMutation(config.id, agent as AgentKind) : null;
          const request = buildModelsFetchRequest({ agent: agent as AgentKind,
            baseUrl: runtime.baseUrl, modelsUrl: runtime.modelsUrl, catalogPresetId: runtime.catalogPresetId,
            wireProtocol: runtime.wireProtocol, authMethod: config.auth?.method ?? 'apiKey',
            apiKey: keys[agent] ?? (typeof storedKey === 'string' ? storedKey : undefined),
            // Saving replaces the complete secret header map; omitted old keys
            // must not authenticate a receipt for a different outbound identity.
            headers: { ...runtime.headers, ...(headers[agent as AgentKind]
              ?? (typeof storedHeaders === 'object' ? storedHeaders : {})) },
          });
          signatures = [modelSourceRequestSignature(request.url, request.init)];
          // A manifest request may fall back to the ordinary catalog after a
          // 404/405. Accept that effective request identity too.
          const requestUrl = new URL(request.url);
          if (requestUrl.searchParams.has('client_version')) {
            requestUrl.searchParams.delete('client_version');
            signatures.push(modelSourceRequestSignature(requestUrl.toString(), request.init));
          }
        } catch { /* A source without provable discovery context is omitted. */ }
      }
      return [agent, { ...runtime, models: runtime.models.map(model => {
        const old = sameContext ? prior?.models.find(m => m.id === model.id)?.discoveredSource : undefined;
        const source = model.discoveredSource;
        // A receipt proves the submitted context even when credentials changed.
        // OAuth has no reconstructed signature, so retain its saved-context gate.
        const accepted = signatures.length > 0
          ? signatures.some(signature => acceptsModelSourceSnapshot(
            model.id, source, config.id, agent as AgentKind, signature, model.discoverySnapshotId ?? source?.snapshotId))
          : acceptsModelSourceSnapshot(
            model.id, source, config.id, agent as AgentKind, undefined, model.discoverySnapshotId ?? source?.snapshotId);
        const { discoveredSource: _source, listedUpstream: submittedListed, missingUpstream: submittedMissing, ...rest } = model;
        // #11298: the upstream-listing marker belongs to the saved route and credentials.
        // Editors that rebuild rows field by field must not drop it, so an unchanged
        // context inherits it; a changed endpoint/key/header drops it, because the new
        // catalog is a different source and its absences are not withdrawals.
        const priorModel = sameContext ? prior?.models.find(m => m.id === model.id) : undefined;
        const proven = markerAgents === 'all' || markerAgents.has(agent);
        const listedUpstream = sameContext && ((proven && submittedListed === true) || (priorModel?.listedUpstream === true
          && JSON.stringify(priorModel.route ?? null) === JSON.stringify(model.route ?? null)));
        // A stale renderer cannot restore a source invalidated by another edit/request.
        // Reusing a row after a GLM key or route edit requires evidence for the
        // new credentials. A stale Settings save cannot re-enable a denied row.
        const glmRow = model.id === GLM_REALTIME_FLASH && (isGlmApiBase(runtime.baseUrl) || isGlmPresetRoute(runtime.baseUrl, runtime.catalogPresetId)
          || (prior && (isGlmApiBase(prior.baseUrl) || isGlmPresetRoute(prior.baseUrl, prior.catalogPresetId))));
        const savedModel = glmRow && !(accepted && signatures.length) && !hasGlmFlashDiscovery(priorModel)
          ? clearGlmFlashDiscovery(rest) : rest;
        return { ...savedModel, ...((accepted ? source : old) ? { discoveredSource: accepted ? source : old } : {}),
          ...(listedUpstream ? { listedUpstream: true as const } : {}),
          // The absence receipt is never inherited: only the refresh that observed it may set it.
          ...(listedUpstream && proven && submittedMissing === true ? { missingUpstream: true as const } : {}) };
      }) }];
    }),
  ) });
  const oauthMutationGeneration = new Map<string, symbol>();
  const acceptingOAuthGenerations = new Set<symbol>();
  const beginOAuthMutation = (providerId: string): symbol => {
    // Unique token avoids ABA when a completed entry is deleted and the same provider starts again.
    const generation = Symbol(providerId);
    oauthMutationGeneration.set(providerId, generation);
    return generation;
  };
  const isOAuthMutationCurrent = (providerId: string, generation: symbol): boolean =>
    oauthMutationGeneration.get(providerId) === generation;
  const finishOAuthMutation = (providerId: string, generation: symbol): void => {
    if (isOAuthMutationCurrent(providerId, generation)) {
      oauthMutationGeneration.delete(providerId);
    }
  };
  type ProviderOAuthOwner = {
    providerId: string;
    generation: symbol;
    sender: ProviderOAuthRendererSender;
  };
  const providerOAuthOwners = new Map<string, ProviderOAuthOwner>();
  const providerOAuthSenderOwners = new Map<
    ProviderOAuthRendererSender,
    { ownerIds: Set<string>; onDestroyed: () => void }
  >();
  const removeProviderOAuthOwner = (
    ownerId: string,
    expectedSender?: ProviderOAuthRendererSender,
    expectedOwner?: ProviderOAuthOwner,
  ): ProviderOAuthOwner | null => {
    const owner = providerOAuthOwners.get(ownerId);
    if (
      !owner ||
      (expectedSender && owner.sender !== expectedSender) ||
      (expectedOwner && owner !== expectedOwner)
    ) {
      return null;
    }
    providerOAuthOwners.delete(ownerId);
    const subscription = providerOAuthSenderOwners.get(owner.sender);
    subscription?.ownerIds.delete(ownerId);
    if (subscription && subscription.ownerIds.size === 0) {
      owner.sender.removeListener?.('destroyed', subscription.onDestroyed);
      providerOAuthSenderOwners.delete(owner.sender);
    }
    return owner;
  };
  const cancelOwnedProviderOAuth = (owner: ProviderOAuthOwner): void => {
    if (!isOAuthMutationCurrent(owner.providerId, owner.generation)) return;
    if (acceptingOAuthGenerations.has(owner.generation)) return;
    const cancellationGeneration = beginOAuthMutation(owner.providerId);
    try {
      deps.oauthCancel(owner.providerId);
    } catch (err) {
      log.warn('failed to cancel owned provider OAuth login during teardown', {
        providerId: owner.providerId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      finishOAuthMutation(owner.providerId, cancellationGeneration);
    }
  };
  const handleProviderOAuthRendererDestroyed = (sender: ProviderOAuthRendererSender): void => {
    const subscription = providerOAuthSenderOwners.get(sender);
    if (!subscription) return;
    for (const ownerId of [...subscription.ownerIds]) {
      const owner = removeProviderOAuthOwner(ownerId, sender);
      if (owner) cancelOwnedProviderOAuth(owner);
    }
  };
  const registerProviderOAuthOwner = (
    providerId: string,
    generation: symbol,
    sender: ProviderOAuthRendererSender,
    ownerId: string,
  ): ProviderOAuthOwner => {
    if (providerOAuthOwners.has(ownerId)) {
      throwIpcError('INVALID_PARAMS', 'ownerId is already bound to another OAuth operation');
    }
    let subscription = providerOAuthSenderOwners.get(sender);
    if (!subscription) {
      const onDestroyed = (): void => handleProviderOAuthRendererDestroyed(sender);
      subscription = { ownerIds: new Set(), onDestroyed };
      providerOAuthSenderOwners.set(sender, subscription);
      sender.once?.('destroyed', onDestroyed);
    }
    const owner = { providerId, generation, sender };
    subscription.ownerIds.add(ownerId);
    providerOAuthOwners.set(ownerId, owner);
    return owner;
  };
  const clearProviderOAuthOwners = (providerId: string): void => {
    for (const [ownerId, owner] of [...providerOAuthOwners]) {
      if (owner.providerId === providerId) removeProviderOAuthOwner(ownerId);
    }
  };
  const providerConfigMutationCounts = new Map<string, number>();
  const providerConfigMutationTails = new Map<string, Promise<void>>();
  const assertProviderConfigStable = (providerId: string): void => {
    if (providerConfigMutationCounts.has(storedCustomProviderId(providerId)))
      throwIpcError('PRECONDITION_FAILED', 'Connection is changing');
  };
  const beginProviderConfigMutation = (providerId: string): void => {
    providerConfigMutationCounts.set(
      providerId,
      (providerConfigMutationCounts.get(providerId) ?? 0) + 1,
    );
  };
  const finishProviderConfigMutation = (providerId: string): void => {
    const remaining = (providerConfigMutationCounts.get(providerId) ?? 1) - 1;
    if (remaining <= 0) providerConfigMutationCounts.delete(providerId);
    else providerConfigMutationCounts.set(providerId, remaining);
  };
  const withProviderConfigMutation = async <T>(
    providerId: string,
    operation: (commitRouteMutation: () => void) => Promise<T>,
  ): Promise<T> => {
    const finishRouteMutation = deps.beginRouteMutation(providerId);
    const commitRouteMutation = (): void => finishRouteMutation.commit?.();
    const previous = providerConfigMutationTails.get(providerId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => gate);
    providerConfigMutationTails.set(providerId, tail);
    // 排队时即计入 mutation，避免等待前序写入期间启动新的 OAuth flow。
    beginProviderConfigMutation(providerId);
    try {
      await previous.catch(() => undefined);
      return await withAvailabilityPolicyMutation(providerId, () => operation(commitRouteMutation));
    } finally {
      release();
      if (providerConfigMutationTails.get(providerId) === tail) {
        providerConfigMutationTails.delete(providerId);
      }
      finishProviderConfigMutation(providerId);
      finishRouteMutation();
    }
  };
  type KeySnapshot = {
    agent: AgentKind;
    previous: string | null | UnrecoverableProviderCredential;
  };
  type KeyMutation = { agent: AgentKind; replacement: string | null };
  // Stored API keys and main-only credential headers are endpoint-bound. If a runtime moves to a
  // different base/models URL without an explicit replacement, clear the old secret atomically.
  const endpointChangedForAgent = (
    config: CustomProviderConfig,
    previous: CustomProviderConfig | null | undefined,
    agent: AgentKind,
  ): boolean => {
    const prevRt = previous?.runtimes[agent];
    const nextRt = config.runtimes[agent];
    if (!prevRt || !nextRt) return false;
    const norm = (value: string | null | undefined): string => (value ?? '').trim();
    return (
      norm(prevRt.baseUrl) !== norm(nextRt.baseUrl) ||
      norm(prevRt.modelsUrl) !== norm(nextRt.modelsUrl)
    );
  };
  const restoreProviderKeys = (providerId: string, snapshots: readonly KeySnapshot[]): boolean => {
    let restored = true;
    for (const { agent, previous } of [...snapshots].reverse()) {
      // 旧密文解不开的 runtime 没有可恢复的值：回滚 = 删掉本次写入的新值，不碰旧 blob。
      if (typeof previous === 'string') {
        if (!deps.storeCustomProviderKey(providerId, agent, previous)) restored = false;
      } else if (!deps.removeCustomProviderKey(providerId, agent).success) {
        restored = false;
      }
    }
    return restored;
  };
  const planProviderKeyMutations = (
    config: CustomProviderConfig,
    keys: RuntimeKeys,
    mode: 'create' | 'update',
    previous?: CustomProviderConfig | null,
  ): KeyMutation[] => {
    const mutations: KeyMutation[] = [];
    const usesApiKey = !config.auth || config.auth.method === 'apiKey';
    const previouslyUsedApiKey = !previous?.auth || previous.auth.method === 'apiKey';
    for (const agent of VALID_AGENTS as readonly AgentKind[]) {
      const replacement = keys[agent]?.trim();
      if (mode === 'create') {
        if (usesApiKey && config.runtimes[agent] && replacement) {
          mutations.push({ agent, replacement });
        }
        continue;
      }
      if (!config.runtimes[agent]) {
        if (previous?.runtimes[agent]) mutations.push({ agent, replacement: null });
        continue;
      }
      // Only the apiKey -> non-apiKey transition clears a stored key. Repeating a none/OAuth
      // config must not turn a display-only edit into a synthetic credential mutation.
      if (!usesApiKey) {
        if (previouslyUsedApiKey) mutations.push({ agent, replacement: null });
        continue;
      }
      if (replacement) mutations.push({ agent, replacement });
      else if (endpointChangedForAgent(config, previous, agent)) {
        mutations.push({ agent, replacement: null });
      }
    }
    return mutations;
  };
  const effectiveProviderKeyMutations = (
    providerId: string,
    mutations: readonly KeyMutation[],
  ): KeyMutation[] =>
    mutations.filter((mutation) => {
      let previous: string | null | UnrecoverableProviderCredential;
      try {
        previous = deps.readCustomProviderKeyForMutation(providerId, mutation.agent);
      } catch {
        throwIpcError('INTERNAL', `failed to read existing ${mutation.agent} provider credential`);
      }
      return previous !== mutation.replacement;
    });
  const stageProviderKeys = (
    providerId: string,
    mutations: readonly KeyMutation[],
    markCredentialStateUncertain?: () => void,
    deferUnrecoverableRemovals = false,
  ): { snapshots: KeySnapshot[]; deferredUnrecoverableAgents: AgentKind[] } => {
    const snapshots: KeySnapshot[] = [];
    const deferredUnrecoverableAgents: AgentKind[] = [];
    try {
      for (const { agent, replacement } of mutations) {
        let previous: string | null | UnrecoverableProviderCredential;
        try {
          previous = deps.readCustomProviderKeyForMutation(providerId, agent);
        } catch {
          throwIpcError('INTERNAL', `failed to read existing ${agent} provider credential`);
        }
        const unrecoverable = typeof previous === 'symbol';
        // 旧密文存在但解不开：update 路径只有本次带了显式替换值才允许覆盖它；端点变更清理等
        // 拿不到可回滚的快照，维持严格失败且不碰那份 blob（#3821）。delete / disconnect 路径
        // 允许把不可解密旧密文的删除推迟到可回滚步骤提交之后，避免中途失败破坏旧文件，也不把
        // 密钥损坏的供应商锁死在列表里。
        if (unrecoverable && replacement === null) {
          if (deferUnrecoverableRemovals) {
            deferredUnrecoverableAgents.push(agent);
            continue;
          }
          throwIpcError(
            'INTERNAL',
            `existing ${agent} provider credential cannot be decrypted; enter a new API key to replace it first`,
          );
        }
        if (!unrecoverable) snapshots.push({ agent, previous });
        const succeeded =
          replacement === null
            ? deps.removeCustomProviderKey(providerId, agent).success
            : deps.storeCustomProviderKey(providerId, agent, replacement);
        if (!succeeded) {
          throwIpcError('INTERNAL', `failed to update ${agent} provider credential`);
        }
        // 覆盖成功后才登记不可恢复快照：回滚语义是删掉新值；写入失败时旧文件原样保留。
        if (unrecoverable) snapshots.push({ agent, previous });
      }
      return { snapshots, deferredUnrecoverableAgents };
    } catch (error) {
      if (!restoreProviderKeys(providerId, snapshots)) {
        markCredentialStateUncertain?.();
        throwIpcError('INTERNAL', 'provider credential update failed and could not be rolled back');
      }
      throw error;
    }
  };
  type HeaderSnapshot = {
    agent: AgentKind;
    previous: Record<string, string> | null | UnrecoverableProviderCredential;
  };
  type HeaderMutation = {
    agent: AgentKind;
    replacement: Record<string, string> | null;
  };
  const restoreProviderHeaders = (
    providerId: string,
    snapshots: readonly HeaderSnapshot[],
  ): boolean => {
    let restored = true;
    for (const { agent, previous } of [...snapshots].reverse()) {
      // 与 restoreProviderKeys 同口径：解不开的旧密文头没有可恢复的值，回滚只删新值。
      if (previous && typeof previous === 'object') {
        if (!deps.storeCustomProviderHeaders(providerId, agent, previous)) restored = false;
      } else if (!deps.removeCustomProviderHeaders(providerId, agent).success) {
        restored = false;
      }
    }
    return restored;
  };
  const planProviderHeaderMutations = (
    config: CustomProviderConfig,
    headers: CustomProviderHeaderSecrets,
    mode: 'create' | 'update' | 'delete',
    previous?: CustomProviderConfig | null,
  ): HeaderMutation[] => {
    // 头凭证在 auth='none'/'oauth' 下不该继续留存(与 planProviderKeyMutations 的
    // usesApiKey 同口径):这两种模式不经存储的鉴权请求头路由。
    const usesApiKey = !config.auth || config.auth.method === 'apiKey';
    const previouslyUsedApiKey = !previous?.auth || previous.auth.method === 'apiKey';
    const mutations: HeaderMutation[] = [];
    for (const agent of CUSTOM_PROVIDER_RUNTIME_AGENTS) {
      const replacement = headers[agent];
      if (mode === 'create') {
        if (config.runtimes[agent] && replacement) mutations.push({ agent, replacement });
        continue;
      }
      if (mode === 'delete') {
        mutations.push({ agent, replacement: null });
        continue;
      }
      // update:头凭证是 main-only 密文,不回读进 renderer 表单。因此“该 runtime 仍在、
      // 但配置里没带 headers”= 用户没动请求头 → 保留旧值(不生成 mutation),不能当作
      // 删除,否则仅改名称/模型也会清掉鉴权头使 provider 失效(codex review)。
      //   - runtime 被移除(config 里没有该 agent)→ 清掉其残留头。
      //   - 显式带了 headers(含用户新填)→ 覆盖为新值。
      //   - 从 apiKey 切到 none/oauth(!usesApiKey)且未带头 → 清除残留凭证头；已处于
      //     none/oauth 的纯展示编辑不重复清理不存在的凭证，也不制造假的 credential change。
      if (!config.runtimes[agent]) {
        if (previous?.runtimes[agent]) mutations.push({ agent, replacement: null });
        continue;
      }
      if (!usesApiKey) {
        if (previouslyUsedApiKey) mutations.push({ agent, replacement: null });
        continue;
      }
      if (replacement) {
        mutations.push({ agent, replacement });
      } else if (endpointChangedForAgent(config, previous, agent)) {
        // runtime 存在 + apiKey + 未提供 headers,但端点改到了新主机 → 清除旧密文头,
        // 不把绑定原端点的长期凭证发往新端点(用户需在新端点显式重填,codex review P1)。
        mutations.push({ agent, replacement: null });
      }
      // else: runtime 存在 + apiKey 鉴权 + 未提供 headers + 端点未变 → 保留,跳过。
    }
    return mutations;
  };
  const providerHeadersEqual = (
    left: Record<string, string> | null,
    right: Record<string, string> | null,
  ): boolean => {
    const leftEntries = Object.entries(left ?? {});
    const rightEntries = Object.entries(right ?? {});
    return (
      leftEntries.length === rightEntries.length &&
      leftEntries.every(([name, value]) => right?.[name] === value)
    );
  };
  const effectiveProviderHeaderMutations = (
    providerId: string,
    mutations: readonly HeaderMutation[],
  ): HeaderMutation[] =>
    mutations.filter((mutation) => {
      let previous: Record<string, string> | null | UnrecoverableProviderCredential;
      try {
        previous = deps.readCustomProviderHeadersForMutation(providerId, mutation.agent);
      } catch {
        throwIpcError('INTERNAL', `failed to read existing ${mutation.agent} provider headers`);
      }
      return typeof previous === 'symbol' || !providerHeadersEqual(previous, mutation.replacement);
    });
  const stageProviderHeaders = (
    providerId: string,
    mutations: readonly HeaderMutation[],
    markCredentialStateUncertain?: () => void,
    deferUnrecoverableRemovals = false,
  ): { snapshots: HeaderSnapshot[]; deferredUnrecoverableAgents: AgentKind[] } => {
    const snapshots: HeaderSnapshot[] = [];
    const deferredUnrecoverableAgents: AgentKind[] = [];
    try {
      for (const { agent, replacement } of mutations) {
        let previous: Record<string, string> | null | UnrecoverableProviderCredential;
        try {
          previous = deps.readCustomProviderHeadersForMutation(providerId, agent);
        } catch {
          throwIpcError('INTERNAL', `failed to read existing ${agent} provider headers`);
        }
        const unrecoverable = typeof previous === 'symbol';
        // 与 stageProviderKeys 同口径：update 路径解不开的旧密文头只能被显式新 headers 覆盖；
        // delete / disconnect 路径推迟到提交后清理。
        if (unrecoverable && !replacement) {
          if (deferUnrecoverableRemovals) {
            deferredUnrecoverableAgents.push(agent);
            continue;
          }
          throwIpcError(
            'INTERNAL',
            `existing ${agent} provider headers cannot be decrypted; enter new headers to replace them first`,
          );
        }
        if (!unrecoverable) snapshots.push({ agent, previous });
        const succeeded = replacement
          ? deps.storeCustomProviderHeaders(providerId, agent, replacement)
          : deps.removeCustomProviderHeaders(providerId, agent).success;
        if (!succeeded) {
          throwIpcError('INTERNAL', `failed to update ${agent} provider headers`);
        }
        if (unrecoverable) snapshots.push({ agent, previous });
      }
      return { snapshots, deferredUnrecoverableAgents };
    } catch (error) {
      if (!restoreProviderHeaders(providerId, snapshots)) {
        markCredentialStateUncertain?.();
        throwIpcError('INTERNAL', 'provider header update failed and could not be rolled back');
      }
      throw error;
    }
  };
  const stageProviderCredentials = (
    providerId: string,
    keyMutations: readonly KeyMutation[],
    headerMutations: readonly HeaderMutation[],
    markCredentialStateUncertain?: () => void,
    options?: { deferUnrecoverableRemovals?: boolean },
  ): {
    keySnapshots: KeySnapshot[];
    headerSnapshots: HeaderSnapshot[];
    deferredUnrecoverableKeyAgents: AgentKind[];
    deferredUnrecoverableHeaderAgents: AgentKind[];
  } => {
    const deferUnrecoverableRemovals = options?.deferUnrecoverableRemovals === true;
    const stagedKeys = stageProviderKeys(
      providerId,
      keyMutations,
      markCredentialStateUncertain,
      deferUnrecoverableRemovals,
    );
    try {
      const stagedHeaders = stageProviderHeaders(
        providerId,
        headerMutations,
        markCredentialStateUncertain,
        deferUnrecoverableRemovals,
      );
      return {
        keySnapshots: stagedKeys.snapshots,
        headerSnapshots: stagedHeaders.snapshots,
        deferredUnrecoverableKeyAgents: stagedKeys.deferredUnrecoverableAgents,
        deferredUnrecoverableHeaderAgents: stagedHeaders.deferredUnrecoverableAgents,
      };
    } catch (error) {
      if (!restoreProviderKeys(providerId, stagedKeys.snapshots)) {
        markCredentialStateUncertain?.();
        throwIpcError('INTERNAL', 'provider credential update failed and could not be rolled back');
      }
      throw error;
    }
  };
  const restoreProviderCredentials = (
    providerId: string,
    snapshots: { keySnapshots: readonly KeySnapshot[]; headerSnapshots: readonly HeaderSnapshot[] },
  ): boolean => {
    // Always attempt both restorations; a failed header rollback must not leave
    // an API key at its staged replacement (or vice versa).
    const headersRestored = restoreProviderHeaders(providerId, snapshots.headerSnapshots);
    const keysRestored = restoreProviderKeys(providerId, snapshots.keySnapshots);
    return headersRestored && keysRestored;
  };

  // Owner-scoped provider reads and writes must stay bound to the account that was active at
  // ingress. Several provider operations cross async boundaries; reject instead of mixing an
  // earlier catalog snapshot with a later owner's preferences or persisting into that owner.
  const captureProviderOwnerSession = () => deps.currentOwnerSession?.();
  const providerMutationOwnerMatches = (
    ownerAtIngress: { dataOwnerId: string | null; generation: number } | undefined,
  ): boolean => {
    if (!deps.currentOwnerSession || !ownerAtIngress) return true;
    const current = deps.currentOwnerSession();
    return (
      current.dataOwnerId === ownerAtIngress.dataOwnerId &&
      current.generation === ownerAtIngress.generation
    );
  };
  const assertProviderMutationOwner = (
    ownerAtIngress: { dataOwnerId: string | null; generation: number } | undefined,
    message = 'active account changed during provider mutation',
  ): void => {
    if (!providerMutationOwnerMatches(ownerAtIngress)) {
      throwIpcError('INTERNAL', message);
    }
  };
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

  // 只读聚合：远端还需等待当前账号的模型开关就绪；失败不可伪装为全部关闭。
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
      // 只有本机主页面能顺带触发绑定自愈与清单拉取:这条通道也服务 device-link(合成
      // event)和可能不受信的渲染上下文,它们只该拿到只读快照(PR #548 review)。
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
      // 运行期鉴权请求头(Authorization / x-api-key 等)一律不经 provider:list 下发任何
      // Renderer——即使本机主页面 trusted:任何 Renderer 注入(XSS)都能读走这些长期凭证
      // (codex review)。头凭证是 main-only 密文,renderer 从不回读:编辑时未显式改动
      // 请求头,update 由 main 侧保留旧值(planProviderHeaderMutations 'update' 分支)。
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
                  models?.map((model) => ({ ...model, effortsUnknown: model.effortsUnknown === true })),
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

  registry.handle(
    MAKER_INVOKE.PROVIDER_MODELS_REFRESH,
    async (event, providerId: unknown): Promise<ProviderModelRefreshResult> => {
      assertTrustedProviderMutationSender(event);
      if (!isBuiltinRefreshableProviderId(providerId)) {
        throwIpcError(
          'INVALID_PARAMS',
          `providerId must be one of: ${BUILTIN_REFRESHABLE_PROVIDER_IDS.join(', ')}`,
        );
      }
      try {
        await deps.refreshBuiltinModels(providerId);
      } catch (err) {
        if (isIpcError(err)) throw err;
        log.warn('built-in provider model refresh failed', {
          providerId,
          error: err instanceof Error ? err.message : String(err),
        });
        throwIpcError('INTERNAL', `model list refresh failed for '${providerId}'`);
      }
      return { ok: true, providerId };
    },
  );

  registry.handle(
    MAKER_INVOKE.PROVIDER_MODELS_AUTO_REFRESH,
    async (event, trigger: unknown): Promise<ProviderModelAutoRefreshResult> => {
      assertTrustedProviderMutationSender(event);
      if (!isProviderModelAutoRefreshRendererTrigger(trigger)) {
        throwIpcError(
          'INVALID_PARAMS',
          `trigger must be one of: ${PROVIDER_MODEL_AUTO_REFRESH_RENDERER_TRIGGERS.join(', ')}`,
        );
      }
      await deps.requestModelsAutoRefresh(trigger);
      return { ok: true };
    },
  );

  async function refreshCatalogAfterCommit(): Promise<void> {
    try {
      await deps.refreshCatalog();
    } catch {
      // Configuration/credentials have committed; catalog enrichment cannot reverse success.
      log.warn('provider catalog refresh failed after committed configuration change');
    }
  }

  // CRUD 成功后统一收尾：发布 dispatch generation、刷新目录，再释放写前已完成硬停的
  // shared Host guard。新 Host 由下一次本地 Codex start 按新快照惰性创建。
  async function afterChange(
    codexHostPrepared: boolean,
    commitRouteMutation?: () => void,
  ): Promise<void> {
    commitRouteMutation?.();
    try {
      await refreshCatalogAfterCommit();
    } finally {
      // 持久化一旦成功，即使 catalog refresh 报错也不能让旧 Host 留在新凭证代次旁继续跑。
      if (codexHostPrepared) {
        if (!deps.finalizeCodexCustomProviderHostChange) {
          throwIpcError('INTERNAL', 'local Codex Host reload is unavailable');
        }
        try {
          await deps.finalizeCodexCustomProviderHostChange();
        } catch {
          // Custom-provider prepare already hard-retired the old Host before persistence.
          // Post-commit model/cache refresh cannot undo the saved connection or require a
          // second create. The next Host lazily reads the committed configuration.
          log.warn('provider runtime refresh failed after committed configuration change');
        }
      }
    }
    deps.broadcastChanged();
  }

  const providerImportScope = (): { dataOwnerId: string | null; generation: number } =>
    captureProviderOwnerSession() ?? { dataOwnerId: null, generation: 0 };

  // Different new IDs can describe the same connection. Only local-import final
  // comparisons/confirmation share this queue; scans and ordinary CRUD do not.
  let localImportTail: Promise<unknown> = Promise.resolve();
  let destinationConfirmPending = false;
  let retryDestinationAfter = 0;
  const serializeLocalImport = <T,>(task: () => Promise<T>): Promise<T> => {
    const run = localImportTail.then(task, task);
    localImportTail = run.catch(() => undefined);
    return run;
  };
  const equivalentStoredLocalImport = async (id: string): Promise<string | undefined> => {
    const draft = localProviderImportDraft(id, providerImportScope());
    for (const stored of await listCustomProviders()) {
      if (stored.auth?.method === 'oauth') continue;
      // Avoid decrypting unrelated connections while scanning a large saved catalog.
      if (draft.kind !== 'custom' || Object.keys(draft.config.runtimes).sort().join() !== Object.keys(stored.runtimes).sort().join()
        || CUSTOM_PROVIDER_RUNTIME_AGENTS.some(agent => {
          const a = draft.config.runtimes[agent], b = stored.runtimes[agent];
          return a && b && (a.baseUrl !== b.baseUrl || a.wireProtocol !== b.wireProtocol
            || a.requestPath !== b.requestPath || a.modelsUrl !== b.modelsUrl);
        })) continue;
      // A concurrent settings mutation may have staged keys beside an old config.
      // Do not classify that transient combination as an existing connection.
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

  let localScanRunning = false;
  registry.handle(MAKER_INVOKE.PROVIDER_IMPORT_LOCAL_SCAN, async (event, ...args: unknown[]): Promise<LocalProviderImportScan> => {
    assertTrustedProviderMutationSender(event);
    if (args.length || localScanRunning) throwIpcError('INVALID_PARAMS', 'local scan is already running or invalid');
    const owner = providerImportScope();
    const items: LocalProviderImportItem[] = [];
    const sources: LocalProviderImportScan['sources'] = [];
    localScanRunning = true;
    try {
      const context = deps.localProviderSourceContext?.() ?? localSourceContext();
      const snapshot = { ...context, env: { ...context.env } };
      for (const source of SOURCE_IDS) {
        const result = await readLocalProviderSource(source, snapshot);
        assertTrustedProviderMutationSender(event);
        assertProviderMutationOwner(owner);
        const added: LocalProviderImportItem[] = [];
        try {
          for (const entry of result.entries) {
            // Capture the stable reference only, never the whole credential-bearing result.
            const ref = entry.ref;
            const item = createLocalProviderImport(source, entry, owner, async () => {
              const fresh = await readLocalProviderSource(source, snapshot);
              return fresh.issue ? undefined : fresh.entries.find(e => e.ref === ref);
            });
            added.push(item);
            if (!item.issue && await equivalentStoredLocalImport(item.importId)) item.issue = 'duplicate';
            assertProviderMutationOwner(owner);
          }
          items.push(...added);
          sources.push({ source, ...(result.issue ? { issue: result.issue } : {}) });
        } catch {
          for (const item of added) cancelProviderImport(item.importId);
          assertProviderMutationOwner(owner);
          sources.push({ source, issue: 'limit' });
        }
      }
      return { items, sources };
    } catch {
      for (const item of items) cancelProviderImport(item.importId);
      throwIpcError('INVALID_PARAMS', 'local scan was cancelled or the active account changed');
    } finally { localScanRunning = false; }
  });
  registry.handle(MAKER_INVOKE.PROVIDER_IMPORT_LOCAL_EDIT, async (event, id: unknown, input: unknown, ...extra: unknown[]) => {
    assertTrustedProviderMutationSender(event);
    if (extra.length) throwIpcError('INVALID_PARAMS', 'invalid local edit');
    const owner = providerImportScope();
    try {
      const item = editLocalProviderImport(id, input, owner);
      if (!item.issue && await equivalentStoredLocalImport(item.importId)) item.issue = 'duplicate';
      assertProviderMutationOwner(owner);
      return item;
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
    const bytes = await readProviderImportFile(filePath);
    assertTrustedProviderMutationSender(event);
    assertProviderMutationOwner(owner);
    try {
      const ids = createProviderImportDraftsFromFile(bytes, owner);
      return ids.length === 1 ? ids[0] : ids;
    } catch {
      // JSON/schema errors may quote arbitrary secret-bearing input, including field names.
      throwIpcError('PROVIDER_IMPORT_FILE_INVALID', 'invalid provider import configuration');
    }
  });

  registry.handle(
    MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW,
    async (event, importId: unknown, target?: unknown) => {
      assertTrustedProviderMutationSender(event);
      const ownerAtIngress = providerImportScope();
      try {
        const providers = await deps.listProviders({ allowSideEffects: false });
        assertProviderMutationOwner(ownerAtIngress);
        return previewProviderImport(
          importId,
          ownerAtIngress,
          providers,
          target,
          deps.listPresets(),
        );
      } catch (err) {
        log.warn('provider import preview rejected', {
          error: err instanceof Error ? err.message : String(err),
        });
        throwIpcError('INVALID_PARAMS', 'provider import is invalid or expired');
      }
    },
  );

  registry.handle(MAKER_INVOKE.PROVIDER_IMPORT_CANCEL, (event, importId: unknown) => {
    assertTrustedProviderMutationSender(event);
    cancelProviderImport(importId);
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
          let approved = false;
          try {
            approved = await deps.confirmLocalProviderDestination(event, destinationToConfirm);
          } finally {
            if (!approved) retryDestinationAfter = performance.now() + LOCAL_DESTINATION_RETRY_DELAY_MS;
          }
          if (!approved)
            throwIpcError('MUTATION_CANCELLED', 'Saved credential use was not approved');
          assertTrustedProviderMutationSender(event);
          assertProviderMutationOwner(ownerAtIngress);
          try { await checkLocalProviderImportSource(importId, ownerAtIngress, true); }
          catch {
            assertProviderMutationOwner(ownerAtIngress);
            throwIpcError('PRECONDITION_FAILED', 'saved API source changed; scan again');
          }
          assertTrustedProviderMutationSender(event);
          assertProviderMutationOwner(ownerAtIngress);
        }
        if (draft.kind === 'builtin') {
          if (!deps.builtinApiKeyDeps)
            throwIpcError('INTERNAL', 'built-in API-key bridge unavailable');
          builtinApiKeyStore(deps.builtinApiKeyDeps, draft.provider, draft.apiKey);
          // Credential commit is final even if display refresh fails or the user cancels.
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
          // The resolver is Main-only and runs again inside the shared mutation queue.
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
          // Discovery is optional enrichment after consent. Failure must not discard the key:
          // persist a configured connection and let the existing settings page retry discovery.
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
    if (!isLocalProviderImport(id)) return confirmProviderImport(event, id, target, interrupt);
    if (!needsLocalProviderDestinationConsent(id))
      return serializeLocalImport(() => confirmProviderImport(event, id, target, interrupt));
    assertTrustedProviderMutationSender(event);
    if (destinationConfirmPending || performance.now() < retryDestinationAfter)
      throwIpcError('MUTATION_CANCELLED', 'Saved credential confirmation is busy');
    // Reserve before enqueueing to prevent a burst from replaying after dismissal.
    destinationConfirmPending = true;
    try {
      return await serializeLocalImport(() => confirmProviderImport(event, id, target, interrupt, true));
    } finally {
      destinationConfirmPending = false;
    }
  });

  function assertTrustedProviderMutationSender(event: unknown): void {
    if (event === MAIN_PROCESS_SENDER) return;
    if (!deps.assertTrustedSender) {
      throwIpcError('PERMISSION_DENIED', 'sender trust guard unavailable');
    }
    deps.assertTrustedSender(event);
  }

  async function prepareCodexCustomProviderChange(
    required: boolean,
    options: CustomProviderUpdateOptions,
    ownerAtIngress: ReturnType<typeof captureProviderOwnerSession>,
  ): Promise<{ prepared: boolean; confirmation: CustomProviderUpdateResult | null }> {
    if (!required) return { prepared: false, confirmation: null };
    const busySessionIds = deps.listBusyLocalCodexSessionIds?.() ?? [];
    const policy: CodexImageGenerationRestartPolicy | undefined =
      options.codexImageGenerationRestartPolicy;
    if (busySessionIds.length > 0 && options.source === 'manual-settings' && !policy) {
      return {
        prepared: false,
        confirmation: {
          ok: false,
          confirmationRequired: 'codex-image-generation-reload',
          busyCount: busySessionIds.length,
        },
      };
    }
    if (!deps.prepareCodexCustomProviderHostChange || !deps.finalizeCodexCustomProviderHostChange) {
      throwIpcError('INTERNAL', 'local Codex Host reload is unavailable');
    }
    await deps.prepareCodexCustomProviderHostChange();
    assertProviderMutationOwner(ownerAtIngress);
    return { prepared: true, confirmation: null };
  }

  // 供应商显示顺序是 owner-scoped 设置。Renderer 只提交当前左栏可见项；store 会
  // 保留曾出现但当前隐藏的项，并把第一次出现的项追加到末尾。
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
    // Validate against the refreshed catalog if a deletion is already in progress.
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

  // 「模型 / 供应商停用」override 写入。设置类写操作:仅本机主页面可调(device-link
  // 合成 event 与不受信 frame 一律拒绝 —— 远程改被控端全局设置越权);守卫缺席按拒绝
  // 处理(assertTrustedProviderMutationSender)。写的是 main 侧持久化 override,目录
  // 本身没变,**不**走 refreshCatalog,只广播 PROVIDER_CHANGED 让各端重拉视图。
  // 入参尺寸上限:本通道会把内容同步序列化落盘(model-disable-prefs.json),sender 守卫
  // 挡不住 Cindy 自身主页面被 XSS 的情形 —— 超长 id / 超大数组必须在边界拒绝,防止
  // 拖死 main 或往磁盘灌垃圾、预埋不存在的目录 id(PR #744 review)。上限取目录现实
  // 规模的宽裕倍数:单 id ≤256 字符(目录 id 实际 <64),一次 ≤512 个模型 id。
  const MAX_DISABLE_ID_LENGTH = 256;
  const MAX_DISABLE_MODEL_IDS = 512;
  // 写入全局串行队列:成员校验里的 listProviders() 是异步的,并发放行时先到的「停用」
  // 可能在校验等待期间被后到的「启用」(恢复 = 删条目,无目录校验、不等待)超车,
  // 落盘顺序反转 = 用户最后一次操作被更早的请求覆盖(PR #744 review 第五轮)。
  // 同步形状校验留在队列外(到达序执行,非法入参不占队列);写操作稀疏且轻,全局
  // 单队列足够,不需要 per-provider 粒度。
  let modelDisableMutationTail: Promise<unknown> = Promise.resolve();
  // 所有 override 写入(停用/启用/删除清理/失败恢复)共用同一串行队列:删除事务的
  // 清理若绕开队列,在途的停用写(等 listProviders 校验)可能在清理之后落盘,同 id
  // 重建照旧复活旧停用状态(PR #744 review 第二十一轮)。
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
    // reset = 删除整组 override(恢复默认),无 disabled 语义;其余必须显式带方向。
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
    // 目录成员校验(仅 disabled=true 的写入):落盘的是无界 key-value 文件,尺寸校验挡
    // 不住「合法长度但不存在的 id」被批量预埋。停用必须指向当前目录里真实存在的
    // provider / model(chat 各 agent 清单 ∪ imageModels ∪ videoModels);恢复启用是
    // 删条目,故意不校验 —— 目录漂移后用户仍能清掉指向已下架 id 的陈旧 override。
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
    // 落盘异常统一转结构化 INTERNAL:userData 只读 / 磁盘满等原始 fs 错误可能带内部
    // 绝对路径,不过 IPC 边界;原文只进 main 日志(PR #744 review 第五轮)。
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
    // 归属捕获:store 路径按账号分目录且在 run() 执行时才解析,队列排队 + 目录校验
    // 的 await 窗口内切账号会把 A 的点击写进 B 的偏好 —— 持久化前复核,变了就拒
    // (PR #744 review 第七轮)。
    const ownerAtIngress = captureProviderOwnerSession();
    const assertSameOwner = (): void => {
      assertProviderMutationOwner(
        ownerAtIngress,
        'active account changed before persisting model disable override',
      );
    };
    const run = async () => {
      if (i.kind === 'reset') {
        // 恢复默认 = 删除该供应商整组 override(含指向已下架模型的陈旧条目)。删除
        // 与「恢复启用」同语义,故意不做目录成员校验 —— 目录漂移后也要能清干净
        // (configuration-and-overrides.md §4;PR #744 review 第二十四轮)。
        if (!deps.clearProviderDisableOverrides) {
          throwIpcError('INTERNAL', 'disable override reset is not wired');
        }
        assertSameOwner();
        persist(() => deps.clearProviderDisableOverrides?.(i.providerId as string));
        deps.broadcastChanged();
        return { ok: true };
      }
      if (i.kind === 'provider-hidden') {
        // 隐藏只改陈列:与停用同一串行队列、同样的目录成员校验(只在写入方向),
        // 取消隐藏是删条目,目录漂移后也要能清掉。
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
        persist(() =>
          deps.setModelsDisabled(i.providerId as string, modelIds, i.disabled as boolean),
        );
      } else {
        if (i.disabled) await requireCatalogProviderOrRemotePlugin(i.providerId as string);
        assertSameOwner();
        persist(() => deps.setProviderDisabled(disableKey, i.disabled as boolean));
      }
      deps.broadcastChanged();
      return { ok: true };
    };
    // 隐藏只改陈列,不收窄任何调用权限:不走「先撤销云端备用分享,再确认本机收窄」这一步。
    // 否则一次纯显示操作会撤掉别人正在用的分享,服务器不可达时隐藏 / 取消隐藏还会直接失败。
    // 账号复核与串行写入队列照常(都在 run / enqueueDisableWrite 里)。
    if (i.kind === 'provider-hidden') return enqueueDisableWrite(run);
    return withAvailabilityPolicyMutation(disableKey, () => enqueueDisableWrite(run));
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
    // A connection merged into an account pool follows the pool's switch; a page opened before the merge must refresh.
    if (provider.subscriptionPoolAlias) throwIpcError('PRECONDITION_FAILED', 'provider is merged into an account pool');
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

  // ── 单模型上下文上限 ────────────────────────────────────────────────────────
  // 复用价格 override 的 target 解析与写入串行队列:两者都是 (provider, agent, model)
  // 粒度的设置类写入,同一把队列避免两种 override 交错落盘。
  const parseContextTargets = (input: unknown): ModelPriceOverrideTarget[] => {
    const target = parsePriceTarget(input);
    const related = (input as { relatedTargets?: unknown }).relatedTargets;
    if (related === undefined) return [target];
    if (!Array.isArray(related) || related.length > 2) {
      throwIpcError('INVALID_PARAMS', 'invalid related context targets');
    }
    const targets = [target, ...related.map(parsePriceTarget)];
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
  const readContextTargets = (targets: ModelPriceOverrideTarget[]): ModelContextLimitView => {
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
    // Metadata does not mutate credentials or transport. Holding the provider
    // route gate here would make Pi's refresh preview reject its own provider.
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
    // 读不做目录成员校验:目录漂移后 UI 仍要能显示并清掉指向已下架 id 的陈旧 override。
    const view = readContextTargets(targets);
    if (targets.length === 1 && targets[0]!.agent === 'codex') {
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
        if (pctInput !== null) for (const target of targets) await requirePriceTargetModel(target);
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

  const modelSettingsSetContext = async (targetInput: unknown, limitInput: unknown, ownerInput: unknown) => {
      assertContextOwner(ownerInput);
      const targets = parseContextTargets(targetInput);
      const target = targets[0]!;
      const { write } = requireContextLimitDeps();
      // null = 恢复默认(删 override)。数值只挡「不是可用 token 数」这一类形状错误;
      // **不 clamp 到模型窗口** —— 路由把窗口配错时用户得能强行往上填(UI 侧给警示)。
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
          // 写入才校验目标在目录里:挡「合法长度但不存在的 id」被批量预埋进这份
          // 无界 key-value 文件(与停用轴同一条防线)。
          if (limit !== null) for (const t of targets) await requirePriceTargetModel(t);
          if (limit !== null) await deps.validateModelContextLimit?.(targets, limit);
          assertProviderMutationOwner(
            ownerAtIngress,
            'active account changed before persisting context limit override',
          );
          try {
            await write(targets, limit);
          } catch (err) {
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

  const requireCatalogImageInputDeps = (): {
    read: NonNullable<ProviderHandlerDeps['readModelCatalogImageInput']>;
    write: NonNullable<ProviderHandlerDeps['writeModelCatalogImageInput']>;
  } => {
    if (!deps.readModelCatalogImageInput || !deps.writeModelCatalogImageInput) {
      throwIpcError('INTERNAL', 'model catalog image input override is not wired');
    }
    return {
      read: deps.readModelCatalogImageInput,
      write: deps.writeModelCatalogImageInput,
    };
  };
  const parseCatalogImageInputTarget = (input: unknown): ModelPriceOverrideTarget =>
    parsePriceTarget(input);
  /**
   * SET/GET 的行目标：主目标 + 同行的其它引擎 id（relatedTargets）。与上下文上限同一套校验：
   * 必须同 provider、agent 不重复。写/读都覆盖全部 id —— 运行期读的是 pi 侧 id，主展示引擎
   * 的 id 与它不一定相同。
   */
  const parseCatalogImageInputTargets = (input: unknown): ModelPriceOverrideTarget[] => {
    const target = parseCatalogImageInputTarget(input);
    const related = (input as { relatedTargets?: unknown }).relatedTargets;
    if (related === undefined) return [target];
    if (!Array.isArray(related) || related.length > 2) {
      throwIpcError('INVALID_PARAMS', 'invalid related image input targets');
    }
    const targets = [target, ...related.map(parsePriceTarget)];
    if (
      targets.some((candidate) => candidate.providerId !== target.providerId) ||
      new Set(targets.map((candidate) => candidate.agent)).size !== targets.length
    ) {
      throwIpcError(
        'INVALID_PARAMS',
        'image input targets must name distinct harnesses of one provider',
      );
    }
    return targets;
  };
  /** 多目标读回：任一声明即视为已声明，取第一个非空值（写入总是一起写，正常情况下同步）。 */
  const readCatalogImageInputTargets = (targets: readonly ModelPriceOverrideTarget[]) => {
    const { read } = requireCatalogImageInputDeps();
    const views = targets.map((target) => read(target));
    // 展示值优先取运行期真正消费该能力的引擎（Pi）那一侧：它才是“会不会真的收图”的答案。
    // 仅当各引擎声明不一致（手改文件/旧版单键写入的存量数据）时两者才会不同。
    const piIndex = targets.findIndex((target) => target.agent === 'pi');
    const ordered = piIndex >= 0 ? [views[piIndex]!, ...views.filter((_, i) => i !== piIndex)] : views;
    const firstNonNull = ordered.find((view) => view.value !== null)?.value ?? null;
    const head = views[0]!;
    return {
      value: firstNonNull,
      isCustomized: views.some((view) => view.isCustomized),
      // 任一引擎与首个引擎的 (value, isCustomized) 不同 = 分叉（含“一边声明、一边跟随目录”）。
      // UI 据此允许“重选当前项”把各引擎键写回一致。
      ...(views.some((view) => view.value !== head.value || view.isCustomized !== head.isCustomized)
        ? { diverged: true }
        : {}),
    };
  };
  // value 只在 SET 上校验：GET 请求本来就没有这个字段。
  const parseCatalogImageInputValue = (input: unknown): boolean | null => {
    const value = (input as { value?: unknown }).value;
    if (value !== null && typeof value !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'image input override value must be boolean or null');
    }
    return value;
  };

  registry.handle(MAKER_INVOKE.MODEL_CATALOG_IMAGE_INPUT_GET, async (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    const targets = parseCatalogImageInputTargets(input);
    // 读不做目录成员校验：目录漂移后 UI 仍要能显示并清掉指向已下架 id 的陈旧 override。
    return readCatalogImageInputTargets(targets);
  });

  registry.handle(
    MAKER_INVOKE.MODEL_CATALOG_IMAGE_INPUT_SET,
    async (event, input: unknown) => {
      assertTrustedProviderMutationSender(event);
      const targets = parseCatalogImageInputTargets(input);
      const target = targets[0]!;
      const value = parseCatalogImageInputValue(input);
      const { write } = requireCatalogImageInputDeps();
      // 网关模型的能力声明由服务端目录控制，不开放本机 override：按钮已 disable，但受信
      // renderer 能绕过按钮直接调 preload，所以在这里再拒一次（与价格 override 同一道门）。
      if (target.providerId === 'xd') {
        throwIpcError('INVALID_PARAMS', 'Cindy AI Gateway model capabilities are server-controlled');
      }
      // 组织托管供应商的能力由管理员下发：override 是本机最高优先级，不加这道门就能让运行期
      // 能力偏离企业配置。与价格 override 同一位置、同一错误码（UI 侧也一并禁用控件）。
      if (deps.isOrganizationManagedProviderId(target.providerId)) {
        throwIpcError('PERMISSION_DENIED', 'Enterprise model capabilities are managed by your organization');
      }
      const ownerAtIngress = captureProviderOwnerSession();
      return withProviderConfigMutation(target.providerId, () =>
        enqueuePriceMutation(async () => {
          // 目录成员校验必须在队列内：它带着 await，放在队列外会拿旧账号目录校验、再把结果
          // 落到新账号的文件里（与价格/上下文上限两个姊妹 handler 同一顺序）。
          // value=null 是「恢复跟随目录」，不校验成员 —— 目录漂移后的陈旧 override 必须能清掉。
          if (value !== null) {
            for (const candidate of targets) await requirePriceTargetModel(candidate);
          }
          assertProviderMutationOwner(
            ownerAtIngress,
            'active account changed before persisting image input override',
          );
          try {
            await write(targets, value);
          } catch (err) {
            log.warn('model catalog image input override persist failed', {
              providerId: target.providerId,
              agent: target.agent,
              modelId: target.modelId,
              error: err instanceof Error ? err.message : String(err),
            });
            // 手改文件里有本版本无法保留的条目：把指引带给用户（可执行），而不是「保存失败」。
            if (err instanceof ModelCatalogOverrideLossError) {
              throwIpcError('PRECONDITION_FAILED', err.message);
            }
            throwIpcError('INTERNAL', 'failed to persist model catalog image input override');
          }
          // 写盘不会自动生效：先重读 override 注入活动目录，再刷新目录并广播
          // PROVIDER_CHANGED（不是 pricing 通道 —— 能力变了要让 renderer 重拉 provider
          // 视图，抽屉据此刷新；价格通道只推价格）。
          deps.syncLocalCatalogOverrides?.();
          await refreshCatalogAfterCommit();
          deps.broadcastChanged();
          return readCatalogImageInputTargets(targets);
        }),
      );
    },
  );

  // One mutation implementation for manual forms and confirmed secret-bearing imports.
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
    const config = input as CustomProviderConfig;
    if (options.bindGeminiImages) {
      const routes = Object.entries(config.runtimes);
      if (config.auth && config.auth.method !== 'apiKey' || !routes.length || routes.some(([agent, route]) =>
        !isGeminiChatEndpoint(route?.baseUrl) || !keys[agent as AgentKind]?.trim())
        || new Set(Object.values(keys).map(key => key.trim())).size !== 1) {
        throwIpcError('INVALID_PARAMS', 'Gemini image generation requires one Google AI Studio key');
      }
    }
    if (isByokProviderId(config.id) || deps.isOrganizationManagedProviderId(config.id)) {
      throwIpcError('PERMISSION_DENIED', 'Enterprise connections are managed by your organization');
    }
    if (isManagedSidecarProviderId(config.id)) {
      throwIpcError(
        'PERMISSION_DENIED',
        'managed local providers cannot be created from the custom form',
      );
    }
    const separated = splitCustomProviderHeaders(config);
    const ownerAtIngress = captureProviderOwnerSession();
    return withProviderConfigMutation(config.id, async (commitRouteMutation) => {
      let codexHostPrepared = false;
      assertProviderMutationOwner(ownerAtIngress);
      if (await customProviderExists(config.id)) {
        throwIpcError('ALREADY_EXISTS', `custom provider '${config.id}' already exists`);
      }
      // 前面的异步存在性查询期间可能换号；写 key/header 前复核。
      assertProviderMutationOwner(ownerAtIngress);
      separated.config = sanitizeModelSources(separated.config, null, keys, separated.headers);
      const targetCodexConfigSignature =
        deps.codexCustomProviderConfigSignature?.(separated.config) ?? '';
      if (assertActionCurrent) await assertActionCurrent();
      assertProviderMutationOwner(ownerAtIngress);
      const preparation = await prepareCodexCustomProviderChange(
        targetCodexConfigSignature.length > 0,
        options,
        ownerAtIngress,
      );
      if (preparation.confirmation) return preparation.confirmation;
      codexHostPrepared = preparation.prepared;
      try {
        if (assertActionCurrent) await assertActionCurrent();
        assertProviderMutationOwner(ownerAtIngress);
        const credentialSnapshots = stageProviderCredentials(
          config.id,
          planProviderKeyMutations(config, keys, 'create'),
          planProviderHeaderMutations(config, separated.headers, 'create'),
          commitRouteMutation,
        );
        try {
          await createCustomProvider(separated.config);
          assertProviderMutationOwner(ownerAtIngress);
          if (options.bindGeminiImages) {
            try {
              await bindGeminiImageConnection(config.id);
            } catch (error) {
              assertProviderMutationOwner(ownerAtIngress);
              await deleteCustomProvider(config.id);
              throw error;
            }
          }
        } catch (error) {
          // 换号后不在 B 的 secret store 执行 A 的回滚。
          assertProviderMutationOwner(ownerAtIngress);
          if (!restoreProviderCredentials(config.id, credentialSnapshots)) {
            commitRouteMutation();
            throwIpcError(
              'INTERNAL',
              'provider creation failed and credentials could not be rolled back',
            );
          }
          throw error;
        }
        assertProviderMutationOwner(ownerAtIngress);
        await afterChange(codexHostPrepared, commitRouteMutation);
        assertProviderMutationOwner(ownerAtIngress);
        return { ok: true };
      } finally {
        if (codexHostPrepared) deps.cancelCodexCustomProviderHostChange?.();
      }
    });
  }
  /**
   * 多目标读回。展示值**只认运行期真正消费档位的那一侧（Pi）**：Pi 侧「跟随供应商」
   * 就显示跟随，不能回落到别的引擎的声明上 —— 那会把 Codex 的值说成 Pi 的实际状态。
   * 没有任何 Pi 侧目标时（该行没有 Pi 投影）才退回首个非空值。
   *
   * 档位数组按**内容**比较而非引用：每次读盘都会造新数组，引用比较会把「两侧声明
   * 完全一致」永远误判成 diverged，进而让「重选当前项」触发无效落盘与整目录刷新。
   */
  const readCatalogThinkingTargets = (targets: readonly ModelPriceOverrideTarget[]) => {
    const { read } = requireCatalogThinkingDeps();
    const views = targets.map((target) => read(target));
    const piIndex = targets.findIndex((target) => target.agent === 'pi');
    const sameTiers = (a: string[] | null, b: string[] | null): boolean =>
      a === b || (a !== null && b !== null && a.length === b.length && a.every((t, i) => t === b[i]));
    const primary = piIndex >= 0 ? views[piIndex]! : views[0]!;
    const value = primary.value ?? (piIndex >= 0 ? null : views.find((view) => view.value !== null)?.value ?? null);
    return {
      value,
      // 默认档跟着展示值那一侧走：写入侧靠它避免猜「排序第一档」把厂商默认改掉。
      ...(value !== null ? { defaultEffort: primary.defaultEffort ?? null } : {}),
      isCustomized: views.some((view) => view.isCustomized),
      ...(views.some((view) => !sameTiers(view.value, primary.value) || view.isCustomized !== primary.isCustomized)
        ? { diverged: true }
        : {}),
    };
  };
  /** 目录认可的思考档位全集；IPC 边界用它挡住非法档位，避免写出必然被 sanitize 丢弃的条目。 */
  const VALID_THINKING_TIERS = new Set<Effort>([
    'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra',
  ]);
  const requireCatalogThinkingDeps = (): {
    read: NonNullable<ProviderHandlerDeps['readModelCatalogThinking']>;
    write: NonNullable<ProviderHandlerDeps['writeModelCatalogThinking']>;
  } => {
    if (!deps.readModelCatalogThinking || !deps.writeModelCatalogThinking) {
      throwIpcError('INTERNAL', 'model catalog thinking override is not wired');
    }
    return {
      read: deps.readModelCatalogThinking,
      write: deps.writeModelCatalogThinking,
    };
  };
  /**
   * 思考档位的合法档位集合与目录同源(Effort)。非法档位在 IPC 边界就拒 —— 写下去只会被
   * sanitize 判成整条无效，用户界面表现为「保存了但没生效」，真正原因不落在任何界面上。
   */
  const parseCatalogThinkingTiers = (input: unknown): Effort[] | null => {
    const value = (input as { value?: unknown }).value;
    if (value === null) return null;
    // 空数组是三态里的「显式不支持思考」，不是非法输入：底层 sanitize 明确支持
    // `efforts: []` 配 `defaultEffort: null`（localCatalogOverrides 的 additionModelFor
    // 同款分支）。把它一并拒掉会让抽屉的第三态永远存不下来，用户只看到保存失败。
    if (!Array.isArray(value)) {
      throwIpcError('INVALID_PARAMS', 'thinking tiers must be an array or null');
    }
    const tiers = value.map((tier) => {
      if (typeof tier !== 'string' || !VALID_THINKING_TIERS.has(tier as Effort)) {
        throwIpcError('INVALID_PARAMS', `invalid thinking tier '${String(tier)}'`);
      }
      return tier as Effort;
    });
    if (new Set(tiers).size !== tiers.length) {
      throwIpcError('INVALID_PARAMS', 'thinking tiers must not repeat');
    }
    return tiers;
  };
  const parseCatalogThinkingDefault = (input: unknown, tiers: Effort[] | null): Effort | null => {
    const raw = (input as { defaultEffort?: unknown }).defaultEffort;
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'string' || !VALID_THINKING_TIERS.has(raw as Effort)) {
      throwIpcError('INVALID_PARAMS', `invalid default thinking tier '${String(raw)}'`);
    }
    if (tiers === null || !tiers.includes(raw as Effort)) {
      throwIpcError('INVALID_PARAMS', 'default thinking tier must be one of the declared tiers');
    }
    // unreachable：上面的 includes 已保证 tiers 非空时 defaultEffort 在集合内。
    return raw as Effort;
  };

  registry.handle(MAKER_INVOKE.MODEL_CATALOG_THINKING_GET, async (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    const targets = parseCatalogImageInputTargets(input);
    // 读不做目录成员校验：目录漂移后 UI 仍要能显示并清掉指向已下架 id 的陈旧 override。
    return readCatalogThinkingTargets(targets);
  });

  registry.handle(
    MAKER_INVOKE.MODEL_CATALOG_THINKING_SET,
    async (event, input: unknown) => {
      assertTrustedProviderMutationSender(event);
      const targets = parseCatalogImageInputTargets(input);
      const target = targets[0]!;
      const tiers = parseCatalogThinkingTiers(input);
      const defaultEffort = parseCatalogThinkingDefault(input, tiers);
      const { write } = requireCatalogThinkingDeps();
      // 网关模型的能力声明由服务端目录控制，不开放本机 override：按钮已 disable，但受信
      // renderer 能绕过按钮直接调 preload，所以在这里再拒一次（与图片输入 override 同一道门）。
      if (target.providerId === 'xd') {
        throwIpcError('INVALID_PARAMS', 'Cindy AI Gateway model capabilities are server-controlled');
      }
      // 组织托管供应商的能力由管理员下发：override 是本机最高优先级，不加这道门就能让运行期
      // 能力偏离企业配置。与价格 override 同一位置、同一错误码（UI 侧也一并禁用控件）。
      if (deps.isOrganizationManagedProviderId(target.providerId)) {
        throwIpcError('PERMISSION_DENIED', 'Enterprise model capabilities are managed by your organization');
      }
      const ownerAtIngress = captureProviderOwnerSession();
      return withProviderConfigMutation(target.providerId, () =>
        enqueuePriceMutation(async () => {
          // 目录成员校验必须在队列内：它带着 await，放在队列外会拿旧账号目录校验、再把结果
          // 落到新账号的文件里（与价格/上下文上限/图片输入这几个姊妹 handler 同一顺序）。
          // value=null 是「恢复跟随目录」，不校验成员 —— 目录漂移后的陈旧 override 必须能清掉。
          if (tiers !== null) {
            for (const candidate of targets) await requirePriceTargetModel(candidate);
          }
          assertProviderMutationOwner(
            ownerAtIngress,
            'active account changed before persisting thinking override',
          );
          try {
            await write(targets, tiers, defaultEffort);
          } catch (err) {
            log.warn('model catalog thinking override persist failed', {
              providerId: target.providerId,
              modelId: target.modelId,
              tiers,
              error: err instanceof Error ? err.message : String(err),
            });
            throwIpcError('INTERNAL', 'failed to persist model catalog thinking override');
          }
          // 写盘不会自动生效：先重读 override 注入活动目录，再刷新目录并广播
          // PROVIDER_CHANGED（不是 pricing 通道 —— 档位变了要让 renderer 重拉 provider
          // 视图，抽屉据此把「跟随供应商」的括注刷新成新值）。
          deps.syncLocalCatalogOverrides?.();
          await refreshCatalogAfterCommit();
          deps.broadcastChanged();
        }),
      );
    },
  );

  registry.handle(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, (event, input, keys, options) =>
    createProviderFromInput(event, input, keys, options));
  mainProcessProviderCreate = (input, keys) => createProviderFromInput(MAIN_PROCESS_SENDER, input, keys);

  /** Credential identity changes invalidate labels before an optional re-discovery. */
  async function clearCredentialModelSources(providerId: string, isCurrent: () => boolean): Promise<void> {
    const runtimeId = runtimeCustomProviderId(providerId);
    const source = (deps.getModelCatalog().providers ?? []).find(provider => provider.id === runtimeId);
    if (!source || !Object.values(source.models ?? {}).some(models => models?.some(model => model.discoveredSource))) return;
    const previous = await getCustomProvider(storedCustomProviderId(providerId));
    if (!previous || !isCurrent()) return;
    const next = { ...previous, runtimes: Object.fromEntries(Object.entries(previous.runtimes).map(([agent, runtime]) => [
      agent, runtime && { ...runtime, models: runtime.models.map(({ discoveredSource: _source, ...model }) => model) },
    ])) };
    if (!await updateCustomProviderIfUnchanged(previous.id, previous, next)) {
      if (isCurrent()) throwIpcError('INTERNAL', 'provider changed while invalidating model sources');
      return;
    }
    if (isCurrent()) await deps.refreshCatalog();
  }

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
    let config = input as CustomProviderConfig;
    if (deps.isOrganizationManagedProviderId(config.id)) {
      throwIpcError('PERMISSION_DENIED', 'Enterprise connections are managed by your organization');
    }
    if (isManagedSidecarProviderId(config.id)) {
      throwIpcError(
        'PERMISSION_DENIED',
        'managed local providers cannot be edited from the custom form',
      );
    }
    let separated = splitCustomProviderHeaders(config);
    const ownerAtIngress = captureProviderOwnerSession();
    return withProviderConfigMutation(config.id, async (commitRouteMutation) => {
      let generation: symbol | null = null;
      let codexHostPrepared = false;
      let speechReferenceAdded = false;
      let withdrawnResult: { removed: { agent: AgentKind; modelId: string }[]; goneIds: string[] } | null = null;
      try {
        // per-provider 队列等待结束后才读取该 owner 的 DB / secrets。
        assertProviderMutationOwner(ownerAtIngress);
        const previous = await getCustomProvider(config.id);
        assertProviderMutationOwner(ownerAtIngress);
        if (!previous) throwIpcError('NOT_FOUND', `custom provider '${config.id}' not found`);
        if (options.removeWithdrawnModels) {
          // #11298: never apply a review to a stale renderer snapshot; the latest saved
          // connection decides which confirmed rows are still withdrawal candidates.
          if (Object.keys(keys).length) throwIpcError('INVALID_PARAMS', 'withdrawal removal cannot change credentials');
          const result = removeConfirmedWithdrawnModels(previous, options.removeWithdrawnModels);
          config = result.config;
          withdrawnResult = { removed: result.removed, goneIds: result.goneIds };
          const validation = validateCustomProviderConfig(config, { allowLegacyXai: true });
          if (!validation.ok) throwIpcError(validation.code, validation.message);
          separated = splitCustomProviderHeaders(config);
        } else if (options.appendSpeechModelsOnly || options.appendRealtimeModelsOnly) {
          if (Object.keys(keys).length) throwIpcError('INVALID_PARAMS', 'speech additions cannot change credentials');
          try {
            config = appendSpeechModels(previous, config, deps.listPresets(),
              options.appendRealtimeModelsOnly ? 'realtime' : 'audio_speech', deps.getModelCatalog().modelRegistry);
          }
          catch { throwIpcError('INVALID_PARAMS', 'connection changed or invalid speech additions'); }
          const validation = validateCustomProviderConfig(config, { allowLegacyXai: true });
          if (!validation.ok) throwIpcError(validation.code, validation.message);
          separated = splitCustomProviderHeaders(config);
        } else if (resolveLatest) {
          // Main-only key import merges under the same queue, never from a stale UI snapshot.
          config = resolveLatest(previous);
          const latestValidation = validateCustomProviderConfig(config, { allowLegacyXai: true });
          if (!latestValidation.ok) throwIpcError(latestValidation.code, latestValidation.message);
          separated = splitCustomProviderHeaders(config);
        }
        if (options.speechReferenceRefreshAgents) {
          const providers = await deps.listProviders({ allowSideEffects: false, snapshotOnly: true });
          assertProviderMutationOwner(ownerAtIngress);
          const provider = providers.find(p => p.id === runtimeCustomProviderId(config.id));
          const reference = provider && missingSpeechReference(
            provider, config, new Set(options.speechReferenceRefreshAgents), deps.getModelCatalog(),
          );
          if (reference) {
            config = structuredClone(config);
            config.runtimes[reference.agent]!.models.push(reference.model);
            const validation = validateCustomProviderConfig(config, { allowLegacyXai: true });
            if (!validation.ok) throwIpcError(validation.code, validation.message);
            separated = splitCustomProviderHeaders(config);
            speechReferenceAdded = true;
          }
        }
        // 即便 OAuth 描述符没变，runtime / model 编辑也必须让旧登录尾部的自动发现失效，
        // 否则旧 endpoint 的迟到结果可能合并进刚保存的新配置。
        generation = beginOAuthMutation(config.id);
        const authMethodChanged =
          (previous.auth?.method ?? 'apiKey') !== (config.auth?.method ?? 'apiKey');
        const oauthDescriptorChanged =
          oauthDescriptorSignature(previous) !== oauthDescriptorSignature(config);
        const oauthBindingChanged =
          oauthDescriptorChanged
          || oauthRuntimeEndpointSignature(previous) !== oauthRuntimeEndpointSignature(config);
        const shouldResetOAuth = authMethodChanged || oauthBindingChanged;
        // API key 的写 / 删与配置更新处于同一 main 队列；若后续 OAuth 清理或 DB 写失败，
        // 用原值回滚，确保并发窗口不能把另一份配置和密钥拼在一起。
        // key/header 的 storage key 按当前 owner 动态解析，写入前必须仍是发起方。
        assertProviderMutationOwner(ownerAtIngress);
        // Only the explicitly bound connection shares rotations between its official
        // Google routes. An independently configured proxy always keeps its own key.
        const googleAgents = (VALID_AGENTS as readonly AgentKind[]).filter(agent =>
          isGeminiChatEndpoint(config.runtimes[agent]?.baseUrl));
        if (googleAgents.some(agent => keys[agent]?.trim()) &&
          googleAgents.length > 1 && geminiImageConnectionId() === config.id) {
          const replacements = new Set(googleAgents.map(agent => keys[agent]?.trim()).filter(Boolean));
          if (replacements.size > 1) throwIpcError('INVALID_PARAMS', 'Use one Google Gemini API key');
          for (const agent of googleAgents) keys[agent] = [...replacements][0];
        }
        const keyMutations = effectiveProviderKeyMutations(
          config.id,
          planProviderKeyMutations(config, keys, 'update', previous),
        );
        const headerMutations = effectiveProviderHeaderMutations(
          config.id,
          planProviderHeaderMutations(config, separated.headers, 'update', previous),
        );
        // Withdrawal removal derives its config from the stored one; refresh saves must
        // prove each runtime's listing with a receipt still matching this connection.
        const markerAgents = options.removeWithdrawnModels ? 'all' as const : new Set(
          Object.entries(options.listingReceipts ?? {}).flatMap(([agent, receipt]) =>
            receipt && consumeListingReceipt(receipt, config.id, agent as AgentKind) ? [agent] : []));
        separated.config = sanitizeModelSources(separated.config, previous, keys, separated.headers,
          new Set([...keyMutations, ...headerMutations].map(mutation => mutation.agent)), markerAgents);
        const codexCredentialGenerationChanged =
          keyMutations.some((mutation) => mutation.agent === 'codex') ||
          headerMutations.some((mutation) => mutation.agent === 'codex') ||
          authMethodChanged ||
          (config.auth?.method === 'oauth' && oauthBindingChanged);
        const previousCodexConfigSignature =
          deps.codexCustomProviderConfigSignature?.(previous) ?? '';
        const targetCodexConfigSignature =
          deps.codexCustomProviderConfigSignature?.(separated.config) ?? '';
        const codexHostChangeRequired =
          previousCodexConfigSignature !== targetCodexConfigSignature ||
          (codexCredentialGenerationChanged &&
            (previousCodexConfigSignature.length > 0 || targetCodexConfigSignature.length > 0));
        if (assertActionCurrent) await assertActionCurrent();
        assertProviderMutationOwner(ownerAtIngress);
        const preparation = await prepareCodexCustomProviderChange(
          codexHostChangeRequired,
          options,
          ownerAtIngress,
        );
        if (preparation.confirmation) return preparation.confirmation;
        codexHostPrepared = preparation.prepared;
        if (assertActionCurrent) await assertActionCurrent();
        assertProviderMutationOwner(ownerAtIngress);
        const credentialSnapshots = stageProviderCredentials(
          config.id,
          keyMutations,
          headerMutations,
          commitRouteMutation,
        );
        // 先阻止在途 flow 写回，再改描述符；否则旧 flow 可能在 clear 后迟到落一枚旧 token。
        if (shouldResetOAuth) deps.oauthCancel(config.id);
        // 旧 client / endpoint 下签发的 token 不能沿用到新 OAuth 描述符；切到 API key /
        // 无鉴权时也清掉不再可达的 blob。删除失败时必须在配置变更前中止，避免重启后
        // 旧 token 被新 client / endpoint 重新激活。
        let restoreOAuthCredentials: (() => boolean) | null = null;
        let updated: CustomProviderConfig | null;
        try {
          if (shouldResetOAuth) {
            assertProviderMutationOwner(ownerAtIngress);
            restoreOAuthCredentials = deps.removeOAuthCredentials(config.id);
            if (!restoreOAuthCredentials) {
              throwIpcError('INTERNAL', 'failed to remove existing OAuth credentials');
            }
          }
          updated = await updateCustomProvider(config.id, separated.config);
          assertProviderMutationOwner(ownerAtIngress);
        } catch (err) {
          // 若 DB 写入 await 期间换号，不能把 A 的凭证补偿写入 B。
          assertProviderMutationOwner(ownerAtIngress);
          const oauthRestored = !restoreOAuthCredentials || restoreOAuthCredentials();
          const credentialsRestored = restoreProviderCredentials(config.id, credentialSnapshots);
          if (!oauthRestored || !credentialsRestored) {
            commitRouteMutation();
            throwIpcError(
              'INTERNAL',
              'provider update failed and existing credentials could not be restored',
            );
          }
          throw err;
        }
        if (!updated) {
          assertProviderMutationOwner(ownerAtIngress);
          const oauthRestored = !restoreOAuthCredentials || restoreOAuthCredentials();
          const credentialsRestored = restoreProviderCredentials(config.id, credentialSnapshots);
          if (!oauthRestored || !credentialsRestored) {
            commitRouteMutation();
            throwIpcError(
              'INTERNAL',
              'provider disappeared during update and existing credentials could not be restored',
            );
          }
          throwIpcError('NOT_FOUND', `custom provider '${config.id}' not found`);
        }
        assertProviderMutationOwner(ownerAtIngress);
        modelSourceConfigGenerations.set(config.id, Symbol(config.id));
        await afterChange(
          codexHostPrepared,
          codexHostChangeRequired ? commitRouteMutation : undefined,
        );
        assertProviderMutationOwner(ownerAtIngress);
        return { ok: true, ...(speechReferenceAdded ? { speechReferenceAdded: true as const } : {}),
          ...(withdrawnResult ? { withdrawnRemoved: withdrawnResult.removed, withdrawnGoneIds: withdrawnResult.goneIds } : {}) };
      } finally {
        if (codexHostPrepared) deps.cancelCodexCustomProviderHostChange?.();
        if (generation !== null) finishOAuthMutation(config.id, generation);
      }
    });
  }
  // Credential-only cloud edits retain the latest configuration inside the native queue.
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
    if (deps.isOrganizationManagedProviderId(providerId)) {
      throwIpcError('PERMISSION_DENIED', 'Enterprise connections are managed by your organization');
    }
    const runtimeProviderId = runtimeCustomProviderId(providerId);
    const ownerAtIngress = captureProviderOwnerSession();
    return withProviderConfigMutation(providerId, async (commitRouteMutation) => {
      let codexHostPrepared = false;
      // 同类 delete 也会在 per-provider 队列后写 owner-scoped 凭证。
      assertProviderMutationOwner(ownerAtIngress);
      const previous = await getCustomProvider(providerId);
      assertProviderMutationOwner(ownerAtIngress);
      if (expectedConfig && JSON.stringify(previous) !== JSON.stringify(expectedConfig))
        throwIpcError('PRECONDITION_FAILED', 'Connection changed');
      if (assertActionCurrent) await assertActionCurrent();
      assertProviderMutationOwner(ownerAtIngress);
      const codexHostChangeRequired = Boolean(
        previous && (deps.codexCustomProviderConfigSignature?.(previous) ?? '').length > 0,
      );
      const preparation = await prepareCodexCustomProviderChange(
        codexHostChangeRequired,
        options,
        ownerAtIngress,
      );
      if (preparation.confirmation) return preparation.confirmation;
      codexHostPrepared = preparation.prepared;
      const generation = beginOAuthMutation(providerId);
      try {
        if (assertActionCurrent) await assertActionCurrent();
        assertProviderMutationOwner(ownerAtIngress);
        if (previous?.auth?.native === 'codex') {
          await deps.retireCodexAccount?.(providerId);
          assertProviderMutationOwner(ownerAtIngress);
        }
        const deleteConnection = async () => {
          // Stop first: no owner-scoped settings or credentials may be staged while waiting.
          assertProviderMutationOwner(ownerAtIngress);
          deps.oauthCancel(providerId);
          // OAuth 形态自定义供应商的凭证 blob 一并清掉（apiKey 形态无 blob，幂等无害）。
          let restoreOAuthCredentials: (() => boolean) | null = null;
          let restoreDisableOverrides: (() => boolean) | null = null;
          let restorePriceOverrides: (() => boolean) | null = null;
          let restoreOrder: (() => boolean) | null = null;
          let restoreCompactionOverrides: (() => boolean) | null = null;
          // 整个删除事务(清 override → 删凭证 → 删配置 → 刷目录)在 disable 写队列**内**
          // 执行,持队列直到 afterChange 刷完 active-catalog:只把清理入队的话,清理落盘
          // 后队列即释放,「删除完成前」的窗口里并发 MODEL_DISABLE_SET 仍能从未刷新的
          // listProviders() 里找到该 provider、预埋新 override,同 id 重建照旧复活停用
          // 状态。整体持锁后,并发写会排到目录刷新之后,成员校验自然拒绝
          // (PR #744 review 第二十二轮)。队列内不得再调 enqueueDisableWrite(自等死锁),
          // 清理与恢复都直接调用。
          await enqueueDisableWrite(async () => {
            // 进入 disable 全局队列后可能再次换号；以下会写 owner-scoped override/OAuth blob。
            if (assertActionCurrent) await assertActionCurrent();
            assertProviderMutationOwner(ownerAtIngress);
            const credentialSnapshots = stageProviderCredentials(
              providerId,
              (VALID_AGENTS as readonly AgentKind[]).map((agent) => ({
                agent,
                replacement: null,
              })),
              planProviderHeaderMutations(
                { id: providerId, name: providerId, runtimes: {} },
                {},
                'delete',
              ),
              commitRouteMutation,
              { deferUnrecoverableRemovals: true },
            );
            try {
              // 停用 override 清理进事务(第二十轮):放在配置删除之前,后续任一步失败
              // 由恢复函数把停用状态原样写回;清理自身抛错时事务未产生破坏,删除中止,
              // 不再出现「配置删了、override 残留」让同 id 重建复活旧停用状态。
              restoreDisableOverrides =
                deps.stageClearProviderDisableOverrides?.(runtimeProviderId) ?? null;
              restorePriceOverrides =
                deps.stageClearProviderModelPriceOverrides?.(runtimeProviderId) ?? null;
              restoreCompactionOverrides =
                deps.stageClearProviderModelCompaction?.(runtimeProviderId) ?? null;
              assertProviderMutationOwner(ownerAtIngress);
              if (previous) restoreOrder = deps.stageClearProviderOrder(runtimeProviderId);
              restoreOAuthCredentials = deps.removeOAuthCredentials(providerId);
              if (!restoreOAuthCredentials) {
                throwIpcError('INTERNAL', 'failed to remove existing OAuth credentials');
              }
              await deleteCustomProvider(providerId);
              restoreOrder = null; // The deletion is committed, even if the owner changed.
              if (providerId === MANAGED_OLLAMA_PROVIDER_ID) notifyManagedOllamaRemoved();
              assertProviderMutationOwner(ownerAtIngress);
            } catch (err) {
              const orderRestored = !restoreOrder || restoreOrder();
              assertProviderMutationOwner(ownerAtIngress);
              const overridesRestored = !restoreDisableOverrides || restoreDisableOverrides();
              const pricesRestored = !restorePriceOverrides || restorePriceOverrides();
              const compactionRestored = !restoreCompactionOverrides || restoreCompactionOverrides();
              const oauthRestored = !restoreOAuthCredentials || restoreOAuthCredentials();
              const credentialsRestored = restoreProviderCredentials(providerId, credentialSnapshots);
              if (!oauthRestored || !credentialsRestored || !overridesRestored || !pricesRestored || !compactionRestored || !orderRestored) {
                commitRouteMutation();
                throwIpcError(
                  'INTERNAL',
                  'provider deletion failed and existing credentials could not be restored',
                );
              }
              throw err;
            }
            // DB 删除已提交后再清理不可解密的旧密文：失败只记告警、不阻断目录刷新。
            assertProviderMutationOwner(ownerAtIngress);
            for (const agent of credentialSnapshots.deferredUnrecoverableKeyAgents) {
              const removed = deps.removeCustomProviderKey(providerId, agent);
              if (!removed.success) {
                log.warn('failed to remove undecryptable custom provider key after deletion', {
                  providerId,
                  agent,
                  error: removed.error ?? 'remove_failed',
                });
              }
            }
            for (const agent of credentialSnapshots.deferredUnrecoverableHeaderAgents) {
              const removed = deps.removeCustomProviderHeaders(providerId, agent);
              if (!removed.success) {
                log.warn('failed to remove undecryptable custom provider headers after deletion', {
                  providerId,
                  agent,
                  error: removed.error ?? 'remove_failed',
                });
              }
            }
            if (Object.hasOwn(readProviderConnectionIcons(), runtimeProviderId)) {
              await setProviderConnectionIcon(runtimeProviderId, null).catch(() => {
                log.warn('Failed to clear connection icon after provider deletion', { providerId });
              });
              assertProviderMutationOwner(ownerAtIngress);
            }
            // 展示配置损坏或不可读时只记录，不能阻断删除后的目录刷新与供应商组清理。
            let hasCustomName = false;
            try {
              hasCustomName = readProviderPresentation(runtimeProviderId, { allowSideEffects: false }).name !== undefined;
            } catch {
              log.warn('Failed to read presentation name after provider deletion', { providerId });
            }
            if (hasCustomName) {
              await setProviderPresentation(runtimeProviderId, { name: null }).catch(() => {
                log.warn('Failed to clear presentation name after provider deletion', { providerId });
              });
              assertProviderMutationOwner(ownerAtIngress);
            }
            // 在队列内尝试刷新目录；刷新失败不撤销已经提交的删除。
            // 凭证/override 的恢复只覆盖删除本身失败的场景。
            await afterChange(codexHostPrepared, commitRouteMutation);
            assertProviderMutationOwner(ownerAtIngress);
            deps.broadcastPricingChanged();
            // 删除连接即删除它的供应商组(provider-groups.md §3)：同名重建会得到同一个 id，不能让旧组复活。
            await writeProviderGroup(providerId, null)
              .then(() => {
                deps.kickProviderGroupReshare?.('provider-delete');
                return pruneProviderGroupBindings(providerId, null);
              })
              .catch((error) => {
                log.warn('provider group cleanup after provider deletion failed', {
                  providerId,
                  error: error instanceof Error ? error.message : String(error),
                });
              });
          });
        };
        if (providerId === MANAGED_LLAMACPP_PROVIDER_ID) {
          try {
            await stopManagedLlamaCppService(deleteConnection);
          } catch {
            throwIpcError('PRECONDITION_FAILED', 'LLAMACPP_STOP_FAILED');
          }
        } else await deleteConnection();
        return { ok: true };
      } finally {
        if (codexHostPrepared) deps.cancelCodexCustomProviderHostChange?.();
        finishOAuthMutation(providerId, generation);
      }
    });
  };
  registry.handle(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, (event, providerId, ownerScope, options) =>
    deleteProviderFromInput(event, providerId, ownerScope, options));

  // 只读：目录 presets 段（创建对话框「从模板创建」消费）。
  registry.handle(
    MAKER_INVOKE.PROVIDER_PRESETS_LIST,
    async () => ({ presets: deps.listPresets(), modelRegistry: deps.getModelCatalog().modelRegistry }),
  );

  if (deps.bailianQuotaConnection) registry.handle(MAKER_INVOKE.PROVIDER_BAILIAN_QUOTA_CONNECTION, async (event, input: unknown) => {
    if (deps.isTrustedSender?.(event) !== true) throwIpcError('PERMISSION_DENIED', 'local renderer required');
    assertTrustedProviderMutationSender(event);
    const data = input as { providerId?: unknown; action?: unknown } | null;
    if (typeof data?.providerId !== 'string' || !data.providerId || data.providerId.length > 256 || (data.action !== 'connect' && data.action !== 'disconnect')) {
      throwIpcError('INVALID_PARAMS', 'invalid Bailian quota connection input');
    }
    return deps.bailianQuotaConnection!(data.providerId, data.action);
  });

  // 账户余额查询：查询型结构化返回（同 test-connection 例外条款）；仅网络/上游失败在结果 error 里，不抛。
  registry.handle(MAKER_INVOKE.PROVIDER_ACCOUNT_USAGE, async (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    const parsed = parseAccountUsageInput(input);
    if (!parsed) throwIpcError('INVALID_PARAMS', 'invalid account-usage input');
    return deps.accountUsage(parsed, deps.isTrustedSender?.(event) === true);
  });

  // 测试连接：查询型结构化返回（规则 13 例外条款——renderer 需要 code 渲染分类文案）。
  // 入参非法 / saved 解析失败（供应商不存在等）仍走 throwIpcError。
  const connectionTests = new Map<ProviderOAuthRendererSender, { id: string; controller: AbortController }>();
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
    // Old callers retain their single-test contract; new operations are owned by the sender.
    if (!parsed.requestId) {
      try { return await deps.testConnection(parsed); }
      catch { throwIpcError('INVALID_PARAMS', 'invalid saved provider connection'); }
    }
    if (!sender) throwIpcError('INVALID_PARAMS', 'missing test owner');
    if (connectionTests.has(sender)) throwIpcError('PRECONDITION_FAILED', 'connection test already running');
    const controller = new AbortController();
    const operation = { id: parsed.requestId, controller };
    connectionTests.set(sender, operation);
    const owner = captureProviderOwnerSession();
    const abort = () => controller.abort();
    sender.once?.('destroyed', abort);
    try {
      const result = await deps.testConnection(parsed, controller.signal);
      if (controller.signal.aborted || !providerMutationOwnerMatches(owner)) return { ok: false, latencyMs: 0, decision: 'cancelled' };
      return result;
    } catch { throwIpcError('INVALID_PARAMS', 'invalid provider connection test'); }
    finally {
      sender.removeListener?.('destroyed', abort);
      if (connectionTests.get(sender) === operation) connectionTests.delete(sender);
    }
  });

  // 获取模型列表：查询型结构化返回（同上例外条款）；仅网络/上游失败在结果 code 里，不抛。
  // Like provider creation, detection is local trusted settings only. Never expose keys via relay.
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
    sender.once?.('destroyed', abort);
    try {
      const result = await deps.detectProvider?.(parsed, controller.signal);
      if (controller.signal.aborted || !providerMutationOwnerMatches(owner)) return { candidates: [], reason: 'insufficient_evidence' };
      return result ?? { candidates: [], reason: 'insufficient_evidence' };
    } finally {
      sender.removeListener?.('destroyed', abort);
      if (detections.get(sender) === operation) detections.delete(sender);
    }
  });

  const fetchModelsFromInput = async (event: unknown, input: unknown): Promise<ProviderModelsFetchResult> => {
    // 这条查询会把 renderer 提供的 API key / 自定义 headers 带到目标 endpoint；
    // 与重新发现一样，必须先确认调用方是 Cindy 自有顶层页面，避免 WebView / 子 frame
    // 把 Main 变成可向任意 http(s) 地址发凭证请求的代理。
    assertTrustedProviderMutationSender(event);
    const parsed = parseModelsFetchInput(input);
    if (!parsed) throwIpcError('INVALID_PARAMS', 'invalid models-fetch input');
    if (parsed.savedProviderId) assertProviderConfigStable(parsed.savedProviderId);
    // 已保存供应商:main 侧按 (id, agent) 并入 main-only 鉴权请求头,无需 renderer 回读
    // 明文头。安全边界在 main —— renderer 传的 baseUrl/modelsUrl **不可信**(被注入 / 误用
    // 的顶层 Renderer 只要提交一个已知 savedProviderId + 攻击者控制的 baseUrl,就能把
    // Authorization 等厂商私密头越过 main-only 边界发到任意地址)。因此先按 savedProviderId
    // 读已存端点,把请求目标**钉回已存 baseUrl/modelsUrl**(完全从已存配置构造目标),
    // 再合并密文头;已存路由不存在(供应商已删 / 无该 runtime)则不合并密文头,按无头降级。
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
          // 解不开的旧密文头与读失败同样处理：不注入任何已存头。
          storedHeaders = typeof snapshot === 'symbol' ? null : snapshot;
        } catch {
          storedHeaders = null;
        }
        if (storedHeaders && Object.keys(storedHeaders).length > 0) {
          // renderer 显式头(现状不传)优先于已存头;目标已钉回已存端点,密文头不会外泄。
          parsed.headers = { ...storedHeaders, ...parsed.headers };
        }
      }
    }
    const owner = captureProviderOwnerSession();
    const id = parsed.savedProviderId ? storedCustomProviderId(parsed.savedProviderId) : null;
    const requestKey = `${id ?? parsed.baseUrl}::${parsed.agent}`;
    const generation = Symbol(requestKey);
    modelDiscoveryRequests.set(requestKey, generation);
    const revision = id ? getProviderRouteCredentialRevision(id) : 0;
    const configGeneration = id ? modelSourceConfigGenerations.get(id) : undefined;
    const current = () => providerMutationOwnerMatches(owner)
      && modelDiscoveryRequests.get(requestKey) === generation
      && (!id || (getProviderRouteCredentialRevision(id) === revision
        && modelSourceConfigGenerations.get(id) === configGeneration));
    if (allowGlmProbe && parsed.authMethod === 'apiKey' && parsed.apiKey?.trim() && (isGlmApiBase(parsed.baseUrl) || isGlmPresetRoute(parsed.baseUrl, parsed.catalogPresetId))) {
      const headers = realtimeHeaders(parsed.apiKey.trim(), parsed.catalogPresetId === 'zhipu-glm-cn' ? undefined : parsed.headers);
      const batch = parsed.refreshBatch ? JSON.stringify([owner, id, revision, parsed.refreshBatch]) : undefined;
      parsed.probeGlmFlash = () => current() ? probeGlmFlash(headers, current, batch) : Promise.resolve('unknown');
    }
    let result = await deps.fetchModels(parsed);
    const knownGateway = id && (deps.getModelCatalog().providers ?? []).some(provider =>
      provider.id === runtimeCustomProviderId(id) && Object.values(provider.models).some(models =>
        models?.some(model => model.opaqueModelId || model.discoveredSource)));
    if (knownGateway && result.ok && result.models && !result.models.some(model => model.discoverySnapshotId)) {
      const request = buildModelsFetchRequest(parsed);
      result = { ...result, models: issueModelSourceSnapshot(
        result.models.map(model => ({ ...model, opaqueModelId: true as const })), parsed.agent,
        modelSourceRequestSignature(request.url, request.init), true) };
    }
    if (!current() || (id && providerConfigMutationCounts.has(id))) return { ok: false, code: 'UNKNOWN', detail: 'model discovery context changed' };
    if (id && !result.ok) {
      // Deliberately omit connection IDs, URLs, headers and raw detail: upstream
      // errors may echo credentials. The stable classification is enough to triage.
      log.warn('saved provider model refresh failed', {
        agent: parsed.agent,
        code: result.code ?? 'UNKNOWN',
        ...(result.status !== undefined ? { status: result.status } : {}),
      });
    }
    bindModelSourceSnapshot(result.models, id ?? undefined, current);
    return id && result.ok
      ? { ...result, listingReceipt: issueListingReceipt(id, parsed.agent, revision, configGeneration) }
      : result;
  };
  registry.handle(MAKER_INVOKE.PROVIDER_MODELS_FETCH, fetchModelsFromInput);

  // 本机 CLI 扫描：查询型；任何失败降级空数组（检测建议是增强,不是功能依赖,
  // renderer 空列表即不显示建议区,规则 13 例外条款）。
  registry.handle(MAKER_INVOKE.PROVIDER_LOCAL_CLI_SCAN, async () => {
    try {
      return { detections: await deps.scanLocalCli() };
    } catch {
      return { detections: [] as LocalCliDetection[] };
    }
  });

  // 动态清单重新发现（用户在失败态下点「重试」）：查询型返回,把最新失败归因回给 renderer
  // 渲染分类文案;成功则 failure 缺席。
  //
  // 意外异常转 INTERNAL(规则 13:IPC 错误必须是结构化 IpcErrorCode)。发现流程内部只记账
  // 不抛穿,但那是多层实现细节共同保证的(缓存写入的 catch、广播收口的 catch);哪天有一层
  // 变了,裸 Error 会以非结构化形态漏给 renderer —— 在边界上收口一次,代价可忽略。
  //
  // **不**在这里广播:发现流程自己已经收口了两条路径 —— 成功经 active-catalog 的
  // markChanged、失败经 setAnthropicDiscoveryFailureListener,重复广播只会让 renderer 白
  // refetch 一次。
  const modelSettingsRediscover = async (input: unknown) => {
    // sender 归属校验:这条通道会用订阅凭证发起真实上游请求并重启退避,不该被子 frame /
    // WebView 触发。经 deps 注入(生产 = assertTrustedAppRendererEvent),既保住本文件
    // 「不依赖 Electron、可用内存 registry 直测」的设计,又不让新通道继承既有缺口。
    //
    // 守卫缺席按拒绝处理:可选依赖用 `?.()` 调用时,漏接线会静默退化成「无守卫」,而这种
    // 退化没有任何编译期或运行期信号。宁可在接线回归时把功能打死,也不要让它悄悄敞开
    // (PR #548 review)。
    const providerId = requireProviderId(input);
    let failure: ProviderModelDiscoveryFailure | null;
    try {
      // Settings and helper rediscovery must use the same live source. The legacy
      // discovery hook may be a no-op for SDK-backed subscription providers.
      if (isBuiltinRefreshableProviderId(providerId)) {
        await deps.refreshBuiltinModels(providerId);
        return { ok: true };
      }
      failure = await deps.rediscoverModels(providerId);
    } catch (err) {
      // 原文只进 Main 日志:凭证读取 / token 刷新等依赖抛出的消息可能含内部路径或上游
      // 敏感文本,throwIpcError 只加结构化 code、不做脱敏,原样回传等于把它送给 renderer
      // (以及 device-link 对端)。renderer 只需要知道「失败了」——分类文案走 failure.kind。
      log.warn('rediscover models failed', {
        providerId,
        error: err instanceof Error ? err.message : String(err),
      });
      throwIpcError('INTERNAL', 'rediscover models failed');
    }
    // 与 buildRegistry 的投影同口径:detail 可能是上游原始响应体,不能过 IPC 边界。
    // 这是独立于 provider 列表的第二条返回路径,必须各自剥离(PR #548 review)。
    if (!failure) return { ok: true };
    const failureView = { ...failure };
    delete failureView.detail;
    return { ok: false, failure: failureView };
  };
  registry.handle(MAKER_INVOKE.PROVIDER_MODELS_REDISCOVER, async (event, input: unknown) => {
    assertTrustedProviderMutationSender(event);
    return modelSettingsRediscover(input);
  });

  // 通用 OAuth 登录 / 登出 / 取消。login 是查询型返回（{ok, reason}——取消/超时是正常流程
  // 分支不是异常）；描述符缺失等配置错误由生产 deps 抛错 → INVALID_PARAMS。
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
      // A cloud settings page shows the device code on the controlling computer instead.
      const management = cloudManagementExecution();
      if (method === 'device' && !ownerId && !management)
        throwIpcError('INVALID_PARAMS', 'device login requires an initiating window');
      if (ownerId && !sender) {
        throwIpcError('INVALID_PARAMS', 'ownerId requires an Electron sender');
      }
      if (ownerId && providerOAuthOwners.has(ownerId)) {
        throwIpcError('INVALID_PARAMS', 'ownerId is already bound to another OAuth operation');
      }
      // 更新事务从旧配置读取、写库到 refresh 完成前是一个整体。期间拒绝新登录，避免 runner
      // 读取旧描述符后在新配置生效时写回旧 client / endpoint 签发的 token。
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
          owner = registerProviderOAuthOwner(id, generation, sender, ownerId);
        }
        const preparation = await prepareCodexCustomProviderChange(
          deps.hasAppliedCodexCustomProviderImageGeneration?.(id) === true,
          {},
          ownerAtIngress,
        );
        codexHostPrepared = preparation.prepared;
        const result = await deps.oauthLogin(id, isCurrent, (url) => {
          // Only the initiating local renderer gets this ephemeral authorization URL.
          if (!ownerId || !sender || !isCurrent()) return;
          try {
            sender.send?.(MAKER_PUSH.PROVIDER_OAUTH_PROGRESS, {
              providerId: id, ownerId, phase: 'browser-url', url,
            });
          } catch { /* A closed renderer must not interrupt credential cleanup. */ }
        }, method, (code) => {
          if (management && isCurrent()) presentManagementDeviceCode(code);
          if (!ownerId || !sender || !isCurrent()) return;
          try {
            sender.send?.(MAKER_PUSH.PROVIDER_OAUTH_PROGRESS, {
              providerId: id, phase: 'device-code', ...code,
            });
          } catch { /* The login still runs if its initiating window closes. */ }
        });
        if (isCurrent()) {
          if (result.ok) {
            if (result.commitAccountCapabilities) {
              // Credentials are installed: close cancellation before committing their
              // capabilities so cancellation cannot split the accepted account state.
              acceptingOAuthGenerations.add(generation);
              let committed = false;
              try { committed = await result.commitAccountCapabilities(); } catch { /* Roll back below. */ }
              if (!committed) {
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
    if (deps.isOrganizationManagedProviderId(id)) {
      throwIpcError('PERMISSION_DENIED', 'Enterprise connections are managed by your organization');
    }
    const owner = captureProviderOwnerSession();
    return withProviderConfigMutation(id, async (commitRouteMutation) => {
      assertProviderMutationOwner(owner);
      const config = await getCustomProvider(id);
      assertProviderMutationOwner(owner);
      if (!config || (config.auth && config.auth.method !== 'apiKey')) throwIpcError('INVALID_PARAMS', 'API connection required');
      const preparation = await prepareCodexCustomProviderChange(
        deps.hasAppliedCodexCustomProviderImageGeneration?.(id) === true, options, owner,
      );
      if (preparation.confirmation) return preparation.confirmation;
      try {
        assertProviderMutationOwner(owner);
        const staged = stageProviderCredentials(id,
          (VALID_AGENTS as readonly AgentKind[]).map((agent) => ({ agent, replacement: null })),
          (VALID_AGENTS as readonly AgentKind[]).map((agent) => ({ agent, replacement: null })),
          commitRouteMutation,
          { deferUnrecoverableRemovals: true });
        let removedAnyUnrecoverable = false;
        for (const agent of staged.deferredUnrecoverableKeyAgents) {
          if (!deps.removeCustomProviderKey(id, agent).success) {
            if (!removedAnyUnrecoverable && restoreProviderCredentials(id, staged)) {
              throwIpcError('INTERNAL', `failed to update ${agent} provider credential`);
            }
            commitRouteMutation();
            throwIpcError('INTERNAL', 'provider credential update failed and could not be rolled back');
          }
          removedAnyUnrecoverable = true;
        }
        for (const agent of staged.deferredUnrecoverableHeaderAgents) {
          if (!deps.removeCustomProviderHeaders(id, agent).success) {
            if (!removedAnyUnrecoverable && restoreProviderCredentials(id, staged)) {
              throwIpcError('INTERNAL', `failed to update ${agent} provider headers`);
            }
            commitRouteMutation();
            throwIpcError('INTERNAL', 'provider header update failed and could not be rolled back');
          }
          removedAnyUnrecoverable = true;
        }
        // Configuration and stable route ID remain available for reconnect. Publish even when
        // a later catalog refresh fails: the disconnected credential must never be reused.
        commitRouteMutation();
        await clearCredentialModelSources(id, () => providerMutationOwnerMatches(owner));
        await afterChange(preparation.prepared, commitRouteMutation);
        return { ok: true };
      } finally {
        if (preparation.prepared) deps.cancelCodexCustomProviderHostChange?.();
      }
    });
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
          // Do not alter OAuth flow or credential state until the local Codex Host has crossed the
          // hard-stop boundary. Failed Host retirement must leave the old generation usable.
          deps.oauthCancel(id);
          try {
            await deps.oauthLogout(id);
          } catch (err) {
            // oauthLogout may have removed the credential before reporting failure. Publish the
            // uncertain generation and release the stopped Host guard so no old decision can resume.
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
        // Cancel is synchronous; retaining arbitrary renderer-supplied ids here would grow the map forever.
        finishOAuthMutation(id, generation);
      }
    },
  );
  return { readContextLimits: deps.readModelContextLimits ?? (() => ({})), list: modelSettingsList, presentation: modelSettingsPresentation, order: modelSettingsOrder, visibility: modelSettingsVisibility, getPrice: modelSettingsGetPrice, setPrice: modelSettingsSetPrice, resetPrice: modelSettingsResetPrice, getImageInput: modelSettingsGetImageInput, setImageInput: modelSettingsSetImageInput, getContext: modelSettingsGetContext, setCompaction: modelSettingsSetCompaction, setContext: modelSettingsSetContext, resetContext: modelSettingsResetContext, rediscover: modelSettingsRediscover,
    owner: () => { const owner = captureProviderOwnerSession(); return { dataOwnerId: owner?.dataOwnerId ?? null, ownerGeneration: owner?.generation ?? 0 }; },
    connections: {
      presets: () => deps.listPresets(),
      get: (id: string) => getCustomProvider(storedCustomProviderId(id)),
      // Check before asking for a secret; the transaction rechecks after queueing.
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
        // No await between this fence, credential reads and dispatch: staged keys must never
        // be combined with the old active-catalog route during a Settings transaction.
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
