import type { PeerLinks } from '@cindy/agent-net';
import {
  effectiveControllerRevocationVersion,
  type DeviceLinkSettings,
} from './settings-store.js';

export interface AppliedExternalSettingsSnapshot {
  remoteControlEnabled: boolean;
  remoteDesktopEnabled: boolean;
  remoteTerminalEnabled: boolean;
  revokedControllers: string[];
  remoteControlRevocationVersion: number;
  controllerRevocationFloor: number;
  controllerRevocationVersions: Record<string, number>;
}

export interface ExternalSettingsPollerClient {
  sendPresence(patch: {
    remoteControlEnabled?: boolean;
    remoteDesktopEnabled?: boolean;
  }): void;
  closeLink(
    dst: string,
    reason: 'toggle-off' | 'revoked',
    direction: 'inbound',
  ): void;
}

export interface ExternalSettingsPollerDeps<TClient extends ExternalSettingsPollerClient & PeerLinks> {
  isOwner: () => boolean;
  getClient: () => TClient | null;
  readDeviceLinkSettings: () => Pick<
    DeviceLinkSettings,
    | 'remoteControlEnabled'
    | 'remoteDesktopEnabled'
    | 'remoteTerminalEnabled'
    | 'revokedControllers'
    | 'remoteControlRevocationVersion'
    | 'controllerRevocationFloor'
    | 'controllerRevocationVersions'
  >;
  syncRemoteControlAccessGeneration: () => number;
  syncDeviceAccessGeneration: (deviceId: string) => number;
  bumpDeviceAccessGeneration: (deviceId: string) => number;
  noteControllerAccessAllowed: (deviceId: string) => void;
  getTrackedControllerIds: () => string[];
  isControllerLinkBeforeRevocation: (
    deviceId: string,
    minControlRevocationVersion: number,
    minDeviceRevocationVersion: number,
  ) => boolean;
  dropAllControllers: (client: TClient, reason: 'toggle-off') => void;
  dropControllersBeforeRevocation: (
    client: TClient,
    reason: 'toggle-off' | 'revoked',
    minControlRevocationVersion: number,
    minDeviceRevocationVersionFor?: (deviceId: string) => number,
    onlyDeviceIds?: ReadonlySet<string>,
  ) => string[];
  forgetControllerInvokeState: (deviceId: string) => void;
  handleControllerOffline: (deviceId: string) => void;
  purgeRevokedController: (deviceId: string) => void;
  onControllerGone?: (deviceId: string) => void;
  onPeerRestored?: (deviceId: string) => void;
  reconcileConsentAuth?: () => void;
  invalidatePluginSync?: (deviceId: string) => void;
  cancelPendingPowerActions?: (filter?: { controllerDeviceId?: string }) => void;
  onRemoteTerminalEnabledChanged?: (remoteTerminalEnabled: boolean) => void;
  broadcastControlEnabledChanged?: (
    remoteControlEnabled: boolean,
    revokedControllers: string[],
  ) => void;
  onTaskActivityShareChanged?: () => void;
  formatDeviceRef?: (deviceId: string) => string;
  log?: { info: (msg: string) => void; warn: (msg: string) => void };
}

function captureSnapshot(
  settings: ReturnType<ExternalSettingsPollerDeps<never>['readDeviceLinkSettings']>,
): AppliedExternalSettingsSnapshot {
  return {
    remoteControlEnabled: settings.remoteControlEnabled,
    remoteDesktopEnabled: settings.remoteDesktopEnabled,
    remoteTerminalEnabled: settings.remoteTerminalEnabled === true,
    revokedControllers: [...settings.revokedControllers],
    remoteControlRevocationVersion: settings.remoteControlRevocationVersion ?? 0,
    controllerRevocationFloor: settings.controllerRevocationFloor ?? 0,
    controllerRevocationVersions: { ...(settings.controllerRevocationVersions ?? {}) },
  };
}

export function createExternalSettingsPoller<TClient extends ExternalSettingsPollerClient & PeerLinks>(
  deps: ExternalSettingsPollerDeps<TClient>,
) {
  let appliedSnapshot: AppliedExternalSettingsSnapshot | null = null;
  const ref = deps.formatDeviceRef ?? ((id: string) => id);

  function reset(): void {
    appliedSnapshot = null;
  }

  function refreshBaseline(): void {
    if (!deps.isOwner()) {
      appliedSnapshot = null;
      return;
    }
    appliedSnapshot = captureSnapshot(deps.readDeviceLinkSettings());
  }

  function setRemoteDesktopEnabledBaseline(enabled: boolean): void {
    if (appliedSnapshot) {
      appliedSnapshot = { ...appliedSnapshot, remoteDesktopEnabled: enabled };
    }
  }

  function setRemoteTerminalEnabledBaseline(enabled: boolean): void {
    if (appliedSnapshot) {
      appliedSnapshot = { ...appliedSnapshot, remoteTerminalEnabled: enabled };
    }
  }

  function markControllerRestoredBaseline(deviceId: string): void {
    if (appliedSnapshot) {
      appliedSnapshot = {
        ...appliedSnapshot,
        revokedControllers: appliedSnapshot.revokedControllers.filter((id) => id !== deviceId),
      };
    }
  }

  function poll(
    prefetchedSettings?: ReturnType<ExternalSettingsPollerDeps<never>['readDeviceLinkSettings']>,
    publishLocalControlAccess = false,
  ): void {
    const client = deps.getClient();
    const isOwner = Boolean(client && deps.isOwner());
    if (!isOwner && !publishLocalControlAccess) return;
    const prev = appliedSnapshot;
    const current = captureSnapshot(prefetchedSettings ?? deps.readDeviceLinkSettings());
    const newlyRevoked = prev
      ? current.revokedControllers.filter((id) => !prev.revokedControllers.includes(id))
      : [];
    const restored = prev
      ? prev.revokedControllers.filter((id) => !current.revokedControllers.includes(id))
      : [];
    if (
      publishLocalControlAccess ||
      (prev &&
        (prev.remoteControlEnabled !== current.remoteControlEnabled ||
          newlyRevoked.length > 0 ||
          restored.length > 0))
    ) {
      deps.broadcastControlEnabledChanged?.(current.remoteControlEnabled, current.revokedControllers);
    }
    if (!client || !isOwner) return;
    appliedSnapshot = current;

    deps.syncRemoteControlAccessGeneration();
    if (!prev) return;

    if (prev.remoteTerminalEnabled !== current.remoteTerminalEnabled) {
      deps.onRemoteTerminalEnabledChanged?.(current.remoteTerminalEnabled);
      deps.log?.info(
        `remote terminal ${current.remoteTerminalEnabled ? 'enabled' : 'disabled'} (external settings change)`,
      );
    }

    if (prev.remoteControlEnabled !== current.remoteControlEnabled) {
      client.sendPresence({
        remoteControlEnabled: current.remoteControlEnabled,
        ...(prev.remoteDesktopEnabled !== current.remoteDesktopEnabled
          ? { remoteDesktopEnabled: current.remoteDesktopEnabled }
          : {}),
      });
      if (!current.remoteControlEnabled) {
        deps.cancelPendingPowerActions?.();
        deps.dropAllControllers(client, 'toggle-off');
      }
      deps.onTaskActivityShareChanged?.();
      deps.log?.info(
        `remote control ${current.remoteControlEnabled ? 'enabled' : 'disabled'} (external settings change)`,
      );
    } else if (current.remoteControlRevocationVersion > prev.remoteControlRevocationVersion) {
      deps.cancelPendingPowerActions?.();
      const dropped = deps.dropControllersBeforeRevocation(
        client,
        'toggle-off',
        current.remoteControlRevocationVersion,
      );
      for (const deviceId of dropped) {
        deps.invalidatePluginSync?.(deviceId);
        deps.handleControllerOffline(deviceId);
        if (!deps.reconcileConsentAuth) {
          deps.onControllerGone?.(deviceId);
        }
      }
      client.sendPresence({
        remoteControlEnabled: current.remoteControlEnabled,
        ...(prev.remoteDesktopEnabled !== current.remoteDesktopEnabled
          ? { remoteDesktopEnabled: current.remoteDesktopEnabled }
          : {}),
      });
      deps.onTaskActivityShareChanged?.();
      deps.log?.info(
        `remote control revoked and re-enabled externally; dropped ${dropped.length} stale controller link(s)`,
      );
    } else if (prev.remoteDesktopEnabled !== current.remoteDesktopEnabled) {
      client.sendPresence({ remoteDesktopEnabled: current.remoteDesktopEnabled });
      deps.log?.info(
        `remote desktop ${current.remoteDesktopEnabled ? 'enabled' : 'disabled'} (external settings change)`,
      );
    }

    for (const deviceId of newlyRevoked) {
      deps.cancelPendingPowerActions?.({ controllerDeviceId: deviceId });
      deps.invalidatePluginSync?.(deviceId);
      deps.bumpDeviceAccessGeneration(deviceId);
      try {
        client.closeLink(deviceId, 'revoked', 'inbound');
      } catch (err) {
        deps.log?.warn(
          `closeLink failed while applying external revoke for ${ref(deviceId)}: ${String(err)}`,
        );
      }
      deps.forgetControllerInvokeState(deviceId);
      deps.handleControllerOffline(deviceId);
      deps.onControllerGone?.(deviceId);
      deps.purgeRevokedController(deviceId);
      deps.log?.info(`access revoked for controller ${ref(deviceId)} (external settings change)`);
    }

    const candidateDeviceIds = new Set<string>([
      ...Object.keys(current.controllerRevocationVersions),
      ...deps.getTrackedControllerIds(),
    ]);
    const bumpedDeviceVersions = new Map<string, number>();
    for (const deviceId of candidateDeviceIds) {
      if (current.revokedControllers.includes(deviceId)) continue;
      const currentVersion = effectiveControllerRevocationVersion(current, deviceId);
      const prevVersion = effectiveControllerRevocationVersion(prev, deviceId);
      if (currentVersion <= prevVersion) continue;

      deps.syncDeviceAccessGeneration(deviceId);
      bumpedDeviceVersions.set(deviceId, currentVersion);
    }

    let droppedStaleRestoredCount = 0;
    const restoredForNotification = new Set<string>(restored);
    if (bumpedDeviceVersions.size > 0) {
      const trackedIds = new Set(deps.getTrackedControllerIds());
      const bumpedDeviceIds = new Set(bumpedDeviceVersions.keys());
      const droppedPerDevice = deps.dropControllersBeforeRevocation(
        client,
        'revoked',
        current.remoteControlRevocationVersion,
        (deviceId) => effectiveControllerRevocationVersion(current, deviceId),
        bumpedDeviceIds,
      );
      const droppedSet = new Set(droppedPerDevice);
      for (const [deviceId] of bumpedDeviceVersions) {
        deps.cancelPendingPowerActions?.({ controllerDeviceId: deviceId });
        if (!deps.reconcileConsentAuth && (droppedSet.has(deviceId) || !trackedIds.has(deviceId))) {
          deps.onControllerGone?.(deviceId);
        }
        if (droppedSet.has(deviceId) || !trackedIds.has(deviceId)) {
          droppedStaleRestoredCount += 1;
          restoredForNotification.add(deviceId);
          deps.invalidatePluginSync?.(deviceId);
          deps.noteControllerAccessAllowed(deviceId);
          deps.log?.info(`access revoked and restored externally for controller ${ref(deviceId)}`);
        }
      }
    }

    const globalRevocationBumped =
      current.remoteControlRevocationVersion > prev.remoteControlRevocationVersion;
    const floorBumped = current.controllerRevocationFloor > prev.controllerRevocationFloor;
    if (globalRevocationBumped || floorBumped || bumpedDeviceVersions.size > 0) {
      deps.reconcileConsentAuth?.();
    }

    if (restored.length > 0 || droppedStaleRestoredCount > 0) {
      for (const deviceId of restored) deps.noteControllerAccessAllowed(deviceId);
      for (const deviceId of restoredForNotification) deps.onPeerRestored?.(deviceId);
      client.sendPresence({ remoteControlEnabled: current.remoteControlEnabled });
      if (restored.length > 0) {
        deps.log?.info(`access restored for ${restored.length} controller(s) (external settings change)`);
      }
    }
  }

  return {
    reset,
    refreshBaseline,
    setRemoteDesktopEnabledBaseline,
    setRemoteTerminalEnabledBaseline,
    markControllerRestoredBaseline,
    poll,
  };
}
