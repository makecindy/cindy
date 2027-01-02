import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { requireObject, requireString, throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  getRemoteNewMakerDefaults,
  getRemoteNewMakerDefaultsByVendor,
  getNewTaskDraftSelection,
  sanitizeRemoteSelectedPluginEngine,
  setNewMakerDraftCache,
  setProviderModelMemoryCache,
  type NewMakerDraftSnapshot,
  type ProviderModelMemorySnapshot,
} from '../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { normalizeBotModelChain } from '../../../desktop/src/shared/botModelChain.js';
import {
  isExpandedModelGroupId,
  sanitizeLocalDraftModelGroupSelection,
  sanitizeModelGroupSelection,
} from '../../../desktop/src/shared/modelGroups.js';
import { normalizeCompanionModelRoute } from '@cindy/maker-shared/model-route';
import type { AppDefaultModelOverlay } from '../../../desktop/src/shared/appDefaultModelSelection.js';
import {
  isPluginEngineEffort,
  isPluginEnginePermissionModeId,
  pluginEngineKeyFromProviderId,
} from '../../../desktop/src/shared/pluginEngines.js';
import {
  isSharedPermissionMode,
  resolvePermissionModeForOptions,
  type SharedPermissionMode,
} from '@cindy/maker-shared/permission-mode';
import { ownerScopedPath, isOwnerBoundaryPending } from '../../../desktop/src/main/ownerContext.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { createAsyncJsonSettings } from './async-json-settings.js';
import {
  mergeWindowNewMakerDefaults,
  type HostNewMakerDraftRecord,
} from './windowPreferencesMigrationCore.js';

const emptySnapshot = (): HostNewMakerDraftRecord => ({
  worktreeEnabled: true,
  worktreeMode: 'on-demand',
  lastByVendor: {},
  fastModeByModel: {},
  effortByModel: {},
  providerModelMemory: {},
  agentDeviceModelMemory: {},
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every(item => typeof item === 'string');
}

function isFastRecord(value: unknown): value is Record<string, boolean | 'ultrafast'> {
  return isRecord(value) && Object.values(value).every(item => typeof item === 'boolean' || item === 'ultrafast');
}

function isBooleanRecord(value: unknown): value is Record<string, boolean> {
  return isRecord(value) && Object.values(value).every(item => typeof item === 'boolean');
}

const BUILTIN_VENDOR_PERMISSION_MODES: Record<'cc' | 'codex' | 'pi', readonly string[]> = {
  cc: ['ask', 'default', 'acceptEdits', 'auto', 'bypassPermissions'],
  codex: ['ask', 'default', 'auto', 'bypassPermissions'],
  pi: ['ask', 'default', 'auto', 'bypassPermissions'],
};

function isPersistableDraftPermissionMode(value: unknown): value is SharedPermissionMode {
  return isSharedPermissionMode(value) && value !== 'plan';
}

function resolveVendorPermissionMode(vendor: 'cc' | 'codex' | 'pi', mode: SharedPermissionMode): string {
  return resolvePermissionModeForOptions(mode, BUILTIN_VENDOR_PERMISSION_MODES[vendor], 'ask');
}

function applyPermissionModeToSnapshot(next: NewMakerDraftSnapshot, mode: SharedPermissionMode): void {
  next.permissionMode = mode;
  const nextLastByVendor = { ...next.lastByVendor };
  for (const vendor of ['cc', 'codex', 'pi'] as const) {
    const existing = nextLastByVendor[vendor];
    if (!existing) continue;
    nextLastByVendor[vendor] = {
      ...existing,
      permissionMode: resolveVendorPermissionMode(vendor, mode),
    };
  }
  next.lastByVendor = nextLastByVendor;
  if (next.selectedPluginEngine) {
    const pluginPermission = isPluginEnginePermissionModeId(mode) && mode !== 'plan' ? mode : undefined;
    next.selectedPluginEngine = {
      providerId: next.selectedPluginEngine.providerId,
      modelId: next.selectedPluginEngine.modelId,
      ...(pluginPermission ? { permissionMode: pluginPermission } : {}),
      ...(next.selectedPluginEngine.effort ? { effort: next.selectedPluginEngine.effort } : {}),
      ...(next.selectedPluginEngine.fastMode ? { fastMode: next.selectedPluginEngine.fastMode } : {}),
      ...(next.selectedPluginEngine.deviceId ? { deviceId: next.selectedPluginEngine.deviceId } : {}),
    };
  }
}

function normalizeBuiltInRoute(raw: unknown): NewMakerDraftSnapshot['selectedRoute'] {
  const route = normalizeBotModelChain([raw])[0];
  return route && (route.harness === 'claude' || route.harness === 'codex' || route.harness === 'pi')
    ? route
    : undefined;
}

function normalizeProviderMemory(raw: unknown): ProviderModelMemorySnapshot {
  const out: ProviderModelMemorySnapshot = {};
  if (!isRecord(raw)) return out;
  for (const [key, entry] of Object.entries(raw)) {
    if (!isRecord(entry) || !isStringRecord(entry.effortByModel) || !isFastRecord(entry.fastByModel) ||
      (entry.thinkingByModel !== undefined && !isBooleanRecord(entry.thinkingByModel))) continue;
    out[key] = {
      effortByModel: entry.effortByModel,
      fastByModel: entry.fastByModel,
      ...(entry.thinkingByModel !== undefined ? { thinkingByModel: entry.thinkingByModel } : {}),
    };
  }
  return out;
}

function normalizeOverlay(raw: unknown): AppDefaultModelOverlay | undefined {
  if (!isRecord(raw)) return undefined;
  const rawPluginModel = isRecord(raw.pluginModel) ? raw.pluginModel : null;
  const modelGroupId = typeof raw.modelGroupId === 'string' && raw.modelGroupId.trim()
    && raw.modelGroupId.trim().length <= 64 ? raw.modelGroupId.trim() : null;
  const pluginModel = rawPluginModel && typeof rawPluginModel.pluginId === 'string' && rawPluginModel.pluginId.trim()
    && typeof rawPluginModel.modelId === 'string' && rawPluginModel.modelId.trim()
    ? { pluginId: rawPluginModel.pluginId.trim(), modelId: rawPluginModel.modelId.trim() } : null;
  return { modelGroupId, pluginModel };
}

function normalizeSnapshot(raw: unknown): HostNewMakerDraftRecord {
  if (!isRecord(raw)) return emptySnapshot();
  const lastByVendor: NewMakerDraftSnapshot['lastByVendor'] = {};
  if (isRecord(raw.lastByVendor)) {
    for (const vendor of ['cc', 'codex', 'pi'] as const) {
      const prefs = raw.lastByVendor[vendor];
      if (!isRecord(prefs)) continue;
      const vendorPermission = isPersistableDraftPermissionMode(prefs.permissionMode)
        ? resolveVendorPermissionMode(vendor, prefs.permissionMode)
        : undefined;
      lastByVendor[vendor] = {
        ...(typeof prefs.model === 'string' ? { model: prefs.model } : {}),
        ...(typeof prefs.effort === 'string' ? { effort: prefs.effort } : {}),
        ...(vendorPermission ? { permissionMode: vendorPermission } : {}),
        ...(prefs.providerId === null || typeof prefs.providerId === 'string' ? { providerId: prefs.providerId } : {}),
      };
    }
  }
  const providerModelMemory = normalizeProviderMemory(raw.providerModelMemory);
  const agentDeviceModelMemory: Record<string, ProviderModelMemorySnapshot> = {};
  if (isRecord(raw.agentDeviceModelMemory)) {
    for (const [deviceId, entry] of Object.entries(raw.agentDeviceModelMemory)) {
      const parsed = normalizeProviderMemory(entry);
      if (Object.keys(parsed).length > 0) agentDeviceModelMemory[deviceId] = parsed;
    }
  }
  const selectedRoute = normalizeBuiltInRoute(raw.selectedRoute);
  const selectedAppDefaultRoute = normalizeCompanionModelRoute(raw.selectedAppDefaultRoute);
  const selectedOverlay = normalizeOverlay(raw.selectedOverlay);
  const selectedModelGroup = sanitizeModelGroupSelection(raw.selectedModelGroup);
  const selectedPluginEngine = sanitizeRemoteSelectedPluginEngine(raw.selectedPluginEngine);
  const permissionMode = isPersistableDraftPermissionMode(raw.permissionMode) ? raw.permissionMode : undefined;
  return {
    ...(selectedRoute ? { selectedRoute } : {}),
    ...(selectedAppDefaultRoute ? { selectedAppDefaultRoute } : {}),
    ...(selectedOverlay ? { selectedOverlay } : {}),
    ...(selectedModelGroup ? { selectedModelGroup } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(selectedPluginEngine ? { selectedPluginEngine } : {}),
    lastByVendor,
    ...(isBooleanRecord(raw.modelChosenByVendor) ? { modelChosenByVendor: raw.modelChosenByVendor } : {}),
    fastModeByModel: isFastRecord(raw.fastModeByModel) ? raw.fastModeByModel : {},
    effortByModel: isStringRecord(raw.effortByModel) ? raw.effortByModel : {},
    providerModelMemory,
    agentDeviceModelMemory,
    worktreeEnabled: raw.worktreeEnabled === undefined || raw.worktreeEnabled === true,
    ...(raw.worktreeEnabled === undefined || (raw.worktreeEnabled === true && raw.worktreeMode === 'on-demand')
      ? { worktreeMode: 'on-demand' as const } : {}),
    ...(raw.worktreeCustomized === true ? { worktreeCustomized: true as const } : {}),
    ...(raw.windowImported === true ? { windowImported: true as const } : {}),
  };
}

const store = createAsyncJsonSettings<HostNewMakerDraftRecord>({
  filePath: () => ownerScopedPath('host-new-maker-defaults.json'),
  defaults: emptySnapshot,
  normalize: normalizeSnapshot,
  log: createLogger('host-draft-preferences'),
  label: 'Host New Maker draft preferences',
});

let loaded: { scope: string; snapshot: HostNewMakerDraftRecord } | null = null;

function currentScope(): string {
  if (isOwnerBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'Host account is changing');
  return activeOwnerScopeKey();
}

function assertScope(scope: string): void {
  if (currentScope() !== scope) throwIpcError('PRECONDITION_FAILED', 'Host account changed');
}

function adopt(scope: string, snapshot: HostNewMakerDraftRecord): void {
  loaded = { scope, snapshot };
  setProviderModelMemoryCache(snapshot.providerModelMemory ?? {});
  setNewMakerDraftCache(snapshot, scope);
}

async function loadSnapshot(): Promise<void> {
  const scope = currentScope();
  if (loaded?.scope === scope) return;
  const snapshot = await store.read();
  assertScope(scope);
  if (loaded?.scope !== scope) adopt(scope, snapshot);
}

export async function getHostNewMakerDefaults(agent: 'claude-code' | 'codex' | 'pi') {
  await loadSnapshot();
  return getRemoteNewMakerDefaults(agent);
}

export async function getHostNewMakerDefaultsByVendor() {
  await loadSnapshot();
  return getRemoteNewMakerDefaultsByVendor();
}

export async function getHostNewTaskDraftSelection(agent: 'claude-code' | 'codex' | 'pi') {
  await loadSnapshot();
  return getNewTaskDraftSelection(currentScope(), agent);
}

export interface HostWindowDefaultsSnapshot {
  selectedRoute: NewMakerDraftSnapshot['selectedRoute'] | null;
  selectedAppDefaultRoute: NewMakerDraftSnapshot['selectedAppDefaultRoute'] | null;
  selectedOverlay: NonNullable<NewMakerDraftSnapshot['selectedOverlay']>;
  selectedModelGroup: NewMakerDraftSnapshot['selectedModelGroup'] | null;
  permissionMode: string | null;
  selectedPluginEngine: NewMakerDraftSnapshot['selectedPluginEngine'] | null;
  lastByVendor: NewMakerDraftSnapshot['lastByVendor'];
  modelChosenByVendor: NonNullable<NewMakerDraftSnapshot['modelChosenByVendor']>;
  fastModeByModel: NewMakerDraftSnapshot['fastModeByModel'];
  effortByModel: NewMakerDraftSnapshot['effortByModel'];
  providerModelMemory: NonNullable<NewMakerDraftSnapshot['providerModelMemory']>;
  agentDeviceModelMemory: NonNullable<NewMakerDraftSnapshot['agentDeviceModelMemory']>;
  worktreeEnabled: boolean;
  worktreeMode: NewMakerDraftSnapshot['worktreeMode'] | null;
  worktreeCustomized: boolean;
  windowImported: boolean;
}

function toWindowDefaultsSnapshot(record: HostNewMakerDraftRecord): HostWindowDefaultsSnapshot {
  return structuredClone({
    selectedRoute: record.selectedRoute ?? null,
    selectedAppDefaultRoute: record.selectedAppDefaultRoute ?? null,
    selectedOverlay: record.selectedOverlay ?? { modelGroupId: null, pluginModel: null },
    selectedModelGroup: record.selectedModelGroup ?? null,
    permissionMode: record.permissionMode ?? null,
    selectedPluginEngine: record.selectedPluginEngine ?? null,
    lastByVendor: record.lastByVendor ?? {},
    modelChosenByVendor: record.modelChosenByVendor ?? {},
    fastModeByModel: record.fastModeByModel ?? {},
    effortByModel: record.effortByModel ?? {},
    providerModelMemory: record.providerModelMemory ?? {},
    agentDeviceModelMemory: record.agentDeviceModelMemory ?? {},
    worktreeEnabled: record.worktreeEnabled !== false,
    worktreeMode: record.worktreeMode ?? null,
    worktreeCustomized: record.worktreeCustomized === true,
    windowImported: record.windowImported === true,
  });
}

export async function getHostNewMakerDraftSnapshot(): Promise<HostWindowDefaultsSnapshot> {
  const scope = currentScope();
  await loadSnapshot();
  assertScope(scope);
  return toWindowDefaultsSnapshot(loaded!.snapshot);
}

let updates = Promise.resolve();
function serializeDraftUpdate<T>(work: () => Promise<T>): Promise<T> {
  const run = updates.then(work);
  updates = run.then(() => undefined, () => undefined);
  return run;
}

export function syncHostProviderModelMemory(raw: unknown, assertWrite: () => void, assertReply: () => void,
  publish: (defaults: ReturnType<typeof getRemoteNewMakerDefaultsByVendor>) => void): Promise<void> {
  assertWrite();
  const scope = currentScope();
  if (!isRecord(raw) || Object.values(raw).some(entry => !isRecord(entry) ||
      !isStringRecord(entry.effortByModel) || !isFastRecord(entry.fastByModel) ||
      (entry.thinkingByModel !== undefined && !isBooleanRecord(entry.thinkingByModel)))) {
    throwIpcError('INVALID_PARAMS', 'Invalid provider model memory');
  }
  const memory = structuredClone(raw) as ProviderModelMemorySnapshot;
  return serializeDraftUpdate(async () => {
    assertWrite();
    assertScope(scope);
    await loadSnapshot();
    assertWrite();
    assertScope(scope);
    if (loaded?.scope !== scope) throwIpcError('OWNER_CHANGED', 'Draft owner changed');
    adopt(scope, { ...loaded.snapshot, providerModelMemory: memory });
    assertReply();
    publish(getRemoteNewMakerDefaultsByVendor());
  });
}

function mutate(change: (next: HostNewMakerDraftRecord) => void, assertWritable?: () => void): Promise<void> {
  const scope = currentScope();
  return serializeDraftUpdate(async () => {
    assertScope(scope);
    assertWritable?.();
    await updateStoredDraft(scope, change, assertWritable);
  });
}

async function updateStoredDraft(
  scope: string,
  change: (next: HostNewMakerDraftRecord) => void,
  assertWritable?: () => void,
): Promise<void> {
  const next = await store.update(current => {
    assertScope(scope);
    assertWritable?.();
    const base = loaded?.scope === scope ? loaded.snapshot : current;
    const copy = structuredClone(base);
    change(copy);
    return { next: copy, result: copy };
  }, assertWritable);
  assertScope(scope);
  adopt(scope, next);
}

export async function importHostNewMakerDefaultsFromWindow(
  rawWindowSnapshot: unknown,
  assertWritable?: () => void,
): Promise<{ snapshot: HostWindowDefaultsSnapshot; changed: boolean }> {
  if (!isRecord(rawWindowSnapshot)) {
    throwIpcError('INVALID_PARAMS', 'Window new-maker defaults must be an object');
  }
  const scope = currentScope();
  const normalizedWindow = normalizeSnapshot(rawWindowSnapshot);
  return serializeDraftUpdate(async () => {
    assertScope(scope);
    await loadSnapshot();
    assertScope(scope);
    if (loaded?.scope === scope && loaded.snapshot.windowImported) {
      return { snapshot: toWindowDefaultsSnapshot(loaded.snapshot), changed: false };
    }
    assertWritable?.();
    const outcome = await store.update(current => {
      assertScope(scope);
      assertWritable?.();
      const base = loaded?.scope === scope ? loaded.snapshot : current;
      const merged = mergeWindowNewMakerDefaults(base, normalizedWindow);
      return { next: merged.next, result: merged };
    }, assertWritable);
    assertScope(scope);
    adopt(scope, outcome.next);
    return { snapshot: toWindowDefaultsSnapshot(outcome.next), changed: outcome.changed };
  });
}

export async function syncHostNewMakerDefaultsFromWindow(
  rawWindowSnapshot: unknown,
  assertWritable?: () => void,
): Promise<HostWindowDefaultsSnapshot> {
  if (!isRecord(rawWindowSnapshot)) {
    throwIpcError('INVALID_PARAMS', 'Window new-maker defaults must be an object');
  }
  const scope = currentScope();
  const normalizedWindow = normalizeSnapshot(rawWindowSnapshot);
  assertWritable?.();
  return serializeDraftUpdate(async () => {
    assertScope(scope);
    assertWritable?.();
    const next = await store.update(current => {
      assertScope(scope);
      assertWritable?.();
      const base = loaded?.scope === scope ? loaded.snapshot : current;
      if (!base.windowImported) {
        const merged = mergeWindowNewMakerDefaults(base, normalizedWindow);
        return { next: merged.next, result: merged.next };
      }
      const explicitWorktree = normalizedWindow.worktreeCustomized === true
        || base.worktreeCustomized === true
        || normalizedWindow.worktreeEnabled === false
        || (normalizedWindow.worktreeEnabled === true && normalizedWindow.worktreeMode !== 'on-demand');
      const updated: HostNewMakerDraftRecord = {
        ...normalizedWindow,
        windowImported: true,
        ...(explicitWorktree ? { worktreeCustomized: true as const } : {}),
      };
      return { next: updated, result: updated };
    }, assertWritable);
    assertScope(scope);
    adopt(scope, next);
    return toWindowDefaultsSnapshot(next);
  });
}

function requireAgent(value: unknown): 'claude-code' | 'codex' | 'pi' {
  const agent = requireString(value, 'agent');
  if (agent !== 'claude-code' && agent !== 'codex' && agent !== 'pi') {
    throwIpcError('INVALID_PARAMS', 'agent must be claude-code|codex|pi');
  }
  return agent;
}

export async function applyHostNewMakerDraftPref(raw: unknown, assertWritable?: () => void) {
  const pref = requireObject(raw);
  if (pref.agentDeviceId !== undefined) {
    throwIpcError('INVALID_PARAMS', 'agentDeviceId requires a desktop draft');
  }
  const hasModelGroup = 'modelGroup' in pref && pref.modelGroup !== undefined;
  let modelGroup: { type: 'route'; id: string } | null | undefined;
  if (hasModelGroup) {
    if (pref.active !== true || pref.taskProviderId !== undefined) {
      throwIpcError('INVALID_PARAMS', 'modelGroup requires active draft without taskProviderId');
    }
    if (pref.modelGroup === null) {
      modelGroup = null;
    } else {
      const valid = sanitizeLocalDraftModelGroupSelection(pref.modelGroup);
      if (!valid) {
        throwIpcError('INVALID_PARAMS', 'modelGroup must be null or a local route selection');
      }
      modelGroup = valid;
    }
  }
  const hasPermissionMode = 'permissionMode' in pref && pref.permissionMode !== undefined;
  let permissionMode: SharedPermissionMode | undefined;
  if (hasPermissionMode) {
    if (pref.active !== true || pref.taskProviderId !== undefined) {
      throwIpcError('INVALID_PARAMS', 'permissionMode requires active draft without taskProviderId');
    }
    if (!isPersistableDraftPermissionMode(pref.permissionMode)) {
      throwIpcError('INVALID_PARAMS', 'permissionMode must be a valid new-task permission mode');
    }
    permissionMode = pref.permissionMode;
  }
  if (pref.agent === undefined && pref.modelId === undefined && (hasModelGroup || hasPermissionMode)) {
    await mutate(next => {
      if (hasModelGroup) {
        if (modelGroup === null) {
          delete next.selectedModelGroup;
          if (next.selectedOverlay) next.selectedOverlay = { ...next.selectedOverlay, modelGroupId: null };
          if (next.selectedAppDefaultRoute?.modelGroup) {
            const { modelGroup: _mg, ...rest } = next.selectedAppDefaultRoute;
            next.selectedAppDefaultRoute = rest;
          }
        } else if (modelGroup) {
          next.selectedModelGroup = modelGroup;
          next.selectedOverlay = { modelGroupId: modelGroup.id, pluginModel: null };
          if (!isExpandedModelGroupId(modelGroup.id)) {
            delete next.selectedPluginEngine;
            if (next.selectedAppDefaultRoute?.harness === 'acp') {
              let fallback = next.selectedRoute;
              if (!fallback) {
                const ordered: Array<'cc' | 'codex' | 'pi'> = ['cc', 'codex', 'pi'];
                const chosenVendor = ordered.find(v => next.modelChosenByVendor?.[v] && next.lastByVendor[v]?.model)
                  ?? ordered.find(v => next.lastByVendor[v]?.model);
                const prefs = chosenVendor ? next.lastByVendor[chosenVendor] : undefined;
                if (chosenVendor && prefs?.model) {
                  fallback = normalizeBuiltInRoute({
                    harness: chosenVendor === 'cc' ? 'claude' : chosenVendor,
                    model: prefs.model,
                    providerId: prefs.providerId ?? null,
                    effort: prefs.effort,
                    fastMode: next.fastModeByModel[prefs.model],
                  });
                  if (fallback) next.selectedRoute = fallback;
                }
              }
              if (fallback) next.selectedAppDefaultRoute = { ...fallback, modelGroup: modelGroup.id };
              else delete next.selectedAppDefaultRoute;
            }
          }
          if (next.selectedAppDefaultRoute) {
            next.selectedAppDefaultRoute = { ...next.selectedAppDefaultRoute, modelGroup: modelGroup.id };
          }
        }
      }
      if (permissionMode) applyPermissionModeToSnapshot(next, permissionMode);
    }, assertWritable);
    return getHostNewMakerDefaults('claude-code');
  }
  if (pref.agent === 'acp') {
    if (pref.active !== true || pref.taskProviderId !== undefined) {
      throwIpcError('INVALID_PARAMS', 'acp requires active draft without taskProviderId');
    }
    const providerId = requireString(pref.providerId, 'providerId').trim();
    if (!pluginEngineKeyFromProviderId(providerId)) {
      throwIpcError('INVALID_PARAMS', 'acp requires a valid plugin engine providerId');
    }
    const modelId = requireString(pref.modelId, 'modelId').trim();
    if (!modelId) throwIpcError('INVALID_PARAMS', 'modelId required');
    let effort: string | undefined;
    if (pref.effort !== undefined) {
      const rawEffort = requireString(pref.effort, 'effort');
      if (!isPluginEngineEffort(rawEffort)) {
        throwIpcError('INVALID_PARAMS', 'effort must be a valid plugin engine effort');
      }
      effort = rawEffort;
    }
    if (pref.fast !== undefined && typeof pref.fast !== 'boolean' && pref.fast !== 'ultrafast') {
      throwIpcError('INVALID_PARAMS', 'fast must be boolean or ultrafast');
    }
    const fast: boolean | 'ultrafast' | undefined = pref.fast;
    let deviceId: string | undefined;
    if (pref.deviceId !== undefined) {
      const rawDeviceId = requireString(pref.deviceId, 'deviceId').trim();
      if (!rawDeviceId || rawDeviceId.length > 256) {
        throwIpcError('INVALID_PARAMS', 'deviceId must be a non-empty string of at most 256 chars');
      }
      deviceId = rawDeviceId;
    }
    await mutate(next => {
      const previous = next.selectedPluginEngine;
      const sameEngineModel =
        previous?.providerId === providerId &&
        previous.modelId === modelId &&
        (previous.deviceId ?? undefined) === deviceId;
      const resolvedEffort = effort ?? (sameEngineModel ? previous?.effort : undefined);
      const resolvedFast = fast ?? (sameEngineModel ? previous?.fastMode : undefined);
      const carriedPermission = permissionMode ?? previous?.permissionMode ?? next.permissionMode;
      next.selectedPluginEngine = {
        providerId,
        modelId,
        ...(isPluginEnginePermissionModeId(carriedPermission) && carriedPermission !== 'plan'
          ? { permissionMode: carriedPermission }
          : {}),
        ...(isPluginEngineEffort(resolvedEffort) ? { effort: resolvedEffort } : {}),
        ...(resolvedFast ? { fastMode: resolvedFast } : {}),
        ...(deviceId ? { deviceId } : {}),
      };
      if (hasModelGroup && modelGroup && isExpandedModelGroupId(modelGroup.id)) {
        next.selectedModelGroup = modelGroup;
        next.selectedOverlay = { modelGroupId: modelGroup.id, pluginModel: null };
      } else {
        delete next.selectedModelGroup;
        next.selectedOverlay = { modelGroupId: null, pluginModel: null };
      }
      const nextAcpRoute = normalizeCompanionModelRoute({
        harness: 'acp',
        providerId,
        model: modelId,
        ...(deviceId ? { agentDeviceId: deviceId } : {}),
        ...(isPluginEngineEffort(resolvedEffort) ? { effort: resolvedEffort } : {}),
        fastMode: resolvedFast ?? false,
        ...(next.selectedModelGroup?.id ? { modelGroup: next.selectedModelGroup.id } : {}),
      });
      if (nextAcpRoute) next.selectedAppDefaultRoute = nextAcpRoute;
      else delete next.selectedAppDefaultRoute;
      if (permissionMode) applyPermissionModeToSnapshot(next, permissionMode);
    }, assertWritable);
    return getHostNewMakerDefaults('claude-code');
  }
  const agent = requireAgent(pref.agent);
  if (pref.providerId !== undefined && typeof pref.providerId !== 'string') {
    throwIpcError('INVALID_PARAMS', 'providerId must be string');
  }
  const rawProviderId = pref.providerId === undefined ? undefined : pref.providerId.trim();
  if (pref.active !== true && !rawProviderId) throwIpcError('INVALID_PARAMS', 'providerId required');
  const hasExplicitProviderId = rawProviderId !== undefined;
  const explicitProviderId = rawProviderId ? rawProviderId : null;
  const providerId = rawProviderId || undefined;
  const modelId = requireString(pref.modelId, 'modelId');
  if (!modelId) throwIpcError('INVALID_PARAMS', 'modelId required');
  if (pref.effort !== undefined) requireString(pref.effort, 'effort');
  if (pref.fast !== undefined && typeof pref.fast !== 'boolean' && pref.fast !== 'ultrafast') {
    throwIpcError('INVALID_PARAMS', 'fast must be boolean or ultrafast');
  }
  if (pref.thinking !== undefined && typeof pref.thinking !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'thinking must be boolean');
  }
  if (pref.markModelChoice !== undefined && typeof pref.markModelChoice !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'markModelChoice must be boolean');
  }
  if (pref.selectDraftAgent !== undefined && typeof pref.selectDraftAgent !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'selectDraftAgent must be boolean');
  }
  const taskProviderId = pref.taskProviderId === undefined
    ? undefined
    : requireString(pref.taskProviderId, 'taskProviderId');
  const effort = typeof pref.effort === 'string' ? pref.effort : undefined;

  await mutate(next => {
    const vendor = agent === 'claude-code' ? 'cc' : agent;
    if (pref.active === true && !taskProviderId) {
      const previous = next.lastByVendor[vendor] ?? {};
      const marks = pref.markModelChoice !== false;
      const alreadyChosen = next.modelChosenByVendor?.[vendor] === true;
      const keepsChoice = !marks && alreadyChosen;
      const keepsEffort = keepsChoice && modelId !== previous.model;
      const sameModel = modelId === previous.model;
      const nextVendorProviderId = hasExplicitProviderId
        ? explicitProviderId
        : (sameModel ? (previous.providerId ?? null) : null);
      const inheritedPermission =
        previous.permissionMode === undefined && isPersistableDraftPermissionMode(next.permissionMode)
          ? resolveVendorPermissionMode(vendor, next.permissionMode)
          : undefined;
      next.lastByVendor = {
        ...next.lastByVendor,
        [vendor]: {
          ...previous,
          ...(keepsChoice ? {} : { model: modelId, providerId: nextVendorProviderId }),
          effort: effort !== undefined && !keepsEffort ? effort : previous.effort,
          ...(inheritedPermission ? { permissionMode: inheritedPermission } : {}),
        },
      };
      if (marks) next.modelChosenByVendor = { ...next.modelChosenByVendor, [vendor]: true };
    } else if (pref.markModelChoice === true && !taskProviderId) {
      next.modelChosenByVendor = { ...next.modelChosenByVendor, [vendor]: true };
    }

    if (effort !== undefined) next.effortByModel = { ...next.effortByModel, [modelId]: effort };
    if (pref.fast !== undefined) next.fastModeByModel = { ...next.fastModeByModel, [modelId]: pref.fast as boolean | 'ultrafast' };

    const memory = { ...(next.providerModelMemory ?? {}) };
    const memoryKeys = [`${agent}:*`];
    if (providerId) memoryKeys.push(`${agent}:${providerId}`);
    for (const key of memoryKeys) {
      const previous = memory[key] ?? { effortByModel: {}, fastByModel: {}, thinkingByModel: {} };
      memory[key] = {
        effortByModel: effort !== undefined ? { ...previous.effortByModel, [modelId]: effort } : previous.effortByModel,
        fastByModel: pref.fast !== undefined
          ? { ...previous.fastByModel, [modelId]: pref.fast as boolean | 'ultrafast' }
          : previous.fastByModel,
        thinkingByModel: pref.thinking !== undefined
          ? { ...previous.thinkingByModel, [modelId]: pref.thinking as boolean }
          : previous.thinkingByModel,
      };
    }
    next.providerModelMemory = memory;

    const harness = agent === 'claude-code' ? 'claude' : agent;
    if (pref.selectDraftAgent === true && pref.active === true && pref.markModelChoice === true && !taskProviderId) {
      next.selectedRoute = normalizeBuiltInRoute({
        harness,
        model: modelId,
        providerId: explicitProviderId,
        effort,
        fastMode: pref.fast,
      });
      delete next.selectedPluginEngine;
      if (next.selectedOverlay) {
        next.selectedOverlay = { ...next.selectedOverlay, pluginModel: null };
      }
      if (next.selectedRoute) {
        next.selectedAppDefaultRoute = {
          ...next.selectedRoute,
          ...(next.selectedModelGroup?.id ? { modelGroup: next.selectedModelGroup.id } : {}),
        };
      } else {
        delete next.selectedAppDefaultRoute;
      }
    } else if (pref.active === true && pref.markModelChoice !== false && !taskProviderId
      && !next.selectedPluginEngine
      && !next.selectedAppDefaultRoute?.agentDeviceId
      && next.selectedAppDefaultRoute?.harness !== 'acp'
      && next.selectedRoute?.harness === harness
      && (!next.selectedAppDefaultRoute || next.selectedAppDefaultRoute.harness === harness)) {
      const routeSameModel = modelId === next.selectedRoute.model;
      const routeProviderId = hasExplicitProviderId
        ? explicitProviderId
        : (routeSameModel ? (next.selectedRoute.providerId ?? null) : null);
      const nextEffort = effort !== undefined
        ? effort
        : (routeSameModel ? next.selectedRoute.effort : next.effortByModel[modelId]);
      const nextFast = pref.fast !== undefined
        ? pref.fast
        : (routeSameModel ? next.selectedRoute.fastMode : next.fastModeByModel[modelId]);
      const nextRoute = normalizeBuiltInRoute({
        harness,
        model: modelId,
        providerId: routeProviderId,
        ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
        ...(nextFast !== undefined ? { fastMode: nextFast } : {}),
      });
      if (nextRoute) {
        const modelOrProviderChanged = !routeSameModel
          || (nextRoute.providerId ?? null) !== (next.selectedRoute.providerId ?? null);
        next.selectedRoute = nextRoute;
        if (modelOrProviderChanged && next.selectedOverlay) {
          next.selectedOverlay = { ...next.selectedOverlay, pluginModel: null };
        }
        if (next.selectedAppDefaultRoute) {
          next.selectedAppDefaultRoute = {
            ...nextRoute,
            ...(next.selectedAppDefaultRoute.modelGroup ? { modelGroup: next.selectedAppDefaultRoute.modelGroup } : {}),
          };
        }
      }
    } else if (pref.active === true && !taskProviderId && (effort !== undefined || pref.fast !== undefined)
      && next.selectedRoute?.harness === harness
      && next.selectedRoute.model === modelId) {
      next.selectedRoute = normalizeBuiltInRoute({
        ...next.selectedRoute,
        ...(effort !== undefined ? { effort } : {}),
        ...(pref.fast !== undefined ? { fastMode: pref.fast } : {}),
      });
      if (next.selectedRoute && next.selectedAppDefaultRoute && !next.selectedAppDefaultRoute.agentDeviceId
        && next.selectedAppDefaultRoute.harness === next.selectedRoute.harness
        && next.selectedAppDefaultRoute.model === next.selectedRoute.model) {
        next.selectedAppDefaultRoute = {
          ...next.selectedRoute,
          ...(next.selectedAppDefaultRoute.modelGroup ? { modelGroup: next.selectedAppDefaultRoute.modelGroup } : {}),
        };
      }
    }
    if (hasModelGroup) {
      if (modelGroup === null) {
        delete next.selectedModelGroup;
        if (next.selectedOverlay) next.selectedOverlay = { ...next.selectedOverlay, modelGroupId: null };
        if (next.selectedAppDefaultRoute?.modelGroup) {
          const { modelGroup: _mg, ...rest } = next.selectedAppDefaultRoute;
          next.selectedAppDefaultRoute = rest;
        }
      } else if (modelGroup) {
        next.selectedModelGroup = modelGroup;
        next.selectedOverlay = { modelGroupId: modelGroup.id, pluginModel: null };
        if (next.selectedAppDefaultRoute) {
          next.selectedAppDefaultRoute = { ...next.selectedAppDefaultRoute, modelGroup: modelGroup.id };
        }
      }
    }
    if (permissionMode) applyPermissionModeToSnapshot(next, permissionMode);
  }, assertWritable);
  return getHostNewMakerDefaults(agent);
}

export function resetHostDraftPreferencesReadCacheForTest(): void {
  loaded = null;
  setProviderModelMemoryCache({});
  setNewMakerDraftCache(emptySnapshot(), activeOwnerScopeKey());
}

export async function resetHostDraftPreferencesForTest(): Promise<void> {
  await store.reset();
  resetHostDraftPreferencesReadCacheForTest();
}

export async function applyHostNewMakerWorktreePref(raw: unknown, assertWritable?: () => void) {
  const pref = requireObject(raw);
  if (typeof pref.worktreeEnabled !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'worktreeEnabled must be boolean');
  }
  const worktreeEnabled = pref.worktreeEnabled;
  await mutate(next => {
    next.worktreeEnabled = worktreeEnabled;
    next.worktreeCustomized = true;
    if (worktreeEnabled && pref.worktreeMode === 'on-demand') next.worktreeMode = 'on-demand';
    else delete next.worktreeMode;
  }, assertWritable);
  return getHostNewMakerDefaultsByVendor();
}
