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
  reconcileConsentAuth?: () => void;
  invalidatePluginSync?: (deviceId: string) => void;
  cancelPendingPowerActions?: (filter?: { controllerDeviceId?: string }) => void;
  onRemoteTerminalEnabledChanged?: (remoteTerminalEnabled: boolean) => void;
  broadcastControlEnabledChanged?: (remoteControlEnabled: boolean) => void;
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

/**
 * Owner-side external settings synchronizer shared by desktop runtime and unit tests.
 *
 * Uses persisted monotonic revocation versions to catch cross-instance disable->re-enable
 * and revoke->restore cycles that occurred between polls, while checking each link's
 * admitted revocation version so fresh connections established after restore are never
 * torn down by a delayed poll.
 */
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

  function poll(
    prefetchedSettings?: ReturnType<ExternalSettingsPollerDeps<never>['readDeviceLinkSettings']>,
  ): void {
    const client = deps.getClient();
    if (!client || !deps.isOwner()) return;
    const prev = appliedSnapshot;
    const current = captureSnapshot(prefetchedSettings ?? deps.readDeviceLinkSettings());
    appliedSnapshot = current;

    // Apply the same permission boundary for an external settings write before
    // any link teardown below, so a lost close frame cannot leave stale work
    // running inside a previous permission generation.
    deps.syncRemoteControlAccessGeneration();
    if (!prev) return;

    if (prev.remoteTerminalEnabled !== current.remoteTerminalEnabled) {
      deps.onRemoteTerminalEnabledChanged?.(current.remoteTerminalEnabled);
      deps.log?.info(
        `remote terminal ${current.remoteTerminalEnabled ? 'enabled' : 'disabled'} (external settings change)`,
      );
    }

    if (prev.remoteControlEnabled !== current.remoteControlEnabled) {
      deps.broadcastControlEnabledChanged?.(current.remoteControlEnabled);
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
      // Another instance toggled remote control off and back on before this poll saw `false`.
      // Drop ONLY controllers whose admitted link predates the revocation version, preserving
      // any fresh connections already admitted under the restored authorization.
      deps.cancelPendingPowerActions?.();
      const dropped = deps.dropControllersBeforeRevocation(
        client,
        'toggle-off',
        current.remoteControlRevocationVersion,
      );
      for (const deviceId of dropped) {
        deps.invalidatePluginSync?.(deviceId);
        deps.handleControllerOffline(deviceId);
        // Global remote-control toggle-off retires only stale inbound links; do not cancel
        // valid outgoing consent requests to `deviceId` via peerRevoked when version-aware
        // reconcileConsentAuth handles incoming consent expiry below.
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

    const newlyRevoked = current.revokedControllers.filter(
      (id) => !prev.revokedControllers.includes(id),
    );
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

      // Sync the observed revocation version without double-bumping a fresh post-restore grant.
      deps.syncDeviceAccessGeneration(deviceId);
      bumpedDeviceVersions.set(deviceId, currentVersion);
    }

    let droppedStaleRestoredCount = 0;
    if (bumpedDeviceVersions.size > 0) {
      const trackedIds = new Set(deps.getTrackedControllerIds());
      const bumpedDeviceIds = new Set(bumpedDeviceVersions.keys());
      // Reuse the exact same dropControllersBeforeRevocation cleanup policy as global polling:
      // peers holding only fresh post-restore versioned invoke state + evicted version-map
      // unversioned topics have only their unversioned state conservatively purged without
      // tearing down valid in-flight/cached calls or bumping remoteInvokeLinkEpoch.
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
        if (droppedSet.has(deviceId)) {
          droppedStaleRestoredCount += 1;
          deps.invalidatePluginSync?.(deviceId);
          deps.noteControllerAccessAllowed(deviceId);
          deps.log?.info(`access revoked and restored externally for controller ${ref(deviceId)}`);
        } else if (!trackedIds.has(deviceId)) {
          // Peer had no tracked dispatch link/invoke (e.g. only consent or plugin-sync state).
          deps.invalidatePluginSync?.(deviceId);
          deps.noteControllerAccessAllowed(deviceId);
          deps.log?.info(`access revoked and restored externally for controller ${ref(deviceId)}`);
        }
      }
    }

    // Reconcile independent remote-control consent state across ALL revocation version bumps
    // (global remoteControlRevocationVersion, per-device versions, and evicted-table floor),
    // including peers with no dispatch link or invoke yet.
    const globalRevocationBumped =
      current.remoteControlRevocationVersion > prev.remoteControlRevocationVersion;
    const floorBumped = current.controllerRevocationFloor > prev.controllerRevocationFloor;
    if (globalRevocationBumped || floorBumped || bumpedDeviceVersions.size > 0) {
      deps.reconcileConsentAuth?.();
    }

    const restored = prev.revokedControllers.filter(
      (id) => !current.revokedControllers.includes(id),
    );
    if (restored.length > 0 || droppedStaleRestoredCount > 0) {
      for (const deviceId of restored) deps.noteControllerAccessAllowed(deviceId);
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
    poll,
  };
}
