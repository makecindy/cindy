import {
  parseRemoteModelFavorite,
  PROVIDER_SHARE_FAVORITE_SOURCE_MAX_LENGTH,
  type RemoteModelFavorite,
} from '@cindy/device-link';
import type {
  NewMakerDraftSnapshot,
  ProviderModelMemorySnapshot,
} from '../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface HostFavoritesState {
  uidSeq: number;
  items: RemoteModelFavorite[];
  windowImported?: true;
}

export type HostNewMakerDraftRecord = NewMakerDraftSnapshot & {
  windowImported?: true;
  worktreeCustomized?: true;
};

const UID_PREFIX = 'fav-';
export const HOST_FAVORITES_MAX = 4096;

function uidOfSeq(seq: number): string {
  return `${UID_PREFIX}${seq}`;
}

function seqOfUid(uid: string): number | null {
  if (!uid.startsWith(UID_PREFIX)) return null;
  const rest = uid.slice(UID_PREFIX.length);
  if (!/^\d+$/.test(rest)) return null;
  const value = Number(rest);
  return Number.isSafeInteger(value) ? value : null;
}

export function favoriteConfigIdentity(item: Omit<RemoteModelFavorite, 'uid'>): string {
  return JSON.stringify([
    item.providerId,
    item.modelId,
    item.agent,
    item.effort ?? '',
    item.fast ?? false,
  ]);
}

export function mergeWindowModelFavorites(
  current: HostFavoritesState,
  rawWindowItems: unknown,
): { next: HostFavoritesState; changed: boolean } {
  if (current.windowImported) return { next: current, changed: false };
  if (!Array.isArray(rawWindowItems)) {
    throwIpcError('INVALID_PARAMS', 'Window favorites must be an array');
  }
  const items: RemoteModelFavorite[] = [...current.items];
  const seenIdentities = new Set(items.map(favoriteConfigIdentity));
  const seenUids = new Set(items.map(item => item.uid));
  let uidSeq = current.uidSeq;
  for (const entry of rawWindowItems) {
    if (items.length >= HOST_FAVORITES_MAX) break;
    let normalized: RemoteModelFavorite;
    try {
      normalized = parseRemoteModelFavorite(entry, false, PROVIDER_SHARE_FAVORITE_SOURCE_MAX_LENGTH);
    } catch {
      continue;
    }
    const { uid: _ignored, ...rest } = normalized;
    const identity = favoriteConfigIdentity(rest);
    if (seenIdentities.has(identity)) continue;
    seenIdentities.add(identity);
    const rawUid = (entry as { uid?: unknown }).uid;
    let uid = typeof rawUid === 'string' && rawUid.length > 0 && !seenUids.has(rawUid) ? rawUid : null;
    if (uid) {
      const seq = seqOfUid(uid);
      if (seq !== null && seq >= uidSeq) uidSeq = seq + 1;
    } else {
      uid = uidOfSeq(uidSeq);
      while (seenUids.has(uid)) {
        uidSeq += 1;
        uid = uidOfSeq(uidSeq);
      }
      uidSeq += 1;
    }
    seenUids.add(uid);
    items.push({ uid, ...rest });
  }
  return {
    next: { uidSeq, items, windowImported: true },
    changed: true,
  };
}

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
    ...(agentDeviceModelMemory ? { agentDeviceModelMemory } : {}),
    worktreeEnabled,
    ...(worktreeEnabled && worktreeMode === 'on-demand' ? { worktreeMode: 'on-demand' as const } : {}),
    ...(worktreeCustomized ? { worktreeCustomized } : {}),
    windowImported: true,
  };
  return { next, changed: true };
}
