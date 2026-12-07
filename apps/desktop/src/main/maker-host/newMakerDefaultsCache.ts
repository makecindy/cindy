import {
  sanitizeLocalCustomModelGroupSelection,
  sanitizeModelGroupSelection,
  type ModelGroupSelection,
} from '../../shared/modelGroups.js';
import { normalizeWorkerCreationSelection, type WorkerCreationSelection } from '../../shared/workerCreationSelection.js';
import { isPluginEngineEffort, isPluginEnginePermissionModeId, pluginEngineKeyFromProviderId, type NewTaskPluginEngineSelection } from '../../shared/pluginEngines.js';
import { normalizeCompanionModelRoute, type CompanionModelRoute, type ModelRoute } from '@cindy/maker-shared/model-route';
import { EMPTY_APP_DEFAULT_MODEL_OVERLAY, type AppDefaultModelOverlay } from '../../shared/appDefaultModelSelection.js';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import {
  resolveOrcaWorkerPermissionMode,
  type OrcaWorkerPermissionMode,
} from '../../shared/orca-worker-permission-mode.js';
import type { OrcaWorkerRoles } from '@cindy/device-link';

/**
 * newMakerDefaultsCache —— renderer "New Maker" 面板用户当前选择的 main 端缓存。
 *
 * Source of truth 仍是 renderer 的 newMakerDraft / workerCreationPrefs (localStorage)；
 * renderer 启动时全量 push 一次，此后每次偏好变化都增量 push，main 端只保存内存镜像。
 *
 * 用途: collab mode spawn worker 时 (enableOrcaInternal / orca-bridge.create_worker)
 * 不再用 hardcode 默认值,优先读这份缓存 —— worker 实际启动参数 = "用户在 New Maker
 * 面板里该 vendor 当前的选择";旧 renderer 未推 providerId 时,创建服务才回退 Lead 来源。
 *
 * Vendor 名称差异: renderer 用 'cc' / 'codex' / 'pi'; worker spawn 路径用
 * 'claude-code' / 'codex' / 'pi'。getWorkerDefaultsFromNewMaker 内部做映射。
 */
type VendorKey = 'cc' | 'codex' | 'pi';

interface VendorPrefsSnapshot {
  model?: string;
  effort?: string;
  /**
   * 该 vendor 当前草稿的权限档 / 来源(供应商)。device-link 远程草稿镜像需要完整
   * 镜像；collab worker 不消费这里的会话权限，但必须携带来源，避免模型与凭证路由脱钩。
   * 老版本 renderer 不推这两项 → undefined,消费方按自己的兜底处理。
   */
  permissionMode?: string;
  providerId?: string | null;
}

export interface NewMakerDraftSnapshot {
  /** Model picker preferences captured in the same owner-fenced envelope. */
  providerModelMemory?: ProviderModelMemorySnapshot;
  /** Per-remote-device model tuning overrides (effort/fast) captured in the same owner-fenced envelope. */
  agentDeviceModelMemory?: Record<string, ProviderModelMemorySnapshot>;
  /** Local built-in fallback route for local task creation, session import, and background fallbacks. */
  selectedRoute?: ModelRoute;
  /** Effective application default route (plugin engine > remote built-in > local built-in). */
  selectedAppDefaultRoute?: CompanionModelRoute;
  /** Mutually exclusive draft overlays (model group / plugin model) for app-default CAS protection. */
  selectedOverlay?: AppDefaultModelOverlay;
  selectedModelGroup?: ModelGroupSelection;
  permissionMode?: string;
  selectedPluginEngine?: NewTaskPluginEngineSelection;
  lastByVendor: Partial<Record<VendorKey, VendorPrefsSnapshot>>;
  /** 每个 vendor 是否由用户在 New Maker picker 明确选过模型；旧 renderer 缺省不提供。 */
  modelChosenByVendor?: Partial<Record<VendorKey, boolean>>;
  fastModeByModel: Record<string, boolean | 'ultrafast'>;
  effortByModel: Record<string, string>;
  /**
   * 「新建会话默认启用 worktree」勾选记忆(vendor 无关的草稿根字段)。
   * 手机 / 桌面控制端远程新建时用它播种 worktree 开关。老版本 renderer 不推 → undefined,
   * 消费方按 false 兜底。
   */
  worktreeEnabled?: boolean;
}

let cache: NewMakerDraftSnapshot | null = null;
let selectedRouteOwner: string | undefined;
const defaultListeners = new Set<(confirmedRequestId?: string) => void>();
export function subscribeNewMakerDefaults(listener: (confirmedRequestId?: string) => void): () => void {
  defaultListeners.add(listener);
  return () => { defaultListeners.delete(listener); };
}

export interface WorkerCreationPrefsSnapshot {
  workerPermissionMode?: OrcaWorkerPermissionMode | null;
  selection?: WorkerCreationSelection | null;
  /** 当前账号的角色清单与每个角色的记忆；供手机与远程控制的电脑读取。 */
  roles?: OrcaWorkerRoles | null;
  ownerStamp?: DataOwnerPushStamp;
}

let workerCreationPrefsCache: WorkerCreationPrefsSnapshot | null = null;

/**
 * providerModelMemory 全量快照镜像(renderer 经 SYNC_PROVIDER_MODEL_MEMORY 推)。
 * 形状 = providerModelMemory.snapshotForSeed():`${agent}:*` 是模型级全局预设,
 * `${agent}:${providerId}` 是旧 v2 兼容副本。
 * device-link 草稿列表行的真实读源(非选中行),控制端据此完整镜像被控端草稿模型列表。
 */
export type ProviderModelMemorySnapshot = Record<
  string,
  {
    effortByModel: Record<string, string>;
    fastByModel: Record<string, boolean | 'ultrafast'>;
    thinkingByModel?: Record<string, boolean>;
  }
>;
let providerMemoryCache: ProviderModelMemorySnapshot | null = null;

/** Renderer push handler 调; 整体替换缓存 (而不是合并), 跟 source of truth 对齐。 */
export function setNewMakerDraftCache(snapshot: NewMakerDraftSnapshot, ownerScope?: string, confirmedRequestId?: string): void {
  cache = snapshot;
  selectedRouteOwner = ownerScope;
  for (const listener of defaultListeners) listener(confirmedRequestId);
}

/** One owner-fenced mirror for both ordinary task defaults and Bot defaults. */
export function syncNewMakerDraftCache(
  raw: unknown,
  activeOwner: DataOwnerPushStamp,
  ownerScope: string,
  boundaryPending: boolean,
): boolean {
  if (boundaryPending || !raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const p = raw as Partial<NewMakerDraftSnapshot> & { ownerStamp?: unknown; appDefaultModelRequestId?: unknown };
  if (!isDataOwnerPushStamp(p.ownerStamp)
    || p.ownerStamp.dataOwnerId !== activeOwner.dataOwnerId
    || p.ownerStamp.ownerGeneration !== activeOwner.ownerGeneration) return false;
  const record = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value);
  if (!record(p.lastByVendor) || !record(p.fastModeByModel) || !record(p.effortByModel)) return false;
  const route = normalizeCompanionModelRoute(p.selectedRoute);
  const appDefaultRoute = normalizeCompanionModelRoute(p.selectedAppDefaultRoute);
  const rawOverlay = record(p.selectedOverlay) ? (p.selectedOverlay as unknown as Record<string, unknown>) : null;
  const rawPluginModel = rawOverlay && record(rawOverlay.pluginModel)
    ? (rawOverlay.pluginModel as Record<string, unknown>)
    : null;
  const selectedOverlay: AppDefaultModelOverlay | undefined = rawOverlay ? {
    modelGroupId: typeof rawOverlay.modelGroupId === 'string' && rawOverlay.modelGroupId.trim()
      && rawOverlay.modelGroupId.trim().length <= 64
      ? rawOverlay.modelGroupId.trim() : null,
    pluginModel: rawPluginModel && typeof rawPluginModel.pluginId === 'string' && rawPluginModel.pluginId.trim()
      && typeof rawPluginModel.modelId === 'string' && rawPluginModel.modelId.trim()
      ? { pluginId: rawPluginModel.pluginId.trim(), modelId: rawPluginModel.modelId.trim() } : null,
  } : undefined;
  setNewMakerDraftCache({
    selectedPluginEngine: p.selectedPluginEngine ?? (route?.harness === 'acp' && route.providerId ? {
      providerId: route.providerId,
      modelId: route.model,
      ...(isPluginEngineEffort(route.effort) ? { effort: route.effort } : {}),
      ...(route.agentDeviceId ? { deviceId: route.agentDeviceId } : {}),
    } : undefined),
    // When the renderer separates effective app default from local built-in fallback, never let
    // a remote route enter selectedRoute (local session creation & session import read selectedRoute).
    selectedRoute: route && route.harness !== 'acp' && (!appDefaultRoute || !route.agentDeviceId) ? route : undefined,
    ...(appDefaultRoute ? { selectedAppDefaultRoute: appDefaultRoute } : {}),
    ...(selectedOverlay ? { selectedOverlay } : {}),
    selectedModelGroup: sanitizeModelGroupSelection(p.selectedModelGroup) ?? undefined,
    permissionMode: isPluginEnginePermissionModeId(p.permissionMode) ? p.permissionMode : undefined,
    ...(record(p.providerModelMemory) ? { providerModelMemory: p.providerModelMemory } : {}),
    ...(record(p.agentDeviceModelMemory) ? { agentDeviceModelMemory: p.agentDeviceModelMemory } : {}),
    lastByVendor: p.lastByVendor!,
    ...(record(p.modelChosenByVendor) ? { modelChosenByVendor: p.modelChosenByVendor } : {}),
    fastModeByModel: p.fastModeByModel!,
    effortByModel: p.effortByModel!,
    worktreeEnabled: p.worktreeEnabled === true,
  }, ownerScope, typeof p.appDefaultModelRequestId === 'string' && p.appDefaultModelRequestId.length <= 64
    ? p.appDefaultModelRequestId : undefined);
  return true;
}

/** Renderer localStorage workerCreationPrefs 的 main 端内存镜像。 */
export function setWorkerCreationPrefsCache(snapshot: WorkerCreationPrefsSnapshot): void {
  workerCreationPrefsCache = {
    ...workerCreationPrefsCache,
    ...snapshot,
  };
}

/** 缓存未就绪时使用产品默认 Full access。 */
export function getWorkerPermissionModeFromCreationPrefs(): OrcaWorkerPermissionMode {
  return resolveOrcaWorkerPermissionMode(workerCreationPrefsCache?.workerPermissionMode);
}

export function getWorkerPermissionOverrideMirror(owner: DataOwnerPushStamp): OrcaWorkerPermissionMode | null | undefined {
  const stamp = workerCreationPrefsCache?.ownerStamp;
  if (stamp?.dataOwnerId === owner.dataOwnerId && stamp?.ownerGeneration === owner.ownerGeneration)
    return workerCreationPrefsCache?.workerPermissionMode;
}

/** Renderer push handler 调; 整体替换 providerModelMemory 镜像。 */
export function setProviderModelMemoryCache(snapshot: ProviderModelMemorySnapshot): void {
  providerMemoryCache = applyPinnedThinkingIntents(snapshot);
}

/**
 * 跨引擎切换提交时写入的思考开关「钉子」：renderer 的全量快照推送可能仍基于尚未
 * 学习到本次选择的状态（远端推送未回流 / 旧快照在途），整体替换会把刚写入的值抹掉。
 * 钉子叠加在每次快照替换之上，直到快照自己带上同一个值（renderer 已追上）才撤掉；
 * 撤掉之后 renderer 就是该值的唯一来源，后续改动不会再被压住。
 */
const pinnedThinkingIntents = new Map<string, Map<string, boolean>>();

function applyPinnedThinkingIntents(
  snapshot: ProviderModelMemorySnapshot,
): ProviderModelMemorySnapshot {
  if (pinnedThinkingIntents.size === 0) return snapshot;
  let next: ProviderModelMemorySnapshot | null = null;
  for (const [key, pinned] of pinnedThinkingIntents) {
    const incoming = snapshot[key]?.thinkingByModel ?? {};
    let merged: Record<string, boolean> | null = null;
    for (const [model, value] of pinned) {
      if (incoming[model] === value) {
        // renderer 已追上该选择：撤钉，之后的改动以 renderer 为准。
        pinned.delete(model);
        continue;
      }
      merged ??= { ...incoming };
      merged[model] = value;
    }
    if (pinned.size === 0) pinnedThinkingIntents.delete(key);
    if (merged) {
      next ??= { ...snapshot };
      next[key] = {
        effortByModel: snapshot[key]?.effortByModel ?? {},
        fastByModel: snapshot[key]?.fastByModel ?? {},
        thinkingByModel: merged,
      };
    }
  }
  return next ?? snapshot;
}

/**
 * 局部写入某 (agent, provider, model) 的思考开关。跨引擎切换提交后由主进程调用：
 * 普通 send 的 lazy-create 只读镜像（不经过 bootstrap），远端推送尚未回流时也能
 * 读到用户刚选的值，避免新建会话用旧偏好。
 */
export function setThinkingEnabledInMemory(
  agentKind: 'claude-code' | 'codex' | 'pi',
  providerId: string | null | undefined,
  model: string | undefined,
  enabled: boolean,
): void {
  if (!providerId || !model) return;
  const key = `${agentKind}:${providerId}`;
  // 镜像已经带上同一个值：renderer 自己就是该值的来源，不需要钉，钉住只会
  // 压住后来的用户改动。
  if (providerMemoryCache?.[key]?.thinkingByModel?.[model] === enabled) return;
  const entry = providerMemoryCache?.[key];
  providerMemoryCache = {
    ...(providerMemoryCache ?? {}),
    [key]: {
      effortByModel: entry?.effortByModel ?? {},
      fastByModel: entry?.fastByModel ?? {},
      thinkingByModel: { ...entry?.thinkingByModel, [model]: enabled },
    },
  };
  const pinned = pinnedThinkingIntents.get(key) ?? new Map<string, boolean>();
  pinned.set(model, enabled);
  pinnedThinkingIntents.set(key, pinned);
}

export interface WorkerDefaultsFromNewMaker {
  model?: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  providerId?: string | null;
}

/**
 * 读某 (agent, provider, model) 在 providerModelMemory 镜像里的思考开关。
 * 未推送 / 未记录 → undefined，调用方保持模型默认（开）。
 * 权威 `${agent}:*` 全局槽优先，来源副本兜底（被控端旧快照可能只写过来源槽）。
 */
export function getThinkingEnabledFromMemory(
  agentKind: 'claude-code' | 'codex' | 'pi',
  providerId: string | null | undefined,
  model: string | undefined,
): boolean | undefined {
  if (!providerMemoryCache || !providerId || !model) return undefined;
  return (
    providerMemoryCache[`${agentKind}:*`]?.thinkingByModel?.[model] ??
    providerMemoryCache[`${agentKind}:${providerId}`]?.thinkingByModel?.[model]
  );
}

/**
 * 根据 worker agent kind 取该 vendor 在 New Maker 面板里的当前选择。
 * 缓存未就绪 / 该 vendor 没有偏好 → 返回空对象, 调用方按自己的兜底规则处理。
 */
export function getWorkerDefaultsFromNewMaker(
  workerAgent: 'claude-code' | 'codex' | 'pi',
): WorkerDefaultsFromNewMaker {
  if (!cache) return {};
  const vendor: VendorKey = workerAgent === 'claude-code' ? 'cc' : workerAgent === 'pi' ? 'pi' : 'codex';
  const prefs = cache.lastByVendor[vendor];
  if (!prefs?.model) return {};
  const model = prefs.model;
  // effortByModel 是跨 vendor 的"按模型记忆", 优先用; 没有就退回 vendor prefs 上次记录的 effort。
  const effort = cache.effortByModel[model] ?? prefs.effort;
  // fastModeByModel 缺省按 false 兜底 (用户没显式开过就是关)。
  const fastMode = (cache.fastModeByModel[model] ?? false);
  return { model, effort, fastMode, providerId: prefs.providerId };
}

/**
 * 新建任务草稿里该 Harness 的模型与来源，以及是否由用户显式选过(无人值守入口按新建任务
 * 口径解析默认模型用,见 shared/draftModelCalibration resolveNewTaskDefaultRoute)。
 * 与 getSelectedNewMakerRoute 同样按账号隔离:缓存未就绪或仍是上一个账号推来的 → null,
 * 切账号窗口内不拿上一个账号的模型 / 来源偏好去跑。
 */
export function getNewTaskDraftSelection(
  ownerScope: string,
  agent: 'claude-code' | 'codex' | 'pi',
): { model?: string; providerId?: string | null; chosenByUser: boolean } | null {
  if (!cache || selectedRouteOwner !== ownerScope) return null;
  const vendor: VendorKey = agent === 'claude-code' ? 'cc' : agent;
  const prefs = cache.lastByVendor[vendor];
  return {
    model: prefs?.model,
    providerId: prefs?.providerId,
    chosenByUser: cache.modelChosenByVendor?.[vendor] === true,
  };
}

/**
 * device-link 远程草稿镜像用:取某 vendor 在 New Maker 草稿里的**当前完整选择**
 * (model/effort/fast/permission/source)+ **整张 per-model 记忆表**。与
 * getWorkerDefaultsFromNewMaker 的区别:
 *   - 多回 permissionMode + providerId + modelChosenByUser(全量镜像)。
 *   - effort 取「当前激活档」—— 被控端 trigger 显示的就是 lastByVendor.effort,故优先它,
 *     缺省再退 effortByModel(切换记忆);worker 那条因语义不同优先 effortByModel,这里不一样。
 *   - 多回 effortByModel + fastModeByModel(整表):控制端在远程草稿里**切到列表里其它模型**时,
 *     按目标模型查这两张表还原被控端为该模型记的 effort/fast,而非沿用上一个模型 / capabilities 默认。
 *     两表跨 vendor 共享、按 model id 区分,控制端只会用自己 capabilities 里存在的 model id 去查,
 *     故整表透传无需按 vendor 过滤。
 * 缓存未就绪 / 该 vendor 没草稿 model → 返回空对象,控制端按 capabilities 默认兜底。
 */
export interface RemoteNewMakerDefaults {
  model?: string;
  /** false = 明确未选过，可应用目录新任务默认；undefined = 旧端未知，保守保留原模型。 */
  modelChosenByUser?: boolean;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  permissionMode?: string;
  providerId?: string | null;
  /** 每个模型各自记忆的 effort / fast(切模型还原用)。旧版被控端不回 → 控制端拿到 undefined。 */
  effortByModel?: Record<string, string>;
  fastModeByModel?: Record<string, boolean | 'ultrafast'>;
  /**
   * providerModelMemory 全量快照;`${agent}:*` 是模型级全局预设,来源槽保留旧 v2 兼容副本。
   * device-link 草稿列表行(非选中模型)的真实权威读源:控制端据此镜像被控端每个模型的
   * effort/fast。跨 agent 隔离(key 带 agent 前缀);旧版被控端不回 → undefined → 回落默认。
   */
  providerModelMemory?: ProviderModelMemorySnapshot;
  /**
   * 「新建会话默认启用 worktree」勾选记忆(vendor 无关)。控制端 / 手机远程新建草稿据此
   * 播种 worktree 开关默认态。旧版被控端不回 → undefined → 控制端按未勾选兜底。
   */
  worktreeEnabled?: boolean;
  /**
   * 被控端新建任务当前选中的引擎(vendor 无关根字段,取自 selectedRoute.harness)。控制端在
   * 「到这台电脑新建任务」时据此切到同一引擎,远程草稿与被控端自己的新建任务一致,不受控制端
   * 本机引擎影响。旧版被控端不回 → undefined → 控制端保持原引擎。
   */
  selectedAgentKind?: 'claude-code' | 'codex' | 'pi';
  /**
   * 被控端新建任务当前选中的本机自定义路由(vendor 无关根字段,排除 `src:` / `auto:` 供应商路由
   * 与指向另一台电脑的路由)。缓存就绪但未选自定义路由时显式返回 `null`,便于控制端区分
   * 「新主机未选中(null)」与「旧主机不支持该字段(undefined)」。
   */
  selectedModelGroup?: { type: 'route'; id: string } | null;
  /**
   * 被控端新建任务当前选中的插件引擎(vendor 无关根字段,ACP 插件引擎)。
   * 缓存就绪但未选插件引擎时显式返回 `null`,便于控制端区分「新主机未选中(null)」与
   * 「旧主机不支持该字段(undefined)」。
   */
  selectedPluginEngine?: NewTaskPluginEngineSelection | null;
}

export function sanitizeRemoteSelectedPluginEngine(
  raw: unknown,
): NewTaskPluginEngineSelection | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  const providerId = typeof candidate.providerId === 'string' ? candidate.providerId.trim() : '';
  const modelId = typeof candidate.modelId === 'string' ? candidate.modelId.trim() : '';
  if (!pluginEngineKeyFromProviderId(providerId) || !modelId) return null;
  const effort = isPluginEngineEffort(candidate.effort) ? candidate.effort : undefined;
  const deviceId =
    typeof candidate.deviceId === 'string' && candidate.deviceId.trim().length > 0 && candidate.deviceId.trim().length <= 256
      ? candidate.deviceId.trim()
      : undefined;
  return {
    providerId,
    modelId,
    ...(effort ? { effort } : {}),
    ...(deviceId ? { deviceId } : {}),
  };
}

function selectedAgentKindFromRoute(route: ModelRoute | undefined): RemoteNewMakerDefaults['selectedAgentKind'] {
  if (route?.harness === 'claude') return 'claude-code';
  if (route?.harness === 'codex' || route?.harness === 'pi') return route.harness;
  return undefined;
}

export function getRemoteNewMakerDefaults(
  agentKind: 'claude-code' | 'codex' | 'pi',
): RemoteNewMakerDefaults {
  const vendor: VendorKey =
    agentKind === 'claude-code' ? 'cc' : agentKind === 'pi' ? 'pi' : 'codex';
  // providerModelMemory(草稿列表行真实读源)与「该 vendor 是否选过模型」无关:即便 cache 未就绪 /
  // 该 vendor 无选中模型(lastByVendor 空),只要被控端有模型级预设就要全量回给控制端,
  // 否则 req1「完整镜像被控端草稿模型列表」在这条边界上回落 capabilities 默认。故在所有早返回里都带上它。
  // worktreeEnabled(vendor 无关根字段)同理:该 vendor 尚无草稿 model 的早返回也必须携带,
  // 否则空草稿的工作端上,手机/控制端永远读不到勾选态。
  const providerModelMemory = providerMemoryCache ?? undefined;
  const modelChosenByUser = cache?.modelChosenByVendor?.[vendor];
  const selectedAgentKind = selectedAgentKindFromRoute(cache?.selectedRoute);
  const selectedModelGroup = cache
    ? sanitizeLocalCustomModelGroupSelection(cache.selectedModelGroup)
    : undefined;
  const selectedPluginEngine = cache
    ? sanitizeRemoteSelectedPluginEngine(cache.selectedPluginEngine)
    : undefined;
  const base: RemoteNewMakerDefaults = {
    ...(selectedAgentKind ? { selectedAgentKind } : {}),
    ...(providerModelMemory ? { providerModelMemory } : {}),
    ...(cache ? { worktreeEnabled: cache.worktreeEnabled === true } : {}),
    ...(cache ? { selectedModelGroup: selectedModelGroup ?? null } : {}),
    ...(cache ? { selectedPluginEngine: selectedPluginEngine ?? null } : {}),
    ...(typeof modelChosenByUser === 'boolean' ? { modelChosenByUser } : {}),
  };
  if (!cache) return base;
  const prefs = cache.lastByVendor[vendor];
  if (!prefs?.model) return base;
  const model = prefs.model;
  return {
    model,
    effort: prefs.effort ?? cache.effortByModel[model],
    fastMode: (cache.fastModeByModel[model] ?? false),
    permissionMode: prefs.permissionMode,
    providerId: prefs.providerId ?? null,
    effortByModel: cache.effortByModel,
    fastModeByModel: cache.fastModeByModel,
    ...base,
  };
}

/** device-link push payload：一次广播携带所有可建草稿的 vendor，避免增量 push 丢槽。 */
export function getRemoteNewMakerDefaultsByVendor(): {
  claudeCode: RemoteNewMakerDefaults;
  codex: RemoteNewMakerDefaults;
  pi: RemoteNewMakerDefaults;
} {
  return {
    claudeCode: getRemoteNewMakerDefaults('claude-code'),
    codex: getRemoteNewMakerDefaults('codex'),
    pi: getRemoteNewMakerDefaults('pi'),
  };
}

/** Read only the active owner’s current built-in selection; never reuse another account’s mirror. */
export function getSelectedNewMakerRoute(ownerScope: string): ModelRoute | undefined {
  return selectedRouteOwner === ownerScope ? cache?.selectedRoute : undefined;
}

/**
 * Read the active owner's effective new-task default route, projecting explicit app-default mirrors
 * (plugin engine > remote built-in > local built-in) without altering built-in-only callers.
 */
export function getSelectedAppDefaultRoute(ownerScope: string): CompanionModelRoute | undefined {
  if (selectedRouteOwner !== ownerScope || !cache) return undefined;
  if (cache.selectedAppDefaultRoute) return cache.selectedAppDefaultRoute;
  const plugin = cache.selectedPluginEngine;
  if (plugin && typeof plugin.providerId === 'string' && pluginEngineKeyFromProviderId(plugin.providerId)
    && typeof plugin.modelId === 'string' && plugin.modelId.trim()) {
    const deviceId = typeof plugin.deviceId === 'string' && plugin.deviceId.trim() ? plugin.deviceId.trim() : undefined;
    return {
      harness: 'acp',
      providerId: plugin.providerId,
      model: plugin.modelId.trim(),
      effort: isPluginEngineEffort(plugin.effort) ? plugin.effort : '',
      fastMode: false,
      ...(deviceId ? { agentDeviceId: deviceId } : {}),
    };
  }
  return cache.selectedRoute;
}

/** Read mutually exclusive draft overlays (model group / plugin model) for app-default CAS checks. */
export function getSelectedAppDefaultOverlay(ownerScope: string): AppDefaultModelOverlay {
  if (selectedRouteOwner !== ownerScope || !cache) return EMPTY_APP_DEFAULT_MODEL_OVERLAY;
  if (cache.selectedOverlay) return cache.selectedOverlay;
  const modelGroupId = cache.selectedModelGroup?.id
    ?? cache.selectedAppDefaultRoute?.modelGroup
    ?? cache.selectedRoute?.modelGroup
    ?? null;
  return modelGroupId ? { modelGroupId, pluginModel: null } : EMPTY_APP_DEFAULT_MODEL_OVERLAY;
}

/** Read per-remote-device remembered model tuning (effort/Fast) from the same owner-fenced mirror. */
export function getNewMakerRemoteModelTuning(
  ownerScope: string,
  deviceId: string,
  agent: 'claude-code' | 'codex' | 'pi',
  providerId: string,
  model: string,
): { effort?: string; fastMode?: boolean | 'ultrafast' } {
  if (selectedRouteOwner !== ownerScope || !cache) return {};
  const slot = cache.agentDeviceModelMemory?.[deviceId]?.[`${agent}:${providerId}`];
  if (!slot) return {};
  const effort = slot.effortByModel?.[model];
  const fastMode = slot.fastByModel?.[model];
  return {
    ...(typeof effort === 'string' ? { effort } : {}),
    ...((typeof fastMode === 'boolean' || fastMode === 'ultrafast') ? { fastMode } : {}),
  };
}

/** Read only the active owner’s selected plugin engine (New Maker default), if any. */
export function getSelectedNewMakerPluginEngine(ownerScope: string): NewTaskPluginEngineSelection | undefined {
  return selectedRouteOwner === ownerScope ? cache?.selectedPluginEngine : undefined;
}

export function getSelectedNewMakerPermissionMode(ownerScope: string): string | undefined {
  return selectedRouteOwner === ownerScope ? cache?.permissionMode : undefined;
}

export function getSelectedNewMakerModelGroup(ownerScope: string): ModelGroupSelection | undefined {
  return selectedRouteOwner === ownerScope ? cache?.selectedModelGroup : undefined;
}

/** The new-task engine lives on another computer; the group's Cindy runs on the claiming one. */
export class GroupCindyRemoteEngineError extends Error {
  constructor() { super('Group Cindy needs an engine on the executing computer'); this.name = 'GroupCindyRemoteEngineError'; }
}

export function getGroupAssistantPluginSelection(ownerScope: string) {
  const selection = selectedRouteOwner === ownerScope ? cache?.selectedPluginEngine : undefined;
  if (selection === undefined) return undefined;
  if (!selection || typeof selection.providerId !== 'string' || !pluginEngineKeyFromProviderId(selection.providerId)
    || typeof selection.modelId !== 'string' || !selection.modelId.trim()) {
    throw new Error('Invalid plugin engine selection');
  }
  // Group execution belongs to the claiming computer and never moves to the engine's computer.
  // The caller answers with one of this computer's models instead (bot-group-chat.md §9).
  if (selection.deviceId !== undefined) throw new GroupCindyRemoteEngineError();
  return { providerId: selection.providerId, model: selection.modelId,
    effort: typeof selection.effort === 'string' ? selection.effort : '',
    permissionMode: isPluginEnginePermissionModeId(selection.permissionMode) ? selection.permissionMode : undefined };
}

/** Same snapshot as the selected route; never consume the unfenced legacy preference cache. */
export function getNewMakerModelTuning(ownerScope: string, agent: 'claude-code' | 'codex' | 'pi',
  providerId: string, model: string): { effort?: string; fastMode?: boolean | 'ultrafast' } {
  if (selectedRouteOwner !== ownerScope || !cache) return {};
  const memory = cache.providerModelMemory;
  // 权威 `${agent}:*` 槽优先,来源副本只兜底旧客户端(同 getThinkingEnabledFromMemory 与
  // renderer getProviderModel*):来源槽优先会让同模型换个来源就回到旧档位 —— 正是
  // 「推理强度自己变低」那一类缺陷,只是发生在 main 侧的这条读路径上。
  const preset = memory?.[`${agent}:*`];
  const provider = memory?.[`${agent}:${providerId}`];
  const effort = preset?.effortByModel?.[model] ?? provider?.effortByModel?.[model] ?? cache.effortByModel[model];
  const fastMode = preset?.fastByModel?.[model] ?? provider?.fastByModel?.[model] ?? cache.fastModeByModel[model];
  return { ...(typeof effort === 'string' ? { effort } : {}),
    ...((typeof fastMode === 'boolean' || fastMode === 'ultrafast') ? { fastMode } : {}) };
}

/** 角色清单镜像同样按账号与代次隔离；还没镜像到或换了账号时返回 null，不拿别的账号的记忆顶替。 */
export function getWorkerRolesMirror(owner: DataOwnerPushStamp): OrcaWorkerRoles | null {
  const stamp = workerCreationPrefsCache?.ownerStamp;
  return stamp?.dataOwnerId === owner.dataOwnerId && stamp?.ownerGeneration === owner.ownerGeneration
    ? workerCreationPrefsCache?.roles ?? null
    : null;
}

/** Route mirrors are owner/generation fenced; changing permission alone preserves them. */
export function getWorkerCreationSelection(owner: DataOwnerPushStamp): WorkerCreationSelection | null {
  const stamp = workerCreationPrefsCache?.ownerStamp;
  return stamp?.dataOwnerId === owner.dataOwnerId && stamp?.ownerGeneration === owner.ownerGeneration
    ? normalizeWorkerCreationSelection(workerCreationPrefsCache?.selection) : null;
}
