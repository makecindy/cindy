import { useAppSettingsRevision } from './useAppSettingsRevision';
import { useCallback, useEffect, useState } from 'react';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import {
  canProbeModelCatalogTransport,
  isModelCatalogTargetDisconnected,
  isModelCatalogTargetRevoked,
  MODEL_CATALOG_TARGET_OFFLINE,
  MODEL_CATALOG_TARGET_REVOKED,
  modelCatalogTransportErrorMessage,
  probeModelCatalogTransportReady,
  type ModelCatalogLinkShape,
} from '@/lib/invokeModelCatalog';
import {
  getGitSafetyMode,
  getGitSafetyAutoSnapshotEnabled,
  persistLegacyGitSafetyOptOut,
  setGitSafetyMode,
  subscribeGitSafetyAutoSnapshotEnabled,
  subscribeGitSafetyMode,
} from '@/lib/gitSafetySettingsStore';
import type { GitSafetyMode } from '@/lib/gitSafetySettingsStore';

type DeviceLinkShape = ModelCatalogLinkShape;

type GitSafetyWire = {
  mode?: GitSafetyMode;
  autoSnapshotEnabled: boolean;
  autoInitProjectGit: boolean;
  isCustomized: boolean;
  defaultAutoSnapshotEnabled: boolean;
};

function getDeviceLink(): DeviceLinkShape | null {
  const dl = (window as unknown as {
    electronAPI?: { deviceLink?: DeviceLinkShape };
  }).electronAPI?.deviceLink;
  return dl ?? null;
}

function isGitSafetyWire(value: unknown): value is GitSafetyWire {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (typeof (value as GitSafetyWire).mode === 'string' ||
        typeof (value as GitSafetyWire).autoSnapshotEnabled === 'boolean'),
  );
}

function modeFromWire(value: GitSafetyWire): GitSafetyMode {
  if (value.mode === 'off' || value.mode === 'existing-git' || value.mode === 'all-projects') {
    return value.mode;
  }
  return value.autoSnapshotEnabled ? 'all-projects' : 'off';
}

const remoteCache = new Map<string, GitSafetyMode>();
const remoteInflight = new Map<string, Promise<GitSafetyMode>>();
const remoteDeviceGen = new Map<string, number>();

async function fetchRemoteGitSafetyAutoSnapshotEnabled(
  deviceId: string,
  opts: { force?: boolean } = {},
): Promise<GitSafetyMode> {
  if (isModelCatalogTargetRevoked(deviceId)) {
    remoteCache.delete(deviceId);
    throw new Error(MODEL_CATALOG_TARGET_REVOKED);
  }
  const cached = remoteCache.get(deviceId);
  if (!opts.force && cached) return cached;
  if (isModelCatalogTargetDisconnected(deviceId)) {
    if (cached) return cached;
    throw new Error(MODEL_CATALOG_TARGET_OFFLINE);
  }
  const ip = remoteInflight.get(deviceId);
  if (ip) return ip;

  const startOwner = getDataOwnerGeneration();
  const startGen = remoteDeviceGen.get(deviceId) ?? 0;
  const isCurrent = (): boolean =>
    isDataOwnerGenerationCurrent(startOwner)
    && (remoteDeviceGen.get(deviceId) ?? 0) === startGen
    && !isModelCatalogTargetRevoked(deviceId);

  const dl = getDeviceLink();
  if (!dl) throw new Error('device-link IPC not available');
  if (canProbeModelCatalogTransport(dl, deviceId)) {
    const status = await probeModelCatalogTransportReady(dl, deviceId);
    if (!isDataOwnerGenerationCurrent(startOwner) || (remoteDeviceGen.get(deviceId) ?? 0) !== startGen) {
      throw new Error(modelCatalogTransportErrorMessage(status === 'ready' ? 'not-connected' : status));
    }
    const activeInflight = status === 'access-revoked' ? undefined : remoteInflight.get(deviceId);
    if (activeInflight) return activeInflight;
    if (status !== 'ready') {
      if (status === 'access-revoked') remoteCache.delete(deviceId);
      throw new Error(modelCatalogTransportErrorMessage(status));
    }
  }
  if (isModelCatalogTargetRevoked(deviceId)) {
    remoteCache.delete(deviceId);
    throw new Error(MODEL_CATALOG_TARGET_REVOKED);
  }
  const requestRef: { promise?: Promise<GitSafetyMode> } = {};
  const p = dl.invoke(deviceId, 'maker:git-safety:get', [])
    .then((settings) => (isGitSafetyWire(settings) ? modeFromWire(settings) : 'off'))
    .then((mode) => {
      if (isCurrent()) {
        remoteCache.set(deviceId, mode);
        remoteInflight.delete(deviceId);
      } else if (remoteInflight.get(deviceId) === requestRef.promise) {
        remoteInflight.delete(deviceId);
      }
      return mode;
    })
    .catch((e) => {
      if (remoteInflight.get(deviceId) === requestRef.promise) remoteInflight.delete(deviceId);
      throw e;
    });
  requestRef.promise = p;
  remoteInflight.set(deviceId, p);
  return p;
}

export function useGitSafetySettings(): {
  mode: GitSafetyMode;
  autoSnapshotEnabled: boolean;
  isCustomized: boolean;
  setMode: (next: GitSafetyMode) => Promise<void>;
  setAutoSnapshotEnabled: (next: boolean) => Promise<void>;
  reset: () => Promise<void>;
} {
  const settingsRevision = useAppSettingsRevision('git-safety');
  const [mode, setModeState] = useState<GitSafetyMode>(getGitSafetyMode);
  const [autoSnapshotEnabled, setEnabledState] = useState<boolean>(getGitSafetyAutoSnapshotEnabled);
  const [isCustomized, setIsCustomized] = useState(false);

  const refresh = useCallback(async (isCancelled: () => boolean = () => false) => {
    try {
      if (await persistLegacyGitSafetyOptOut()) {
        if (isCancelled()) return;
        setModeState('off');
        setEnabledState(false);
        setIsCustomized(true);
        return;
      }
    } catch {
      return;
    }
    const settings = await window.electronAPI.maker.gitSafetyGet();
    if (isCancelled()) return;
    const nextMode = modeFromWire(settings);
    setGitSafetyMode(nextMode);
    setModeState(nextMode);
    setEnabledState(nextMode !== 'off');
    setIsCustomized(settings.isCustomized);
  }, []);

  const setMode = useCallback(async (next: GitSafetyMode) => {
    const settings = await window.electronAPI.maker.gitSafetySet(next);
    const nextMode = modeFromWire(settings);
    setGitSafetyMode(nextMode);
    setModeState(nextMode);
    setEnabledState(nextMode !== 'off');
    setIsCustomized(settings.isCustomized);
  }, []);

  const setAutoSnapshotEnabled = useCallback(
    (next: boolean) => setMode(next ? 'all-projects' : 'off'),
    [setMode],
  );

  const reset = useCallback(async () => {
    const settings = await window.electronAPI.maker.gitSafetyReset();
    const nextMode = modeFromWire(settings);
    setGitSafetyMode(nextMode);
    setModeState(nextMode);
    setEnabledState(nextMode !== 'off');
    setIsCustomized(settings.isCustomized);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void refresh(() => cancelled).catch(() => undefined);
    const unsubscribe = subscribeGitSafetyAutoSnapshotEnabled((next) => {
      if (!cancelled) setEnabledState(next);
    });
    const unsubscribeMode = subscribeGitSafetyMode((next, source) => {
      if (!cancelled) {
        setModeState(next);
        setEnabledState(next !== 'off');
        if (source === 'storage') void refresh(() => cancelled).catch(() => undefined);
      }
    });
    return () => {
      cancelled = true;
      unsubscribe();
      unsubscribeMode();
    };
  }, [refresh, settingsRevision]);

  return { mode, autoSnapshotEnabled, isCustomized, setMode, setAutoSnapshotEnabled, reset };
}

export function useGitSafetyAutoSnapshotEnabled(): boolean {
  const [enabled, setEnabled] = useState<boolean>(getGitSafetyAutoSnapshotEnabled);

  useEffect(() => subscribeGitSafetyAutoSnapshotEnabled(setEnabled), []);

  return enabled;
}

export function useGitSafetyAutoSnapshotEnabledForDevice(deviceId?: string): boolean {
  const localEnabled = useGitSafetyAutoSnapshotEnabled();
  const [remoteEnabled, setRemoteEnabled] = useState<boolean>(
    deviceId ? (remoteCache.get(deviceId) ?? 'off') !== 'off' : false,
  );

  useEffect(() => {
    if (!deviceId) {
      setRemoteEnabled(false);
      return;
    }
    let cancelled = false;
    const cached = remoteCache.get(deviceId);
    if (cached) {
      setRemoteEnabled(cached !== 'off');
    } else {
      setRemoteEnabled(false);
    }
    const refreshRemote = () => {
      fetchRemoteGitSafetyAutoSnapshotEnabled(deviceId, { force: true })
        .then((enabled) => {
          if (!cancelled) setRemoteEnabled(enabled !== 'off');
        })
        .catch(() => {
          if (!cancelled) setRemoteEnabled(false);
        });
    };
    let wasRevoked = isModelCatalogTargetRevoked(deviceId);
    const offRevoked = revokedDevicesStore.subscribe(() => {
      if (cancelled) return;
      const revoked = isModelCatalogTargetRevoked(deviceId);
      if (revoked === wasRevoked) return;
      wasRevoked = revoked;
      if (revoked) setRemoteEnabled(false);
      else refreshRemote();
    });
    refreshRemote();
    window.addEventListener('focus', refreshRemote);
    return () => {
      cancelled = true;
      offRevoked();
      window.removeEventListener('focus', refreshRemote);
    };
  }, [deviceId]);

  return deviceId ? remoteEnabled : localEnabled;
}

export function evictDeviceGitSafetySettings(deviceId: string): void {
  remoteCache.delete(deviceId);
  remoteInflight.delete(deviceId);
  remoteDeviceGen.set(deviceId, (remoteDeviceGen.get(deviceId) ?? 0) + 1);
}

export async function prefetchDeviceGitSafetySettings(deviceId: string): Promise<void> {
  try {
    await fetchRemoteGitSafetyAutoSnapshotEnabled(deviceId);
  } catch {
  }
}
