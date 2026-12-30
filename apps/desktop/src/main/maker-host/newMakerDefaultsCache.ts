import { mergeProviderMemory } from '../maker-ipc/providerCredentialCommandsCore.js';
import {
  sanitizeLocalDraftModelGroupSelection,
  sanitizeModelGroupSelection,
  type ModelGroupSelection,
} from '../../shared/modelGroups.js';
import { normalizeWorkerCreationSelection, type WorkerCreationSelection } from '../../shared/workerCreationSelection.js';
import {
  isPluginEngineEffort,
  isPluginEnginePermissionModeId,
  pluginEngineKeyFromProviderId,
  type NewTaskPluginEngineSelection,
  type PluginEnginePermissionModeId,
} from '../../shared/pluginEngines.js';
import { isSharedPermissionMode, resolvePermissionModeForOptions } from '@cindy/maker-shared/permission-mode';
import { normalizeCompanionModelRoute, type CompanionModelRoute, type ModelRoute } from '@cindy/maker-shared/model-route';
import { EMPTY_APP_DEFAULT_MODEL_OVERLAY, type AppDefaultModelOverlay } from '../../shared/appDefaultModelSelection.js';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { sanitizeAgentDeviceId } from '../../shared/agentDeviceId.js';
import {
  resolveOrcaWorkerPermissionMode,
  type OrcaWorkerPermissionMode,
} from '../../shared/orca-worker-permission-mode.js';
import type { OrcaWorkerRoles } from '@cindy/device-link';

type VendorKey = 'cc' | 'codex' | 'pi';

const REMOTE_VENDOR_PERMISSION_MODES: Record<VendorKey, readonly string[]> = {
  cc: ['ask', 'default', 'acceptEdits', 'auto', 'bypassPermissions'],
  codex: ['ask', 'default', 'auto', 'bypassPermissions'],
  pi: ['ask', 'default', 'auto', 'bypassPermissions'],
};

function isPersistablePluginPermissionMode(
  value: unknown,
): value is Exclude<PluginEnginePermissionModeId, 'plan'> {
  return isPluginEnginePermissionModeId(value) && value !== 'plan';
}

function resolveRemoteVendorPermissionMode(vendor: VendorKey, mode: unknown): string | undefined {
  if (!isSharedPermissionMode(mode) || mode === 'plan') return undefined;
  return resolvePermissionModeForOptions(mode, REMOTE_VENDOR_PERMISSION_MODES[vendor], 'ask');
}

interface VendorPrefsSnapshot {
  model?: string;
  effort?: string;
  permissionMode?: string;
  providerId?: string | null;
}

export interface NewMakerDraftSnapshot {
  providerModelMemory?: ProviderModelMemorySnapshot;
  agentDeviceModelMemory?: Record<string, ProviderModelMemorySnapshot>;
  selectedRoute?: ModelRoute;
  selectedAppDefaultRoute?: CompanionModelRoute;
  selectedOverlay?: AppDefaultModelOverlay;
  selectedModelGroup?: ModelGroupSelection;
  permissionMode?: string;
  selectedPluginEngine?: NewTaskPluginEngineSelection;
  lastByVendor: Partial<Record<VendorKey, VendorPrefsSnapshot>>;
  modelChosenByVendor?: Partial<Record<VendorKey, boolean>>;
  fastModeByModel: Record<string, boolean | 'ultrafast'>;
  effortByModel: Record<string, string>;
  worktreeEnabled?: boolean;
  worktreeMode?: import('@cindy/maker-shared/worktree-paths').WorktreeMode;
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
  roles?: OrcaWorkerRoles | null;
  ownerStamp?: DataOwnerPushStamp;
}

let workerCreationPrefsCache: WorkerCreationPrefsSnapshot | null = null;

export type ProviderModelMemorySnapshot = Record<
  string,
  {
    effortByModel: Record<string, string>;
    fastByModel: Record<string, boolean | 'ultrafast'>;
    thinkingByModel?: Record<string, boolean>;
  }
>;
let providerMemoryCache: ProviderModelMemorySnapshot | null = null;

export function setNewMakerDraftCache(snapshot: NewMakerDraftSnapshot, ownerScope?: string, confirmedRequestId?: string): void {
  cache = snapshot;
  selectedRouteOwner = ownerScope;
  for (const listener of defaultListeners) listener(confirmedRequestId);
}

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
      ...(route.fastMode ? { fastMode: route.fastMode } : {}),
      ...(route.agentDeviceId ? { deviceId: route.agentDeviceId } : {}),
    } : undefined),
    selectedRoute: route && route.harness !== 'acp' && (!appDefaultRoute || !route.agentDeviceId) ? route : undefined,
    ...(appDefaultRoute ? { selectedAppDefaultRoute: appDefaultRoute } : {}),
    ...(selectedOverlay ? { selectedOverlay } : {}),
    selectedModelGroup: sanitizeModelGroupSelection(p.selectedModelGroup) ?? undefined,
    permissionMode: isSharedPermissionMode(p.permissionMode) ? p.permissionMode : undefined,
    ...(record(p.providerModelMemory) ? { providerModelMemory: p.providerModelMemory } : {}),
    ...(record(p.agentDeviceModelMemory) ? { agentDeviceModelMemory: p.agentDeviceModelMemory } : {}),
    lastByVendor: p.lastByVendor!,
    ...(record(p.modelChosenByVendor) ? { modelChosenByVendor: p.modelChosenByVendor } : {}),
    fastModeByModel: p.fastModeByModel!,
    effortByModel: p.effortByModel!,
    worktreeEnabled: p.worktreeEnabled === true,
    ...(p.worktreeEnabled && p.worktreeMode === 'on-demand' ? { worktreeMode: 'on-demand' as const } : {}),
  }, ownerScope, typeof p.appDefaultModelRequestId === 'string' && p.appDefaultModelRequestId.length <= 64
    ? p.appDefaultModelRequestId : undefined);
  return true;
}

export function setWorkerCreationPrefsCache(snapshot: WorkerCreationPrefsSnapshot): void {
  workerCreationPrefsCache = {
    ...workerCreationPrefsCache,
    ...snapshot,
  };
}

export function getWorkerPermissionModeFromCreationPrefs(): OrcaWorkerPermissionMode {
  return resolveOrcaWorkerPermissionMode(workerCreationPrefsCache?.workerPermissionMode);
}

export function getWorkerPermissionOverrideMirror(owner: DataOwnerPushStamp): OrcaWorkerPermissionMode | null | undefined {
  const stamp = workerCreationPrefsCache?.ownerStamp;
  if (stamp?.dataOwnerId === owner.dataOwnerId && stamp?.ownerGeneration === owner.ownerGeneration)
    return workerCreationPrefsCache?.workerPermissionMode;
}

export function setProviderModelMemoryCache(snapshot: ProviderModelMemorySnapshot): void {
  providerMemoryCache = mergeProviderMemory(snapshot, pinnedThinkingIntents);
}

const pinnedThinkingIntents = new Map<string, Map<string, boolean>>();

export function setThinkingEnabledInMemory(
  agentKind: 'claude-code' | 'codex' | 'pi',
  providerId: string | null | undefined,
  model: string | undefined,
  enabled: boolean,
): void {
  if (!providerId || !model) return;
  const key = `${agentKind}:${providerId}`;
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

export function getWorkerDefaultsFromNewMaker(
  workerAgent: 'claude-code' | 'codex' | 'pi',
): WorkerDefaultsFromNewMaker {
  if (!cache) return {};
  const vendor: VendorKey = workerAgent === 'claude-code' ? 'cc' : workerAgent === 'pi' ? 'pi' : 'codex';
  const prefs = cache.lastByVendor[vendor];
  if (!prefs?.model) return {};
  const model = prefs.model;
  const effort = cache.effortByModel[model] ?? prefs.effort;
  const fastMode = (cache.fastModeByModel[model] ?? false);
  return { model, effort, fastMode, providerId: prefs.providerId };
}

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

export interface RemoteAgentDeviceDraftPref {
  agentDeviceId: string;
  agentDeviceName?: string;
}

export function resolveRemoteAgentDeviceDraftPref(pref: {
  agentDeviceId?: unknown;
  agentDeviceName?: unknown;
}): RemoteAgentDeviceDraftPref | null | undefined {
  if (pref.agentDeviceId === undefined) return pref.agentDeviceName === undefined ? undefined : null;
  const agentDeviceId = sanitizeAgentDeviceId(pref.agentDeviceId);
  if (!agentDeviceId) return null;
  const agentDeviceName = pref.agentDeviceName;
  if (agentDeviceName === undefined) return { agentDeviceId };
  if (typeof agentDeviceName !== 'string' || !agentDeviceName.trim() || agentDeviceName.trim().length > 256) {
    return null;
  }
  return { agentDeviceId, agentDeviceName: agentDeviceName.trim() };
}

export interface RemoteSelectedAgentDevice {
  deviceId: string;
  providerId: string | null;
  model: string;
  effort: string;
  fastMode: boolean | 'ultrafast';
}

export interface RemoteNewMakerDefaults {
  model?: string;
  modelChosenByUser?: boolean;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  permissionMode?: string;
  providerId?: string | null;
  effortByModel?: Record<string, string>;
  fastModeByModel?: Record<string, boolean | 'ultrafast'>;
  providerModelMemory?: ProviderModelMemorySnapshot;
  worktreeEnabled?: boolean;
  worktreeMode?: import('@cindy/maker-shared/worktree-paths').WorktreeMode;
  selectedAgentKind?: 'claude-code' | 'codex' | 'pi';
  selectedAgentDevice?: RemoteSelectedAgentDevice;
  selectedModelGroup?: { type: 'route'; id: string } | null;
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
  const permissionMode = isPersistablePluginPermissionMode(candidate.permissionMode)
    ? candidate.permissionMode
    : undefined;
  const effort = isPluginEngineEffort(candidate.effort) ? candidate.effort : undefined;
  const deviceId =
    typeof candidate.deviceId === 'string' && candidate.deviceId.trim().length > 0 && candidate.deviceId.trim().length <= 256
      ? candidate.deviceId.trim()
      : undefined;
  return {
    providerId,
    modelId,
    ...(permissionMode ? { permissionMode } : {}),
    ...(effort ? { effort } : {}),
    ...(candidate.fastMode === true || candidate.fastMode === 'ultrafast' ? { fastMode: candidate.fastMode } : {}),
    ...(deviceId ? { deviceId } : {}),
  };
}

function selectedAgentKindFromRoute(
  route: CompanionModelRoute | undefined,
): RemoteNewMakerDefaults['selectedAgentKind'] {
  if (route?.harness === 'claude') return 'claude-code';
  if (route?.harness === 'codex' || route?.harness === 'pi') return route.harness;
  return undefined;
}

function selectedAgentDeviceForVendor(
  agentKind: 'claude-code' | 'codex' | 'pi',
  vendor: VendorKey,
): RemoteSelectedAgentDevice | undefined {
  const route = cache?.selectedAppDefaultRoute;
  const deviceId = route?.agentDeviceId;
  const ownerScope = selectedRouteOwner;
  if (!route || route.harness === 'acp' || !deviceId || !ownerScope) return undefined;
  const routeAgentKind: 'claude-code' | 'codex' | 'pi' = route.harness === 'claude' ? 'claude-code' : route.harness;
  if ((routeAgentKind === 'claude-code' ? 'cc' : routeAgentKind) !== vendor) return undefined;
  if (!sanitizeAgentDeviceId(deviceId)) return undefined;
  const tuning = getNewMakerRemoteModelTuning(ownerScope, deviceId, routeAgentKind, route.providerId ?? '', route.model);
  return {
    deviceId,
    providerId: route.providerId,
    model: route.model,
    effort: tuning.effort ?? route.effort,
    fastMode: tuning.fastMode ?? route.fastMode,
  };
}

export function getRemoteNewMakerDefaults(
  agentKind: 'claude-code' | 'codex' | 'pi',
): RemoteNewMakerDefaults {
  const vendor: VendorKey =
    agentKind === 'claude-code' ? 'cc' : agentKind === 'pi' ? 'pi' : 'codex';
  const providerModelMemory = providerMemoryCache ?? undefined;
  const modelChosenByUser = cache?.modelChosenByVendor?.[vendor];
  const selectedAgentKind = selectedAgentKindFromRoute(cache?.selectedAppDefaultRoute ?? cache?.selectedRoute);
  const selectedAgentDevice = selectedAgentDeviceForVendor(agentKind, vendor);
  const selectedModelGroup = cache
    ? sanitizeLocalDraftModelGroupSelection(cache.selectedModelGroup)
    : undefined;
  const rawPluginEngine = cache
    ? sanitizeRemoteSelectedPluginEngine(cache.selectedPluginEngine)
    : undefined;
  const fallbackPluginPermission =
    cache && isPersistablePluginPermissionMode(cache.permissionMode) ? cache.permissionMode : undefined;
  const selectedPluginEngine =
    rawPluginEngine && !rawPluginEngine.permissionMode && fallbackPluginPermission
      ? { ...rawPluginEngine, permissionMode: fallbackPluginPermission }
      : rawPluginEngine;
  const fallbackVendorPermission = cache
    ? resolveRemoteVendorPermissionMode(vendor, cache.permissionMode)
    : undefined;
  const base: RemoteNewMakerDefaults = {
    ...(selectedAgentKind ? { selectedAgentKind } : {}),
    ...(selectedAgentDevice ? { selectedAgentDevice } : {}),
    ...(providerModelMemory ? { providerModelMemory } : {}),
    ...(cache ? { worktreeEnabled: cache.worktreeEnabled === true } : {}),
    ...(cache?.worktreeMode ? { worktreeMode: cache.worktreeMode } : {}),
    ...(cache ? { selectedModelGroup: selectedModelGroup ?? null } : {}),
    ...(cache ? { selectedPluginEngine: selectedPluginEngine ?? null } : {}),
    ...(typeof modelChosenByUser === 'boolean' ? { modelChosenByUser } : {}),
  };
  if (!cache) return base;
  const prefs = cache.lastByVendor[vendor];
  if (!prefs?.model) {
    return fallbackVendorPermission ? { ...base, permissionMode: fallbackVendorPermission } : base;
  }
  const model = prefs.model;
  const memory = providerMemoryCache ?? cache.providerModelMemory;
  const rememberedEffort =
    memory?.[`${agentKind}:*`]?.effortByModel?.[model] ??
    (prefs.providerId ? memory?.[`${agentKind}:${prefs.providerId}`]?.effortByModel?.[model] : undefined);
  return {
    model,
    effort: rememberedEffort ?? prefs.effort ?? cache.effortByModel[model],
    fastMode: (cache.fastModeByModel[model] ?? false),
    permissionMode: resolveRemoteVendorPermissionMode(vendor, prefs.permissionMode) ?? fallbackVendorPermission,
    providerId: prefs.providerId ?? null,
    effortByModel: cache.effortByModel,
    fastModeByModel: cache.fastModeByModel,
    ...base,
  };
}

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

export function getSelectedNewMakerRoute(ownerScope: string): ModelRoute | undefined {
  return selectedRouteOwner === ownerScope ? cache?.selectedRoute : undefined;
}

export function getSelectedAppDefaultRoute(ownerScope: string): CompanionModelRoute | undefined {
  if (selectedRouteOwner !== ownerScope || !cache) return undefined;
  if (cache.selectedAppDefaultRoute) return cache.selectedAppDefaultRoute;
  const plugin = cache.selectedPluginEngine;
  if (plugin && typeof plugin.providerId === 'string' && pluginEngineKeyFromProviderId(plugin.providerId)
    && typeof plugin.modelId === 'string' && plugin.modelId.trim()) {
    const deviceId = typeof plugin.deviceId === 'string' && plugin.deviceId.trim() ? plugin.deviceId.trim() : undefined;
    const modelGroup = cache.selectedModelGroup?.type === 'route' && !cache.selectedModelGroup.deviceId
      ? cache.selectedModelGroup.id
      : undefined;
    return {
      harness: 'acp',
      providerId: plugin.providerId,
      model: plugin.modelId.trim(),
      effort: isPluginEngineEffort(plugin.effort) ? plugin.effort : '',
      fastMode: plugin.fastMode === 'ultrafast' ? 'ultrafast' : plugin.fastMode === true,
      ...(deviceId ? { agentDeviceId: deviceId } : {}),
      ...(modelGroup ? { modelGroup } : {}),
    };
  }
  return cache.selectedRoute;
}

export function getSelectedAppDefaultOverlay(ownerScope: string): AppDefaultModelOverlay {
  if (selectedRouteOwner !== ownerScope || !cache) return EMPTY_APP_DEFAULT_MODEL_OVERLAY;
  if (cache.selectedOverlay) return cache.selectedOverlay;
  const modelGroupId = cache.selectedModelGroup?.id
    ?? cache.selectedAppDefaultRoute?.modelGroup
    ?? cache.selectedRoute?.modelGroup
    ?? null;
  return modelGroupId ? { modelGroupId, pluginModel: null } : EMPTY_APP_DEFAULT_MODEL_OVERLAY;
}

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

export function getSelectedAppDefaultRouteWithRemoteTuning(ownerScope: string): CompanionModelRoute | undefined {
  const route = getSelectedAppDefaultRoute(ownerScope);
  if (!route?.agentDeviceId || route.harness === 'acp') return route;
  const agent = route.harness === 'claude' ? 'claude-code' : route.harness;
  return { ...route, ...getNewMakerRemoteModelTuning(ownerScope, route.agentDeviceId, agent, route.providerId ?? '', route.model) };
}

export function getSelectedNewMakerPluginEngine(ownerScope: string): NewTaskPluginEngineSelection | undefined {
  return selectedRouteOwner === ownerScope ? cache?.selectedPluginEngine : undefined;
}

export function getSelectedNewMakerPermissionMode(ownerScope: string): string | undefined {
  return selectedRouteOwner === ownerScope && isPluginEnginePermissionModeId(cache?.permissionMode)
    ? cache.permissionMode
    : undefined;
}

export function getSelectedNewMakerModelGroup(ownerScope: string): ModelGroupSelection | undefined {
  return selectedRouteOwner === ownerScope ? cache?.selectedModelGroup : undefined;
}

export function getGroupAssistantPluginSelection(ownerScope: string) {
  const route = getSelectedAppDefaultRoute(ownerScope);
  const selection = getSelectedNewMakerPluginEngine(ownerScope) ?? (route?.harness === 'acp' ? {
    providerId: route.providerId,
    modelId: route.model,
    effort: route.effort,
    fastMode: route.fastMode,
    permissionMode: getSelectedNewMakerPermissionMode(ownerScope),
    deviceId: route.agentDeviceId ?? undefined,
  } : undefined);
  if (selection === undefined) return undefined;
  if (!selection || typeof selection.providerId !== 'string' || !pluginEngineKeyFromProviderId(selection.providerId)
    || typeof selection.modelId !== 'string' || !selection.modelId.trim()) {
    throw new Error('Invalid plugin engine selection');
  }
  const agentDeviceId = sanitizeAgentDeviceId(selection.deviceId);
  if (selection.deviceId !== undefined && !agentDeviceId) throw new Error('Invalid plugin engine device selection');
  return { providerId: selection.providerId, model: selection.modelId,
    effort: typeof selection.effort === 'string' ? selection.effort : '',
    fastMode: selection.fastMode === 'ultrafast' ? 'ultrafast' as const : selection.fastMode === true,
    permissionMode: isPluginEnginePermissionModeId(selection.permissionMode) ? selection.permissionMode : undefined,
    ...(agentDeviceId ? { agentDeviceId } : {}) };
}

export function getNewMakerModelTuning(ownerScope: string, agent: 'claude-code' | 'codex' | 'pi',
  providerId: string, model: string): { effort?: string; fastMode?: boolean | 'ultrafast' } {
  if (selectedRouteOwner !== ownerScope || !cache) return {};
  const memory = cache.providerModelMemory;
  const preset = memory?.[`${agent}:*`];
  const provider = memory?.[`${agent}:${providerId}`];
  const effort = preset?.effortByModel?.[model] ?? provider?.effortByModel?.[model] ?? cache.effortByModel[model];
  const fastMode = preset?.fastByModel?.[model] ?? provider?.fastByModel?.[model] ?? cache.fastModeByModel[model];
  return { ...(typeof effort === 'string' ? { effort } : {}),
    ...((typeof fastMode === 'boolean' || fastMode === 'ultrafast') ? { fastMode } : {}) };
}

export function getWorkerRolesMirror(owner: DataOwnerPushStamp): OrcaWorkerRoles | null {
  const stamp = workerCreationPrefsCache?.ownerStamp;
  return stamp?.dataOwnerId === owner.dataOwnerId && stamp?.ownerGeneration === owner.ownerGeneration
    ? workerCreationPrefsCache?.roles ?? null
    : null;
}

export function getWorkerCreationSelection(owner: DataOwnerPushStamp): WorkerCreationSelection | null {
  const stamp = workerCreationPrefsCache?.ownerStamp;
  return stamp?.dataOwnerId === owner.dataOwnerId && stamp?.ownerGeneration === owner.ownerGeneration
    ? normalizeWorkerCreationSelection(workerCreationPrefsCache?.selection) : null;
}
