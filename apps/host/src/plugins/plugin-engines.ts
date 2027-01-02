import { AsyncLocalStorage } from 'node:async_hooks';
import { PLUGIN_ENGINES_CHANGED_CHANNEL } from '@cindy/device-link';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import { getPluginHarnessRegistry } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import { isDeviceLinkInvoke } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import type { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import {
  onPluginEnginePrefsChanged,
  readPluginEnginePrefs,
  updatePluginEnginePrefs,
} from '../../../desktop/src/main/maker-host/plugin-engine-prefs-store.js';
import { createPluginEngineRemoteUse } from '../../../desktop/src/main/maker-host/pluginEngineRemoteUseCore.js';
import { createRemoteProviderAccessStore } from '../../../desktop/src/main/maker-host/remoteProviderAccessStoreCore.js';
import { registerPluginEnginesIpc } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import {
  isPluginEngineDefaultAccountOnBase,
  listPluginEngineSeparateProviders,
  readPluginEnginePoolModels,
  onPluginEngineAccountsChanged,
  readPluginEngineTaskUsage,
} from '../../../desktop/src/main/plugin-engine-accounts/runtime.js';
import { PLUGIN_ENGINES_INVOKE, type PluginEngineView } from '../../../desktop/src/shared/pluginEngines.js';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';

export interface HostPluginEnginesDeps {
  availabilityPolicy: Pick<ReturnType<typeof createAvailabilityPolicy>, 'withAvailabilityPolicyMutation'>;
  remoteAccessStore?: ReturnType<typeof createRemoteProviderAccessStore>;
  publish(channel: string, payload: unknown, ownerStamp?: DataOwnerPushStamp): void;
  isCurrentOwner?(stamp: DataOwnerPushStamp): boolean;
  isDeviceLinkInvoke?(): boolean;
  isProfileHeld?(): boolean;
  profileHoldGeneration?(): number;
}

export function createHostPluginEngines(deps: HostPluginEnginesDeps) {
  const usageWriteGuard = new AsyncLocalStorage<() => boolean>();
  const captureCanWrite = (extra?: () => boolean): (() => boolean) => {
    const startHoldGen = deps.profileHoldGeneration?.();
    return () => !deps.isProfileHeld?.()
      && (startHoldGen === undefined || deps.profileHoldGeneration?.() === startHoldGen)
      && (extra ? extra() : true);
  };
  const remoteAccessStore = deps.remoteAccessStore ?? createRemoteProviderAccessStore({
    withAvailabilityPolicyMutation: (providerId, work) =>
      deps.availabilityPolicy.withAvailabilityPolicyMutation(providerId, work),
  });
  const remoteUse = createPluginEngineRemoteUse({
    isRemoteProviderInvocationAllowed: (providerId) => remoteAccessStore.isRemoteProviderInvocationAllowed(providerId),
    setRemoteProviderInvocationEnabled: (providerId, enabled, options) => remoteAccessStore.setRemoteProviderInvocationEnabled(providerId, enabled, options),
    listSeparateProviderSuffixes: (engineKey) => listPluginEngineSeparateProviders(engineKey).map((item) => item.suffix),
    isUnpooledBaseAllowed: (engineKey) => isPluginEngineDefaultAccountOnBase(engineKey),
    guestSharingSupported: false,
  });
  const remoteModelAccess = createRemoteModelAccessStore({
    withMutation: (providerId, work) => deps.availabilityPolicy.withAvailabilityPolicyMutation(providerId, work),
    filePath: () => ownerScopedPath('remote-model-access.json'),
    scopeKey: () => activeOwnerScopeKey(),
  });
  type PluginEnginesIpcHandler = (...args: unknown[]) => unknown;
  const handlers = new Map<string, PluginEnginesIpcHandler>();
  const isCurrentOwner = deps.isCurrentOwner ?? ((stamp: DataOwnerPushStamp) => {
    const current = getActiveDataOwnerPushStamp();
    return !isAppSessionBoundaryPending()
      && stamp.dataOwnerId === current.dataOwnerId
      && stamp.ownerGeneration === current.ownerGeneration;
  });
  const disposeIpc = registerPluginEnginesIpc({
    handle: (channel, listener) => {
      handlers.set(channel, listener as PluginEnginesIpcHandler);
    },
    assertTrusted: () => {},
    broadcast: (channel, payload) => deps.publish(channel, payload, getActiveDataOwnerPushStamp()),
    notifyRemoteChanged: () => deps.publish(PLUGIN_ENGINES_CHANGED_CHANNEL, {}),
    isDeviceLinkInvoke: deps.isDeviceLinkInvoke ?? isDeviceLinkInvoke,
    remoteUse: {
      read: remoteUse.pluginEngineRemoteUse,
      set: remoteUse.setPluginEngineRemoteUse,
      onChange: (listener) => remoteAccessStore.onRemoteProviderAccessChanged(() => listener()),
    },
    settings: {
      read: readPluginEnginePrefs,
      update: updatePluginEnginePrefs,
      onChange: onPluginEnginePrefsChanged,
    },
    readTaskUsage: (key, sessionId, options) => readPluginEngineTaskUsage(key, sessionId, {
      ...options,
      canWrite: usageWriteGuard.getStore() ?? captureCanWrite(),
    }),
    accountProviders: {
      list: listPluginEngineSeparateProviders,
      models: readPluginEnginePoolModels,
      onChange: (listener) => onPluginEngineAccountsChanged((_providerId, change) => { if (!change) listener(); }),
      isDefaultOnBase: isPluginEngineDefaultAccountOnBase,
    },
    isCurrentOwner,
  });

  const invoke = (channel: string, args: readonly unknown[] = []): unknown => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`Plugin engines handler not registered: ${channel}`);
    return handler({}, ...args);
  };

  return {
    invoke,
    list: () => invoke(PLUGIN_ENGINES_INVOKE.LIST) as PluginEngineView[],
    refresh: (targetGhostId?: unknown) => invoke(PLUGIN_ENGINES_INVOKE.REFRESH, targetGhostId !== undefined ? [targetGhostId] : []),
    usage: (key: unknown, task?: unknown, options?: { canWrite?: () => boolean }) =>
      usageWriteGuard.run(captureCanWrite(options?.canWrite), () =>
        invoke(PLUGIN_ENGINES_INVOKE.USAGE, task !== undefined ? [key, task] : [key])),
    setRemoteUse: (input: unknown) => invoke(PLUGIN_ENGINES_INVOKE.SET_REMOTE_USE, [input]),
    setPrefs: (input: unknown) => invoke(PLUGIN_ENGINES_INVOKE.SET_PREFS, [input]),
    remoteUse,
    remoteModelAccess,
    isRemoteAccessAllowed: (providerId: string): boolean => remoteAccessStore.isRemoteProviderInvocationAllowed(providerId, { fresh: true }),
    async revokeRemoteAccess(providerId: string): Promise<void> {
      await remoteAccessStore.setRemoteProviderInvocationEnabled(providerId, false, { onlyIfAllowed: true });
    },
    onAccessChanged(listener: () => void): () => void {
      const offAccess = remoteAccessStore.onRemoteProviderAccessChanged(() => listener());
      const offPrefs = onPluginEnginePrefsChanged(listener);
      const offModels = remoteModelAccess.subscribe(listener);
      const offRegistry = getPluginHarnessRegistry().onChange(() => listener());
      const offAccounts = onPluginEngineAccountsChanged((_providerId, change) => { if (!change) listener(); });
      return () => {
        offAccess();
        offPrefs();
        offModels();
        offRegistry();
        offAccounts();
      };
    },
    dispose() {
      disposeIpc();
      handlers.clear();
    },
  };
}
