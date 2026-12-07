import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import { coldStartRelayKey, getColdStartScope, getColdStartValue } from './mobileColdStartCache';
import { safeWorkspaceDirectory } from './coldStartProjection';
import { getActiveSelfHostedRelay, getSelfHostedRelayRouteGeneration, waitForSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { isSharedPermissionMode } from '@cindy/maker-shared/permission-mode';
import {
  normalizeNewSessionAgentKind,
  resolvePermissionModeForNewSessionAgent,
  sanitizeCustomModelGroupId,
  type NewSessionAgentKind,
  type NewSessionDeviceOption,
  type NewSessionModelGroupSelection,
  type NewSessionRemoteAgentPick,
  type NewSessionRuntime,
  type NewSessionStoredPreferences,
  type NewSessionWorkspaceKind,
} from '@/session/newSession';
import {
  isPluginEngineEffort,
  isPluginEngineProviderId,
  type MobilePluginEngineSelection,
} from '@/session/pluginEngines';

const STORAGE_KEY = 'xdt-maker.mobile.new-session.preferences.v1';

export interface NewSessionPreferencePatch {
  agentKind?: NewSessionAgentKind;
  device?: NewSessionDeviceOption;
  workspaceKind?: NewSessionWorkspaceKind;
  /** 记住跨引擎统一的最近一次权限档（内置 Harness 与插件引擎共用）。 */
  lastPermissionMode?: string;
  /** 记住某 agent 在新建页选的权限档(单键合并进 permissionModeByAgent;'plan' 被忽略)。 */
  permissionModeForAgent?: { agentKind: NewSessionAgentKind; mode: string };
  /** 记住某台被控电脑上次显式选择的项目目录(单键合并进 workingDirByDevice;空值被忽略,#4103)。 */
  workingDirForDevice?: { deviceId: string; workingDir: string };
  /** 记住某台被控电脑上次显式选择的工作区模式(单键合并进 workspaceKindByDevice)。 */
  workspaceKindForDevice?: { deviceId: string; workspaceKind: NewSessionWorkspaceKind };
  /** 记住(pick)或清掉(null)某台被控电脑上某 agent 选的另一台电脑 / 分享来的模型；agentKind='all' 时清掉该电脑全部 agent。 */
  remoteAgentForDevice?:
    | { deviceId: string; agentKind: NewSessionAgentKind; pick: NewSessionRemoteAgentPick | null }
    | { deviceId: string; agentKind: 'all'; pick: null };
  /** 记住(selection)或清掉(null)某台被控电脑上次选中的插件引擎。 */
  pluginEngineForDevice?: { deviceId: string; selection: MobilePluginEngineSelection | null };
  /** 记住某台被控电脑上次使用的内置模型/来源/档位（供长时间离线新建会话兜底）。 */
  runtimeForDevice?: { deviceId: string; runtime: NewSessionRuntime & { fastMode?: boolean | 'ultrafast' } };
  /** 记住(selection)或清掉(null)某台被控电脑上次选中的本机自定义路由（不含一次性任务强度覆盖）。 */
  modelGroupForDevice?: { deviceId: string; selection: NewSessionModelGroupSelection | null };
}

export async function readNewSessionPreferences(): Promise<NewSessionStoredPreferences> {
  // 刚选完就重新打开新建页时，也要看到已提交但尚未落盘的选择。
  const owner = getMobileAuthOwner();
  await Promise.all([writeChain, waitForSelfHostedRelayRoute()]);
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const preferences = await loadNewSessionPreferences(owner.accountKey);
  return isMobileAuthOwnerCurrent(owner) && relayGeneration === getSelfHostedRelayRouteGeneration()
    ? preferences
    : {
        ...preferences,
        workingDirByDevice: {},
        workspaceKindByDevice: {},
        remoteAgentByDevice: {},
        pluginEngineByDevice: {},
        runtimeByDevice: {},
        modelGroupByDevice: {},
      };
}

function workingDirStorageKey(accountId: string): string {
  return `${STORAGE_KEY}.working-directories.v2.${encodeURIComponent(accountId)}.${coldStartRelayKey(getActiveSelfHostedRelay())}`;
}

function workspaceKindStorageKey(accountId: string): string {
  return `${STORAGE_KEY}.workspace-kinds.${encodeURIComponent(accountId)}`;
}

function remoteAgentStorageKey(accountId: string): string {
  return `${STORAGE_KEY}.remote-agents.${encodeURIComponent(accountId)}`;
}

function pluginEngineStorageKey(accountId: string): string {
  return `${STORAGE_KEY}.plugin-engines.${encodeURIComponent(accountId)}`;
}

function runtimeStorageKey(accountId: string): string {
  return `${STORAGE_KEY}.runtimes.${encodeURIComponent(accountId)}`;
}

function modelGroupStorageKey(accountId: string): string {
  return `${STORAGE_KEY}.model-groups.${encodeURIComponent(accountId)}`;
}

async function loadNewSessionPreferences(accountId: string): Promise<NewSessionStoredPreferences> {
  const scope = getColdStartScope();
  const [raw, directories, workspaceKinds, remoteAgents, pluginEngines, runtimes, modelGroups] = await Promise.all([
    AsyncStorage.getItem(STORAGE_KEY).catch(() => null),
    accountId ? AsyncStorage.getItem(workingDirStorageKey(accountId)).catch(() => null) : null,
    accountId ? AsyncStorage.getItem(workspaceKindStorageKey(accountId)).catch(() => null) : null,
    accountId ? AsyncStorage.getItem(remoteAgentStorageKey(accountId)).catch(() => null) : null,
    accountId ? AsyncStorage.getItem(pluginEngineStorageKey(accountId)).catch(() => null) : null,
    accountId ? AsyncStorage.getItem(runtimeStorageKey(accountId)).catch(() => null) : null,
    accountId ? AsyncStorage.getItem(modelGroupStorageKey(accountId)).catch(() => null) : null,
  ]);
  let preferences = emptyPreferences();
  try {
    if (raw) preferences = normalizeStoredPreferences(JSON.parse(raw));
  } catch {
    // Malformed preferences fall back to defaults.
  }
  // The old global map has no provable owner; never assign it to the next account.
  try {
    if (directories) {
      preferences.workingDirByDevice = normalizeWorkingDirByDevice(JSON.parse(directories));
    } else if (scope?.accountKey === accountId && scope === getColdStartScope()) {
      // Old per-account choices predate relay identity. Reuse a path only after this
      // particular device on this relay has advertised it in its own project list.
      const legacy = await AsyncStorage.getItem(`${STORAGE_KEY}.working-directories.${encodeURIComponent(accountId)}`);
      if (legacy && scope === getColdStartScope()) {
        preferences.workingDirByDevice = Object.fromEntries(
          Object.entries(normalizeWorkingDirByDevice(JSON.parse(legacy))).filter(([id, dir]) =>
            getColdStartValue('directories', id)?.some(item => item.workingDir === dir)),
        );
      }
    }
  } catch {
    // A malformed directory map must not prevent loading the other preferences.
  }
  try {
    if (workspaceKinds) preferences.workspaceKindByDevice = normalizeWorkspaceKindByDevice(JSON.parse(workspaceKinds));
  } catch {
    // A malformed workspace-kind map must not prevent loading the other preferences.
  }
  try {
    if (remoteAgents) preferences.remoteAgentByDevice = normalizeRemoteAgentByDevice(JSON.parse(remoteAgents));
  } catch {
    // Same as directories: a malformed map only loses this memory.
  }
  try {
    if (pluginEngines) preferences.pluginEngineByDevice = normalizePluginEngineByDevice(JSON.parse(pluginEngines));
  } catch {
    // Same as directories: a malformed map only loses this memory.
  }
  try {
    if (runtimes) preferences.runtimeByDevice = normalizeRuntimeByDevice(JSON.parse(runtimes));
  } catch {
    // Malformed runtime cache only loses offline fallback memory.
  }
  try {
    if (modelGroups) preferences.modelGroupByDevice = normalizeModelGroupByDevice(JSON.parse(modelGroups));
  } catch {
    // Same as directories: a malformed map only loses this memory.
  }
  return preferences;
}

// 与首页偏好存储一致：连续选择不同字段时，读改写必须按操作顺序执行。
let writeChain: Promise<void> = Promise.resolve();

/**
 * 将页内写入的远程模型 / 插件引擎 / 自定义路由偏好同步到内存快照，确保同页切换电脑（如 A→B→A）
 * 重新触发恢复 effect 时看到最新选择，不会把本页已取消的旧选择恢复回来。
 */
export function applyNewSessionModelPreferencePatch(
  current: NewSessionStoredPreferences,
  patch: Pick<NewSessionPreferencePatch, 'remoteAgentForDevice' | 'pluginEngineForDevice' | 'modelGroupForDevice'>,
): NewSessionStoredPreferences {
  const remoteAgentPatch = patch.remoteAgentForDevice;
  const remoteAgentDeviceId = remoteAgentPatch?.deviceId.trim() ?? '';
  const pluginEnginePatch = patch.pluginEngineForDevice;
  const pluginEngineDeviceId = pluginEnginePatch?.deviceId.trim() ?? '';
  const modelGroupPatch = patch.modelGroupForDevice;
  const modelGroupDeviceId = modelGroupPatch?.deviceId.trim() ?? '';
  const nextRemoteAgentByDevice = remoteAgentPatch && remoteAgentDeviceId
    ? withRemoteAgentPick(current.remoteAgentByDevice, remoteAgentDeviceId, remoteAgentPatch.agentKind, remoteAgentPatch.pick)
    : current.remoteAgentByDevice;
  const nextPluginEngineByDevice = pluginEnginePatch && pluginEngineDeviceId
    ? withPluginEngineSelection(current.pluginEngineByDevice ?? {}, pluginEngineDeviceId, pluginEnginePatch.selection)
    : (current.pluginEngineByDevice ?? {});
  const nextModelGroupByDevice = modelGroupPatch && modelGroupDeviceId
    ? withModelGroupSelection(current.modelGroupByDevice ?? {}, modelGroupDeviceId, modelGroupPatch.selection)
    : (current.modelGroupByDevice ?? {});
  if (
    nextRemoteAgentByDevice === current.remoteAgentByDevice
    && nextPluginEngineByDevice === current.pluginEngineByDevice
    && nextModelGroupByDevice === current.modelGroupByDevice
  ) {
    return current;
  }
  return {
    ...current,
    remoteAgentByDevice: nextRemoteAgentByDevice,
    pluginEngineByDevice: nextPluginEngineByDevice,
    modelGroupByDevice: nextModelGroupByDevice,
  };
}

export function saveNewSessionPreferences(patch: NewSessionPreferencePatch): Promise<void> {
  const owner = getMobileAuthOwner();
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const next = writeChain.then(() => writeNewSessionPreferences(patch, owner, relayGeneration));
  writeChain = next.catch(() => undefined);
  return next;
}

async function writeNewSessionPreferences(
  patch: NewSessionPreferencePatch,
  owner: MobileAuthOwnerGeneration,
  relayGeneration: number,
): Promise<void> {
  await waitForSelfHostedRelayRoute();
  const current = await loadNewSessionPreferences(owner.accountKey);
  const permissionPatch = patch.permissionModeForAgent;
  const unifiedPermissionMode =
    typeof patch.lastPermissionMode === 'string' && isSharedPermissionMode(patch.lastPermissionMode)
      ? patch.lastPermissionMode
      : permissionPatch && isRememberablePermissionMode(permissionPatch.mode)
        ? permissionPatch.mode
        : undefined;
  const workingDirPatch = patch.workingDirForDevice;
  const workingDirDeviceId = workingDirPatch?.deviceId.trim() ?? '';
  // 路径原样保存(macOS / Linux 允许目录名首尾带空格,浏览器也原样返回);只用 trim 判空。
  const workingDirValue = workingDirPatch && safeWorkspaceDirectory(workingDirPatch.workingDir.trim()) ? workingDirPatch.workingDir : '';
  const workspaceKindPatch = patch.workspaceKindForDevice;
  const workspaceKindDeviceId = workspaceKindPatch?.deviceId.trim() ?? '';
  const workspaceKindValue =
    workspaceKindPatch && (workspaceKindPatch.workspaceKind === 'project' || workspaceKindPatch.workspaceKind === 'dialogue')
      ? workspaceKindPatch.workspaceKind
      : null;
  const remoteAgentPatch = patch.remoteAgentForDevice;
  const remoteAgentDeviceId = remoteAgentPatch?.deviceId.trim() ?? '';
  const pluginEnginePatch = patch.pluginEngineForDevice;
  const pluginEngineDeviceId = pluginEnginePatch?.deviceId.trim() ?? '';
  const runtimePatch = patch.runtimeForDevice;
  const runtimeDeviceId = runtimePatch?.deviceId.trim() ?? '';
  const runtimeModel = runtimePatch?.runtime.model.trim() ?? '';
  const modelGroupPatch = patch.modelGroupForDevice;
  const modelGroupDeviceId = modelGroupPatch?.deviceId.trim() ?? '';
  const nextPermissionModeByAgent: Partial<Record<NewSessionAgentKind, string>> =
    permissionPatch && isRememberablePermissionMode(permissionPatch.mode)
      ? { ...current.permissionModeByAgent, [permissionPatch.agentKind]: permissionPatch.mode }
      : { ...current.permissionModeByAgent };
  if (unifiedPermissionMode && isRememberablePermissionMode(unifiedPermissionMode)) {
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      if (permissionPatch?.agentKind === agent) continue;
      if (agent in nextPermissionModeByAgent || patch.lastPermissionMode !== undefined) {
        nextPermissionModeByAgent[agent] = resolvePermissionModeForNewSessionAgent(agent, unifiedPermissionMode);
      }
    }
  }
  let nextWorkspaceKindByDevice = current.workspaceKindByDevice;
  if (workingDirDeviceId && workingDirValue) {
    nextWorkspaceKindByDevice = { ...nextWorkspaceKindByDevice, [workingDirDeviceId]: 'project' };
  }
  if (workspaceKindDeviceId && workspaceKindValue) {
    nextWorkspaceKindByDevice = { ...nextWorkspaceKindByDevice, [workspaceKindDeviceId]: workspaceKindValue };
  }
  const workspaceKindByDeviceChanged =
    (workingDirDeviceId && workingDirValue) || (workspaceKindDeviceId && workspaceKindValue);
  const next: NewSessionStoredPreferences = {
    agentKind: patch.agentKind ?? current.agentKind,
    workspaceKind: patch.workspaceKind ?? current.workspaceKind,
    device: patch.device
      ? normalizeDeviceOption(patch.device)
      : current.device,
    ...(unifiedPermissionMode !== undefined
      ? { lastPermissionMode: unifiedPermissionMode }
      : current.lastPermissionMode !== undefined
        ? { lastPermissionMode: current.lastPermissionMode }
        : {}),
    permissionModeByAgent: nextPermissionModeByAgent,
    workingDirByDevice:
      workingDirDeviceId && workingDirValue
        ? { ...current.workingDirByDevice, [workingDirDeviceId]: workingDirValue }
        : current.workingDirByDevice,
    workspaceKindByDevice: nextWorkspaceKindByDevice,
    remoteAgentByDevice: remoteAgentPatch && remoteAgentDeviceId
      ? withRemoteAgentPick(current.remoteAgentByDevice, remoteAgentDeviceId, remoteAgentPatch.agentKind, remoteAgentPatch.pick)
      : current.remoteAgentByDevice,
    pluginEngineByDevice: pluginEnginePatch && pluginEngineDeviceId
      ? withPluginEngineSelection(current.pluginEngineByDevice ?? {}, pluginEngineDeviceId, pluginEnginePatch.selection)
      : (current.pluginEngineByDevice ?? {}),
    runtimeByDevice: runtimePatch && runtimeDeviceId && runtimeModel
      ? {
          ...(current.runtimeByDevice ?? {}),
          [runtimeDeviceId]: {
            agentKind: runtimePatch.runtime.agentKind,
            model: runtimeModel,
            effort: typeof runtimePatch.runtime.effort === 'string' ? runtimePatch.runtime.effort : '',
            providerId: runtimePatch.runtime.providerId?.trim() || null,
            fastMode: runtimePatch.runtime.fastMode === 'ultrafast'
              ? 'ultrafast'
              : runtimePatch.runtime.fastMode === true,
          },
        }
      : (current.runtimeByDevice ?? {}),
    modelGroupByDevice: modelGroupPatch && modelGroupDeviceId
      ? withModelGroupSelection(current.modelGroupByDevice ?? {}, modelGroupDeviceId, modelGroupPatch.selection)
      : (current.modelGroupByDevice ?? {}),
  };
  await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(serializePreferences(next))).catch(() => undefined);
  if (workingDirDeviceId && workingDirValue && owner.accountKey && isMobileAuthOwnerCurrent(owner) && relayGeneration === getSelfHostedRelayRouteGeneration()) {
    await AsyncStorage.setItem(workingDirStorageKey(owner.accountKey), JSON.stringify(next.workingDirByDevice)).catch(() => undefined);
  }
  if (workspaceKindByDeviceChanged && owner.accountKey && isMobileAuthOwnerCurrent(owner)) {
    await AsyncStorage.setItem(workspaceKindStorageKey(owner.accountKey), JSON.stringify(next.workspaceKindByDevice)).catch(() => undefined);
  }
  if (remoteAgentDeviceId && owner.accountKey && isMobileAuthOwnerCurrent(owner)) {
    await AsyncStorage.setItem(remoteAgentStorageKey(owner.accountKey), JSON.stringify(next.remoteAgentByDevice)).catch(() => undefined);
  }
  if (pluginEngineDeviceId && owner.accountKey && isMobileAuthOwnerCurrent(owner)) {
    await AsyncStorage.setItem(pluginEngineStorageKey(owner.accountKey), JSON.stringify(next.pluginEngineByDevice ?? {})).catch(() => undefined);
  }
  if (runtimeDeviceId && runtimeModel && owner.accountKey && isMobileAuthOwnerCurrent(owner)) {
    await AsyncStorage.setItem(runtimeStorageKey(owner.accountKey), JSON.stringify(next.runtimeByDevice ?? {})).catch(() => undefined);
  }
  if (modelGroupDeviceId && owner.accountKey && isMobileAuthOwnerCurrent(owner)) {
    await AsyncStorage.setItem(modelGroupStorageKey(owner.accountKey), JSON.stringify(next.modelGroupByDevice ?? {})).catch(() => undefined);
  }
}

function withModelGroupSelection(
  current: Record<string, NewSessionModelGroupSelection>,
  deviceId: string,
  selection: NewSessionModelGroupSelection | null,
): Record<string, NewSessionModelGroupSelection> {
  const { [deviceId]: _previous, ...rest } = current;
  const id = selection ? sanitizeCustomModelGroupId(selection.id) : null;
  if (!id) return rest;
  const name = readString(selection?.name)?.slice(0, 40) ?? undefined;
  return {
    ...rest,
    [deviceId]: {
      id,
      ...(name ? { name } : {}),
    },
  };
}

function withPluginEngineSelection(
  current: Record<string, MobilePluginEngineSelection>,
  deviceId: string,
  selection: MobilePluginEngineSelection | null,
): Record<string, MobilePluginEngineSelection> {
  const { [deviceId]: _previous, ...rest } = current;
  if (!selection || !isPluginEngineProviderId(selection.providerId) || !selection.modelId.trim()) {
    return rest;
  }
  return {
    ...rest,
    [deviceId]: {
      providerId: selection.providerId,
      modelId: selection.modelId,
      ...(selection.effort && isPluginEngineEffort(selection.effort) ? { effort: selection.effort } : {}),
      ...(selection.deviceId ? { deviceId: selection.deviceId } : {}),
    },
  };
}

function withRemoteAgentPick(
  current: NewSessionStoredPreferences['remoteAgentByDevice'],
  deviceId: string,
  agentKind: NewSessionAgentKind | 'all',
  pick: NewSessionRemoteAgentPick | null,
): NewSessionStoredPreferences['remoteAgentByDevice'] {
  const { [deviceId]: devicePicks, ...rest } = current;
  if (agentKind === 'all') return rest;
  const { [agentKind]: _previous, ...others } = devicePicks ?? {};
  const byAgent = pick ? { ...others, [agentKind]: { ...pick, agentKind } } : others;
  return Object.keys(byAgent).length > 0 ? { ...rest, [deviceId]: byAgent } : rest;
}

export function clearNewSessionPreferences(): Promise<void> {
  const owner = getMobileAuthOwner();
  const next = writeChain.then(async () => {
    await AsyncStorage.removeItem(STORAGE_KEY);
    if (owner.accountKey) {
      await AsyncStorage.removeItem(workingDirStorageKey(owner.accountKey));
      await AsyncStorage.removeItem(workspaceKindStorageKey(owner.accountKey));
      await AsyncStorage.removeItem(remoteAgentStorageKey(owner.accountKey));
      await AsyncStorage.removeItem(pluginEngineStorageKey(owner.accountKey));
      await AsyncStorage.removeItem(runtimeStorageKey(owner.accountKey));
      await AsyncStorage.removeItem(modelGroupStorageKey(owner.accountKey));
    }
  });
  writeChain = next.catch(() => undefined);
  return writeChain;
}

function emptyPreferences(): NewSessionStoredPreferences {
  return {
    agentKind: null,
    workspaceKind: null,
    device: null,
    permissionModeByAgent: {},
    workingDirByDevice: {},
    workspaceKindByDevice: {},
    remoteAgentByDevice: {},
    pluginEngineByDevice: {},
    runtimeByDevice: {},
    modelGroupByDevice: {},
  };
}

function normalizeRuntimeByDevice(
  value: unknown,
): Record<string, NewSessionRuntime & { fastMode?: boolean | 'ultrafast' }> {
  const record = readRecord(value);
  if (!record) return {};
  const out: Record<string, NewSessionRuntime & { fastMode?: boolean | 'ultrafast' }> = {};
  for (const [deviceId, rawRuntime] of Object.entries(record)) {
    const id = deviceId.trim();
    const item = readRecord(rawRuntime);
    if (!id || !item) continue;
    const agentKind = normalizeNewSessionAgentKind(item.agentKind);
    const model = readString(item.model);
    if (!agentKind || !model) continue;
    out[id] = {
      agentKind,
      model,
      effort: typeof item.effort === 'string' ? item.effort : '',
      providerId: readString(item.providerId),
      fastMode: item.fastMode === 'ultrafast' ? 'ultrafast' : item.fastMode === true,
    };
  }
  return out;
}

function normalizeModelGroupByDevice(value: unknown): Record<string, NewSessionModelGroupSelection> {
  const record = readRecord(value);
  if (!record) return {};
  const out: Record<string, NewSessionModelGroupSelection> = {};
  for (const [controlledDeviceId, rawSelection] of Object.entries(record)) {
    const deviceId = controlledDeviceId.trim();
    const item = readRecord(rawSelection);
    if (!deviceId || !item) continue;
    const id = sanitizeCustomModelGroupId(item.id);
    if (!id) continue;
    const name = readString(item.name)?.slice(0, 40) ?? undefined;
    out[deviceId] = {
      id,
      ...(name ? { name } : {}),
    };
  }
  return out;
}

function normalizePluginEngineByDevice(value: unknown): Record<string, MobilePluginEngineSelection> {
  const record = readRecord(value);
  if (!record) return {};
  const out: Record<string, MobilePluginEngineSelection> = {};
  for (const [controlledDeviceId, rawSelection] of Object.entries(record)) {
    const id = controlledDeviceId.trim();
    const item = readRecord(rawSelection);
    if (!id || !item) continue;
    const providerId = typeof item.providerId === 'string' ? item.providerId : '';
    const modelId = readString(item.modelId);
    if (!isPluginEngineProviderId(providerId) || !modelId) continue;
    const effort = isPluginEngineEffort(item.effort) ? item.effort : undefined;
    const deviceId = readString(item.deviceId) ?? undefined;
    out[id] = {
      providerId,
      modelId,
      ...(effort ? { effort } : {}),
      ...(deviceId ? { deviceId } : {}),
    };
  }
  return out;
}

function normalizeWorkingDirByDevice(value: unknown): Record<string, string> {
  const record = readRecord(value);
  if (!record) return {};
  const out: Record<string, string> = {};
  for (const [deviceId, workingDir] of Object.entries(record)) {
    const id = deviceId.trim();
    // 目录原样保留(首尾空格可能是路径的一部分),只剔除非字符串 / 纯空白。
    if (id && typeof workingDir === 'string' && safeWorkspaceDirectory(workingDir.trim())) out[id] = workingDir;
  }
  return out;
}

function normalizeWorkspaceKindByDevice(value: unknown): Record<string, NewSessionWorkspaceKind> {
  const record = readRecord(value);
  if (!record) return {};
  const out: Record<string, NewSessionWorkspaceKind> = {};
  for (const [deviceId, kind] of Object.entries(record)) {
    const id = deviceId.trim();
    if (id && (kind === 'project' || kind === 'dialogue')) out[id] = kind;
  }
  return out;
}

function normalizeRemoteAgentByDevice(value: unknown): NewSessionStoredPreferences['remoteAgentByDevice'] {
  const record = readRecord(value);
  if (!record) return {};
  const out: NewSessionStoredPreferences['remoteAgentByDevice'] = {};
  for (const [controlledDeviceId, byAgentValue] of Object.entries(record)) {
    const byAgent = readRecord(byAgentValue);
    if (!controlledDeviceId.trim() || !byAgent) continue;
    const picks: Partial<Record<NewSessionAgentKind, NewSessionRemoteAgentPick>> = {};
    for (const agentKind of ['claude-code', 'codex', 'pi'] as const) {
      const pick = readRecord(byAgent[agentKind]);
      const deviceId = readString(pick?.deviceId);
      const model = readString(pick?.model);
      if (!pick || !deviceId || !model) continue;
      picks[agentKind] = {
        deviceId,
        agentKind,
        model,
        providerId: readString(pick.providerId),
        effort: typeof pick.effort === 'string' ? pick.effort : '',
        fastMode: (pick.fastMode === 'ultrafast' ? 'ultrafast' : pick.fastMode === true),
      };
    }
    if (Object.keys(picks).length > 0) out[controlledDeviceId.trim()] = picks;
  }
  return out;
}

// 'plan' 是计划模式的实现细节(老被控端兼容路径),不是用户可记忆的权限档。
function isRememberablePermissionMode(mode: string): boolean {
  return mode.trim().length > 0 && mode !== 'plan';
}

function normalizePermissionModeByAgent(value: unknown): Partial<Record<NewSessionAgentKind, string>> {
  const record = readRecord(value);
  if (!record) return {};
  const out: Partial<Record<NewSessionAgentKind, string>> = {};
  for (const agent of ['claude-code', 'codex', 'pi'] as const) {
    const mode = readString(record[agent]);
    if (mode && isRememberablePermissionMode(mode)) {
      out[agent] = mode;
    }
  }
  return out;
}

function normalizeStoredPreferences(value: unknown): NewSessionStoredPreferences {
  const record = readRecord(value);
  if (!record) return emptyPreferences();
  const deviceId = readString(record.deviceId);
  const deviceName = readString(record.deviceName);
  const agentKind = normalizeNewSessionAgentKind(record.agentKind);
  const permissionModeByAgent = normalizePermissionModeByAgent(record.permissionModeByAgent);
  const rawLastPermission = readString(record.lastPermissionMode);
  const lastPermissionMode =
    rawLastPermission && isSharedPermissionMode(rawLastPermission)
      ? rawLastPermission
      : undefined;
  return {
    agentKind,
    workspaceKind: record.workspaceKind === 'project' || record.workspaceKind === 'dialogue'
      ? record.workspaceKind
      : null,
    device: deviceId
      ? { deviceId, name: deviceName || deviceId }
      : null,
    ...(lastPermissionMode ? { lastPermissionMode } : {}),
    permissionModeByAgent,
    workingDirByDevice: {},
    workspaceKindByDevice: {},
    remoteAgentByDevice: {},
    pluginEngineByDevice: {},
    runtimeByDevice: {},
    modelGroupByDevice: {},
  };
}

function normalizeDeviceOption(option: NewSessionDeviceOption): NewSessionDeviceOption | null {
  const deviceId = option.deviceId.trim();
  if (!deviceId) return null;
  return {
    deviceId,
    name: option.name.trim() || deviceId,
  };
}

function serializePreferences(
  preferences: NewSessionStoredPreferences,
): Record<string, string | Record<string, string>> {
  const permissionEntries = Object.entries(preferences.permissionModeByAgent).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );
  return {
    ...(preferences.agentKind ? { agentKind: preferences.agentKind } : {}),
    ...(preferences.workspaceKind ? { workspaceKind: preferences.workspaceKind } : {}),
    ...(preferences.device
      ? {
          deviceId: preferences.device.deviceId,
          deviceName: preferences.device.name,
        }
      : {}),
    ...(preferences.lastPermissionMode && isSharedPermissionMode(preferences.lastPermissionMode)
      ? { lastPermissionMode: preferences.lastPermissionMode }
      : {}),
    ...(permissionEntries.length > 0
      ? { permissionModeByAgent: Object.fromEntries(permissionEntries) }
      : {}),
  };
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export const __testing = {
  storageKey: STORAGE_KEY,
  workingDirStorageKey,
  workspaceKindStorageKey,
  remoteAgentStorageKey,
  pluginEngineStorageKey,
  runtimeStorageKey,
  modelGroupStorageKey,
};
