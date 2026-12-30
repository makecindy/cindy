import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import type { SchedulerScriptSubscriptionUsage } from '../../../desktop/src/main/scheduler-host/script-capability-broker.js';
import { createHostScriptSubscriptionUsage, type HostScriptUsageLink } from '../agent/hostScriptSubscriptionUsageCore.js';
import { readDefaultSubscriptionUsage } from '../device-link-usage-plugins.js';

export interface HostSchedulerScriptUsageDeps {
  deviceLink(): HostScriptUsageLink | null;
  held(): boolean;
  holdGeneration(): number;
  selfDeviceId(): string | null;
}

export function createHostSchedulerScriptUsage(deps: HostSchedulerScriptUsageDeps): SchedulerScriptSubscriptionUsage {
  return createHostScriptSubscriptionUsage({
    ownerKey: activeOwnerScopeKey,
    boundaryPending: isAppSessionBoundaryPending,
    held: deps.held,
    holdGeneration: deps.holdGeneration,
    selfDeviceId: deps.selfDeviceId,
    readLocal: readDefaultSubscriptionUsage,
    link: deps.deviceLink,
  });
}
