import type {
  NewMakerDraftSnapshot,
  ProviderModelMemorySnapshot,
} from '../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';

export type HostNewMakerDraftRecord = NewMakerDraftSnapshot & {
  windowImported?: true;
  worktreeCustomized?: true;
};

function mergeProviderMemorySnapshots(
  host: ProviderModelMemorySnapshot | undefined,
  win: ProviderModelMemorySnapshot | undefined,
): ProviderModelMemorySnapshot {
  const keys = new Set([...Object.keys(win ?? {}), ...Object.keys(host ?? {})]);
  const out: ProviderModelMemorySnapshot = {};
  for (const key of keys) {
    const h = host?.[key];
    const w = win?.[key];
    const thinkingByModel = h?.thinkingByModel || w?.thinkingByModel
      ? { ...(w?.thinkingByModel ?? {}), ...(h?.thinkingByModel ?? {}) }
      : undefined;
    out[key] = {
      effortByModel: { ...(w?.effortByModel ?? {}), ...(h?.effortByModel ?? {}) },
      fastByModel: { ...(w?.fastByModel ?? {}), ...(h?.fastByModel ?? {}) },
      ...(thinkingByModel ? { thinkingByModel } : {}),
    };
  }
  return out;
}

function mergeAgentDeviceMemory(
  host: Record<string, ProviderModelMemorySnapshot> | undefined,
  win: Record<string, ProviderModelMemorySnapshot> | undefined,
): Record<string, ProviderModelMemorySnapshot> | undefined {
  if (!host && !win) return undefined;
  const devices = new Set([...Object.keys(win ?? {}), ...Object.keys(host ?? {})]);
  const out: Record<string, ProviderModelMemorySnapshot> = {};
  for (const deviceId of devices) {
    out[deviceId] = mergeProviderMemorySnapshots(host?.[deviceId], win?.[deviceId]);
  }
  return out;
}

export function mergeWindowNewMakerDefaults(
  current: HostNewMakerDraftRecord,
  win: HostNewMakerDraftRecord,
): { next: HostNewMakerDraftRecord; changed: boolean } {
  if (current.windowImported) return { next: current, changed: false };
  const hostHasRoute = Boolean(current.selectedRoute || current.selectedPluginEngine || current.selectedAppDefaultRoute);
  const selectedRoute = hostHasRoute ? current.selectedRoute : win.selectedRoute;
  const selectedPluginEngine = hostHasRoute ? current.selectedPluginEngine : win.selectedPluginEngine;
  const selectedAppDefaultRoute = hostHasRoute ? current.selectedAppDefaultRoute : win.selectedAppDefaultRoute;
  const selectedOverlay = current.selectedOverlay ?? (hostHasRoute ? undefined : win.selectedOverlay);
  const selectedModelGroup = current.selectedModelGroup ?? win.selectedModelGroup;
  const permissionMode = current.permissionMode ?? win.permissionMode;

  const lastByVendor: NewMakerDraftSnapshot['lastByVendor'] = {};
  for (const vendor of ['cc', 'codex', 'pi'] as const) {
    const h = current.lastByVendor[vendor];
    const w = win.lastByVendor[vendor];
    if (!h && !w) continue;
    const keepHostModel = typeof h?.model === 'string' && h.model.length > 0;
    const model = keepHostModel ? h.model : w?.model;
    const providerId = keepHostModel
      ? ('providerId' in h! ? h.providerId : w?.providerId)
      : w?.providerId;
    const sameModel = !keepHostModel || h!.model === w?.model;
    const effort = h?.effort ?? (sameModel ? w?.effort : undefined);
    const vendorPermission = h?.permissionMode ?? w?.permissionMode;
    lastByVendor[vendor] = {
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(vendorPermission !== undefined ? { permissionMode: vendorPermission } : {}),
      ...(providerId !== undefined ? { providerId } : {}),
    };
  }

  let modelChosenByVendor: NewMakerDraftSnapshot['modelChosenByVendor'];
  if (current.modelChosenByVendor || win.modelChosenByVendor) {
    modelChosenByVendor = {
      ...(win.modelChosenByVendor ?? {}),
      ...(current.modelChosenByVendor ?? {}),
    };
  }

  const hostExplicitWorktree = current.worktreeCustomized === true
    || current.worktreeEnabled === false
    || (current.worktreeEnabled === true && current.worktreeMode !== 'on-demand');
  const worktreeEnabled = hostExplicitWorktree ? current.worktreeEnabled : win.worktreeEnabled;
  const worktreeMode = hostExplicitWorktree ? current.worktreeMode : win.worktreeMode;
  const worktreeCustomized = hostExplicitWorktree || win.worktreeCustomized ? true as const : undefined;
  const agentDeviceModelMemory = mergeAgentDeviceMemory(
    current.agentDeviceModelMemory,
    win.agentDeviceModelMemory,
  );

  const next: HostNewMakerDraftRecord = {
    ...(selectedRoute ? { selectedRoute } : {}),
    ...(selectedAppDefaultRoute ? { selectedAppDefaultRoute } : {}),
    ...(selectedOverlay ? { selectedOverlay } : {}),
    ...(selectedModelGroup ? { selectedModelGroup } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(selectedPluginEngine ? { selectedPluginEngine } : {}),
    lastByVendor,
    ...(modelChosenByVendor ? { modelChosenByVendor } : {}),
    fastModeByModel: { ...win.fastModeByModel, ...current.fastModeByModel },
    effortByModel: { ...win.effortByModel, ...current.effortByModel },
    providerModelMemory: mergeProviderMemorySnapshots(current.providerModelMemory, win.providerModelMemory),
    agentDeviceModelMemory: agentDeviceModelMemory ?? {},
    worktreeEnabled,
    ...(worktreeEnabled && worktreeMode === 'on-demand' ? { worktreeMode: 'on-demand' as const } : {}),
    ...(worktreeCustomized ? { worktreeCustomized } : {}),
    windowImported: true,
  };
  return { next, changed: true };
}
