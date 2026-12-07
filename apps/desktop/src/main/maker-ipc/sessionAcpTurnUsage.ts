// The desktop's sessionAcpTurnUsage: its core (sessionAcpTurnUsageCore.ts, shared with the Node Host),
// with the desktop functions it imported before bound to its ports (turnUsagePorts.ts), each resolved
// when called.
import { acpHarnessKeyFromProviderId } from '@cindy/maker-core';
import { getPluginHarnessRegistry } from '../cindy-brain/pluginHarnesses.js';
import { getSessionProvider } from '../maker-host/session-provider-store.js';
import { pluginTokenAttribution } from '../product-token-usage/pluginAttribution.js';
import { recordSchedulerTurnCost, recordTurnUsageOnMessage } from '../turnCostBroadcaster.js';
import { recordSubscriptionCapacityTurn } from '../usage/subscriptionCapacityRuntime.js';
import { rebroadcastTodaySpend, recordModelTurnUsage } from '../usageBroadcaster.js';
import { bindTurnUsagePorts } from './turnUsagePorts.js';
import { recordSessionAcpTurnUsage as recordUsage } from './sessionAcpTurnUsageCore.js';

bindTurnUsagePorts({
  recordModelTurnUsage: (...args) => recordModelTurnUsage(...args),
  rebroadcastTodaySpend: (...args) => rebroadcastTodaySpend(...args),
  recordSchedulerTurnCost: (...args) => recordSchedulerTurnCost(...args),
  recordTurnUsageOnMessage: (...args) => recordTurnUsageOnMessage(...args),
  recordSubscriptionCapacityTurn: (...args) => recordSubscriptionCapacityTurn(...args),
});

export function recordSessionAcpTurnUsage(
  session: Parameters<typeof recordUsage>[0],
  event: Parameters<typeof recordUsage>[1],
  turnAssistantPersistId?: string,
) {
  if (session.agentKind !== 'acp') return;
  const providerId = getSessionProvider(session.id);
  const key = acpHarnessKeyFromProviderId(providerId);
  recordUsage(session, event, turnAssistantPersistId, model => pluginTokenAttribution(providerId, model),
    providerId && key ? {
      providerId,
      engineName: getPluginHarnessRegistry().list().find(engine => engine.key === key)?.name,
    } : undefined);
}
