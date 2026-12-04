/**
 * workdirModelMemory —— 新建任务页按本机工作目录记忆「上次选用的模型配置」，
 * localStorage 持久化，按 dataOwnerId 分区。
 *
 * 设计口径（对照 favoriteAnchorMemory / newMakerDraft）：
 * - 只记忆本机项目目录（workingDir 归一化到项目根目录，托管 worktree 归并到主仓库路径）；
 *   无目录对话（workingDir === null）、远程设备与 SSH 目标不写入本表。
 * - 切回有记忆的目录时，消费方仍须对照当前本机实时可用目录校验（`isWorkdirModelChoiceSelectable`），
 *   绝不因历史记忆恢复已断开、已停用或已删除的供应商/模型/模型组/插件引擎
 *   （docs/product-rules/model-selector-unified.md §0.1）。
 * - 按写入顺序 LRU 上限 100 条；同步写入；跨窗口监听 storage 事件后重读 localStorage。
 */

import { isSelectableVendor } from '@/lib/agentVendors';
import type { MakerVendor } from '@/lib/ccAgent.types';
import type { Effort } from '@/lib/userPreferences.types';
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
import { normalizeWorkingDirForStorage } from '../../shared/workingDir';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths';
import { dbToMakerAgentKind, normalizeDbAgentKind } from '../../shared/agentKindConversion';
import { getModel, isModelSelectableForNewRoute, type ProviderView } from '@cindy/model-providers';

const STORAGE_KEY = 'xdt:workdirModelMemory:v1';
const WORKDIR_SLOT_LIMIT = 100;

export type WorkdirModelChoice =
  | {
      kind: 'builtin';
      vendor: MakerVendor;
      model: string;
      providerId: string | null;
      effort?: Effort;
      fastMode?: boolean | 'ultrafast';
      favoriteUid?: string | null;
    }
  | {
      kind: 'model-group';
      modelGroup: ModelGroupSelection;
    }
  | {
      kind: 'plugin-model';
      pluginModel: { pluginId: string; modelId: string };
    }
  | {
      kind: 'plugin-engine';
      pluginEngine: { providerId: string; modelId: string; effort?: PluginEngineEffort };
    };

interface WorkdirModelSlot {
  workdir: string;
  choice: WorkdirModelChoice;
}

interface StoredState {
  slots: WorkdirModelSlot[];
}

const EMPTY_STATE: StoredState = { slots: [] };

let activeDataOwnerId: string | null = null;
let cache: StoredState | null = null;
const listeners = new Set<() => void>();

function storageKey(): string {
  return activeDataOwnerId
    ? `${STORAGE_KEY}:${encodeURIComponent(activeDataOwnerId)}`
    : STORAGE_KEY;
}

function emit(): void {
  for (const listener of listeners) listener();
}

/** 归一化本机项目路径：去尾斜杠并将托管 worktree 路径归并到所属主项目路径。 */
export function normalizeWorkdirMemoryKey(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = normalizeWorkingDirForStorage(raw);
  if (normalized == null) return null;
  return getManagedWorktreeBasePath(normalized) ?? normalized;
}

function sanitizeChoice(raw: unknown): WorkdirModelChoice | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.kind === 'builtin') {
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
      kind: 'builtin',
      vendor: r.vendor,
      model: r.model,
      providerId,
      ...(effort !== undefined ? { effort } : {}),
      ...(fastMode !== undefined ? { fastMode } : {}),
      ...(favoriteUid ? { favoriteUid } : {}),
    };
  }
  if (r.kind === 'model-group') {
    const modelGroup = sanitizeModelGroupSelection(r.modelGroup);
    // 仅保留本机模型组，不缓存跨设备临时模型组。
    if (!modelGroup || modelGroup.deviceId) return null;
    return { kind: 'model-group', modelGroup };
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
    const pe = r.pluginEngine as { providerId?: unknown; modelId?: unknown; effort?: unknown } | null | undefined;
    if (
      !pe ||
      typeof pe !== 'object' ||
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
      kind: 'plugin-engine',
      pluginEngine: {
        providerId: pe.providerId,
        modelId: pe.modelId,
        ...(isPluginEngineEffort(pe.effort) ? { effort: pe.effort } : {}),
      },
    };
  }
  return null;
}

function sanitizeState(raw: unknown): StoredState {
  if (!raw || typeof raw !== 'object') return EMPTY_STATE;
  const slotsRaw = (raw as { slots?: unknown }).slots;
  if (!Array.isArray(slotsRaw)) return EMPTY_STATE;
  const seen = new Set<string>();
  const slots: WorkdirModelSlot[] = [];
  for (const item of slotsRaw) {
    if (!item || typeof item !== 'object') continue;
    const workdir = normalizeWorkdirMemoryKey((item as { workdir?: unknown }).workdir as string);
    if (!workdir || seen.has(workdir)) continue;
    const choice = sanitizeChoice((item as { choice?: unknown }).choice);
    if (!choice) continue;
    seen.add(workdir);
    slots.push({ workdir, choice });
    if (slots.length >= WORKDIR_SLOT_LIMIT) break;
  }
  return { slots };
}

function loadFromStorage(): StoredState {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return EMPTY_STATE;
    const raw = window.localStorage.getItem(storageKey());
    if (!raw) return EMPTY_STATE;
    return sanitizeState(JSON.parse(raw));
  } catch {
    return EMPTY_STATE;
  }
}

function load(): StoredState {
  if (cache === null) cache = loadFromStorage();
  return cache;
}

function persist(next: StoredState): void {
  cache = next;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      if (next.slots.length === 0) {
        window.localStorage.removeItem(storageKey());
      } else {
        window.localStorage.setItem(storageKey(), JSON.stringify(next));
      }
    }
  } catch {
    // 仅 UI 偏好记忆，写入失败（如配额满或受限环境）静默降级为内存态。
  }
  emit();
}

function sameChoice(a: WorkdirModelChoice, b: WorkdirModelChoice): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'builtin' && b.kind === 'builtin') {
    return (
      a.vendor === b.vendor &&
      a.model === b.model &&
      a.providerId === b.providerId &&
      a.effort === b.effort &&
      a.fastMode === b.fastMode &&
      (a.favoriteUid ?? null) === (b.favoriteUid ?? null)
    );
  }
  if (a.kind === 'model-group' && b.kind === 'model-group') {
    return a.modelGroup.id === b.modelGroup.id && (a.modelGroup.deviceId ?? null) === (b.modelGroup.deviceId ?? null);
  }
  if (a.kind === 'plugin-model' && b.kind === 'plugin-model') {
    return a.pluginModel.pluginId === b.pluginModel.pluginId && a.pluginModel.modelId === b.pluginModel.modelId;
  }
  if (a.kind === 'plugin-engine' && b.kind === 'plugin-engine') {
    return (
      a.pluginEngine.providerId === b.pluginEngine.providerId &&
      a.pluginEngine.modelId === b.pluginEngine.modelId &&
      a.pluginEngine.effort === b.pluginEngine.effort
    );
  }
  return false;
}

/** 读取某个本机项目目录上次记忆的模型配置；无记忆返回 null。 */
export function getWorkdirModelChoice(workingDir: string | null | undefined): WorkdirModelChoice | null {
  const key = normalizeWorkdirMemoryKey(workingDir);
  if (!key) return null;
  return load().slots.find((slot) => slot.workdir === key)?.choice ?? null;
}

/** 写入或清除（choice=null）某个本机项目目录的模型记忆；写入将该目录移至 LRU 队首。 */
export function setWorkdirModelChoice(
  workingDir: string | null | undefined,
  choice: WorkdirModelChoice | null,
): void {
  const key = normalizeWorkdirMemoryKey(workingDir);
  if (!key) return;
  const state = load();
  const current = state.slots.find((slot) => slot.workdir === key) ?? null;
  if (!choice) {
    if (!current) return;
    persist({ slots: state.slots.filter((slot) => slot.workdir !== key) });
    return;
  }
  const sanitized = sanitizeChoice(choice);
  if (!sanitized) return;
  if (current && sameChoice(current.choice, sanitized) && state.slots[0]?.workdir === key) {
    return;
  }
  const slots = [
    { workdir: key, choice: sanitized },
    ...state.slots.filter((slot) => slot.workdir !== key),
  ].slice(0, WORKDIR_SLOT_LIMIT);
  persist({ slots });
}

/**
 * 校验目录记忆是否仍在当前本机目录中可用。
 * 绝不绕过当前连接态、停用态或新路由模型准入（model-selector-unified.md §0.1）。
 */
export function isWorkdirModelChoiceSelectable(
  choice: WorkdirModelChoice,
  context: {
    providers: readonly ProviderView[];
    availableVendors: ReadonlySet<MakerVendor> | readonly MakerVendor[];
    availableAgentsLoaded: boolean;
    modelGroupsAllowed: boolean;
    modelGroupsConfig: ModelGroupsConfig;
    pluginModelsAllowed: boolean;
    pluginModels: ReadonlyArray<{ pluginId: string; id: string }>;
    pluginEnginesAllowed: boolean;
    pluginEngines: ReadonlyArray<{
      providerId: string;
      deviceId?: string | null;
      availability: { state: string };
      models?: ReadonlyArray<{ id: string }>;
    }>;
  },
): boolean {
  if (choice.kind === 'builtin') {
    if (!isSelectableVendor(choice.vendor)) return false;
    const vendorAvailable = Array.isArray(context.availableVendors)
      ? context.availableVendors.includes(choice.vendor)
      : (context.availableVendors as ReadonlySet<MakerVendor>).has(choice.vendor);
    if (context.availableAgentsLoaded && !vendorAvailable) {
      return false;
    }
    const agentKind = dbToMakerAgentKind(normalizeDbAgentKind(choice.vendor));
    const usableProviders = context.providers.filter(
      (provider) =>
        provider.connected &&
        !provider.suspended &&
        !provider.modelDiscoveryFailure &&
        provider.agents.includes(agentKind),
    );
    if (choice.providerId) {
      const provider = usableProviders.find((item) => item.id === choice.providerId);
      if (!provider) return false;
      const model = getModel(provider, choice.model, agentKind);
      if (!model) return false;
      return isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' });
    }
    // 无显式来源（跟随引擎原生默认）时，只要至少有一个支持该模型的可用供应商即可恢复。
    return usableProviders.some((provider) => {
      const model = getModel(provider, choice.model, agentKind);
      return Boolean(model && isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' }));
    });
  }
  if (choice.kind === 'model-group') {
    if (!context.modelGroupsAllowed || choice.modelGroup.deviceId) return false;
    return Boolean(findModelGroupRoute(context.modelGroupsConfig, choice.modelGroup));
  }
  if (choice.kind === 'plugin-model') {
    if (!context.pluginModelsAllowed) return false;
    return context.pluginModels.some(
      (model) =>
        model.pluginId === choice.pluginModel.pluginId && model.id === choice.pluginModel.modelId,
    );
  }
  if (choice.kind === 'plugin-engine') {
    if (!context.pluginEnginesAllowed) return false;
    const engine = context.pluginEngines.find(
      (item) =>
        !item.deviceId &&
        item.providerId === choice.pluginEngine.providerId &&
        item.availability.state === 'available',
    );
    if (!engine) return false;
    if (engine.models && engine.models.length > 0) {
      return engine.models.some((model) => model.id === choice.pluginEngine.modelId);
    }
    return true;
  }
  return false;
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
  if (input.pluginEngine) {
    return `plugin-engine:${input.pluginEngine.providerId}:${input.pluginEngine.deviceId ?? ''}:${input.pluginEngine.modelId}:${input.pluginEngine.effort ?? ''}`;
  }
  if (input.pluginModel) {
    return `plugin-model:${input.pluginModel.pluginId}:${input.pluginModel.id}`;
  }
  if (input.modelGroup) {
    return `model-group:${input.modelGroup.deviceId ?? ''}:${input.modelGroup.id}`;
  }
  return `builtin:${input.vendor}:${input.providerId ?? ''}:${input.model}:${input.effort ?? ''}:${String(input.fastMode ?? false)}`;
}

/** 从当前草稿快照提取可持久化的本机目录模型记忆。 */
export function buildBuiltinWorkdirModelChoice(input: {
  vendor: MakerVendor;
  model: string;
  providerId: string | null;
  effort?: Effort;
  fastMode?: boolean | 'ultrafast';
  favoriteUid?: string | null;
}): WorkdirModelChoice | null {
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

export function setWorkdirModelMemoryOwner(ownerId: string | null): void {
  const normalized = typeof ownerId === 'string' && ownerId.trim().length > 0 ? ownerId : null;
  if (activeDataOwnerId === normalized) return;
  activeDataOwnerId = normalized;
  cache = null;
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
    if (event.key !== null && event.key !== storageKey()) return;
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    cache = loadFromStorage();
    emit();
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
})();

/** 仅限单测：清内存缓存与测试订阅，模拟冷启动重新读盘。 */
export function __resetForTest(): void {
  activeDataOwnerId = null;
  cache = null;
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
