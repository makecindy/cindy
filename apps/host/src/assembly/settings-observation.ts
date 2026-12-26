import type { DeviceLinkCloseEpochs } from '@cindy/maker-shared/device-link-revocation';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import path from 'node:path';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { controlFileDigest, controlFileVersion } from '../../../desktop/src/main/device-link/controlCommitCore.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { DEVICE_LINK_SETTINGS_FILE } from '../../../desktop/src/main/device-link/newProfileDefaults.js';
import { deviceLinkSettingsObservation } from '../../../desktop/src/main/device-link/settingsObservationClientCore.js';
import { getRemoteControlAccountForSession, type createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createDesktopOwnedSettings, desktopProfileKey } from '../device-link/desktop-owned-settings.js';
import { bindObservedSettings, createSettingsObservation } from '../device-link/settingsObservationCore.js';
import { createSettingsOwnership, type SettingsOwnership } from '../device-link/settingsOwnershipCore.js';
import { getHostDocumentLifetime, hostDocumentEnding, requireHostWindowBinding } from '../ipc/document-lifetime.js';
import { isProcessAliveStrict } from '../../../desktop/src/main/hostAttachConsistencyCore.js';

function deny(): never {
  return throwIpcError('PERMISSION_DENIED', 'Desktop settings observation requires the native main window');
}

type SettingsStore = ReturnType<typeof createDeviceLinkSettingsStore>;

function inspectByVersion(store: SettingsStore, file: string): SettingsStore {
  let memo: { version: string; account: string | null | false; value: ReturnType<SettingsStore['inspectDeviceLinkSettings']> } | undefined;
  return {
    ...store,
    inspectDeviceLinkSettings(accountScope) {
      if (accountScope !== undefined) return store.inspectDeviceLinkSettings(accountScope);
      const version = controlFileVersion(file);
      const account = getRemoteControlAccountForSession();
      if (version && memo?.version === version && memo.account === account) return memo.value;
      const value = store.inspectDeviceLinkSettings();
      memo = version && controlFileVersion(file) === version && getRemoteControlAccountForSession() === account
        ? { version, account, value } : undefined;
      return value;
    },
  };
}

function withinTurn<T>(read: () => T) {
  let held: { value: T } | undefined;
  return () => {
    if (held) return held.value;
    const value = read();
    held = { value };
    queueMicrotask(() => { held = undefined; });
    return value;
  };
}

function rereadSettings(store: SettingsStore, file: string) {
  const version = controlFileVersion(file);
  store.readDeviceLinkSettings(true);
  const inspected = store.inspectDeviceLinkSettings();
  if (!version || inspected.status !== 'ready' || !controlFileDigest(file, version) || controlFileVersion(file) !== version) {
    throw new Error('Desktop settings are not readable yet');
  }
}

export function createHostSettingsOwnership(profileDir: string, desktopGone = (pid: number) => !isProcessAliveStrict(pid)) {
  const file = path.join(profileDir, DEVICE_LINK_SETTINGS_FILE);
  let store: SettingsStore | undefined;
  const ownership = createSettingsOwnership({
    reread() {
      if (!store) throw new Error('No Host settings store is attached');
      rereadSettings(store, file);
    },
    desktopGone: witness => desktopGone(witness.pid),
  });
  return {
    ownership,
    adopt(next: SettingsStore) {
      store = next;
      return () => { if (store === next) store = undefined; };
    },
  };
}

export type HostSettingsOwnership = ReturnType<typeof createHostSettingsOwnership>;

export function createHostSettingsObservation(ports: {
  instanceId: string;
  profileDir: string;
  holdGeneration(): number;
  held(): boolean;
  committed?(version: string | undefined): void;
  ownership?: HostSettingsOwnership;
}) {
  const file = path.join(ports.profileDir, DEVICE_LINK_SETTINGS_FILE);
  const ownerId = () => isAppSessionBoundaryPending() ? null : activeOwnerScopeKey();
  const profileKey = withinTurn(() => desktopProfileKey(ports.profileDir));
  const observation = createSettingsObservation({
    hostInstance: ports.instanceId, ownerId, profileKey,
    holdGeneration: ports.holdGeneration, held: ports.held, fileVersion: () => controlFileVersion(file),
    fileDigest: version => controlFileDigest(file, version), committed: ports.committed,
    ...ports.ownership ? { ownership: ports.ownership.ownership, pidAlive: isProcessAliveStrict } : {},
  });
  let attached = false;
  function attach(store: SettingsStore, closeEpochs?: () => DeviceLinkCloseEpochs) {
    if (attached) throw new Error('Desktop settings observation reader already attached');
    attached = true;
    const reader = createDesktopOwnedSettings(inspectByVersion(store, file), {
      profileDir: ports.profileDir, ownerId, evidence: observation.evidence, closeEpochs, profileKey,
    });
    ports.ownership?.adopt(store);
    return {
      store: reader.store, settings: bindObservedSettings(reader, observation, ports.instanceId),
      ...ports.ownership ? { ownership: ports.ownership.ownership as SettingsOwnership } : {},
    };
  }
  function connection(ctx: HostIpcHandlerContext) {
    const stamp = getActiveDataOwnerPushStamp();
    if (ctx.caller !== 'local' || getDeviceLinkInvokeContext() || !ctx.assertCallerAuthorized || ctx.signal.aborted ||
        ctx.nativeHostInstance !== ports.instanceId || !ctx.callerDocument || !stamp.dataOwnerId ||
        ctx.owner.dataOwnerId !== stamp.dataOwnerId || ctx.owner.ownerGeneration !== stamp.ownerGeneration) deny();
    const binding = requireHostWindowBinding(ctx);
    const lifetime = getHostDocumentLifetime(ctx);
    const endedNormally = hostDocumentEnding(ctx);
    if (binding.windowRole !== 'main') deny();
    ctx.assertCallerAuthorized();
    return {
      key: JSON.stringify([ports.instanceId, ctx.nativeHostInstance, ctx.callerDocument, binding.connectionGeneration]),
      signal: lifetime,
      endedNormally,
      current() {
        const now = getActiveDataOwnerPushStamp();
        return !isAppSessionBoundaryPending() && now.dataOwnerId === stamp.dataOwnerId && now.ownerGeneration === stamp.ownerGeneration;
      },
    };
  }
  return {
    entry: deviceLinkSettingsObservation,
    observation,
    attach,
    binding: ([message]: readonly unknown[], ctx: HostIpcHandlerContext) => observation.receive(message, connection(ctx)),
  };
}

export function assembleDesktopSettingsObservation(store: SettingsStore, ports: Parameters<typeof createHostSettingsObservation>[0] & {
  closeEpochs?(): DeviceLinkCloseEpochs;
}) {
  const host = createHostSettingsObservation(ports);
  const { store: readStore, settings } = host.attach(store, ports.closeEpochs);
  return { entry: host.entry, store: readStore, settings, observation: host.observation, binding: host.binding };
}
