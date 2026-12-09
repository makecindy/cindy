import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionStable } from '../appSessionState.js';
import { createDesktopAccountPreferences } from '../account-preferences/accountPreferences.desktop.js';
import { getDeviceId } from '../authManager.js';
import { getLocalDeviceDisplayName } from '../device-link/index.js';
import { accountProviderReadinessBarrier } from '../maker-host/account-provider-readiness-barrier.js';
import { getActiveCustomProviderConfigs, onActiveCatalogChanged } from '../maker-host/active-catalog.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { withAvailabilityPolicyMutation } from '../device-link/providerShareAvailabilityPolicy.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { onProviderDisableChange } from '../maker-host/model-disable-store.js';
import { readProviderRunLocation } from '../maker-host/provider-run-location-store.js';
import {
  isRemoteProviderInvocationAllowed,
  onRemoteProviderAccessChanged,
  setRemoteProviderInvocationEnabled,
} from '../maker-host/remote-provider-access-store.js';
import { listPluginEngineViews, onPluginEnginesChanged } from '../maker-ipc/pluginEnginesIpc.js';
import { ownerScopedPath } from '../ownerContext.js';
import type {
  ProviderUseSetCellInput,
  ProviderUseSetCellResult,
  ProviderUseView,
} from '../../shared/providerUseView.js';
import { onLocalProvidersChanged } from './localProviderChanges.js';
import { createLocalProviderReader } from './localProviderFacts.js';
import { applyProviderUseLocally } from './localProviderUseApply.js';
import { createLocalProvidersLoaded } from './localProvidersLoaded.js';
import { setProviderListingGate } from './providerListingGate.js';
import {
  desktopProviderSync,
  desktopProviderSyncAccount,
  desktopProviderSyncEndpoint,
} from './providerSync.desktop.js';
import {
  createProviderSyncSwitchFileStorage,
  createProviderUseRecordFileStorage,
  providerSyncSwitchFileName,
  providerUseRecordFileName,
} from './providerSyncStorage.js';
import { createProviderSyncSwitch, providerSyncForcedByEnv } from './providerSyncSwitchCore.js';
import { createProviderUse } from './providerUseCore.js';
import { createProviderUseRecorder } from './providerUseRecorderCore.js';
import { buildProviderUseView, providerListingAllowed, setProviderUseCell } from './providerUseViewCore.js';

const log = desktopMakerLogger.child('provider-use');
const VIEW_CHANGE_DELAY_MS = 150;

const viewListeners = new Set<() => void>();
let viewTimer: ReturnType<typeof setTimeout> | null = null;

function viewChanged(): void {
  if (viewTimer) return;
  viewTimer = setTimeout(() => {
    viewTimer = null;
    for (const listener of [...viewListeners]) {
      try { listener(); } catch { log.warn('provider use view listener failed'); }
    }
  }, VIEW_CHANGE_DELAY_MS);
}

export const desktopProviderSyncSwitch = createProviderSyncSwitch({
  preferences: createDesktopAccountPreferences('providers'),
  storage: createProviderSyncSwitchFileStorage({
    account: desktopProviderSyncAccount,
    filePath: () => ownerScopedPath('provider-sync', providerSyncSwitchFileName(desktopProviderSyncEndpoint())),
    log,
  }),
  account: desktopProviderSyncAccount,
  deviceId: () => getDeviceId() || null,
  forced: () => providerSyncForcedByEnv(process.env.CINDY_PROVIDER_SYNC),
  now: () => Date.now(),
  log,
});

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
  async applyLocal(fact, choice) {
    await applyProviderUseLocally(fact, choice, (providerId, work) => withAvailabilityPolicyMutation(providerId, work));
    log.info('provider use applied here', { kind: fact.kind, mode: choice.mode });
    viewChanged();
  },
  remoteAccess: {
    allowed: (fact) => isRemoteProviderInvocationAllowed(fact.localId),
    async set(fact, enabled) {
      await setRemoteProviderInvocationEnabled(fact.localId, enabled);
      log.info('remote access followed the table', { kind: fact.kind, enabled });
      viewChanged();
    },
  },
  log,
  now: () => Date.now(),
});

const desktopProviderUse = createProviderUse({
  sync: desktopProviderSync,
  recorder: desktopProviderUseRecorder,
  switch: desktopProviderSyncSwitch,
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

const viewPorts = {
  sync: desktopProviderSync,
  recorder: desktopProviderUseRecorder,
  switch: desktopProviderSyncSwitch,
  use: desktopProviderUse,
  deviceId: () => getDeviceId() || null,
};

desktopProviderSyncSwitch.subscribe(viewChanged);
setProviderListingGate((requesterDeviceId, providerId) => desktopProviderListingAllowed(requesterDeviceId, providerId));
desktopProviderSync.subscribe(viewChanged);
desktopProviderUse.onRunningChange(viewChanged);

export function startDesktopProviderUse(): void {
  desktopProviderUse.start();
}

export function desktopProviderUseResumed(missed: boolean): void {
  desktopProviderUse.resumed(missed);
}

export function notifyDesktopProviderUsePreferenceChanged(key: string): void {
  desktopProviderSyncSwitch.notifyPreferenceChanged(key);
  desktopProviderSync.notifyPreferenceChanged(key);
}

export function getDesktopProviderUseView(): ProviderUseView {
  return buildProviderUseView(viewPorts);
}

export function setDesktopProviderUseCell(input: ProviderUseSetCellInput): Promise<ProviderUseSetCellResult> {
  return setProviderUseCell(viewPorts, input);
}

export async function setDesktopProviderSyncEnabled(enabled: boolean): Promise<ProviderUseView> {
  await desktopProviderSyncSwitch.set(enabled);
  return getDesktopProviderUseView();
}

export function onDesktopProviderUseViewChanged(listener: () => void): () => void {
  viewListeners.add(listener);
  return () => { viewListeners.delete(listener); };
}

export function desktopProviderListingAllowed(requesterDeviceId: string, providerId: string): boolean {
  return providerListingAllowed(viewPorts, requesterDeviceId, providerId);
}
