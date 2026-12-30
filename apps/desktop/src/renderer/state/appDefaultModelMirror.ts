import {
  applyAgentDeviceModelChoice,
  applyAppDefaultModelSelection,
  getDraftForOwnerPreferenceSync,
  getDraftPermissionPreference,
  readAppDefaultModelRoute,
  readLocalBuiltinFallbackRoute,
  type NewMakerDraft,
} from '@/state/newMakerDraft';
import {
  setProviderModelChoice,
  setProviderModelFast,
  snapshotForSeed,
} from '@/state/providerModelMemory';
import {
  clearAgentDeviceModelEffort,
  setAgentDeviceModelEffort,
  setAgentDeviceModelFast,
  snapshotAllAgentDeviceModelMemoryForOwner,
} from '@/state/agentDeviceModelMemory';
import { sanitizeAgentDeviceId } from '../../shared/agentDeviceId';
import type { AppDefaultModelSelection } from '../../shared/appDefaultModelSelection';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';
import type { Effort } from '@/lib/userPreferences.types';

export function buildNewMakerDraftMirrorPayload(options: {
  ownerStamp: DataOwnerPushStamp;
  draft?: NewMakerDraft | null;
  appDefaultModelRequestId?: string;
}) {
  const draft = options.draft ?? getDraftForOwnerPreferenceSync(options.ownerStamp.dataOwnerId);
  if (!draft) return null;
  const providerModelMemory = snapshotForSeed(options.ownerStamp.dataOwnerId);
  if (!providerModelMemory) return null;
  const agentDeviceModelMemory = snapshotAllAgentDeviceModelMemoryForOwner(options.ownerStamp.dataOwnerId);
  if (!agentDeviceModelMemory) return null;
  const localSelectedRoute = readLocalBuiltinFallbackRoute(draft) ?? undefined;
  const effectiveAppDefaultRoute = readAppDefaultModelRoute(draft) ?? localSelectedRoute;
  const selectedOverlay = {
    modelGroupId: draft.modelGroup?.id ?? null,
    pluginModel: draft.pluginModel
      ? { pluginId: draft.pluginModel.pluginId, modelId: draft.pluginModel.modelId }
      : null,
  };
  return {
    draft,
    payload: {
      ...(options.appDefaultModelRequestId ? { appDefaultModelRequestId: options.appDefaultModelRequestId } : {}),
      ownerStamp: options.ownerStamp,
      selectedPluginEngine: draft.pluginEngine && draft.newChatDefaultPermissionMode
        ? { ...draft.pluginEngine, permissionMode: draft.newChatDefaultPermissionMode }
        : draft.pluginEngine ?? undefined,
      selectedModelGroup: draft.modelGroup ?? undefined,
      permissionMode: getDraftPermissionPreference(draft),
      selectedRoute: localSelectedRoute,
      selectedAppDefaultRoute: effectiveAppDefaultRoute,
      selectedOverlay,
      lastByVendor: {
        cc: {
          model: draft.lastByVendor.cc.model,
          effort: draft.lastByVendor.cc.effort,
          permissionMode: draft.newChatDefaultPermissionMode ?? draft.lastByVendor.cc.permissionMode,
          providerId: draft.lastByVendor.cc.providerId ?? null,
        },
        codex: {
          model: draft.lastByVendor.codex.model,
          effort: draft.lastByVendor.codex.effort,
          permissionMode: draft.newChatDefaultPermissionMode ?? draft.lastByVendor.codex.permissionMode,
          providerId: draft.lastByVendor.codex.providerId ?? null,
        },
        pi: {
          model: draft.lastByVendor.pi.model,
          effort: draft.lastByVendor.pi.effort,
          permissionMode: draft.newChatDefaultPermissionMode ?? draft.lastByVendor.pi.permissionMode,
          providerId: draft.lastByVendor.pi.providerId ?? null,
        },
      },
      modelChosenByVendor: {
        cc: draft.modelChosenByVendor.cc === true,
        codex: draft.modelChosenByVendor.codex === true,
        pi: draft.modelChosenByVendor.pi === true,
      },
      fastModeByModel: draft.fastModeByModel,
      effortByModel: draft.effortByModel,
      providerModelMemory,
      agentDeviceModelMemory,
      worktreeEnabled: draft.worktreePreferenceCustomized === false || draft.worktreeEnabled,
      ...(draft.worktreePreferenceCustomized === false || draft.worktreeMode === 'on-demand'
        ? { worktreeMode: 'on-demand' as const } : {}),
    },
  };
}

export function applyAppDefaultModelSelectionAndSyncMemory(selection: AppDefaultModelSelection): boolean {
  if (!applyAppDefaultModelSelection(selection)) return false;
  const route = selection.route;
  if (route.harness !== 'acp') {
    const routeAgent = route.harness === 'claude' ? 'claude-code' : route.harness;
    if (route.agentDeviceId) {
      if (route.effort) {
        setAgentDeviceModelEffort(
          route.agentDeviceId,
          routeAgent,
          route.providerId ?? '',
          route.model,
          route.effort as Effort,
        );
      } else {
        clearAgentDeviceModelEffort(
          route.agentDeviceId,
          routeAgent,
          route.providerId ?? '',
          route.model,
        );
      }
      setAgentDeviceModelFast(
        route.agentDeviceId,
        routeAgent,
        route.providerId ?? '',
        route.model,
        route.fastMode,
      );
    } else {
      setProviderModelChoice(
        routeAgent,
        route.providerId ?? '',
        route.model,
        route.effort as Effort,
      );
      setProviderModelFast(routeAgent, route.providerId ?? '', route.model, route.fastMode);
    }
  }
  return true;
}

export interface AgentDeviceModelPreference {
  agentDeviceId: unknown;
  agentDeviceName?: unknown;
  agent: 'claude-code' | 'codex' | 'pi';
  providerId: string;
  modelId: string;
  effort?: string;
  fast?: boolean | 'ultrafast';
  markModelChoice: boolean;
}

export function applyAgentDeviceModelPreference(preference: AgentDeviceModelPreference): boolean {
  const agentDeviceId = sanitizeAgentDeviceId(preference.agentDeviceId);
  const providerId = preference.providerId.trim();
  if (!agentDeviceId || !providerId || !preference.modelId) return false;
  if (preference.effort !== undefined) {
    setAgentDeviceModelEffort(agentDeviceId, preference.agent, providerId, preference.modelId, preference.effort as Effort);
  }
  if (preference.fast !== undefined) {
    setAgentDeviceModelFast(agentDeviceId, preference.agent, providerId, preference.modelId, preference.fast);
  }
  if (!preference.markModelChoice) return false;
  const agentDeviceName = typeof preference.agentDeviceName === 'string'
    ? preference.agentDeviceName.trim()
    : '';
  return applyAgentDeviceModelChoice({
    agentDeviceId,
    ...(agentDeviceName ? { agentDeviceName } : {}),
    agent: preference.agent,
    providerId,
    model: preference.modelId,
    effort: (preference.effort ?? '') as Effort,
    fastMode: preference.fast ?? false,
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function diffFlatRecord(
  hostRaw: unknown,
  preRaw: unknown,
  postRaw: unknown,
): Record<string, unknown> {
  const out: Record<string, unknown> = isPlainRecord(hostRaw) ? structuredClone(hostRaw) : {};
  const pre = isPlainRecord(preRaw) ? preRaw : {};
  const post = isPlainRecord(postRaw) ? postRaw : {};
  for (const key of new Set([...Object.keys(pre), ...Object.keys(post)])) {
    if (sameJsonValue(pre[key], post[key])) continue;
    if (key in post && post[key] !== undefined) out[key] = structuredClone(post[key]);
    else delete out[key];
  }
  return out;
}

function diffProviderMemoryMap(
  hostRaw: unknown,
  preRaw: unknown,
  postRaw: unknown,
): Record<string, unknown> {
  const out: Record<string, unknown> = isPlainRecord(hostRaw) ? structuredClone(hostRaw) : {};
  const pre = isPlainRecord(preRaw) ? preRaw : {};
  const post = isPlainRecord(postRaw) ? postRaw : {};
  for (const providerKey of new Set([...Object.keys(pre), ...Object.keys(post)])) {
    const preSlot = isPlainRecord(pre[providerKey]) ? pre[providerKey] : {};
    const postSlot = isPlainRecord(post[providerKey]) ? post[providerKey] : {};
    if (sameJsonValue(preSlot, postSlot)) continue;
    const baseSlot = isPlainRecord(out[providerKey]) ? out[providerKey] : {};
    const nextSlot = {
      ...baseSlot,
      effortByModel: diffFlatRecord(baseSlot.effortByModel, preSlot.effortByModel, postSlot.effortByModel),
      fastByModel: diffFlatRecord(baseSlot.fastByModel, preSlot.fastByModel, postSlot.fastByModel),
      thinkingByModel: diffFlatRecord(baseSlot.thinkingByModel, preSlot.thinkingByModel, postSlot.thinkingByModel),
    };
    const isEmpty = Object.keys(nextSlot.effortByModel).length === 0
      && Object.keys(nextSlot.fastByModel).length === 0
      && Object.keys(nextSlot.thinkingByModel).length === 0;
    if (isEmpty && !(providerKey in post)) delete out[providerKey];
    else out[providerKey] = nextSlot;
  }
  return out;
}

function stripPluginEnginePermission(value: unknown): unknown {
  if (!isPlainRecord(value)) return value ?? null;
  const { permissionMode: _perm, ...rest } = value;
  return rest;
}

function routeBaseIdentity(value: unknown): unknown {
  if (!isPlainRecord(value)) return value ?? null;
  return {
    harness: value.harness ?? null,
    providerId: value.providerId ?? null,
    model: value.model ?? null,
    agentDeviceId: value.agentDeviceId ?? null,
  };
}

function mergeRouteTuning(hostRoute: unknown, preRoute: unknown, postRoute: unknown): unknown {
  if (!isPlainRecord(hostRoute) || !isPlainRecord(preRoute) || !isPlainRecord(postRoute)) return hostRoute;
  if (!sameJsonValue(routeBaseIdentity(hostRoute), routeBaseIdentity(postRoute))) return hostRoute;
  const next = structuredClone(hostRoute);
  for (const field of ['effort', 'fastMode'] as const) {
    if (sameJsonValue(preRoute[field], postRoute[field])) continue;
    if (field in postRoute && postRoute[field] !== undefined) next[field] = structuredClone(postRoute[field]);
    else delete next[field];
  }
  return next;
}

export function mergeInterveningWindowDefaults(
  hostSnapshot: Record<string, unknown>,
  preWindow: Record<string, unknown>,
  postWindow: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = structuredClone(hostSnapshot);
  const routeChanged = !sameJsonValue(routeBaseIdentity(preWindow.selectedRoute), routeBaseIdentity(postWindow.selectedRoute));
  const appRouteChanged = !sameJsonValue(
    routeBaseIdentity(preWindow.selectedAppDefaultRoute),
    routeBaseIdentity(postWindow.selectedAppDefaultRoute),
  );
  const overlayChanged = !sameJsonValue(preWindow.selectedOverlay, postWindow.selectedOverlay);
  const modelGroupChanged = !sameJsonValue(preWindow.selectedModelGroup, postWindow.selectedModelGroup);
  const pluginEngineChanged = !sameJsonValue(
    stripPluginEnginePermission(preWindow.selectedPluginEngine),
    stripPluginEnginePermission(postWindow.selectedPluginEngine),
  );

  if (routeChanged) {
    if (postWindow.selectedRoute !== undefined) merged.selectedRoute = structuredClone(postWindow.selectedRoute);
    else delete merged.selectedRoute;
  } else if (merged.selectedRoute !== undefined) {
    merged.selectedRoute = mergeRouteTuning(merged.selectedRoute, preWindow.selectedRoute, postWindow.selectedRoute);
  }

  if (appRouteChanged) {
    if (postWindow.selectedAppDefaultRoute !== undefined) {
      merged.selectedAppDefaultRoute = structuredClone(postWindow.selectedAppDefaultRoute);
    } else {
      delete merged.selectedAppDefaultRoute;
    }
  } else if (merged.selectedAppDefaultRoute !== undefined) {
    merged.selectedAppDefaultRoute = mergeRouteTuning(
      merged.selectedAppDefaultRoute,
      preWindow.selectedAppDefaultRoute,
      postWindow.selectedAppDefaultRoute,
    );
  }

  if (overlayChanged) {
    if (postWindow.selectedOverlay !== undefined) merged.selectedOverlay = structuredClone(postWindow.selectedOverlay);
    else delete merged.selectedOverlay;
  }

  if (modelGroupChanged) {
    if (postWindow.selectedModelGroup !== undefined) {
      merged.selectedModelGroup = structuredClone(postWindow.selectedModelGroup);
    } else {
      delete merged.selectedModelGroup;
    }
    if (isPlainRecord(merged.selectedAppDefaultRoute)) {
      const nextGroupId = isPlainRecord(postWindow.selectedModelGroup) && typeof postWindow.selectedModelGroup.id === 'string'
        ? postWindow.selectedModelGroup.id
        : undefined;
      if (nextGroupId) {
        merged.selectedAppDefaultRoute = { ...merged.selectedAppDefaultRoute, modelGroup: nextGroupId };
      } else if ('modelGroup' in merged.selectedAppDefaultRoute) {
        const { modelGroup: _mg, ...rest } = merged.selectedAppDefaultRoute;
        merged.selectedAppDefaultRoute = rest;
      }
    }
  }

  if (pluginEngineChanged) {
    if (postWindow.selectedPluginEngine !== undefined) {
      merged.selectedPluginEngine = structuredClone(postWindow.selectedPluginEngine);
    } else {
      delete merged.selectedPluginEngine;
    }
  } else if (appRouteChanged && postWindow.selectedPluginEngine === undefined) {
    delete merged.selectedPluginEngine;
  }

  const selectionChanged = routeChanged || appRouteChanged || pluginEngineChanged;
  if (!sameJsonValue(preWindow.permissionMode, postWindow.permissionMode)) {
    if (postWindow.permissionMode !== undefined) merged.permissionMode = postWindow.permissionMode;
    else delete merged.permissionMode;
    if (!selectionChanged && isPlainRecord(merged.selectedPluginEngine) && typeof postWindow.permissionMode === 'string') {
      merged.selectedPluginEngine = {
        ...merged.selectedPluginEngine,
        permissionMode: postWindow.permissionMode,
      };
    }
  }
  if (preWindow.worktreeEnabled !== postWindow.worktreeEnabled || preWindow.worktreeMode !== postWindow.worktreeMode) {
    merged.worktreeEnabled = postWindow.worktreeEnabled;
    if (postWindow.worktreeMode !== undefined) merged.worktreeMode = postWindow.worktreeMode;
    else delete merged.worktreeMode;
    merged.worktreeCustomized = true;
  }
  const mergedVendors: Record<string, unknown> = isPlainRecord(merged.lastByVendor) ? structuredClone(merged.lastByVendor) : {};
  const preVendors = isPlainRecord(preWindow.lastByVendor) ? preWindow.lastByVendor : {};
  const postVendors = isPlainRecord(postWindow.lastByVendor) ? postWindow.lastByVendor : {};
  for (const vendor of ['cc', 'codex', 'pi'] as const) {
    const preEntry = isPlainRecord(preVendors[vendor]) ? preVendors[vendor] : {};
    const postEntry = isPlainRecord(postVendors[vendor]) ? postVendors[vendor] : {};
    if (sameJsonValue(preEntry, postEntry)) continue;
    const baseEntry = isPlainRecord(mergedVendors[vendor]) ? { ...mergedVendors[vendor] } : {};
    for (const field of ['model', 'effort', 'permissionMode', 'providerId'] as const) {
      if (sameJsonValue(preEntry[field], postEntry[field])) continue;
      if (field in postEntry && postEntry[field] !== undefined) baseEntry[field] = structuredClone(postEntry[field]);
      else delete baseEntry[field];
    }
    mergedVendors[vendor] = baseEntry;
  }
  merged.lastByVendor = mergedVendors;
  merged.modelChosenByVendor = diffFlatRecord(
    merged.modelChosenByVendor,
    preWindow.modelChosenByVendor,
    postWindow.modelChosenByVendor,
  );
  merged.fastModeByModel = diffFlatRecord(
    merged.fastModeByModel,
    preWindow.fastModeByModel,
    postWindow.fastModeByModel,
  );
  merged.effortByModel = diffFlatRecord(
    merged.effortByModel,
    preWindow.effortByModel,
    postWindow.effortByModel,
  );
  merged.providerModelMemory = diffProviderMemoryMap(
    merged.providerModelMemory,
    preWindow.providerModelMemory,
    postWindow.providerModelMemory,
  );
  if (!sameJsonValue(preWindow.agentDeviceModelMemory, postWindow.agentDeviceModelMemory)) {
    if (isPlainRecord(merged.agentDeviceModelMemory)) {
      const outDev: Record<string, unknown> = structuredClone(merged.agentDeviceModelMemory);
      const preDev = isPlainRecord(preWindow.agentDeviceModelMemory) ? preWindow.agentDeviceModelMemory : {};
      const postDev = isPlainRecord(postWindow.agentDeviceModelMemory) ? postWindow.agentDeviceModelMemory : {};
      for (const deviceId of new Set([...Object.keys(preDev), ...Object.keys(postDev)])) {
        if (sameJsonValue(preDev[deviceId], postDev[deviceId])) continue;
        const nextDev = diffProviderMemoryMap(outDev[deviceId], preDev[deviceId], postDev[deviceId]);
        if (Object.keys(nextDev).length === 0 && !(deviceId in postDev)) delete outDev[deviceId];
        else outDev[deviceId] = nextDev;
      }
      merged.agentDeviceModelMemory = outDev;
    } else if (isPlainRecord(postWindow.agentDeviceModelMemory)) {
      merged.agentDeviceModelMemory = structuredClone(postWindow.agentDeviceModelMemory);
    }
  }
  return merged;
}
