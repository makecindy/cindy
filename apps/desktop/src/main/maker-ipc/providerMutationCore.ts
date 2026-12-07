/**
 * providerMutationCore —— 自定义供应商增删改与断开的事务主体（零 Electron，Desktop 与 Host 共用）。
 *
 * 包含 per-provider mutation queue、API key／密文请求头的暂存与回滚、OAuth 流程代次、模型来源
 * 收据、本机 Codex Host 的 prepare／finalize，以及 create／update／delete／disconnect 四个事务。
 * IPC 参数解析与 sender 校验留在各端入口（Desktop：providerHandlers.ts）。
 *
 * 依赖全部经端口注入：`ProviderMutationDeps` 是 registerProviderHandlers 原样传入的 deps 的子集，
 * `ProviderMutationEnvironment` 是各端自己的配置存储、密文头拆分、出站请求构造与删除后的清理。
 * 本文件不 import Electron、`*.desktop` 模块，也不经过构建期注入的端点清单（shared/endpoints.ts），
 * 因此可以在纯 Node 下直接加载。
 */

import { randomUUID } from 'node:crypto';

import {
  isByokProviderId,
  runtimeCustomProviderId,
  storedCustomProviderId,
  type AgentKind,
  type Catalog,
  type CustomProviderConfig,
  type ProviderPreset,
  type ProviderView,
} from '@cindy/model-providers';

import { clearGlmFlashDiscovery, GLM_REALTIME_FLASH, hasGlmFlashDiscovery, isGlmApiBase, isGlmPresetRoute } from '../../shared/glmRealtimeDiscovery.js';
import { isGeminiChatEndpoint } from '../../shared/geminiApiConnection.js';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../../shared/llamaCpp.js';
import { MANAGED_OLLAMA_PROVIDER_ID, isManagedSidecarProviderId } from '../../shared/localModelRuntime.js';
import { appendSpeechModels, missingSpeechReference } from '../../shared/speechProviderSetup.js';
import {
  PROVIDER_CREDENTIALS_NOT_WRITTEN,
  type CodexImageGenerationRestartPolicy,
  type CustomProviderUpdateOptions,
  type CustomProviderUpdateResult,
} from '../../shared/customProviderUpdate.js';
import { createLogger } from '../logger.js';
import { removeConfirmedWithdrawnModels, validateCustomProviderConfig } from '../maker-host/custom-provider-store.js';
import type * as CustomProviderStore from '../maker-host/custom-provider-store.js';
import type { CustomProviderHeaderSecrets } from '../maker-host/customProviderHeaderService.js';
import type * as GeminiImageConnection from '../maker-host/gemini-image-connection.js';
import { acceptsModelSourceSnapshot, modelSourceRequestSignature } from '../maker-host/model-source-snapshots.js';
import type { buildModelsFetchRequest } from '../maker-host/provider-model-fetch.js';
import type * as ProviderPresentationStore from '../maker-host/provider-presentation-store.js';
import { getProviderRouteCredentialRevision } from '../maker-host/provider-route.js';
import type { ProviderListOptions } from '../maker-host/provider-service.js';
import type { pruneProviderGroupBindings } from '../provider-group/bindings.desktop.js';
import type { writeProviderGroup } from '../provider-group/store.js';
import type { UnrecoverableProviderCredential } from '../secrets/providerSecretStore.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const log = createLogger('maker-ipc:provider');

export const VALID_AGENTS: readonly string[] = ['claude-code', 'codex', 'pi'];
export type RuntimeKeys = Partial<Record<AgentKind, string>>;
/** `migrate:false` keeps a catalog refresh a pure read of what the profile holds. */
export type CatalogRefreshOptions = { migrate?: false };
const STOPPED_REFRESH: CatalogRefreshOptions = { migrate: false };

/** Positional `keys` argument of create/update: agent → API key. */
export function parseRuntimeKeys(input: unknown): RuntimeKeys | null {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.some(([agent, value]) => !VALID_AGENTS.includes(agent) || typeof value !== 'string'))
    return null;
  return Object.fromEntries(entries) as RuntimeKeys;
}

/** The options argument of create/update/delete/disconnect; null = invalid. */
export function parseCustomProviderUpdateOptions(input: unknown, creating = false): CustomProviderUpdateOptions | null {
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

/** The part of registerProviderHandlers' deps the mutation transactions use. */
export interface ProviderMutationDeps {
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
   * CRUD 成功后重算 active-catalog（生产 = refreshCustomProvidersIntoCatalog）。
   * `migrate:false`：一次被 hold 停下的调用的刷新只读投影，不迁移旧 header（仅 Host 区分）。
   */
  refreshCatalog(options?: CatalogRefreshOptions): Promise<void>;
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
  stageClearProviderOrder(providerId: string): () => boolean;
  /** 目录 presets 段（生产 = () => getActiveCatalog().presets ?? []）。 */
  listPresets(): ProviderPreset[];
  /** Current Registry and presets for classifying freshly discovered custom models. */
  getModelCatalog(): Pick<Catalog, 'modelRegistry' | 'presets'> & Partial<Pick<Catalog, 'providers'>>;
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
  stageClearProviderModelPriceOverrides?(providerId: string): () => boolean;
  broadcastPricingChanged(): void;
  stageClearProviderModelCompaction?(providerId: string): () => boolean;
}

/**
 * What each runtime supplies besides the deps: its own custom-provider store, the main-only
 * header split, request construction for model-source receipts, the share-availability lock,
 * the settings-wide override queue and the cleanups that follow a deletion.
 */
export interface ProviderMutationEnvironment {
  store: Pick<typeof CustomProviderStore,
    'customProviderExists' | 'createCustomProvider' | 'deleteCustomProvider' | 'getCustomProvider'
    | 'updateCustomProvider' | 'updateCustomProviderIfUnchanged'>;
  customProviderRuntimeAgents: readonly AgentKind[];
  splitCustomProviderHeaders(config: CustomProviderConfig): { config: CustomProviderConfig; headers: CustomProviderHeaderSecrets };
  buildModelsFetchRequest: typeof buildModelsFetchRequest;
  withAvailabilityPolicyMutation<T>(providerId: string | undefined, work: () => Promise<T>): Promise<T>;
  /** The settings-wide model-disable queue; a deletion holds it until the catalog refresh. */
  enqueueDisableWrite<T>(run: () => T | Promise<T>): Promise<T>;
  bindGeminiImageConnection: typeof GeminiImageConnection.bindGeminiImageConnection;
  geminiImageConnectionId: typeof GeminiImageConnection.geminiImageConnectionId;
  notifyManagedOllamaRemoved(): void;
  stopManagedLlamaCppService(deleteConnection: () => Promise<void>): Promise<void>;
  readProviderConnectionIcons: typeof ProviderPresentationStore.readProviderConnectionIcons;
  setProviderConnectionIcon: typeof ProviderPresentationStore.setProviderConnectionIcon;
  readProviderPresentation: typeof ProviderPresentationStore.readProviderPresentation;
  setProviderPresentation: typeof ProviderPresentationStore.setProviderPresentation;
  writeProviderGroup: typeof writeProviderGroup;
  pruneProviderGroupBindings: typeof pruneProviderGroupBindings;
  /**
   * Host only. A desktop hold refuses every later write of a call, its rollback included, and
   * nothing is written for the call afterwards. An update then clears the old value of a changed
   * credential before the row commit and writes the new one after it, so a call a hold stops
   * leaves a connection without that credential, never a row next to another version's key.
   * `refusedAfterWrite`: the error is such a refusal and the call had already written.
   */
  holdStopsWrites?: { refusedAfterWrite(error: unknown): boolean };
  /** Host only: runs the destructive part of a deletion in the provider group lock, once the connection has no group. */
  withDeletionPrecondition?<T>(providerId: string, run: () => Promise<T>): Promise<T>;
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

export type ProviderMutationCore = ReturnType<typeof createProviderMutationCore>;

export function createProviderMutationCore(deps: ProviderMutationDeps, env: ProviderMutationEnvironment) {
  const {
    store,
    customProviderRuntimeAgents: CUSTOM_PROVIDER_RUNTIME_AGENTS,
    splitCustomProviderHeaders,
    buildModelsFetchRequest,
    withAvailabilityPolicyMutation,
    enqueueDisableWrite,
    bindGeminiImageConnection,
    geminiImageConnectionId,
    notifyManagedOllamaRemoved,
    stopManagedLlamaCppService,
    readProviderConnectionIcons,
    setProviderConnectionIcon,
    readProviderPresentation,
    setProviderPresentation,
    writeProviderGroup,
    pruneProviderGroupBindings,
  } = env;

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
    } catch (error) {
      if (!env.holdStopsWrites?.refusedAfterWrite(error)) throw error;
      // Nothing more is written for this call, now or later: what the profile holds (at worst a
      // connection without its key) is what routes and the window see. The refresh is a pure
      // read: the hold may already be over, and this call must not migrate what the desktop wrote.
      commitRouteMutation();
      await refreshCatalogAfterCommit(STOPPED_REFRESH);
      deps.broadcastChanged();
      throwIpcError('PRECONDITION_FAILED', PROVIDER_CREDENTIALS_NOT_WRITTEN);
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

  async function refreshCatalogAfterCommit(options?: CatalogRefreshOptions): Promise<void> {
    try {
      await deps.refreshCatalog(options);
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
    refresh?: CatalogRefreshOptions,
  ): Promise<void> {
    commitRouteMutation?.();
    try {
      await refreshCatalogAfterCommit(refresh);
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

  /** Removes credentials stored under an id; throws when one cannot be removed. */
  function clearCredentials(providerId: string): void {
    for (const agent of VALID_AGENTS as readonly AgentKind[]) {
      if (deps.readCustomProviderKeyForMutation(providerId, agent) !== null
        && !deps.removeCustomProviderKey(providerId, agent).success) throwIpcError('INTERNAL', `failed to update ${agent} provider credential`);
    }
    for (const agent of CUSTOM_PROVIDER_RUNTIME_AGENTS) {
      if (deps.readCustomProviderHeadersForMutation(providerId, agent) !== null
        && !deps.removeCustomProviderHeaders(providerId, agent).success) throwIpcError('INTERNAL', `failed to update ${agent} provider headers`);
    }
  }
  /**
   * Host: what a deletion a hold stopped after its commit left under this id (credentials, the
   * icon, the display name). A new connection of the id never inherits them.
   */
  async function clearLeftovers(providerId: string): Promise<void> {
    clearCredentials(providerId);
    const runtimeId = runtimeCustomProviderId(providerId);
    if (Object.hasOwn(readProviderConnectionIcons(), runtimeId)) await setProviderConnectionIcon(runtimeId, null);
    let named = false;
    try { named = readProviderPresentation(runtimeId, { allowSideEffects: false }).name !== undefined; } catch { /* unreadable: nothing to clear */ }
    if (named) await setProviderPresentation(runtimeId, { name: null });
  }
  /** Host sweep: removes the credentials of an id that has no connection row. True when it had none. */
  function clearOrphanCredentials(providerId: string): Promise<boolean> {
    const id = storedCustomProviderId(providerId);
    return withProviderConfigMutation(id, async () => {
      if (await store.customProviderExists(id)) return false;
      clearCredentials(id);
      return true;
    });
  }

  /** Credential identity changes invalidate labels before an optional re-discovery. */
  async function clearCredentialModelSources(providerId: string, isCurrent: () => boolean): Promise<void> {
    const runtimeId = runtimeCustomProviderId(providerId);
    const source = (deps.getModelCatalog().providers ?? []).find(provider => provider.id === runtimeId);
    if (!source || !Object.values(source.models ?? {}).some(models => models?.some(model => model.discoveredSource))) return;
    const previous = await store.getCustomProvider(storedCustomProviderId(providerId));
    if (!previous || !isCurrent()) return;
    const next = { ...previous, runtimes: Object.fromEntries(Object.entries(previous.runtimes).map(([agent, runtime]) => [
      agent, runtime && { ...runtime, models: runtime.models.map(({ discoveredSource: _source, ...model }) => model) },
    ])) };
    if (!await store.updateCustomProviderIfUnchanged(previous.id, previous, next)) {
      if (isCurrent()) throwIpcError('INTERNAL', 'provider changed while invalidating model sources');
      return;
    }
    if (isCurrent()) await deps.refreshCatalog();
  }

  /** One create transaction for manual forms, confirmed imports and new-computer setup. */
  async function createCustomProvider(
    config: CustomProviderConfig,
    keys: RuntimeKeys,
    options: CustomProviderUpdateOptions,
    assertActionCurrent?: () => Promise<void>,
  ): Promise<CustomProviderUpdateResult> {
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
      if (await store.customProviderExists(config.id)) {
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
        if (env.holdStopsWrites) await clearLeftovers(config.id);
        const credentialSnapshots = stageProviderCredentials(
          config.id,
          planProviderKeyMutations(config, keys, 'create'),
          planProviderHeaderMutations(config, separated.headers, 'create'),
          commitRouteMutation,
        );
        try {
          await store.createCustomProvider(separated.config);
          assertProviderMutationOwner(ownerAtIngress);
          if (options.bindGeminiImages) {
            try {
              await bindGeminiImageConnection(config.id);
            } catch (error) {
              assertProviderMutationOwner(ownerAtIngress);
              await store.deleteCustomProvider(config.id);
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

  async function updateCustomProvider(
    input: CustomProviderConfig,
    keys: RuntimeKeys,
    options: CustomProviderUpdateOptions,
    resolveLatest?: (current: CustomProviderConfig) => CustomProviderConfig,
    assertActionCurrent?: () => Promise<void>,
  ): Promise<CustomProviderUpdateResult> {
    let config = input;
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
        const previous = await store.getCustomProvider(config.id);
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
        // Host: only the old values of changed credentials are cleared before the commit; the new
        // ones are written after it (holdStopsWrites).
        const keysAfterCommit: KeyMutation[] = [];
        const headersAfterCommit: HeaderMutation[] = [];
        const clearedFirst = <M extends KeyMutation | HeaderMutation>(mutations: readonly M[], replacements: M[], kind: 'key' | 'headers'): M[] =>
          !env.holdStopsWrites ? [...mutations] : mutations.flatMap((mutation) => {
            const { agent, replacement } = mutation;
            if (replacement === null) return [mutation];
            replacements.push(mutation);
            const now = kind === 'key'
              ? deps.readCustomProviderKeyForMutation(config.id, agent)
              : deps.readCustomProviderHeadersForMutation(config.id, agent);
            // An undecryptable old value stays until the new one replaces it.
            return now !== null && typeof now !== 'symbol' ? [{ ...mutation, replacement: null }] : [];
          });
        const credentialSnapshots = stageProviderCredentials(
          config.id,
          clearedFirst(keyMutations, keysAfterCommit, 'key'),
          clearedFirst(headerMutations, headersAfterCommit, 'headers'),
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
          updated = await store.updateCustomProvider(config.id, separated.config);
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
        // Committed. A hold refuses the next write and stops the remaining ones; the call then
        // fails as credentials-not-written once the change below is applied.
        let stopped = false;
        let credentialFailure = false;
        let rollbackFailed = false;
        try {
          stageProviderCredentials(config.id, keysAfterCommit, headersAfterCommit, () => { rollbackFailed = true; });
        } catch (error) {
          if (env.holdStopsWrites?.refusedAfterWrite(error)) {
            stopped = true;
          } else {
            credentialFailure = true;
            assertProviderMutationOwner(ownerAtIngress);
            if (!rollbackFailed) {
              try {
                const rowRestored = await store.updateCustomProviderIfUnchanged(config.id, updated, previous, undefined, { restoreSnapshot: true });
                assertProviderMutationOwner(ownerAtIngress);
                if (rowRestored) {
                  const oauthRestored = !restoreOAuthCredentials || restoreOAuthCredentials();
                  const credentialsRestored = restoreProviderCredentials(config.id, credentialSnapshots);
                  rollbackFailed = !oauthRestored || !credentialsRestored;
                } else {
                  rollbackFailed = true;
                }
              } catch (rollbackError) {
                if (env.holdStopsWrites?.refusedAfterWrite(rollbackError)) stopped = true;
                else rollbackFailed = true;
                assertProviderMutationOwner(ownerAtIngress);
              }
            }
            if (!stopped && !rollbackFailed) throw error;
          }
        }
        modelSourceConfigGenerations.set(config.id, Symbol(config.id));
        await afterChange(
          codexHostPrepared,
          codexHostChangeRequired || stopped || rollbackFailed ? commitRouteMutation : undefined,
          stopped ? STOPPED_REFRESH : undefined,
        );
        // Refreshed and broadcast once above; the wrapper passes this failure through as is.
        if (stopped) throwIpcError('PRECONDITION_FAILED', PROVIDER_CREDENTIALS_NOT_WRITTEN);
        assertProviderMutationOwner(ownerAtIngress);
        if (credentialFailure) throwIpcError('INTERNAL', 'provider credential update failed and could not be rolled back');
        return { ok: true, ...(speechReferenceAdded ? { speechReferenceAdded: true as const } : {}),
          ...(withdrawnResult ? { withdrawnRemoved: withdrawnResult.removed, withdrawnGoneIds: withdrawnResult.goneIds } : {}) };
      } finally {
        if (codexHostPrepared) deps.cancelCodexCustomProviderHostChange?.();
        if (generation !== null) finishOAuthMutation(config.id, generation);
      }
    });
  }

  async function deleteCustomProvider(
    providerId: string,
    options: CustomProviderUpdateOptions,
    assertActionCurrent?: () => Promise<void>,
    expectedConfig?: CustomProviderConfig,
  ): Promise<CustomProviderUpdateResult> {
    if (deps.isOrganizationManagedProviderId(providerId)) {
      throwIpcError('PERMISSION_DENIED', 'Enterprise connections are managed by your organization');
    }
    const runtimeProviderId = runtimeCustomProviderId(providerId);
    const ownerAtIngress = captureProviderOwnerSession();
    return withProviderConfigMutation(providerId, async (commitRouteMutation) => {
      let codexHostPrepared = false;
      // 同类 delete 也会在 per-provider 队列后写 owner-scoped 凭证。
      assertProviderMutationOwner(ownerAtIngress);
      const previous = await store.getCustomProvider(providerId);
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
            // The Host checks here, in the provider group lock, that the connection has no group.
            const commitDeletion = async () => {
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
                await store.deleteCustomProvider(providerId);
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
              return credentialSnapshots;
            };
            const credentialSnapshots = env.withDeletionPrecondition
              ? await env.withDeletionPrecondition(providerId, commitDeletion)
              : await commitDeletion();
            // The deletion is committed and stands. On the Host a hold refusal stops the cleanup
            // below and the call still succeeds: the orphan sweep (when the desktop releases the
            // profile, and at Host start) removes credentials left without a row, and a new
            // connection of this id clears the icon and name first (clearLeftovers).
            let stopped = false;
            const stoppedBy = (error: unknown): boolean => (stopped ||= env.holdStopsWrites?.refusedAfterWrite(error) === true);
            // DB 删除已提交后再清理不可解密的旧密文：失败只记告警、不阻断目录刷新。
            assertProviderMutationOwner(ownerAtIngress);
            const removeDeferred = (remove: () => { success: boolean; error?: string }, warning: string, agent: AgentKind) => {
              if (stopped) return;
              let removed: { success: boolean; error?: string };
              try { removed = remove(); } catch (error) {
                if (stoppedBy(error)) return;
                throw error;
              }
              if (!removed.success) log.warn(warning, { providerId, agent, error: removed.error ?? 'remove_failed' });
            };
            for (const agent of credentialSnapshots.deferredUnrecoverableKeyAgents) {
              removeDeferred(() => deps.removeCustomProviderKey(providerId, agent),
                'failed to remove undecryptable custom provider key after deletion', agent);
            }
            for (const agent of credentialSnapshots.deferredUnrecoverableHeaderAgents) {
              removeDeferred(() => deps.removeCustomProviderHeaders(providerId, agent),
                'failed to remove undecryptable custom provider headers after deletion', agent);
            }
            if (!stopped && Object.hasOwn(readProviderConnectionIcons(), runtimeProviderId)) {
              await setProviderConnectionIcon(runtimeProviderId, null).catch((error) => {
                if (!stoppedBy(error)) log.warn('Failed to clear connection icon after provider deletion', { providerId });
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
            if (!stopped && hasCustomName) {
              await setProviderPresentation(runtimeProviderId, { name: null }).catch((error) => {
                if (!stoppedBy(error)) log.warn('Failed to clear presentation name after provider deletion', { providerId });
              });
              assertProviderMutationOwner(ownerAtIngress);
            }
            // 在队列内尝试刷新目录；刷新失败不撤销已经提交的删除。
            // 凭证/override 的恢复只覆盖删除本身失败的场景。
            await afterChange(codexHostPrepared, commitRouteMutation, stopped ? STOPPED_REFRESH : undefined);
            assertProviderMutationOwner(ownerAtIngress);
            deps.broadcastPricingChanged();
            // 删除连接即删除它的供应商组(provider-groups.md §3)：同名重建会得到同一个 id，不能让旧组复活。
            if (!stopped) await writeProviderGroup(providerId, null)
              .then(() => {
                deps.kickProviderGroupReshare?.('provider-delete');
                return pruneProviderGroupBindings(providerId, null);
              })
              .catch((error) => {
                if (stoppedBy(error)) return;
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
  }

  async function disconnectCustomProvider(
    id: string,
    options: CustomProviderUpdateOptions,
  ): Promise<CustomProviderUpdateResult> {
    if (deps.isOrganizationManagedProviderId(id)) {
      throwIpcError('PERMISSION_DENIED', 'Enterprise connections are managed by your organization');
    }
    const owner = captureProviderOwnerSession();
    return withProviderConfigMutation(id, async (commitRouteMutation) => {
      assertProviderMutationOwner(owner);
      const config = await store.getCustomProvider(id);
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
  }

  return {
    /** Read by the import, model discovery and OAuth handlers; written only here. */
    providerConfigMutationCounts: providerConfigMutationCounts as ReadonlyMap<string, number>,
    oauthMutationGeneration: oauthMutationGeneration as ReadonlyMap<string, symbol>,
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
    createCustomProvider,
    updateCustomProvider,
    deleteCustomProvider,
    disconnectCustomProvider,
    clearOrphanCredentials,
  };
}
