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
} from '../../../desktop/src/shared/modelGroups.js';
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

const emptySnapshot = (): NewMakerDraftSnapshot => ({
  worktreeEnabled: true,
  worktreeMode: 'on-demand',
  lastByVendor: {},
  fastModeByModel: {},
  effortByModel: {},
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

function normalizeSnapshot(raw: unknown): NewMakerDraftSnapshot {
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
  const providerModelMemory: ProviderModelMemorySnapshot = {};
  if (isRecord(raw.providerModelMemory)) {
    for (const [key, entry] of Object.entries(raw.providerModelMemory)) {
      if (!isRecord(entry) || !isStringRecord(entry.effortByModel) || !isFastRecord(entry.fastByModel) ||
        (entry.thinkingByModel !== undefined && !isBooleanRecord(entry.thinkingByModel))) continue;
      providerModelMemory[key] = {
        effortByModel: entry.effortByModel,
        fastByModel: entry.fastByModel,
        ...(entry.thinkingByModel !== undefined ? { thinkingByModel: entry.thinkingByModel } : {}),
      };
    }
  }
  const selectedRoute = normalizeBuiltInRoute(raw.selectedRoute);
  const selectedModelGroup = sanitizeLocalDraftModelGroupSelection(raw.selectedModelGroup);
  const selectedPluginEngine = sanitizeRemoteSelectedPluginEngine(raw.selectedPluginEngine);
  const permissionMode = isPersistableDraftPermissionMode(raw.permissionMode) ? raw.permissionMode : undefined;
  return {
    ...(selectedRoute ? { selectedRoute } : {}),
    ...(selectedModelGroup ? { selectedModelGroup } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(selectedPluginEngine ? { selectedPluginEngine } : {}),
    lastByVendor,
    ...(isBooleanRecord(raw.modelChosenByVendor) ? { modelChosenByVendor: raw.modelChosenByVendor } : {}),
    fastModeByModel: isFastRecord(raw.fastModeByModel) ? raw.fastModeByModel : {},
    effortByModel: isStringRecord(raw.effortByModel) ? raw.effortByModel : {},
    providerModelMemory,
    worktreeEnabled: raw.worktreeEnabled === undefined || raw.worktreeEnabled === true,
    ...(raw.worktreeEnabled === undefined || (raw.worktreeEnabled === true && raw.worktreeMode === 'on-demand')
      ? { worktreeMode: 'on-demand' as const } : {}),
  };
}

const store = createAsyncJsonSettings<NewMakerDraftSnapshot>({
  filePath: () => ownerScopedPath('host-new-maker-defaults.json'),
  defaults: emptySnapshot,
  normalize: normalizeSnapshot,
  log: createLogger('host-draft-preferences'),
  label: 'Host New Maker draft preferences',
});

let loaded: { scope: string; snapshot: NewMakerDraftSnapshot } | null = null;

function currentScope(): string {
  if (isOwnerBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'Host account is changing');
  return activeOwnerScopeKey();
}

function assertScope(scope: string): void {
  if (currentScope() !== scope) throwIpcError('PRECONDITION_FAILED', 'Host account changed');
}

function adopt(scope: string, snapshot: NewMakerDraftSnapshot): void {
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

let updates = Promise.resolve();
function serializeDraftUpdate(work: () => Promise<void>): Promise<void> {
  const run = updates.then(work);
  updates = run.catch(() => {});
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

function mutate(change: (next: NewMakerDraftSnapshot) => void): Promise<void> {
  const scope = currentScope();
  return serializeDraftUpdate(async () => {
    assertScope(scope);
    await updateStoredDraft(scope, change);
  });
}

async function updateStoredDraft(scope: string, change: (next: NewMakerDraftSnapshot) => void): Promise<void> {
  const next = await store.update(current => {
    assertScope(scope);
    const base = loaded?.scope === scope ? loaded.snapshot : current;
    const copy = structuredClone(base);
    change(copy);
    return { next: copy, result: copy };
  });
  assertScope(scope);
  adopt(scope, next);
}

function requireAgent(value: unknown): 'claude-code' | 'codex' | 'pi' {
  const agent = requireString(value, 'agent');
  if (agent !== 'claude-code' && agent !== 'codex' && agent !== 'pi') {
    throwIpcError('INVALID_PARAMS', 'agent must be claude-code|codex|pi');
  }
  return agent;
}

export async function applyHostNewMakerDraftPref(raw: unknown) {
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
        if (modelGroup === null) delete next.selectedModelGroup;
        else if (modelGroup) {
          next.selectedModelGroup = modelGroup;
          if (!isExpandedModelGroupId(modelGroup.id)) delete next.selectedPluginEngine;
        }
      }
      if (permissionMode) applyPermissionModeToSnapshot(next, permissionMode);
    });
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
      } else {
        delete next.selectedModelGroup;
      }
      if (permissionMode) applyPermissionModeToSnapshot(next, permissionMode);
    });
    return getHostNewMakerDefaults('claude-code');
  }
  const agent = requireAgent(pref.agent);
  const providerId = pref.providerId === undefined ? undefined : requireString(pref.providerId, 'providerId');
  if (pref.active !== true && !providerId) throwIpcError('INVALID_PARAMS', 'providerId required');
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
      const inheritedPermission =
        previous.permissionMode === undefined && isPersistableDraftPermissionMode(next.permissionMode)
          ? resolveVendorPermissionMode(vendor, next.permissionMode)
          : undefined;
      next.lastByVendor = {
        ...next.lastByVendor,
        [vendor]: {
          ...previous,
          ...(keepsChoice ? {} : { model: modelId, providerId: providerId ?? null }),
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

    if (pref.selectDraftAgent === true && pref.active === true && pref.markModelChoice === true && !taskProviderId) {
      next.selectedRoute = normalizeBuiltInRoute({
        harness: agent === 'claude-code' ? 'claude' : agent,
        model: modelId,
        providerId: providerId ?? null,
        effort,
        fastMode: pref.fast,
      });
      delete next.selectedPluginEngine;
    } else if (pref.active === true && !taskProviderId && (effort !== undefined || pref.fast !== undefined)
      && next.selectedRoute?.harness === (agent === 'claude-code' ? 'claude' : agent)
      && next.selectedRoute.model === modelId) {
      next.selectedRoute = normalizeBuiltInRoute({
        ...next.selectedRoute,
        ...(effort !== undefined ? { effort } : {}),
        ...(pref.fast !== undefined ? { fastMode: pref.fast } : {}),
      });
    }
    if (hasModelGroup) {
      if (modelGroup === null) delete next.selectedModelGroup;
      else next.selectedModelGroup = modelGroup;
    }
    if (permissionMode) applyPermissionModeToSnapshot(next, permissionMode);
  });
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

export async function applyHostNewMakerWorktreePref(raw: unknown) {
  const pref = requireObject(raw);
  if (typeof pref.worktreeEnabled !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'worktreeEnabled must be boolean');
  }
  const worktreeEnabled = pref.worktreeEnabled;
  await mutate(next => {
    next.worktreeEnabled = worktreeEnabled;
    if (worktreeEnabled && pref.worktreeMode === 'on-demand') next.worktreeMode = 'on-demand';
    else delete next.worktreeMode;
  });
  return getHostNewMakerDefaultsByVendor();
}
