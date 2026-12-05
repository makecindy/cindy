/**
 * workdirModelMemory —— 新建任务页按本机工作目录记忆「上次选用的模型配置」，
 * localStorage 按独立目录键持久化，按 dataOwnerId 分区。
 *
 * 设计口径（对照 favoriteAnchorMemory / newMakerDraft）：
 * - 只记忆本机项目目录（workingDir 先折叠托管 worktree 到主仓库路径，再复用
 *   `workingDirComparisonKey(..., { windows: true })` 统一 Windows 盘符/路径大小写与分隔符）；
 *   无目录对话（workingDir === null）、远程设备与 SSH 目标不写入本表。
 * - 每个目录单独占一条 localStorage 记录，跨窗口对不同目录交错写入互不覆盖；
 *   每次读写直读持久化最新状态，按单调递增 updatedAt 维护每账号 LRU 上限 100 条。
 * - 切回有记忆的目录时，消费方仍须对照当前本机实时可用目录校验（`evaluateWorkdirModelChoiceSelectability`），
 *   区分「仍在加载（loading）」与「已确认不可用（unavailable）」，绝不因历史记忆恢复已断开、
 *   已停用或已删除的供应商/模型/模型组/插件引擎（docs/product-rules/model-selector-unified.md §0.1）。
 */

import { isSelectableVendor } from '@/lib/agentVendors';
import type { MakerVendor } from '@/lib/ccAgent.types';
import type { Effort } from '@/lib/userPreferences.types';
import { attachedSourceRouteForPluginEngine } from '@/features/model-groups/sourceRouteProviders';
import {
  findModelGroupRoute,
  sanitizeModelGroupSelection,
  type ModelGroupSelection,
  type ModelGroupsConfig,
} from '../../shared/modelGroups';
import {
  isPluginEngineEffort,
  pluginEngineKeyFromProviderId,
  type PluginEngineEffort,
} from '../../shared/pluginEngines';
import {
  normalizeWorkingDirForProjectSettings,
  workingDirComparisonKey,
} from '../../shared/workingDir';
import { dbToMakerAgentKind, normalizeDbAgentKind } from '../../shared/agentKindConversion';
import { getModel, isModelSelectableForNewRoute, type ProviderView } from '@cindy/model-providers';
import type { NewMakerDraft } from './newMakerDraft';

const STORAGE_KEY = 'xdt:workdirModelMemory:v1';
const WORKDIR_SLOT_LIMIT = 100;

export interface WorkdirBuiltinChoiceFields {
  vendor: MakerVendor;
  model: string;
  providerId: string | null;
  effort?: Effort;
  fastMode?: boolean | 'ultrafast';
  favoriteUid?: string | null;
}

export interface WorkdirPluginEngineChoice {
  providerId: string;
  modelId: string;
  effort?: PluginEngineEffort;
}

export type WorkdirModelChoice =
  | ({ kind: 'builtin' } & WorkdirBuiltinChoiceFields)
  | {
      kind: 'model-group';
      modelGroup: ModelGroupSelection;
      /** 合并本机插件引擎路由时的代表成员与推理强度（保留路由自动换来源语义，同时还原所选档位）。 */
      pluginEngine?: WorkdirPluginEngineChoice;
      /** 合并本机内置供应商路由时的代表成员（还原模型、档位与 Fast，同时保持未钉选自动路由）。 */
      builtin?: WorkdirBuiltinChoiceFields;
    }
  | {
      kind: 'plugin-model';
      pluginModel: { pluginId: string; modelId: string };
    }
  | {
      kind: 'plugin-engine';
      pluginEngine: WorkdirPluginEngineChoice;
    };

export type WorkdirModelSelectability = 'selectable' | 'loading' | 'unavailable';

export interface WorkdirModelSelectabilityContext {
  providers: readonly ProviderView[];
  providersLoaded?: boolean;
  availableVendors: ReadonlySet<MakerVendor> | readonly MakerVendor[];
  availableAgentsLoaded: boolean;
  modelGroupsAllowed: boolean;
  modelGroupsLoaded?: boolean;
  modelGroupsConfig: ModelGroupsConfig;
  pluginModelsAllowed: boolean;
  pluginModelsLoaded?: boolean;
  pluginModels: ReadonlyArray<{ pluginId: string; id: string }>;
  pluginEnginesAllowed: boolean;
  pluginEnginesLoaded?: boolean;
  pluginEngines: ReadonlyArray<{
    providerId: string;
    deviceId?: string | null;
    availability: { state: string };
    models?: ReadonlyArray<{ id: string }>;
  }>;
}

interface StoredSlot {
  choice: WorkdirModelChoice;
  updatedAt: number;
}

let activeDataOwnerId: string | null = null;
let lastWrittenAt = 0;
/** 仅在无 window.localStorage 环境（如无 DOM 单测）使用的内存回退。 */
const fallbackSlots = new Map<string, StoredSlot>();
const listeners = new Set<() => void>();

function normalizeOwnerId(ownerId: string | null | undefined): string | null {
  return typeof ownerId === 'string' && ownerId.trim().length > 0 ? ownerId : null;
}

function slotPrefix(ownerId: string | null = activeDataOwnerId): string {
  return ownerId
    ? `${STORAGE_KEY}:owner:${encodeURIComponent(ownerId)}:dir:`
    : `${STORAGE_KEY}:anon:dir:`;
}

export function workdirModelSlotStorageKey(
  workingDir: string,
  ownerId: string | null = activeDataOwnerId,
): string | null {
  const key = normalizeWorkdirMemoryKey(workingDir);
  if (!key) return null;
  return `${slotPrefix(normalizeOwnerId(ownerId))}${encodeURIComponent(key)}`;
}

function emit(): void {
  for (const listener of listeners) listener();
}

/** 归一化本机项目路径：先折叠托管 worktree 到主仓库路径，再复用 Windows 比较键统一分隔符、尾斜杠与 Windows 大小写。 */
export function normalizeWorkdirMemoryKey(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const collapsed = normalizeWorkingDirForProjectSettings(raw);
  if (collapsed == null) return null;
  return workingDirComparisonKey(collapsed, { windows: true });
}

function sanitizeBuiltinFields(raw: unknown): WorkdirBuiltinChoiceFields | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!isSelectableVendor(r.vendor)) return null;
  if (typeof r.model !== 'string' || !r.model.trim() || r.model.length > 256) return null;
  const providerId =
    r.providerId === null || r.providerId === undefined
      ? null
      : typeof r.providerId === 'string' && r.providerId.trim().length > 0 && r.providerId.length <= 512
        ? r.providerId
        : undefined;
  if (providerId === undefined) return null;
  const effort =
    typeof r.effort === 'string' && r.effort.trim().length > 0 && r.effort.length <= 64
      ? (r.effort as Effort)
      : undefined;
  const fastMode =
    r.fastMode === 'ultrafast'
      ? ('ultrafast' as const)
      : typeof r.fastMode === 'boolean'
        ? r.fastMode
        : undefined;
  const favoriteUid =
    r.favoriteUid === null || r.favoriteUid === undefined
      ? null
      : typeof r.favoriteUid === 'string' && r.favoriteUid.length > 0 && r.favoriteUid.length <= 256
        ? r.favoriteUid
        : null;
  return {
    vendor: r.vendor,
    model: r.model,
    providerId,
    ...(effort !== undefined ? { effort } : {}),
    ...(fastMode !== undefined ? { fastMode } : {}),
    ...(favoriteUid ? { favoriteUid } : {}),
  };
}

function sanitizePluginEngineFields(raw: unknown): WorkdirPluginEngineChoice | null {
  if (!raw || typeof raw !== 'object') return null;
  const pe = raw as { providerId?: unknown; modelId?: unknown; effort?: unknown };
  if (
    typeof pe.providerId !== 'string' ||
    pe.providerId.length > 512 ||
    !pluginEngineKeyFromProviderId(pe.providerId) ||
    typeof pe.modelId !== 'string' ||
    !pe.modelId.trim() ||
    pe.modelId.length > 256
  ) {
    return null;
  }
  return {
    providerId: pe.providerId,
    modelId: pe.modelId,
    ...(isPluginEngineEffort(pe.effort) ? { effort: pe.effort } : {}),
  };
}

function sanitizeChoice(raw: unknown): WorkdirModelChoice | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.kind === 'builtin') {
    const builtin = sanitizeBuiltinFields(r);
    return builtin ? { kind: 'builtin', ...builtin } : null;
  }
  if (r.kind === 'model-group') {
    const modelGroup = sanitizeModelGroupSelection(r.modelGroup);
    // 仅保留本机模型组，不缓存跨设备临时模型组。
    if (!modelGroup || modelGroup.deviceId) return null;
    const pluginEngine =
      r.pluginEngine !== undefined ? sanitizePluginEngineFields(r.pluginEngine) : null;
    const builtin =
      !pluginEngine && r.builtin !== undefined ? sanitizeBuiltinFields(r.builtin) : null;
    return {
      kind: 'model-group',
      modelGroup,
      ...(pluginEngine ? { pluginEngine } : {}),
      ...(builtin ? { builtin } : {}),
    };
  }
  if (r.kind === 'plugin-model') {
    const pm = r.pluginModel as { pluginId?: unknown; modelId?: unknown } | null | undefined;
    if (
      !pm ||
      typeof pm !== 'object' ||
      typeof pm.pluginId !== 'string' ||
      !pm.pluginId.trim() ||
      pm.pluginId.length > 256 ||
      typeof pm.modelId !== 'string' ||
      !pm.modelId.trim() ||
      pm.modelId.length > 256
    ) {
      return null;
    }
    return { kind: 'plugin-model', pluginModel: { pluginId: pm.pluginId, modelId: pm.modelId } };
  }
  if (r.kind === 'plugin-engine') {
    const pluginEngine = sanitizePluginEngineFields(r.pluginEngine);
    return pluginEngine ? { kind: 'plugin-engine', pluginEngine } : null;
  }
  return null;
}

function sanitizeStoredSlot(raw: unknown): StoredSlot | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { choice?: unknown; updatedAt?: unknown };
  const choice = sanitizeChoice(r.choice);
  if (!choice) return null;
  const updatedAt =
    typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) && r.updatedAt >= 0
      ? r.updatedAt
      : 0;
  return { choice, updatedAt };
}

function getLocalStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function listStorageKeysWithPrefix(storage: Storage, prefix: string): string[] {
  const keys: string[] = [];
  if (typeof storage.length === 'number' && typeof storage.key === 'function') {
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (k && k.startsWith(prefix)) keys.push(k);
    }
    return keys;
  }
  for (const k of Object.keys(storage)) {
    if (k.startsWith(prefix)) keys.push(k);
  }
  return keys;
}

type StorageSlotRead =
  | { status: 'ok'; slot: StoredSlot }
  | { status: 'missing' }
  | { status: 'corrupt' }
  | { status: 'error' };

function readSlotFromStorageWithStatus(storage: Storage, fullKey: string): StorageSlotRead {
  let raw: string | null;
  try {
    raw = storage.getItem(fullKey);
  } catch {
    return { status: 'error' };
  }
  if (raw === null) return { status: 'missing' };
  try {
    const slot = sanitizeStoredSlot(JSON.parse(raw));
    return slot ? { status: 'ok', slot } : { status: 'corrupt' };
  } catch {
    return { status: 'corrupt' };
  }
}

function nextMonotonicTimestamp(existingMax = 0): number {
  const now = Math.max(Date.now(), lastWrittenAt + 1, existingMax + 1);
  lastWrittenAt = now;
  return now;
}

function enforceStorageLruCap(storage: Storage, prefix: string): void {
  const keys = listStorageKeysWithPrefix(storage, prefix);
  const activeEntries: Array<{ key: string; updatedAt: number }> = [];
  const corruptKeys: string[] = [];

  for (const key of keys) {
    const read = readSlotFromStorageWithStatus(storage, key);
    if (read.status === 'error' || read.status === 'missing') {
      // 读取失败时跳过该键，不误删可能有效的持久化偏好。
      continue;
    }
    if (read.status === 'corrupt') {
      corruptKeys.push(key);
    } else {
      activeEntries.push({ key, updatedAt: read.slot.updatedAt });
    }
  }

  for (const key of corruptKeys) {
    try {
      storage.removeItem(key);
    } catch {
      // 忽略损坏条目的单条清理失败
    }
  }

  if (activeEntries.length <= WORKDIR_SLOT_LIMIT) return;
  activeEntries.sort((a, b) => b.updatedAt - a.updatedAt);
  for (const stale of activeEntries.slice(WORKDIR_SLOT_LIMIT)) {
    try {
      storage.removeItem(stale.key);
    } catch {
      // 忽略单条清理失败
    }
  }
}

function enforceFallbackLruCap(prefix: string): void {
  const entries: Array<[string, StoredSlot]> = [];
  for (const entry of fallbackSlots.entries()) {
    if (entry[0].startsWith(prefix)) entries.push(entry);
  }
  if (entries.length <= WORKDIR_SLOT_LIMIT) return;
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  for (const [staleKey] of entries.slice(WORKDIR_SLOT_LIMIT)) {
    fallbackSlots.delete(staleKey);
  }
}

/** 读取某个本机项目目录上次记忆的模型配置；直读持久化最新记录，无记忆返回 null。 */
export function getWorkdirModelChoice(workingDir: string | null | undefined): WorkdirModelChoice | null {
  const key = normalizeWorkdirMemoryKey(workingDir);
  if (!key) return null;
  const fullKey = `${slotPrefix()}${encodeURIComponent(key)}`;
  const storage = getLocalStorage();
  if (storage) {
    const read = readSlotFromStorageWithStatus(storage, fullKey);
    return read.status === 'ok' ? read.slot.choice : null;
  }
  return fallbackSlots.get(fullKey)?.choice ?? null;
}

/**
 * 写入或清除（choice=null）某个本机项目目录的模型记忆。
 * - 仅由用户显式选模／调档／切路由／点「恢复推荐」同步触发；每个目录独立落盘，
 *   对标 providerModelMemory / agentDeviceModelMemory，不在渲染层自建跨窗口事务。
 * - localStorage 可用时它作为唯一事实来源：写入失败保留原持久化记录不删除、不写内存影子；
 *   写入成功后的 LRU 扫描失败独立隔离且跳过读失败键。
 */
export function setWorkdirModelChoice(
  workingDir: string | null | undefined,
  choice: WorkdirModelChoice | null,
  options?: { ownerId?: string | null },
): void {
  if (options && 'ownerId' in options) {
    const expectedOwner = normalizeOwnerId(options.ownerId);
    if (expectedOwner !== activeDataOwnerId) return;
  }
  const key = normalizeWorkdirMemoryKey(workingDir);
  if (!key) return;
  const prefix = slotPrefix();
  const fullKey = `${prefix}${encodeURIComponent(key)}`;
  const storage = getLocalStorage();

  if (choice === null) {
    if (storage) {
      try {
        storage.removeItem(fullKey);
        emit();
      } catch {
        // 忽略受限环境删除失败
      }
      return;
    }
    if (fallbackSlots.delete(fullKey)) emit();
    return;
  }

  const sanitized = sanitizeChoice(choice);
  if (!sanitized) return;

  const existing = storage
    ? (() => {
        const read = readSlotFromStorageWithStatus(storage, fullKey);
        return read.status === 'ok' ? read.slot : null;
      })()
    : (fallbackSlots.get(fullKey) ?? null);
  const updatedAt = nextMonotonicTimestamp(existing?.updatedAt ?? 0);
  const nextSlot: StoredSlot = { choice: sanitized, updatedAt };

  if (storage) {
    try {
      storage.setItem(fullKey, JSON.stringify(nextSlot));
    } catch {
      // 写入失败（如配额满或受限环境）保留原持久化记录不删除、不写窗口内存影子。
      return;
    }
    try {
      enforceStorageLruCap(storage, prefix);
    } catch {
      // LRU 扫描/清理异常不影响刚写入成功的记录。
    }
    emit();
    return;
  }

  fallbackSlots.set(fullKey, nextSlot);
  enforceFallbackLruCap(prefix);
  emit();
}

export function isWorkdirBuiltinChoiceSelectable(
  builtin: WorkdirBuiltinChoiceFields,
  context: Pick<
    WorkdirModelSelectabilityContext,
    'providers' | 'availableVendors' | 'availableAgentsLoaded'
  >,
): boolean {
  if (!isSelectableVendor(builtin.vendor)) return false;
  const vendorAvailable = Array.isArray(context.availableVendors)
    ? context.availableVendors.includes(builtin.vendor)
    : (context.availableVendors as ReadonlySet<MakerVendor>).has(builtin.vendor);
  if (context.availableAgentsLoaded && !vendorAvailable) {
    return false;
  }
  const agentKind = dbToMakerAgentKind(normalizeDbAgentKind(builtin.vendor));
  const usableProviders = context.providers.filter(
    (provider) =>
      provider.connected &&
      !provider.suspended &&
      !provider.modelDiscoveryFailure &&
      provider.agents.includes(agentKind),
  );
  if (builtin.providerId) {
    const provider = usableProviders.find((item) => item.id === builtin.providerId);
    if (!provider) return false;
    const model = getModel(provider, builtin.model, agentKind);
    if (!model) return false;
    return isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' });
  }
  // 无显式来源（跟随引擎原生默认）时，只要至少有一个支持该模型的可用供应商即可恢复。
  return usableProviders.some((provider) => {
    const model = getModel(provider, builtin.model, agentKind);
    return Boolean(model && isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' }));
  });
}

export function isWorkdirPluginEngineChoiceSelectable(
  pluginEngine: WorkdirPluginEngineChoice,
  context: Pick<WorkdirModelSelectabilityContext, 'pluginEnginesAllowed' | 'pluginEngines'>,
): boolean {
  if (!context.pluginEnginesAllowed) return false;
  const engine = context.pluginEngines.find(
    (item) =>
      !item.deviceId &&
      item.providerId === pluginEngine.providerId &&
      item.availability.state === 'available',
  );
  if (!engine) return false;
  if (engine.models && engine.models.length > 0) {
    return engine.models.some((model) => model.id === pluginEngine.modelId);
  }
  return true;
}

/**
 * 评估目录记忆在当前本机实时目录中的可恢复状态：
 * - `selectable`：当前目录已确认可用，可立即恢复；
 * - `loading`：对应目录仍在异步加载中，尚未确认不可用，应等待目录就绪后补做恢复；
 * - `unavailable`：对应目录已就绪且已确认不可用（或当前模式不允许），静默放弃恢复。
 *
 * 绝不绕过当前连接态、停用态或新路由模型准入（model-selector-unified.md §0.1）。
 */
export function evaluateWorkdirModelChoiceSelectability(
  choice: WorkdirModelChoice,
  context: WorkdirModelSelectabilityContext,
): WorkdirModelSelectability {
  const providersLoaded = context.providersLoaded ?? true;
  const modelGroupsLoaded = context.modelGroupsLoaded ?? true;
  const pluginModelsLoaded = context.pluginModelsLoaded ?? true;
  const pluginEnginesLoaded = context.pluginEnginesLoaded ?? true;

  if (choice.kind === 'builtin') {
    if (!isSelectableVendor(choice.vendor)) return 'unavailable';
    const vendorAvailable = Array.isArray(context.availableVendors)
      ? context.availableVendors.includes(choice.vendor)
      : (context.availableVendors as ReadonlySet<MakerVendor>).has(choice.vendor);
    if (context.availableAgentsLoaded && !vendorAvailable) return 'unavailable';
    if (isWorkdirBuiltinChoiceSelectable(choice, context)) {
      return context.availableAgentsLoaded ? 'selectable' : 'loading';
    }
    if (!providersLoaded || !context.availableAgentsLoaded) return 'loading';
    return 'unavailable';
  }

  if (choice.kind === 'model-group') {
    if (!context.modelGroupsAllowed || choice.modelGroup.deviceId) return 'unavailable';
    const route = findModelGroupRoute(context.modelGroupsConfig, choice.modelGroup);
    if (!route) {
      return modelGroupsLoaded ? 'unavailable' : 'loading';
    }
    if (choice.pluginEngine && context.pluginEnginesAllowed) {
      const stillAttached = Boolean(
        attachedSourceRouteForPluginEngine(context.modelGroupsConfig, choice.modelGroup, {
          providerId: choice.pluginEngine.providerId,
          modelId: choice.pluginEngine.modelId,
          deviceId: null,
        }),
      );
      if (stillAttached && !isWorkdirPluginEngineChoiceSelectable(choice.pluginEngine, context) && !pluginEnginesLoaded) {
        return 'loading';
      }
    }
    if (choice.builtin && !isWorkdirBuiltinChoiceSelectable(choice.builtin, context) && (!providersLoaded || !context.availableAgentsLoaded)) {
      return 'loading';
    }
    return 'selectable';
  }

  if (choice.kind === 'plugin-model') {
    if (!context.pluginModelsAllowed) return 'unavailable';
    const found = context.pluginModels.some(
      (model) =>
        model.pluginId === choice.pluginModel.pluginId && model.id === choice.pluginModel.modelId,
    );
    if (found) return 'selectable';
    return pluginModelsLoaded ? 'unavailable' : 'loading';
  }

  if (choice.kind === 'plugin-engine') {
    if (!context.pluginEnginesAllowed) return 'unavailable';
    if (isWorkdirPluginEngineChoiceSelectable(choice.pluginEngine, context)) {
      return 'selectable';
    }
    return pluginEnginesLoaded ? 'unavailable' : 'loading';
  }

  return 'unavailable';
}

/**
 * 校验目录记忆是否仍在当前本机目录中可用。
 * 绝不绕过当前连接态、停用态或新路由模型准入（model-selector-unified.md §0.1）。
 */
export function isWorkdirModelChoiceSelectable(
  choice: WorkdirModelChoice,
  context: WorkdirModelSelectabilityContext,
): boolean {
  return evaluateWorkdirModelChoiceSelectability(choice, context) === 'selectable';
}

/**
 * 为新建任务页模型胶囊生成稳定签名：用于判定「切目录自动恢复模型」后当前展示的模型配置
 * 是否真的发生变化，从而决定是否触发一次性胶囊描边轻提示。
 */
export function formatWorkdirModelCueSignature(input: {
  pluginEngine?: { providerId: string; deviceId?: string | null; modelId: string; effort?: string | null } | null;
  pluginModel?: { pluginId: string; id: string } | null;
  modelGroup?: { id: string; deviceId?: string | null } | null;
  vendor: MakerVendor;
  providerId: string | null;
  model: string;
  effort?: Effort | string | null;
  fastMode?: boolean | 'ultrafast';
}): string {
  if (input.pluginModel) {
    return `plugin-model:${input.pluginModel.pluginId}:${input.pluginModel.id}`;
  }
  if (input.pluginEngine) {
    const engineSig = `plugin-engine:${input.pluginEngine.providerId}:${input.pluginEngine.deviceId ?? ''}:${input.pluginEngine.modelId}:${input.pluginEngine.effort ?? ''}`;
    return input.modelGroup
      ? `model-group:${input.modelGroup.deviceId ?? ''}:${input.modelGroup.id}|${engineSig}`
      : engineSig;
  }
  if (input.modelGroup) {
    return `model-group:${input.modelGroup.deviceId ?? ''}:${input.modelGroup.id}|builtin:${input.vendor}:${input.providerId ?? ''}:${input.model}:${input.effort ?? ''}:${String(input.fastMode ?? false)}`;
  }
  return `builtin:${input.vendor}:${input.providerId ?? ''}:${input.model}:${input.effort ?? ''}:${String(input.fastMode ?? false)}`;
}

/** 从当前草稿快照提取可持久化的本机目录模型记忆。 */
export function buildBuiltinWorkdirModelChoice(input: WorkdirBuiltinChoiceFields): WorkdirModelChoice | null {
  return sanitizeChoice({
    kind: 'builtin',
    vendor: input.vendor,
    model: input.model,
    providerId: input.providerId,
    effort: input.effort,
    fastMode: input.fastMode,
    favoriteUid: input.favoriteUid,
  });
}

/**
 * 切回已记忆的本机项目目录时，仅作用于当前项目草稿的内存叠加层：
 * - 不修改全局持久化 `newMakerDraft`（`vendor` / `lastByVendor` / `modelChosenByVendor` / `sourcePinned` / `modelGroup` / `pluginModel` / `pluginEngine`）
 * - 切到无目录对话（`workingDir === null`）、未有记忆的其他项目、远程目标或换账号时自动失效，全局默认与无目录对话保持原值不变。
 */
export interface RestoredWorkdirDraftState {
  ownerGeneration: number;
  workdirKey: string;
  kind: WorkdirModelChoice['kind'];
  builtin?: WorkdirBuiltinChoiceFields;
  modelGroup?: ModelGroupSelection | null;
  pluginModel?: NewMakerDraft['pluginModel'];
  pluginEngine?: NewMakerDraft['pluginEngine'];
}

let activeRestoredWorkdirOverlay: RestoredWorkdirDraftState | null = null;

export function getRestoredWorkdirDraftState(
  ownerGeneration: number,
  workdirKey: string | null,
): RestoredWorkdirDraftState | null {
  if (!workdirKey || !activeRestoredWorkdirOverlay) return null;
  if (
    activeRestoredWorkdirOverlay.ownerGeneration !== ownerGeneration ||
    activeRestoredWorkdirOverlay.workdirKey !== workdirKey
  ) {
    return null;
  }
  return activeRestoredWorkdirOverlay;
}

export function setRestoredWorkdirDraftState(next: RestoredWorkdirDraftState | null): void {
  activeRestoredWorkdirOverlay = next;
}

/**
 * 将项目目录自动恢复的模型配置叠加到草稿视图上，而不改写持久化的全局 `savedDraft`。
 * `restored` 为 null 时原样返回 `savedDraft`（保持引用相等）。
 */
export function applyWorkdirDraftModel(
  savedDraft: NewMakerDraft,
  restored: RestoredWorkdirDraftState | null,
): NewMakerDraft {
  if (!restored) return savedDraft;
  const withBuiltin = (
    base: NewMakerDraft,
    builtin: WorkdirBuiltinChoiceFields,
    opts: { modelGroup: ModelGroupSelection | null; sourcePinned: boolean },
  ): NewMakerDraft => {
    const { modelSelectionPending: _pending, ...prevVendorPrefs } = base.lastByVendor[builtin.vendor];
    return {
      ...base,
      vendor: builtin.vendor,
      pluginModel: null,
      modelGroup: opts.modelGroup,
      pluginEngine: null,
      pluginEngineSourcePinned: false,
      sourcePinned: opts.sourcePinned,
      modelChosenByVendor: {
        ...base.modelChosenByVendor,
        [builtin.vendor]: true,
      },
      lastByVendor: {
        ...base.lastByVendor,
        [builtin.vendor]: {
          ...prevVendorPrefs,
          model: builtin.model,
          providerId: builtin.providerId,
          ...(builtin.effort ? { effort: builtin.effort } : {}),
        },
      },
      ...(builtin.effort
        ? { effortByModel: { ...base.effortByModel, [builtin.model]: builtin.effort } }
        : {}),
      ...(builtin.fastMode !== undefined
        ? { fastModeByModel: { ...base.fastModeByModel, [builtin.model]: builtin.fastMode } }
        : {}),
    };
  };

  if (restored.kind === 'builtin' && restored.builtin) {
    return withBuiltin(savedDraft, restored.builtin, {
      modelGroup: null,
      sourcePinned: true,
    });
  }
  if (restored.kind === 'model-group') {
    const modelGroup = restored.modelGroup ?? null;
    if (restored.pluginEngine) {
      return {
        ...savedDraft,
        modelGroup,
        pluginModel: null,
        pluginEngine: restored.pluginEngine,
        pluginEngineSourcePinned: false,
      };
    }
    if (restored.builtin) {
      return withBuiltin(savedDraft, restored.builtin, {
        modelGroup,
        sourcePinned: false,
      });
    }
    return {
      ...savedDraft,
      modelGroup,
      pluginModel: null,
      pluginEngine: null,
      pluginEngineSourcePinned: false,
      sourcePinned: false,
    };
  }
  if (restored.kind === 'plugin-model') {
    return {
      ...savedDraft,
      pluginModel: restored.pluginModel ?? null,
      modelGroup: null,
      pluginEngine: null,
      pluginEngineSourcePinned: false,
    };
  }
  return {
    ...savedDraft,
    pluginEngine: restored.pluginEngine ?? null,
    pluginEngineSourcePinned: true,
    pluginModel: null,
    modelGroup: null,
  };
}

export function setWorkdirModelMemoryOwner(ownerId: string | null): void {
  const normalized = normalizeOwnerId(ownerId);
  if (activeDataOwnerId === normalized) return;
  activeDataOwnerId = normalized;
  activeRestoredWorkdirOverlay = null;
  emit();
}

export function subscribeWorkdirModelMemory(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const removeStorageListener = (() => {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return null;
  const onStorage = (event: StorageEvent): void => {
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    if (event.key !== null && !event.key.startsWith(slotPrefix())) return;
    emit();
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
})();

/** 仅限单测：清内存降级缓存、重置账号与单调时间戳。 */
export function __resetForTest(): void {
  activeDataOwnerId = null;
  lastWrittenAt = 0;
  activeRestoredWorkdirOverlay = null;
  fallbackSlots.clear();
  listeners.clear();
}

export const __disposeStorageListenerForTest = (): void => {
  removeStorageListener?.();
};

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    removeStorageListener?.();
  });
}

export const __STORAGE_KEY = STORAGE_KEY;
export const __WORKDIR_SLOT_LIMIT = WORKDIR_SLOT_LIMIT;
