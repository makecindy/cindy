import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionStable } from '../appSessionState.js';
import { getDeviceId } from '../authManager.js';
import { getLocalDeviceDisplayName } from '../device-link/index.js';
import { accountProviderReadinessBarrier } from '../maker-host/account-provider-readiness-barrier.js';
import { getActiveCustomProviderConfigs, onActiveCatalogChanged } from '../maker-host/active-catalog.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { onProviderDisableChange } from '../maker-host/model-disable-store.js';
import { readProviderRunLocation } from '../maker-host/provider-run-location-store.js';
import {
  isRemoteProviderInvocationAllowed,
  onRemoteProviderAccessChanged,
} from '../maker-host/remote-provider-access-store.js';
import { listPluginEngineViews, onPluginEnginesChanged } from '../maker-ipc/pluginEnginesIpc.js';
import { ownerScopedPath } from '../ownerContext.js';
import { onLocalProvidersChanged } from './localProviderChanges.js';
import { createLocalProviderReader } from './localProviderFacts.js';
import { createLocalProvidersLoaded } from './localProvidersLoaded.js';
import {
  desktopProviderSync,
  desktopProviderSyncAccount,
  desktopProviderSyncEndpoint,
} from './providerSync.desktop.js';
import { createProviderUseRecordFileStorage, providerUseRecordFileName } from './providerSyncStorage.js';
import { createProviderUse } from './providerUseCore.js';
import { createProviderUseRecorder } from './providerUseRecorderCore.js';

const log = desktopMakerLogger.child('provider-use');

const desktopProviderUseRecorder = createProviderUseRecorder({
  sync: desktopProviderSync,
  storage: createProviderUseRecordFileStorage({
    account: desktopProviderSyncAccount,
    filePath: () => ownerScopedPath('provider-sync', providerUseRecordFileName(desktopProviderSyncEndpoint())),
    log,
  }),
  account: desktopProviderSyncAccount,
  deviceId: () => getDeviceId() || null,
  device: () => ({ name: getLocalDeviceDisplayName(), platform: process.platform }),
  readLocalProviders: createLocalProviderReader({
    ready: createLocalProvidersLoaded({
      barrier: accountProviderReadinessBarrier,
      scope: () => activeOwnerScopeKey(),
      boundaryPending: () => isAppSessionBoundaryPending(),
    }),
    providers: () => getDesktopProviderService({ allowSideEffects: false }).listProviders({
      allowSideEffects: false,
      snapshotOnly: true,
      includeMediaReadiness: false,
      includeAccountPresentation: false,
    }),
    customConfigs: () => getActiveCustomProviderConfigs(),
    pluginEngines: () => listPluginEngineViews(),
    runLocation: (providerId) => readProviderRunLocation(providerId),
    remoteAllowed: (providerId) => isRemoteProviderInvocationAllowed(providerId),
  }, log),
  log,
  now: () => Date.now(),
});

const desktopProviderUse = createProviderUse({
  sync: desktopProviderSync,
  recorder: desktopProviderUseRecorder,
  onLocalChange(changed) {
    const offs = [
      onLocalProvidersChanged(changed),
      onActiveCatalogChanged(changed),
      onProviderDisableChange(changed),
      onRemoteProviderAccessChanged(changed),
      onPluginEnginesChanged(changed),
      onAppSessionStable(() => desktopProviderUseResumed(false)),
    ];
    return () => { for (const off of offs) off(); };
  },
});

export function startDesktopProviderUse(): void {
  desktopProviderUse.start();
}

export function desktopProviderUseResumed(missed: boolean): void {
  desktopProviderUse.resumed(missed);
}
