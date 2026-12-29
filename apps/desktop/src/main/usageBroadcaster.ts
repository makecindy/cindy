import { getDataOwnerLifetime, isAppSessionBoundaryPending } from './appSessionState.js';
import { BrowserWindow } from 'electron';
import { isTrustedAppRendererWindow } from './security/trustedAppRenderer.js';
import { getGatewayModelPricing } from './usage/modelPricing';
import { clearXaiAccountCapacity } from './usage/subscriptionCapacityQuota.js';
import { bindUsageBroadcastPorts } from './usageBroadcastPorts.js';
import { clearXaiSubscriptionUsageSnapshot as clearXaiQuotaSnapshot } from './usageBroadcasterCore.js';

bindUsageBroadcastPorts({
  getTokenOwnerLifetime: getDataOwnerLifetime,
  getAllWindows: () => BrowserWindow.getAllWindows(),
  isTrustedAppRendererWindow: (win) => isTrustedAppRendererWindow(win as Electron.BrowserWindow),
  getGatewayModelPricing: (...args) => getGatewayModelPricing(...args),
});

export * from './usageBroadcasterCore.js';

export function clearXaiSubscriptionUsageSnapshot(): Promise<void> {
  if (!isAppSessionBoundaryPending()) clearXaiAccountCapacity('xai');
  return clearXaiQuotaSnapshot();
}
