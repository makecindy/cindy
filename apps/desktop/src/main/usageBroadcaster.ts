import { getDataOwnerLifetime } from './appSessionState.js';
// The desktop's usageBroadcaster: its core (usageBroadcasterCore.ts, shared with the Node Host), with the desktop
// functions it imported before bound to its ports (usageBroadcastPorts.ts), each resolved when called.
// The core calls no port while its module loads (export * evaluates it before the binding below runs);
// each port is resolved when it is called. This module's imports are the ones usageBroadcaster.ts had.
import { BrowserWindow } from 'electron';
import { isTrustedAppRendererWindow } from './security/trustedAppRenderer.js';
import { getGatewayModelPricing } from './usage/modelPricing';
import { clearRotatedProviderCapacity } from './usage/subscriptionCapacityQuota.js';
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
  clearRotatedProviderCapacity('xai');
  return clearXaiQuotaSnapshot();
}
