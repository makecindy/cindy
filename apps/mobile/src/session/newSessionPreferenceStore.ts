import type { WorktreeMode } from '@cindy/maker-shared/worktree-paths';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import { coldStartRelayKey, getColdStartScope, getColdStartValue } from './mobileColdStartCache';
import { safeWorkspaceDirectory } from './coldStartProjection';
import { getActiveSelfHostedRelay, getSelfHostedRelayRouteGeneration, waitForSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { isSharedPermissionMode } from '@cindy/maker-shared/permission-mode';
import {
  normalizeNewSessionAgentKind,
  normalizeNewTaskDefaultPermission,
  resolvePermissionModeForNewSessionAgent,
  sanitizeCustomModelGroupId,
  type NewSessionAgentKind,
  type NewSessionDeviceOption,
  type NewSessionModelGroupSelection,
  type NewSessionRemoteAgentPick,
  type NewSessionRuntime,
  type NewSessionStoredPreferences,
  type NewSessionWorkspaceKind,
  type NewTaskDefaultPermission,
} from '@/session/newSession';
import {
  isPluginEngineEffort,
  isPluginEngineProviderId,
  type MobilePluginEngineSelection,
} from '@/session/pluginEngines';

const STORAGE_KEY = 'xdt-maker.mobile.new-session.preferences.v1';

export interface NewSessionPreferencePatch {
  worktreeForProject?: { key: string; mode: WorktreeMode };
  agentKind?: NewSessionAgentKind;
  device?: NewSessionDeviceOption;
  workspaceKind?: NewSessionWorkspaceKind;
  lastPermissionMode?: string;
  permissionModeForAgent?: { agentKind: NewSessionAgentKind; mode: string };
  workingDirForDevice?: { deviceId: string; workingDir: string };
  workspaceKindForDevice?: { deviceId: string; workspaceKind: NewSessionWorkspaceKind };
  remoteAgentForDevice?:
    | { deviceId: string; agentKind: NewSessionAgentKind; pick: NewSessionRemoteAgentPick | null }
    | { deviceId: string; agentKind: 'all'; pick: null };
  pluginEngineForDevice?: { deviceId: string; selection: MobilePluginEngineSelection | null };
  runtimeForDevice?: { deviceId: string; runtime: NewSessionRuntime & { fastMode?: boolean | 'ultrafast' } };
  modelGroupForDevice?: { deviceId: string; selection: NewSessionModelGroupSelection | null };
}

let cachedPreferences: {
  accountKey: string;
  relayGeneration: number;
  preferences: NewSessionStoredPreferences;
} | null = null;
let mutationSeq = 0;
let pendingDefaultPermissionSaves = 0;

subscribeMobileAuthOwner(() => {
  cachedPreferences = null;
});

export function peekNewSessionPreferences(): NewSessionStoredPreferences | null {
  if (!cachedPreferences || pendingDefaultPermissionSaves > 0) return null;
  const owner = getMobileAuthOwner();
  if (
    cachedPreferences.accountKey !== owner.accountKey
    || cachedPreferences.relayGeneration !== getSelfHostedRelayRouteGeneration()
  ) {
    return null;
  }
  return cachedPreferences.preferences;
}

async function drainPendingPreferenceWrites(): Promise<void> {
  while (true) {
    const pendingWrites = writeChain;
    await pendingWrites;
    if (writeChain === pendingWrites) return;
  }
}

export async function readNewSessionPreferences(): Promise<NewSessionStoredPreferences> {
  const owner = getMobileAuthOwner();
  while (true) {
    const pendingWrites = writeChain;
    await Promise.all([pendingWrites, waitForSelfHostedRelayRoute()]);
    if (writeChain === pendingWrites) break;
  }
  const seqBeforeLoad = mutationSeq;
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const preferences = await loadNewSessionPreferences(owner.accountKey);
  if (isMobileAuthOwnerCurrent(owner) && relayGeneration === getSelfHostedRelayRouteGeneration()) {
    if (mutationSeq !== seqBeforeLoad) {
      await drainPendingPreferenceWrites();
      if (isMobileAuthOwnerCurrent(owner) && relayGeneration === getSelfHostedRelayRouteGeneration()) {
        const latest = peekNewSessionPreferences();
        if (latest) return latest;
        return readNewSessionPreferences();
      }
    } else {
      cachedPreferences = {
        accountKey: owner.accountKey,
        relayGeneration,
        preferences,
      };
      return preferences;
    }
  }
  const ownerCurrent = isMobileAuthOwnerCurrent(owner);
  if (ownerCurrent && mutationSeq !== seqBeforeLoad) return readNewSessionPreferences();
  return {
    ...preferences,
    ...(ownerCurrent ? {} : {
      defaultPermissionMode: 'unreadable' as const,
      device: null,
      lastPermissionMode: 'auto',
      permissionModeByAgent: {},
    }),
    workingDirByDevice: {},
    worktreeModeByProject: {},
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

function worktreeStorageKey(accountId: string): string {
  return workingDirStorageKey(accountId) + '.worktree-modes';
}

function normalizeWorktreeModes(raw: unknown): Record<string, WorktreeMode> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter(([key, mode]) =>
    key.startsWith('remote-worktree:') && key.length <= 16_384 &&
    (mode === 'main' || mode === 'immediate' || mode === 'on-demand'),
  ).slice(-200));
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

function lastChoiceStorageKey(accountKey: string): string {
  return `${STORAGE_KEY}.last-choice.${encodeURIComponent(accountKey)}`;
}

function defaultPermissionStorageKey(accountId: string): string {
  return `${STORAGE_KEY}.default-permission.${encodeURIComponent(accountId)}`;
}

async function loadNewSessionPreferences(accountId: string): Promise<NewSessionStoredPreferences> {
  const scope = getColdStartScope();
  const [raw, directories, workspaceKinds, remoteAgents, pluginEngines, runtimes, modelGroups, worktreeModes, defaultPermission, lastChoice] = await Promise.all([
    AsyncStorage.getItem(STORAGE_KEY).catch(() => null),
    accountId ? AsyncStorage.getItem(workingDirStorageKey(accountId)).catch(() => null) : null,
    accountId ? AsyncStorage.getItem(workspaceKindStorageKey(accountId)).catch(() => null) : null,
    accountId ? AsyncStorage.getItem(remoteAgentStorageKey(accountId)).catch(() => null) : null,
    accountId ? AsyncStorage.getItem(pluginEngineStorageKey(accountId)).catch(() => null) : null,
    accountId ? AsyncStorage.getItem(runtimeStorageKey(accountId)).catch(() => null) : null,
    accountId ? AsyncStorage.getItem(modelGroupStorageKey(accountId)).catch(() => null) : null,
    accountId ? AsyncStorage.getItem(worktreeStorageKey(accountId)).catch(() => null) : null,
    accountId ? AsyncStorage.getItem(defaultPermissionStorageKey(accountId)).catch(() => 'unreadable') : null,
    accountId ? AsyncStorage.getItem(lastChoiceStorageKey(accountId)).catch(() => null) : null,
  ]);
  const shared = parsePreferenceRecord(raw);
  const preferences = normalizeStoredPreferences({
    ...parsePreferenceRecord(lastChoice),
    agentKind: shared?.agentKind,
    workspaceKind: shared?.workspaceKind,
  });
  try {
    if (directories) {
      preferences.workingDirByDevice = normalizeWorkingDirByDevice(JSON.parse(directories));
    } else if (scope?.accountKey === accountId && scope === getColdStartScope()) {
      const legacy = await AsyncStorage.getItem(`${STORAGE_KEY}.working-directories.${encodeURIComponent(accountId)}`);
      if (legacy && scope === getColdStartScope()) {
        preferences.workingDirByDevice = Object.fromEntries(
          Object.entries(normalizeWorkingDirByDevice(JSON.parse(legacy))).filter(([id, dir]) =>
            getColdStartValue('directories', id)?.some(item => item.workingDir === dir)),
        );
      }
    }
  } catch {
  }
  try {
    if (workspaceKinds) preferences.workspaceKindByDevice = normalizeWorkspaceKindByDevice(JSON.parse(workspaceKinds));
  } catch {
  }
  try {
    if (remoteAgents) preferences.remoteAgentByDevice = normalizeRemoteAgentByDevice(JSON.parse(remoteAgents));
  } catch {
  }
  try {
    if (pluginEngines) preferences.pluginEngineByDevice = normalizePluginEngineByDevice(JSON.parse(pluginEngines));
  } catch {
  }
  try {
    if (runtimes) preferences.runtimeByDevice = normalizeRuntimeByDevice(JSON.parse(runtimes));
  } catch {
  }
  try {
    if (modelGroups) preferences.modelGroupByDevice = normalizeModelGroupByDevice(JSON.parse(modelGroups));
  } catch {
  }
  try {
    if (worktreeModes) preferences.worktreeModeByProject = normalizeWorktreeModes(JSON.parse(worktreeModes));
  } catch {
  }
  if (defaultPermission !== null) {
    preferences.defaultPermissionMode = normalizeNewTaskDefaultPermission(defaultPermission) ?? 'unreadable';
  }
  return preferences;
}

let writeChain: Promise<void> = Promise.resolve();

export function saveNewTaskDefaultPermission(mode: NewTaskDefaultPermission | null): Promise<void> {
  const owner = getMobileAuthOwner();
  pendingDefaultPermissionSaves += 1;
  mutationSeq += 1;
  const next = writeChain.then(async () => {
    try {
      if (!owner.accountKey || !isMobileAuthOwnerCurrent(owner)) {
        throw new Error('NEW_TASK_DEFAULT_PERMISSION_ACCOUNT_CHANGED');
      }
      const key = defaultPermissionStorageKey(owner.accountKey);
      if (mode) await AsyncStorage.setItem(key, mode);
      else await AsyncStorage.removeItem(key);
      if (cachedPreferences?.accountKey !== owner.accountKey) return;
      const { defaultPermissionMode: _previous, ...preferences } = cachedPreferences.preferences;
      cachedPreferences = {
        ...cachedPreferences,
        preferences: { ...preferences, ...(mode ? { defaultPermissionMode: mode } : {}) },
      };
    } finally {
      pendingDefaultPermissionSaves -= 1;
    }
  });
  writeChain = next.catch(() => undefined);
  return next;
}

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
  mutationSeq += 1;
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
  let current = await loadNewSessionPreferences(owner.accountKey);
  if (patch.worktreeForProject && owner.accountKey && isMobileAuthOwnerCurrent(owner)
    && relayGeneration === getSelfHostedRelayRouteGeneration()) {
    const { key, mode } = patch.worktreeForProject;
    const modes = { ...current.worktreeModeByProject };
    delete modes[key];
    modes[key] = mode;
    const normalizedModes = normalizeWorktreeModes(modes);
    await AsyncStorage.setItem(worktreeStorageKey(owner.accountKey), JSON.stringify(normalizedModes)).catch(() => undefined);
    current = { ...current, worktreeModeByProject: normalizedModes };
    if (Object.keys(patch).length === 1) {
      if (isMobileAuthOwnerCurrent(owner) && relayGeneration === getSelfHostedRelayRouteGeneration()) {
        cachedPreferences = { accountKey: owner.accountKey, relayGeneration, preferences: current };
      }
      return;
    }
  }
  const permissionPatch = patch.permissionModeForAgent;
  const unifiedPermissionMode =
    typeof patch.lastPermissionMode === 'string' && isSharedPermissionMode(patch.lastPermissionMode)
      ? patch.lastPermissionMode
      : permissionPatch && isRememberablePermissionMode(permissionPatch.mode)
        ? permissionPatch.mode
        : undefined;
  const workingDirPatch = patch.workingDirForDevice;
  const workingDirDeviceId = workingDirPatch?.deviceId.trim() ?? '';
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
    ...(current.defaultPermissionMode ? { defaultPermissionMode: current.defaultPermissionMode } : {}),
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
    worktreeModeByProject: current.worktreeModeByProject ?? {},
  };
  const { agentKind, workspaceKind, ...lastChoice } = serializePreferences(next);
  await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify({ agentKind, workspaceKind })).catch(() => undefined);
  if ((patch.device || unifiedPermissionMode !== undefined) && owner.accountKey && isMobileAuthOwnerCurrent(owner)) {
    await AsyncStorage.setItem(lastChoiceStorageKey(owner.accountKey), JSON.stringify(lastChoice)).catch(() => undefined);
  }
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
  if (isMobileAuthOwnerCurrent(owner) && relayGeneration === getSelfHostedRelayRouteGeneration()) {
    cachedPreferences = {
      accountKey: owner.accountKey,
      relayGeneration,
      preferences: next,
    };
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
  mutationSeq += 1;
  const owner = getMobileAuthOwner();
  cachedPreferences = null;
  const next = writeChain.then(async () => {
    cachedPreferences = null;
    await AsyncStorage.removeItem(STORAGE_KEY);
    if (owner.accountKey) {
      await AsyncStorage.removeItem(lastChoiceStorageKey(owner.accountKey));
      await AsyncStorage.removeItem(workingDirStorageKey(owner.accountKey));
      await AsyncStorage.removeItem(worktreeStorageKey(owner.accountKey));
      await AsyncStorage.removeItem(workspaceKindStorageKey(owner.accountKey));
      await AsyncStorage.removeItem(remoteAgentStorageKey(owner.accountKey));
      await AsyncStorage.removeItem(pluginEngineStorageKey(owner.accountKey));
      await AsyncStorage.removeItem(runtimeStorageKey(owner.accountKey));
      await AsyncStorage.removeItem(modelGroupStorageKey(owner.accountKey));
      await AsyncStorage.removeItem(defaultPermissionStorageKey(owner.accountKey));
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

function parsePreferenceRecord(raw: string | null): Record<string, unknown> | null {
  try {
    return raw ? readRecord(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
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
  lastChoiceStorageKey,
  workingDirStorageKey,
  workspaceKindStorageKey,
  remoteAgentStorageKey,
  pluginEngineStorageKey,
  runtimeStorageKey,
  modelGroupStorageKey,
};
