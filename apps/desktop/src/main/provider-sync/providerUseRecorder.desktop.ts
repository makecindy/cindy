import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionStable } from '../appSessionState.js';
import { createDesktopAccountPreferences } from '../account-preferences/accountPreferences.desktop.js';
import { getDeviceId } from '../authManager.js';
import { getLocalDeviceDisplayName } from '../device-link/index.js';
import { delegatedProviderShareLeases } from '../device-link/providerShareDelegatedAccess.js';
import { getProviderShareHostCompleteSnapshot, onProviderShareHostChanged } from '../device-link/providerShareHost.js';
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
import { createModelGroupAccountSync } from '../model-groups/modelGroupAccountSync.js';
import { ownerScopedPath } from '../ownerContext.js';
import { listProviderGroups, onProviderGroupChanged, readProviderGroup } from '../provider-group/store.js';
import { remoteAgentHostRunningProviders } from '../remote-agent/host/service.js';
import type {
  ProviderUseSetCellInput,
  ProviderUseSetCellResult,
  ProviderUseView,
} from '../../shared/providerUseView.js';
import { onLocalProvidersChanged } from './localProviderChanges.js';
import { createLocalProviderReader, type LocalProviderSources } from './localProviderFacts.js';
import { applyProviderUseLocally } from './localProviderUseApply.js';
import { createLocalProvidersLoaded } from './localProvidersLoaded.js';
import { setProviderListingGate, setProviderUseDecisionGate } from './providerListingGate.js';
import {
  desktopProviderSync,
  desktopProviderSyncAccount,
  desktopProviderSyncEndpoint,
} from './providerSync.desktop.js';
import {
  createModelGroupSyncFileStorage,
  createProviderSyncSwitchFileStorage,
  createProviderUseRecordFileStorage,
  modelGroupSyncFileName,
  providerSyncSwitchFileName,
  providerUseRecordFileName,
} from './providerSyncStorage.js';
import { createProviderSyncSwitch, providerSyncForcedByEnv } from './providerSyncSwitchCore.js';
import { createProviderUse } from './providerUseCore.js';
import { createProviderUseViewChanges } from './providerUseIpcCore.js';
import { createProviderUseRecorder } from './providerUseRecorderCore.js';
import {
  buildProviderUseView,
  providerListingAllowed,
  providerUseDecisionFor,
  setProviderUseCell,
  type ProviderUseRoutingDecision,
} from './providerUseViewCore.js';

const log = desktopMakerLogger.child('provider-use');

const viewListeners = new Set<() => void>();
const viewChanged = createProviderUseViewChanges(() => {
  for (const listener of [...viewListeners]) {
    try { listener(); } catch { log.warn('provider use view listener failed'); }
  }
}).changed;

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

const localProviders: LocalProviderSources = {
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
};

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
  readLocalProviders: createLocalProviderReader(localProviders, log),
  async applyLocal(fact, choice) {
    await applyProviderUseLocally(fact, choice, (providerId, work) => withAvailabilityPolicyMutation(providerId, work));
    log.info('provider use applied here', { kind: fact.kind, mode: choice.mode });
    viewChanged();
  },
  remoteAccess: {
    allowed: (fact) => isRemoteProviderInvocationAllowed(fact.localId),
    inUse: (fact) => remoteAgentHostRunningProviders().includes(fact.localId),
    depended(fact) {
      if (readProviderGroup(fact.localId) !== null) return true;
      for (const group of Object.values(listProviderGroups())) {
        if ((group.localAccountIds ?? []).includes(fact.localId)) return true;
        if (group.members.some((member) => member.kind === 'local' && member.providerId === fact.localId)) return true;
      }
      const shares = getProviderShareHostCompleteSnapshot();
      if (shares === null) return true;
      const self = getDeviceId();
      if (shares.some((share) => share.providerId === fact.localId && (!self || share.hostDeviceId === self))) return true;
      return delegatedProviderShareLeases().some((item) => item.lease.access.providerId === fact.localId);
    },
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
      onProviderGroupChanged(changed),
      onProviderShareHostChanged(changed),
      onAppSessionStable(() => desktopProviderUseResumed(false)),
    ];
    return () => { for (const off of offs) off(); };
  },
});

const desktopModelGroupSync = createModelGroupAccountSync({
  use: desktopProviderUse,
  recorder: desktopProviderUseRecorder,
  localProviders,
  preferences: createDesktopAccountPreferences('model-groups'),
  storage: createModelGroupSyncFileStorage({
    account: desktopProviderSyncAccount,
    filePath: () => ownerScopedPath('provider-sync', modelGroupSyncFileName(desktopProviderSyncEndpoint())),
    log,
  }),
  account: desktopProviderSyncAccount,
  deviceId: () => getDeviceId() || null,
  deviceName: () => getLocalDeviceDisplayName(),
  onApplied: viewChanged,
  log,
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
setProviderUseDecisionGate((providerId, agentDeviceId) => desktopProviderUseFor(providerId, agentDeviceId));
desktopProviderSync.subscribe(viewChanged);
desktopProviderUse.onRunningChange(viewChanged);

export function startDesktopProviderUse(): void {
  desktopModelGroupSync.start();
  desktopProviderUse.start();
}

export function desktopProviderUseResumed(missed: boolean): void {
  desktopProviderUse.resumed(missed);
  desktopModelGroupSync.resumed(missed);
}

export function notifyDesktopProviderUsePreferenceChanged(key: string): void {
  desktopProviderSyncSwitch.notifyPreferenceChanged(key);
  desktopProviderSync.notifyPreferenceChanged(key);
  desktopModelGroupSync.notifyPreferenceChanged(key);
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

export function desktopProviderUseFor(
  providerId: string,
  agentDeviceId?: string | null,
): ProviderUseRoutingDecision | null {
  return providerUseDecisionFor(viewPorts, providerId, agentDeviceId);
}
