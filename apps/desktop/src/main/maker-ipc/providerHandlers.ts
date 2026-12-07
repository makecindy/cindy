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
import { bindModelSourceSnapshot, modelSourceRequestSignature, issueModelSourceSnapshot } from '../maker-host/model-source-snapshots.js';
import { buildModelsFetchRequest } from '../maker-host/provider-model-fetch.js';
import { getProviderRouteCredentialRevision } from '../maker-host/provider-route.js';
import { cloudManagementExecution } from '../host-settings/managementCalls.js';
import { presentManagementDeviceCode } from '../host-settings/managementAuthorization.js';
import { isProviderConnectionIcon, isProviderConnectionImage } from '@cindy/model-providers/branding';
import { readProviderConnectionIcons, readProviderPresentation, setProviderConnectionIcon, setProviderPresentation, retainProviderPresentationAfterAuthChange } from '../maker-host/provider-presentation-store.js';
import type { DeploymentDetectionResult } from '../../shared/providerDetection.js';
import { pruneProviderGroupBindings } from '../provider-group/bindings.desktop.js';
import { writeProviderGroup } from '../provider-group/store.js';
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
  isLoopbackProviderUrl,
  isProviderRequestPath,
  runtimeCustomProviderId,
  storedCustomProviderId,
  type AgentKind,
  type CustomProviderConfig,
  type ProviderModelDiscoveryFailure,
  type ProviderView,
} from '@cindy/model-providers';

import type { LocalCliDetection } from '../../shared/localCliDetect.js';
import type {
  CustomProviderUpdateOptions,
  CustomProviderUpdateResult,
} from '../../shared/customProviderUpdate.js';
import { notifyManagedOllamaRemoved } from '../local-model-runtime/ipc.js';
import { stopManagedLlamaCppService } from '../local-model-runtime/llamaCppService.js';
import { isIpcError } from '../../shared/ipc-errors.js';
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
import {
  createProviderMutationCore,
  VALID_AGENTS,
  type ProviderMutationDeps,
  type RuntimeKeys,
} from './providerMutationCore.js';

const log = createLogger('maker-ipc:provider');

const LOCAL_DESTINATION_RETRY_DELAY_MS = 5_000;
const VALID_ADHOC_AUTH_METHODS: readonly string[] = ['apiKey', 'oauth', 'none'];
const PROVIDER_OAUTH_OWNER_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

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

export interface ProviderHandlerDeps extends ProviderMutationDeps {
  /** Test seam: production reads known locations on this desktop, never renderer paths. */
  localProviderSourceContext?: () => LocalSourceContext;
  registerCloudCredentialReplacement?(handler: import('./ipcHandlerRegistry.js').IpcHandler): void;
  /**
   * 「模型显示/隐藏」override 快照(renderer → main 镜像,生产 = getModelVisibilityMirrorSnapshot)。
   * PROVIDER_LIST 附带回传,供 device-link 控制端(手机)按被控端用户开关过滤模型列表;
   * key = `${agent}:${providerId}:${modelId}`,与 renderer modelVisibilityPrefs.keyOf 一致。
   */
  getModelVisibilityOverrides(providers: readonly ProviderView[], trusted: boolean, pickerScope?: ProviderPickerVisibilityScope): Record<string, boolean> | Promise<Record<string, boolean>>;
  /** Current selectable catalog ids, used to validate visible provider order entries. */
  listProviderIds(): string[];
  /** Merge the currently visible order into the persisted observed-provider order. */
  setProviderOrder(providerIds: readonly string[]): boolean;
  /** Persisted Settings display order, returned as metadata without reordering ProviderView[]. */
  getProviderOrder(): string[];
  /** 测试连接（生产 = testProviderConnection；单测注入 stub 不联网）。 */
  testConnection(input: ProviderTestInput, signal?: AbortSignal): Promise<ProviderTestResult>;
  /** 账户余额查询（生产 = readProviderAccountUsage；单测注入 stub 不联网）。 */
  bailianQuotaConnection?(providerId: string, action: 'connect' | 'confirm' | 'disconnect', confirmationId?: string): Promise<ProviderAccountUsageResult>;
  accountUsage(input: ProviderAccountUsageRequest, allowLocalBailian?: boolean): Promise<ProviderAccountUsageResult>;
  qianfanQuotaConnection?(providerId: string, action: 'connect' | 'disconnect'): Promise<ProviderAccountUsageResult>;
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
  /** Active account ledger currency; used to reject unsupported reverse-FX overrides. */
  getLedgerCurrency(): MoneyCurrency;
  readModelPriceOverride(target: ModelPriceOverrideTarget): ModelPriceOverrideView;
  writeModelPriceOverride(
    target: ModelPriceOverrideTarget,
    desired: ModelPriceOverrideDesiredQuote,
  ): void;
  clearModelPriceOverride(target: ModelPriceOverrideTarget): void;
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
  readModelCompaction?(target: ModelPriceOverrideTarget): { pct: number; isCustomized: boolean };
  writeModelCompaction?(targets: readonly ModelPriceOverrideTarget[], pct: number | null): Promise<void>;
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
  // Queue, credential staging, owner checks and the create/update/delete/disconnect
  // transactions live in the shared core; this module parses IPC input and checks the sender.
  const providerMutations = createProviderMutationCore(deps, {
    // Ports call the imported functions at call time (as the inline code did), so a
    // module-level replacement made after registration is still honoured.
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
    // Defined with the model-disable handlers below; only called once a deletion runs.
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
  const acceptingOAuthGenerations = new Set<symbol>();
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
    return providerMutations.deleteCustomProvider(providerId, options, assertActionCurrent, expectedConfig);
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
    const data = input as { providerId?: unknown; action?: unknown; confirmationId?: unknown } | null;
    if (typeof data?.providerId !== 'string' || !data.providerId || data.providerId.length > 256 || (data.action !== 'connect' && data.action !== 'confirm' && data.action !== 'disconnect')) {
      throwIpcError('INVALID_PARAMS', 'invalid Bailian quota connection input');
    }
    if (data.action === 'confirm' && (typeof data.confirmationId !== 'string' || !/^[0-9a-f-]{36}$/.test(data.confirmationId))) {
      throwIpcError('INVALID_PARAMS', 'invalid Bailian quota confirmation');
    }
    return deps.bailianQuotaConnection!(data.providerId, data.action, data.action === 'confirm' ? data.confirmationId as string : undefined);
  });

  if (deps.qianfanQuotaConnection) registry.handle(MAKER_INVOKE.PROVIDER_QIANFAN_QUOTA_CONNECTION, async (event, input: unknown) => {
    if (deps.isTrustedSender?.(event) !== true) throwIpcError('PERMISSION_DENIED', 'local renderer required');
    assertTrustedProviderMutationSender(event);
    const data = input as { providerId?: unknown; action?: unknown } | null;
    if (typeof data?.providerId !== 'string' || !data.providerId || data.providerId.length > 256 || (data.action !== 'connect' && data.action !== 'disconnect')) {
      throwIpcError('INVALID_PARAMS', 'invalid Qianfan quota connection input');
    }
    return deps.qianfanQuotaConnection!(data.providerId, data.action);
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
    broadcastChanged: () => deps.broadcastChanged(),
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
