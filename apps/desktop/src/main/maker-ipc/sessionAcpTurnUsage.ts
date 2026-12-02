// The desktop's sessionAcpTurnUsage: its core (sessionAcpTurnUsageCore.ts, shared with the Node Host),
// with the desktop functions it imported before bound to its ports (turnUsagePorts.ts), each resolved
// when called.
import { recordTurnUsageOnMessage } from '../turnCostBroadcaster.js';
import { getSessionProvider } from '../maker-host/session-provider-store.js';
import { pluginTokenAttribution } from '../product-token-usage/pluginAttribution.js';
import { rebroadcastTodaySpend, recordModelTurnUsage } from '../usageBroadcaster.js';
import { bindTurnUsagePorts } from './turnUsagePorts.js';
import { recordSessionAcpTurnUsage as recordUsage } from './sessionAcpTurnUsageCore.js';

bindTurnUsagePorts({
  recordModelTurnUsage: (...args) => recordModelTurnUsage(...args),
  rebroadcastTodaySpend: (...args) => rebroadcastTodaySpend(...args),
  recordTurnUsageOnMessage: (...args) => recordTurnUsageOnMessage(...args),
});

export function recordSessionAcpTurnUsage(
  session: Parameters<typeof recordUsage>[0],
  event: Parameters<typeof recordUsage>[1],
  turnAssistantPersistId?: string,
) {
  recordUsage(session, event, turnAssistantPersistId, model =>
    pluginTokenAttribution(getSessionProvider(session.id), model));
}
