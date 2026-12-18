import { getGhostCardService, getGhostPipeDispatcher } from '../cindy-brain/index.js';
import { tryGetOrcaCollabService } from '../maker-ipc/register.js';
import { readInputDeliveryReceipts } from '../localDb/agentInputQueueSnapshots.js';
import { getSessionRowSnapshotStrict, restoreArchivedSessionForSend } from '../localDb/ipc/sessions';
import type { Schedule } from '@cindy/maker-scheduler';
import { type ResidentStateStoreShape } from './resident-state-store';
import type { ResidentLeaseStore } from './resident-lease-store';
import { SchedulerScriptCapabilityBroker as SharedBroker } from './script-capability-broker';
import { desktopScriptGhostResolverRuntime } from './script-capability-ghosts.desktop';
import { readSubscriptionUsage } from '../subscription-accounts/runtime.js';
import { captureProviderManagementScope } from '../provider-group/managementScope.js';
import { executeProviderShareManagementCommand } from '../device-link/providerShareRuntime.js';
import { createProviderGroupCommandDeps, executeProviderGroupCommand } from '../provider-group/ipc.js';
import { invokeProviderManagement } from '../provider-group/managementClient.js';
import { remoteInvoke } from '../device-link/index.js';
import { getDeviceId } from '../authManager.js';
import { SUBSCRIPTION_ACCOUNTS_CHANNEL } from '../../shared/subscriptionAccounts.js';

export class SchedulerScriptCapabilityBroker extends SharedBroker {
  constructor(
    deps: ConstructorParameters<typeof SharedBroker>[0] & {
      residentStateStore?: ResidentStateStoreShape;
      residentStateStoreFactory?: () => ResidentStateStoreShape;
      residentLeaseStore?: ResidentLeaseStore;
      notifyUser?: (input: { schedule: Schedule; title: string; body: string }) => void;
    } = {},
  ) {
    const { residentStateStore, residentStateStoreFactory, residentLeaseStore, notifyUser, ...rest } = deps;
    let lazyStore: ResidentStateStoreShape | undefined;
    const resolveStore = (): ResidentStateStoreShape | undefined => {
      if (residentStateStore !== undefined) return residentStateStore;
      if (lazyStore === undefined && residentStateStoreFactory) lazyStore = residentStateStoreFactory();
      return lazyStore;
    };
    super(rest, {
      ...desktopScriptGhostResolverRuntime,
      readInputDeliveryReceipts,
      getGhostCardService: () => getGhostCardService(),
      getGhostPipeDispatcher: () => getGhostPipeDispatcher(),
      tryGetOrcaCollabService: () => tryGetOrcaCollabService(),
      getSessionRowSnapshotStrict: (...args) => getSessionRowSnapshotStrict(...args),
      restoreArchivedSessionForSend: (...args) => restoreArchivedSessionForSend(...args),
      settings: {
        captureScope: () => captureProviderManagementScope(),
        deviceId: () => getDeviceId(),
        usage: (...args) => readSubscriptionUsage(...args),
        remoteUsage: (deviceId, payload, guard) =>
          remoteInvoke(deviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [payload], { preSend: guard }),
        shares: (...args) => executeProviderShareManagementCommand(...args),
        group: command => executeProviderGroupCommand(createProviderGroupCommandDeps(), command),
        remote: (device, request, guard) => invokeProviderManagement(
          (target, channel, args, options) => remoteInvoke(target, channel, args, { ...options,
            preSend: () => { guard(); options?.preSend?.(); } }), device, request),
      },
      residentStateStore: resolveStore,
      residentLeaseStore,
      notifyUser,
    });
  }
}
