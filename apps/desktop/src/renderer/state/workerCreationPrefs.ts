import { normalizeWorkerCreationSelection, type WorkerCreationSelection } from '../../shared/workerCreationSelection';
import type { Effort } from '@/lib/userPreferences.types';
import type { ActivePluginEngine } from '@/lib/pluginEngineSelection';
import {
  DEFAULT_ORCA_WORKER_AGENT,
  DEFAULT_ORCA_WORKER_EFFORT,
  DEFAULT_ORCA_WORKER_MODELS,
  ORCA_PREDEFINED_WORKER_ROLES,
  normalizeOrcaWorkerRole,
} from '@cindy/maker-shared/orca-team';

import type {
  OrcaWorkerRolePluginEngine,
  OrcaWorkerRoles,
  OrcaWorkerRolesMutation,
} from '@cindy/device-link';
import {
  DEFAULT_ORCA_WORKER_PERMISSION_MODE,
  isOrcaWorkerPermissionMode,
  resolveOrcaWorkerPermissionMode,
  type OrcaWorkerPermissionMode,
} from '../../shared/orca-worker-permission-mode';

const STORAGE_KEY = 'workerCreationPrefs';
const CHANGE_EVENT = 'cindy:worker-creation-prefs-changed';

export type WorkerAgentKind = 'codex' | 'claude-code' | 'pi';

export interface WorkerAgentPrefs {
  model: string;
  effort: Effort;
  fast: boolean | 'ultrafast';
  /** 上次显式选定的模型来源；null = 未显式选择，跟随默认路由解析。 */
  providerId: string | null;
}

/** 手动选定并提交的内置模型路线；null 位置表示任务所在电脑。 */
export interface WorkerModelSelection extends WorkerAgentPrefs {
  agent: WorkerAgentKind;
  agentDeviceId: string | null;
  /** 挂载的合并供应商路由（`src:...`）；仅在从合并供应商行选择时带上。 */
  modelGroup?: string;
}

/** 手动选定并提交的插件引擎路线；null 位置表示任务所在电脑。 */
export interface WorkerPluginEngineSelection {
  agent: 'acp';
  providerId: string;
  model: string;
  effort?: string;
  agentDeviceId: string | null;
  /** 挂载的合并供应商路由（`src:...`）；缺省表示直接用该引擎。 */
  modelGroup?: string;
}

/** 手动选定并提交的自定义智能路由。 */
export interface WorkerModelGroupSelection {
  kind: 'model-group';
  modelGroup: string;
}

/** 手动选定并提交的完整模型路线（内置模型、插件引擎或自定义智能路由）。 */
export type WorkerSavedModelRoute =
  | WorkerModelSelection
  | WorkerPluginEngineSelection
  | WorkerModelGroupSelection;

export function isWorkerPluginEngineSelection(
  route: WorkerSavedModelRoute | null | undefined,
): route is WorkerPluginEngineSelection {
  return !!route && 'agent' in route && route.agent === 'acp';
}

export function isWorkerModelGroupSelection(
  route: WorkerSavedModelRoute | null | undefined,
): route is WorkerModelGroupSelection {
  return !!route && 'kind' in route && route.kind === 'model-group';
}

export function isWorkerBuiltInModelSelection(
  route: WorkerSavedModelRoute | null | undefined,
): route is WorkerModelSelection {
  return !!route && 'agent' in route && route.agent !== 'acp';
}

/** 当前主任务（Lead）正在使用的模型配置；在尚无上次 Worker 模型记忆时作为默认模型。 */
export interface WorkerLeadModelDefault {
  agent: 'claude-code' | 'codex' | 'pi' | 'acp';
  model: string;
  effort?: string | null;
  fast?: boolean | 'ultrafast';
  providerId?: string | null;
  /** Lead 当前选中的智能路由 id（仅同宿主路由，不含跨机 deviceId）。 */
  modelGroup?: string | null;
}

/** 从现有会话快照派生 Worker 默认跟随的主任务模型。 */
export function leadModelDefaultFromSession(
  session: {
    agentKind?: string | null;
    model?: string | null;
    effort?: string | null;
    fastMode?: boolean | 'ultrafast' | null;
    providerId?: string | null;
    modelGroupBinding?: { selection?: { type?: string; id?: string; deviceId?: string } | null } | null;
  } | null | undefined,
): WorkerLeadModelDefault | null {
  if (!session) return null;
  const rawAgent = session.agentKind;
  const agent: WorkerLeadModelDefault['agent'] =
    rawAgent === 'codex' ? 'codex'
    : rawAgent === 'pi' ? 'pi'
    : rawAgent === 'acp' ? 'acp'
    : 'claude-code';
  const model = typeof session.model === 'string' ? session.model.trim() : '';
  const bindingSel = session.modelGroupBinding?.selection;
  const bindingRouteId =
    bindingSel?.type === 'route'
    && !bindingSel.deviceId
    && typeof bindingSel.id === 'string'
    && bindingSel.id.trim()
      ? bindingSel.id.trim()
      : null;
  if (!model && !bindingRouteId) return null;
  return {
    agent,
    model,
    effort: typeof session.effort === 'string' ? session.effort : '',
    fast: session.fastMode === 'ultrafast' ? 'ultrafast' : session.fastMode === true,
    providerId: typeof session.providerId === 'string' && session.providerId.trim() ? session.providerId.trim() : null,
    ...(bindingRouteId ? { modelGroup: bindingRouteId } : {}),
  };
}

/**
 * 新建任务草稿里 Worker 默认跟随的 Lead 模型及 Lead 的 Agent 所在电脑(null = 任务所在电脑)。
 * 选中插件引擎时草稿的 agentDeviceId 已清空，引擎所在的电脑或分享只记在引擎上，位置随引擎取。
 */
export function leadDefaultFromDraft(draft: {
  pluginEngine: ActivePluginEngine | null;
  agent: WorkerAgentKind;
  model?: string | null;
  effort?: string | null;
  fast?: boolean | 'ultrafast';
  providerId?: string | null;
  modelGroup?: string | null;
  agentDeviceId?: string | null;
}): { model: WorkerLeadModelDefault | null; agentDeviceId: string | null } {
  const modelGroup = draft.modelGroup ? { modelGroup: draft.modelGroup } : {};
  if (draft.pluginEngine) {
    return {
      model: {
        agent: 'acp',
        model: draft.pluginEngine.modelId,
        providerId: draft.pluginEngine.engine.providerId,
        effort: draft.pluginEngine.effort ?? '',
        ...modelGroup,
      },
      agentDeviceId: draft.pluginEngine.engine.deviceId ?? null,
    };
  }
  const model = draft.model?.trim() ?? '';
  return {
    model: model || draft.modelGroup
      ? {
          agent: draft.agent,
          model,
          effort: draft.effort ?? '',
          fast: draft.fast ?? false,
          providerId: draft.providerId ?? null,
          ...modelGroup,
        }
      : null,
    agentDeviceId: draft.agentDeviceId ?? null,
  };
}

export interface WorkerCreationPrefs {
  lastAgent: WorkerAgentKind;
  codex: WorkerAgentPrefs;
  'claude-code': WorkerAgentPrefs;
  pi: WorkerAgentPrefs;
  /** 从旧版读取的权限偏好；新选择只写当前账号。 */
  workerPermissionMode: OrcaWorkerPermissionMode | null;
  workerPermissionOverrideByOwner?: Record<string, OrcaWorkerPermissionMode | null>;
  /** 按账号与任务所在电脑隔离（JSON 二元组）；缺项时跟随当前主任务模型。 */
  modelSelectionByHost?: Record<string, WorkerSavedModelRoute>;
  /** 角色预设的记忆，按账号隔离（key 见 workerRoleOwnerKey）：任务文字是用户内容，不带到另一个账号。 */
  rolesByOwner?: Record<string, WorkerRolePrefs>;
}

/** 一个角色（内置预设或用户添加的）上次提交时的内容；缺省的字段表示没有自己的记忆，跟随通用默认。 */
export interface WorkerRoleMemory {
  /** 上次提交的首条任务；提交时为空或与预设自带的任务相同则不记。 */
  task?: string;
  permission?: OrcaWorkerPermissionMode;
  /** 手动选定并提交的模型路线，key 与 WorkerCreationPrefs.modelSelectionByHost 相同。 */
  modelSelectionByHost?: Record<string, WorkerSavedModelRoute>;
}

export interface WorkerRolePrefs {
  /** 用过的角色（内置或用户添加的），最近用的在前；第一个也就是上次用的角色。 */
  recentRoles: string[];
  /** 用户移除的内置预设；再用这个角色创建一次就回来。 */
  removedBuiltinRoles: string[];
  /** 只保留仍列在预设里的角色。 */
  memory: Record<string, WorkerRoleMemory>;
}

/** 用户添加的角色最多保留这么多；再添加时最久没用的让位，避免这一排无限变长。 */
export const MAX_CUSTOM_WORKER_ROLES = 12;
/** 超过这个长度的任务不记：那样长的内容基本是一次性的，也不该撑大本机偏好。 */
export const MAX_REMEMBERED_WORKER_TASK_LENGTH = 2000;

/** 还没有任何记录时的角色记忆：只列内置预设。 */
export const EMPTY_WORKER_ROLE_PREFS: WorkerRolePrefs = {
  recentRoles: [],
  removedBuiltinRoles: [],
  memory: {},
};

function isPredefinedWorkerRole(role: string): boolean {
  return (ORCA_PREDEFINED_WORKER_ROLES as readonly string[]).includes(role);
}

const unavailableOwnerScopes = new Map<string, string>();
let unavailableOwnerSequence = 0;

function scopedOwner(ownerId: string | null): [string, string | null] {
  if (ownerId === null) return ['v2', null];
  try {
    const scope = window.electronAPI?.workerPrefsOwnerScopeKey?.(ownerId);
    if (typeof scope === 'string' && /^[a-f0-9]{20}$/.test(scope)) return ['v2', scope];
  } catch { /* Keep the window usable while its main-process bridge is unavailable. */ }
  let transient = unavailableOwnerScopes.get(ownerId);
  if (!transient) {
    transient = `pending-${++unavailableOwnerSequence}`;
    if (unavailableOwnerScopes.size >= 64) unavailableOwnerScopes.delete(unavailableOwnerScopes.keys().next().value!);
    unavailableOwnerScopes.set(ownerId, transient);
  }
  return ['pending', transient];
}

export function workerRoleOwnerKey(ownerId: string | null): string {
  return JSON.stringify(scopedOwner(ownerId));
}

export function workerPermissionOverride(
  prefs: WorkerCreationPrefs, ownerId: string | null,
): OrcaWorkerPermissionMode | null {
  const override = prefs.workerPermissionOverrideByOwner?.[workerRoleOwnerKey(ownerId)];
  return override === undefined ? prefs.workerPermissionMode : override;
}

export function withWorkerPermissionOverride(
  prefs: WorkerCreationPrefs, ownerId: string | null, mode: OrcaWorkerPermissionMode | null,
): WorkerCreationPrefs {
  return {
    ...prefs,
    workerPermissionOverrideByOwner: { ...prefs.workerPermissionOverrideByOwner, [workerRoleOwnerKey(ownerId)]: mode },
  };
}

/** Versioned account scope shared by local and remote model-selection memories. */
export function workerModelSelectionScope(ownerId: string | null, host: string): string {
  return JSON.stringify([...scopedOwner(ownerId), host]);
}

/** 当前账号的角色预设记忆；没有时返回空表。 */
export function readWorkerRolePrefs(
  prefs: WorkerCreationPrefs,
  ownerId: string | null,
): WorkerRolePrefs {
  return prefs.rolesByOwner?.[workerRoleOwnerKey(ownerId)] ?? EMPTY_WORKER_ROLE_PREFS;
}

/**
 * 预设这一排列出的角色：用过的按最近使用排在前面，没用过的内置预设按默认顺序跟在后面，
 * 被移除的内置预设不列。
 */
export function listedWorkerRoles(roles: WorkerRolePrefs): string[] {
  return [
    ...roles.recentRoles,
    ...ORCA_PREDEFINED_WORKER_ROLES.filter(
      (role) => !roles.recentRoles.includes(role) && !roles.removedBuiltinRoles.includes(role),
    ),
  ];
}

/**
 * 某个角色记下的内容。角色名是用户起的，可能与对象的内置属性同名(constructor、__proto__ 等)，
 * 只认自己的属性，不读到原型上去。
 */
export function workerRoleMemory(
  roles: WorkerRolePrefs,
  role: string,
): WorkerRoleMemory | undefined {
  return Object.prototype.hasOwnProperty.call(roles.memory, role) ? roles.memory[role] : undefined;
}

export interface WorkerRoleSubmission {
  role: string;
  /** 这次要记的任务文字；undefined = 不记（清掉这个角色之前记的）。 */
  task?: string;
  /** undefined = 这次没有可记的权限选择，保留之前记的。 */
  permission?: OrcaWorkerPermissionMode;
  /** 有手动选定的模型路线时带上；缺省 = 保留这个角色之前记的。 */
  model?: { scope: string; selection: WorkerSavedModelRoute };
}

/**
 * 提交创建后记下这个角色这次的内容，并把它排到最前。内置预设之外的角色名同时成为新的预设；
 * 之前移除过的内置预设再次使用即恢复。
 */
export function rememberWorkerRoleSubmission(
  prefs: WorkerCreationPrefs,
  ownerId: string | null,
  submission: WorkerRoleSubmission,
): WorkerCreationPrefs {
  const role = normalizeOrcaWorkerRole(submission.role);
  if (!role.ok) return prefs;
  const current = readWorkerRolePrefs(prefs, ownerId);
  // 用 Map 逐项增删再整体生成对象：角色名可以是任意文字，不能当普通属性直接赋值。
  const memory = new Map(Object.entries(current.memory));
  let recentRoles = [role.value, ...current.recentRoles.filter((item) => item !== role.value)];
  const customRoles = recentRoles.filter((item) => !isPredefinedWorkerRole(item));
  const dropped = new Set(customRoles.slice(MAX_CUSTOM_WORKER_ROLES));
  if (dropped.size > 0) {
    recentRoles = recentRoles.filter((item) => !dropped.has(item));
    for (const item of dropped) memory.delete(item);
  }
  const previous = memory.get(role.value);
  const permission = submission.permission ?? previous?.permission;
  const modelSelectionByHost = submission.model
    ? { ...previous?.modelSelectionByHost, [submission.model.scope]: submission.model.selection }
    : previous?.modelSelectionByHost;
  const task =
    submission.task !== undefined
    && submission.task.trim() !== ''
    && submission.task.length <= MAX_REMEMBERED_WORKER_TASK_LENGTH
      ? submission.task
      : undefined;
  memory.set(role.value, {
    ...(task !== undefined ? { task } : {}),
    ...(permission ? { permission } : {}),
    ...(modelSelectionByHost ? { modelSelectionByHost } : {}),
  });
  return {
    ...prefs,
    rolesByOwner: {
      ...prefs.rolesByOwner,
      [workerRoleOwnerKey(ownerId)]: {
        recentRoles,
        removedBuiltinRoles: current.removedBuiltinRoles.filter((item) => item !== role.value),
        memory: Object.fromEntries(memory),
      },
    },
  };
}

/** 把一个角色从预设里移除，连同它记下的内容；内置预设记为已移除，用户添加的直接删掉。 */
export function forgetWorkerRole(
  prefs: WorkerCreationPrefs,
  ownerId: string | null,
  role: string,
): WorkerCreationPrefs {
  const current = readWorkerRolePrefs(prefs, ownerId);
  if (!listedWorkerRoles(current).includes(role)) return prefs;
  return {
    ...prefs,
    rolesByOwner: {
      ...prefs.rolesByOwner,
      [workerRoleOwnerKey(ownerId)]: {
        recentRoles: current.recentRoles.filter((item) => item !== role),
        removedBuiltinRoles: isPredefinedWorkerRole(role)
          ? [...current.removedBuiltinRoles, role]
          : current.removedBuiltinRoles,
        memory: Object.fromEntries(Object.entries(current.memory).filter(([item]) => item !== role)),
      },
    },
  };
}

/** 这台电脑上本机任务的模型路线在 modelSelectionByHost 里的 key。 */
function localModelScope(ownerId: string | null): string {
  return workerModelSelectionScope(ownerId, 'local');
}

function toRemoteRouteFields(
  route: WorkerSavedModelRoute | undefined,
): Pick<OrcaWorkerRoles['roles'][number], 'model' | 'pluginEngine' | 'modelGroup'> {
  if (!route) return {};
  if (isWorkerPluginEngineSelection(route)) {
    const pluginEngine: OrcaWorkerRolePluginEngine = {
      providerId: route.providerId,
      model: route.model,
      agentDeviceId: route.agentDeviceId,
      ...(route.effort ? { effort: route.effort } : {}),
      ...(route.modelGroup ? { modelGroup: route.modelGroup } : {}),
    };
    return { pluginEngine };
  }
  if (isWorkerModelGroupSelection(route)) {
    return { modelGroup: route.modelGroup };
  }
  return { model: route };
}

function fromRemoteRouteFields(fields: {
  model?: OrcaWorkerRoles['roles'][number]['model'];
  pluginEngine?: OrcaWorkerRolePluginEngine;
  modelGroup?: string;
}): WorkerSavedModelRoute | undefined {
  if (fields.pluginEngine) {
    return {
      agent: 'acp',
      providerId: fields.pluginEngine.providerId,
      model: fields.pluginEngine.model,
      agentDeviceId: fields.pluginEngine.agentDeviceId,
      ...(fields.pluginEngine.effort ? { effort: fields.pluginEngine.effort } : {}),
      ...(fields.pluginEngine.modelGroup ? { modelGroup: fields.pluginEngine.modelGroup } : {}),
    };
  }
  if (fields.model) return fields.model;
  if (fields.modelGroup) return { kind: 'model-group', modelGroup: fields.modelGroup };
  return undefined;
}

/**
 * 当前账号的角色清单，按远程读写的形态给出：顺序即显示顺序，每个角色带它记的内容；同时带上
 * 这台电脑不分角色的「上次选择」(上次用的 Agent、各 Agent 的模型、权限、手动选定的路线)。
 * 模型路线只给这台电脑本机任务的那一条 —— 远程读它的一端操作的正是这台电脑上的任务。
 */
export function toRemoteWorkerRoles(
  prefs: WorkerCreationPrefs,
  ownerId: string | null,
): OrcaWorkerRoles {
  const roles = readWorkerRolePrefs(prefs, ownerId);
  const scope = localModelScope(ownerId);
  const route = prefs.modelSelectionByHost?.[scope];
  return {
    roles: listedWorkerRoles(roles).map((role) => {
      const memory = workerRoleMemory(roles, role);
      const saved = memory?.modelSelectionByHost?.[scope];
      return {
        role,
        ...(memory?.task !== undefined ? { task: memory.task } : {}),
        ...(memory?.permission ? { permission: memory.permission } : {}),
        ...toRemoteRouteFields(saved),
      };
    }),
    defaults: {
      agent: prefs.lastAgent,
      permission: resolveOrcaWorkerPermissionMode(workerPermissionOverride(prefs, ownerId)),
      agents: { codex: prefs.codex, 'claude-code': prefs['claude-code'], pi: prefs.pi },
      ...toRemoteRouteFields(route),
    },
  };
}

/**
 * 远程读到的「上次选择」还原成弹窗用的偏好：完整路线挂在调用方给的 scope 下。那台电脑没给
 * (读不懂)时返回 null，弹窗按首次默认值起步。
 */
export function fromRemoteWorkerDefaults(
  remote: OrcaWorkerRoles,
  scope: string,
): WorkerCreationPrefs | null {
  const defaults = remote.defaults;
  if (!defaults) return null;
  const route = fromRemoteRouteFields(defaults);
  return {
    lastAgent: defaults.agent,
    codex: defaults.agents.codex,
    'claude-code': defaults.agents['claude-code'],
    pi: defaults.agents.pi,
    workerPermissionMode: defaults.permission,
    ...(route ? { modelSelectionByHost: { [scope]: route } } : {}),
  };
}

/**
 * 把远程读到的角色清单还原成弹窗用的形态：清单里的顺序原样保留，不在清单里的内置预设算作已移除；
 * 模型路线挂在调用方给的 scope 下，弹窗按同一个 scope 查。
 */
export function fromRemoteWorkerRoles(remote: OrcaWorkerRoles, scope: string): WorkerRolePrefs {
  const recentRoles = remote.roles.map((entry) => entry.role);
  return {
    recentRoles,
    removedBuiltinRoles: ORCA_PREDEFINED_WORKER_ROLES.filter((role) => !recentRoles.includes(role)),
    memory: Object.fromEntries(remote.roles.map((entry) => {
      const route = fromRemoteRouteFields(entry);
      return [entry.role, {
        ...(entry.task !== undefined ? { task: entry.task } : {}),
        ...(entry.permission ? { permission: entry.permission } : {}),
        ...(route ? { modelSelectionByHost: { [scope]: route } } : {}),
      } satisfies WorkerRoleMemory];
    })),
  };
}

/** 手机或远程控制的电脑发来的一次改动，落到这台电脑当前账号的角色清单上。 */
export function applyWorkerRolesMutation(
  prefs: WorkerCreationPrefs,
  ownerId: string | null,
  mutation: OrcaWorkerRolesMutation,
): WorkerCreationPrefs {
  if (mutation.kind === 'forget') return forgetWorkerRole(prefs, ownerId, mutation.role);
  const scope = localModelScope(ownerId);
  const roleRoute = fromRemoteRouteFields(mutation);
  const remembered = rememberWorkerRoleSubmission(prefs, ownerId, {
    role: mutation.role,
    ...(mutation.task !== undefined ? { task: mutation.task } : {}),
    ...(mutation.permission ? { permission: mutation.permission } : {}),
    ...(roleRoute ? { model: { scope, selection: roleRoute } } : {}),
  });
  const choice = mutation.choice;
  if (!choice) return remembered;
  // 同一次创建也更新不分角色的「上次选择」，与在这台电脑上提交弹窗时记的内容相同。
  const nextRoute = fromRemoteRouteFields({
    model: choice.route ?? undefined,
    pluginEngine: choice.pluginEngine ?? undefined,
    modelGroup: choice.modelGroup ?? undefined,
  });
  let modelSelectionByHost = remembered.modelSelectionByHost;
  if (nextRoute) {
    modelSelectionByHost = { ...modelSelectionByHost, [scope]: nextRoute };
  } else if (choice.route === null || choice.pluginEngine === null || choice.modelGroup === null) {
    const next = { ...modelSelectionByHost };
    delete next[scope];
    modelSelectionByHost = next;
  }
  // 插件引擎与自定义智能路由不覆盖旧版逐内置 Agent 的记忆槽，避免把底层未生效的内置模型写脏。
  const nonBuiltInRoute = nextRoute && !isWorkerBuiltInModelSelection(nextRoute);
  const updated: WorkerCreationPrefs = nonBuiltInRoute
    ? {
        ...remembered,
        ...(modelSelectionByHost ? { modelSelectionByHost } : {}),
      }
    : {
        ...remembered,
        lastAgent: choice.agent,
        ...(choice.agentModel ? { [choice.agent]: choice.agentModel } : {}),
        ...(modelSelectionByHost ? { modelSelectionByHost } : {}),
      };
  return mutation.permission ? withWorkerPermissionOverride(updated, ownerId, mutation.permission) : updated;
}

// 首次默认值与手机端共用(@cindy/maker-shared/orca-team)。
export const DEFAULT_WORKER_CREATION_PREFS: WorkerCreationPrefs = {
  lastAgent: DEFAULT_ORCA_WORKER_AGENT,
  codex: { model: DEFAULT_ORCA_WORKER_MODELS.codex, effort: DEFAULT_ORCA_WORKER_EFFORT as Effort, fast: false, providerId: null },
  'claude-code': { model: DEFAULT_ORCA_WORKER_MODELS['claude-code'], effort: DEFAULT_ORCA_WORKER_EFFORT as Effort, fast: false, providerId: null },
  pi: { model: DEFAULT_ORCA_WORKER_MODELS.pi, effort: DEFAULT_ORCA_WORKER_EFFORT as Effort, fast: false, providerId: null },
  workerPermissionMode: null,
};

function defaultPrefs(): WorkerCreationPrefs {
  return {
    ...DEFAULT_WORKER_CREATION_PREFS,
    codex: { ...DEFAULT_WORKER_CREATION_PREFS.codex },
    'claude-code': { ...DEFAULT_WORKER_CREATION_PREFS['claude-code'] },
    pi: { ...DEFAULT_WORKER_CREATION_PREFS.pi },
  };
}

/** Re-key the one legacy localStorage document before any read or write. New
 * entries win if a previous migration was interrupted after adding them. */
function migrateStoredScopes<T extends Partial<WorkerCreationPrefs>>(value: T): { prefs: T; changed: boolean } | null {
  const derive = window.electronAPI?.workerPrefsOwnerScopeKey;
  // A missing or throwing bridge must never turn legacy account keys into an empty document.
  if (typeof derive !== 'function') return null;
  try { return migrateStoredScopesReady(value, derive); }
  catch { return null; }
}

function migrateStoredScopesReady<T extends Partial<WorkerCreationPrefs>>(
  value: T,
  derive: (ownerId: string) => string,
): { prefs: T; changed: boolean } {
  let changed = false;
  const validOwner = (owner: unknown): owner is string | null =>
    owner === null || (typeof owner === 'string' && /^[a-f0-9]{20}$/.test(owner));
  const keyFor = (key: string, kind: 'role' | 'model'): string | null => {
    let parts: unknown;
    try { parts = JSON.parse(key); } catch { return null; }
    if (!Array.isArray(parts)) return null;
    if (kind === 'role') {
      if (parts.length === 2 && parts[0] === 'v2' && validOwner(parts[1])) return key;
      if (parts.length === 1 && (parts[0] === null || typeof parts[0] === 'string')) {
        const scope = parts[0] === null ? null : derive(parts[0]);
        if (!validOwner(scope)) throw new Error('Owner scope unavailable');
        return JSON.stringify(['v2', scope]);
      }
    } else {
      if (parts.length === 3 && parts[0] === 'v2' && validOwner(parts[1])
        && typeof parts[2] === 'string' && parts[2]) return key;
      if (parts.length === 2 && (parts[0] === null || typeof parts[0] === 'string')
        && typeof parts[1] === 'string' && parts[1]) {
        const scope = parts[0] === null ? null : derive(parts[0]);
        if (!validOwner(scope)) throw new Error('Owner scope unavailable');
        return JSON.stringify(['v2', scope, parts[1]]);
      }
    }
    return null;
  };
  const rekey = (raw: unknown, kind: 'role' | 'model'): Record<string, unknown> | undefined => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const entries = Object.entries(raw).map(([key, item]) => ({ key, item, next: keyFor(key, kind) }));
    const result = Object.fromEntries(entries
      .sort((a, b) => Number(a.key === a.next) - Number(b.key === b.next))
      .flatMap(({ key, item, next }) => {
        if (next !== key) changed = true;
        return next === null ? [] : [[next, item]];
      }));
    return result;
  };
  const modelSelectionByHost = rekey(value.modelSelectionByHost, 'model');
  const rawRoles = rekey(value.rolesByOwner, 'role');
  const rolesByOwner = rawRoles && Object.fromEntries(Object.entries(rawRoles).map(([key, raw]) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [key, raw];
    const role = raw as Record<string, unknown>;
    const memory = role.memory && typeof role.memory === 'object' && !Array.isArray(role.memory)
      ? Object.fromEntries(Object.entries(role.memory).map(([name, entry]) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [name, entry];
        const item = entry as Record<string, unknown>;
        return [name, { ...item, modelSelectionByHost: rekey(item.modelSelectionByHost, 'model') }];
      }))
      : role.memory;
    return [key, { ...role, memory }];
  }));
  return { prefs: { ...value, ...(modelSelectionByHost ? { modelSelectionByHost } : {}),
    ...(rolesByOwner ? { rolesByOwner } : {}) } as T, changed };
}

function normalizeWorkerCreationPrefs(parsed: Partial<WorkerCreationPrefs>): WorkerCreationPrefs {
  const overrides = parsed.workerPermissionOverrideByOwner;
  const entries = overrides && typeof overrides === 'object' && !Array.isArray(overrides)
    ? Object.entries(overrides).filter(([, mode]) => mode === null || isOrcaWorkerPermissionMode(mode))
    : [];
  const agentPrefs = (agent: WorkerAgentKind): WorkerAgentPrefs => {
    const fallback = DEFAULT_WORKER_CREATION_PREFS[agent];
    const value = parsed[agent];
    return {
      ...fallback,
      ...(value ?? {}),
      fast: (value?.fast === 'ultrafast' ? 'ultrafast' : value?.fast === true),
      providerId:
        typeof value?.providerId === 'string' && value.providerId.trim()
          ? value.providerId.trim()
          : null,
    };
  };
  return {
    lastAgent:
      parsed.lastAgent === 'claude-code'
        ? 'claude-code'
        : parsed.lastAgent === 'pi'
          ? 'pi'
          : 'codex',
    codex: agentPrefs('codex'),
    'claude-code': agentPrefs('claude-code'),
    pi: agentPrefs('pi'),
    workerPermissionMode: isOrcaWorkerPermissionMode(parsed.workerPermissionMode) ? parsed.workerPermissionMode : null,
    ...(entries.length ? { workerPermissionOverrideByOwner: Object.fromEntries(entries) } : {}),
    modelSelectionByHost: readModelSelections(parsed.modelSelectionByHost),
    ...readRolesByOwner(parsed.rolesByOwner),
  };
}

export function readWorkerCreationPrefs(): WorkerCreationPrefs {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultPrefs();
    const original = JSON.parse(raw) as Partial<WorkerCreationPrefs>;
    const migrated = migrateStoredScopes(original);
    if (!migrated) return normalizeWorkerCreationPrefs(original);
    const prefs = normalizeWorkerCreationPrefs(migrated.prefs);
    if (migrated.changed) {
      try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs)); }
      catch { /* Keep the readable in-memory migration if storage is temporarily unavailable. */ }
    }
    return prefs;
  } catch {
    return defaultPrefs();
  }
}

function readRole(value: unknown): string | null {
  const role = typeof value === 'string' ? normalizeOrcaWorkerRole(value) : null;
  return role?.ok ? role.value : null;
}

/** 本机存储可能被手工改过：逐项校验，读不懂的项丢掉，不让整份偏好作废。 */
function readRolesByOwner(value: unknown): { rolesByOwner?: Record<string, WorkerRolePrefs> } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const roleList = (raw: unknown): string[] => [...new Set(
    (Array.isArray(raw) ? raw : []).map(readRole).filter((role): role is string => role !== null),
  )];
  const rolesByOwner = Object.fromEntries(Object.entries(value).flatMap(([owner, raw]) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
    const item = raw as { recentRoles?: unknown; removedBuiltinRoles?: unknown; memory?: unknown };
    let recentRoles = roleList(item.recentRoles);
    const overflow = new Set(
      recentRoles.filter((role) => !isPredefinedWorkerRole(role)).slice(MAX_CUSTOM_WORKER_ROLES),
    );
    recentRoles = recentRoles.filter((role) => !overflow.has(role));
    // 同一个内置预设不能既用过又被移除：以用过为准。
    const removedBuiltinRoles = roleList(item.removedBuiltinRoles)
      .filter((role) => isPredefinedWorkerRole(role) && !recentRoles.includes(role));
    const roles: WorkerRolePrefs = { recentRoles, removedBuiltinRoles, memory: {} };
    const listed = listedWorkerRoles(roles);
    const rawMemory = item.memory && typeof item.memory === 'object' && !Array.isArray(item.memory)
      ? item.memory as Record<string, unknown>
      : {};
    roles.memory = Object.fromEntries(Object.entries(rawMemory).flatMap(([role, entry]) => {
      if (!listed.includes(role) || !entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
      const stored = entry as { task?: unknown; permission?: unknown; modelSelectionByHost?: unknown };
      const selections = readModelSelections(stored.modelSelectionByHost);
      const remembered: WorkerRoleMemory = {
        ...(typeof stored.task === 'string'
          && stored.task.trim() !== ''
          && stored.task.length <= MAX_REMEMBERED_WORKER_TASK_LENGTH
          ? { task: stored.task }
          : {}),
        ...(isOrcaWorkerPermissionMode(stored.permission) ? { permission: stored.permission } : {}),
        ...(Object.keys(selections).length > 0 ? { modelSelectionByHost: selections } : {}),
      };
      return [[role, remembered]];
    }));
    return [[owner, roles]];
  }));
  return Object.keys(rolesByOwner).length > 0 ? { rolesByOwner } : {};
}

function readModelSelections(value: unknown): Record<string, WorkerSavedModelRoute> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).flatMap<[string, WorkerSavedModelRoute]>(([host, selection]) => {
    if (!selection || typeof selection !== 'object' || Array.isArray(selection)) return [];
    const raw = selection as Record<string, unknown>;
    if (raw.kind === 'model-group') {
      if (typeof raw.modelGroup !== 'string' || !raw.modelGroup.trim()) return [];
      return [[host, { kind: 'model-group' as const, modelGroup: raw.modelGroup.trim() }]];
    }
    if (raw.agent === 'acp') {
      if (
        typeof raw.providerId !== 'string' || !raw.providerId.trim()
        || typeof raw.model !== 'string' || !raw.model.trim()
        || (raw.agentDeviceId !== null && (typeof raw.agentDeviceId !== 'string' || !raw.agentDeviceId.trim()))
        || (raw.effort !== undefined && typeof raw.effort !== 'string')
        || (raw.modelGroup !== undefined && (typeof raw.modelGroup !== 'string' || !raw.modelGroup.trim()))
      ) return [];
      const effort = typeof raw.effort === 'string' && raw.effort.trim() ? raw.effort.trim() : undefined;
      const modelGroup = typeof raw.modelGroup === 'string' && raw.modelGroup.trim() ? raw.modelGroup.trim() : undefined;
      return [[host, {
        agent: 'acp' as const,
        providerId: raw.providerId.trim(),
        model: raw.model.trim(),
        agentDeviceId: raw.agentDeviceId,
        ...(effort ? { effort } : {}),
        ...(modelGroup ? { modelGroup } : {}),
      }]];
    }
    const item = selection as Partial<WorkerModelSelection>;
    if (
      (item.agent !== 'codex' && item.agent !== 'claude-code' && item.agent !== 'pi')
      || typeof item.model !== 'string' || !item.model.trim()
      || typeof item.effort !== 'string'
      || (item.agentDeviceId !== null && (typeof item.agentDeviceId !== 'string' || !item.agentDeviceId.trim()))
      || (item.providerId !== null && (typeof item.providerId !== 'string' || !item.providerId.trim()))
      || (item.modelGroup !== undefined && (typeof item.modelGroup !== 'string' || !item.modelGroup.trim()))
    ) return [];
    const modelGroup = typeof item.modelGroup === 'string' && item.modelGroup.trim() ? item.modelGroup.trim() : undefined;
    return [[host, {
      agent: item.agent,
      agentDeviceId: item.agentDeviceId,
      model: item.model,
      effort: item.effort,
      fast: (item.fast === 'ultrafast' ? 'ultrafast' : item.fast === true),
      providerId: item.providerId,
      ...(modelGroup ? { modelGroup } : {}),
    }]];
  }));
}

export function writeWorkerCreationPrefs(prefs: WorkerCreationPrefs): void {
  try {
    const migrated = migrateStoredScopes(prefs);
    if (!migrated) return;
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(migrated.prefs));
    window.dispatchEvent(new Event(CHANGE_EVENT));
  } catch {
    // localStorage 在受限上下文中可能不可用；偏好保存是 best-effort。
  }
}

export function setWorkerPermissionModePreference(mode: OrcaWorkerPermissionMode | null, ownerId: string | null): void {
  const prefs = readWorkerCreationPrefs();
  if (workerPermissionOverride(prefs, ownerId) === mode) return;
  writeWorkerCreationPrefs(withWorkerPermissionOverride(prefs, ownerId, mode));
}

export function restoreWorkerPermissionModePreference(ownerId: string | null, confirmedFullAccess: boolean): void {
  const prefs = readWorkerCreationPrefs();
  const override = workerPermissionOverride(prefs, ownerId);
  if (override === null) return;
  if (DEFAULT_ORCA_WORKER_PERMISSION_MODE === 'bypassPermissions' &&
    !confirmedFullAccess && override !== 'bypassPermissions') return;
  writeWorkerCreationPrefs(withWorkerPermissionOverride(prefs, ownerId, null));
}

export function subscribeWorkerCreationPrefs(listener: () => void): () => void {
  const onCustomChange = () => listener();
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === STORAGE_KEY) listener();
  };
  window.addEventListener(CHANGE_EVENT, onCustomChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onCustomChange);
    window.removeEventListener('storage', onStorage);
  };
}

/** Only the current owner's local, submitted route is eligible for tool defaults. */
export function readLocalWorkerCreationSelection(owner: string | null): WorkerCreationSelection | null {
  try {
    return normalizeWorkerCreationSelection(readWorkerCreationPrefs().modelSelectionByHost?.[localModelScope(owner)]);
  } catch { return null; }
}
