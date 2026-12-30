import { runDesktopProviderWork } from './writeBarrierCore.js';
import { withDesktopSubscriptionWriter } from '../subscription-accounts/quotaWriterCore.js';
import { setProviderGroupRemoteHandler } from '../device-link/dispatch.desktop.js';
import { receiveRemoteProviderShare } from '../device-link/providerShareGuest.js';
import { isRemoteProviderInvocationAllowed } from '../maker-host/remote-provider-access-store.js';
import { currentProviderPartyUsageStore } from '../usage/providerPartyUsageStore.js';
import {
  decorateProviderListWithGroups,
  handleProviderGroupRemote,
  sharedProviderGroupSize,
  type ProviderGroupRemoteHandlerDeps,
} from './remoteHandler.js';
import {
  getProviderGroupOwnerScope,
  readProviderGroupOfSession,
  readProviderGroupRebalanceSuggestion,
  readProviderRunningTurnsByProvider,
  recordProviderGroupRebalanceDecision,
  setProviderGroupContinuityHandler,
  setProviderGroupRebalancePreference,
} from './runtime.js';
import { readProviderGroup } from './store.js';
import { isProviderManagementRequest } from '../../shared/providerManagement.js';
import { handleProviderManagementRequest } from './management.js';
import { bindGroupFastPolicy } from './fastPolicyRuntime.js';
import { createGroupContinuityRuntime } from './continuityRuntime.js';
import { isGroupContinuityRequest } from '../../shared/providerGroupContinuity.js';
import { hostSessionIdFor } from '../remote-agent/host/sessionIdentity.js';
import { readHostProviderShareReserve } from '../device-link/providerShareReserveRuntime.js';
import { readBoundSubscriptionBelowReserve } from '../subscription-accounts/runtime.js';
import { isDesktopProviderGroupHostOwned } from './hostOwnedGroup.desktop.js';
import { hostOwnedGroupWrite } from './hostOwnedGroupCore.js';

export function registerProviderGroupRemoteHandler(options: { onGroupChanged?: (providerId: string) => void } = {}): void {
  const continuity = createGroupContinuityRuntime(readProviderRunningTurnsByProvider);
  setProviderGroupContinuityHandler((...args) => runDesktopProviderWork(() => continuity.handle(...args)));
  const deps: ProviderGroupRemoteHandlerDeps = {
    readBoundReserve(controller, request) {
      const effectiveReserve = Math.max(request.reservePercent, readHostProviderShareReserve(request.providerId));
      return readBoundSubscriptionBelowReserve(
        request.providerId, hostSessionIdFor(controller, request.sessionId), request.model, effectiveReserve,
      );
    },
    readLocalReservePercent: readHostProviderShareReserve,
    prepareContinuity: continuity.prepare,
    bindFastPolicy: bindGroupFastPolicy,
    scope: getProviderGroupOwnerScope,
    readGroup: readProviderGroup,
    isRemoteAllowed: isRemoteProviderInvocationAllowed,
    now: () => Date.now(),
    replaceReportedUsage: (controller, sinceDay, rows) =>
      currentProviderPartyUsageStore().replaceReported(controller, sinceDay, rows),
    sessionGroup: readProviderGroupOfSession,
    rebalanceSuggestion: readProviderGroupRebalanceSuggestion,
    rebalanceDecision: hostOwnedGroupWrite(isDesktopProviderGroupHostOwned,
      (...args: Parameters<typeof recordProviderGroupRebalanceDecision>) => withDesktopSubscriptionWriter(() => recordProviderGroupRebalanceDecision(...args))),
    rebalancePreference: hostOwnedGroupWrite(isDesktopProviderGroupHostOwned,
      (...args: Parameters<typeof setProviderGroupRebalancePreference>) => withDesktopSubscriptionWriter(() => setProviderGroupRebalancePreference(...args))),
  };
  setProviderGroupRemoteHandler({
    handle: (controller, raw) => runDesktopProviderWork(async () => {
      if (isGroupContinuityRequest(raw)) return continuity.handle(controller, raw);
      if (isProviderManagementRequest(raw)) return handleProviderManagementRequest(raw, options);
      if (raw && typeof raw === 'object' && 'action' in raw && raw.action === 'receive-share') {
        return receiveRemoteProviderShare(raw as { operation?: unknown; link?: unknown; requestId?: unknown }, controller);
      }
      return handleProviderGroupRemote(deps, controller, raw);
    }),
    decorateProviderList: async (result) =>
      decorateProviderListWithGroups(result, readProviderGroup, await readProviderRunningTurnsByProvider()),
    sharedGroupSize: (providerId) => sharedProviderGroupSize(deps, providerId),
  });
}
