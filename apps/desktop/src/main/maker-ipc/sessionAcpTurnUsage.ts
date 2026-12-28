import { acpHarnessKeyFromProviderId } from '@cindy/maker-core';
import { getPluginHarnessRegistry } from '../cindy-brain/pluginHarnesses.js';
import { getSessionProvider } from '../maker-host/session-provider-store.js';
import { pluginTokenAttribution } from '../product-token-usage/pluginAttribution.js';
import { recordSessionTurnSpend, recordSessionTurnTokens } from '../sessionSpendBroadcaster.js';
import { recordSchedulerTurnCost, recordTurnUsageOnMessage } from '../turnCostBroadcaster.js';
import { recordSubscriptionCapacityTurn } from '../usage/subscriptionCapacityRuntime.js';
import { getGatewayModelPricingForModel } from '../usage/modelPricing.js';
import { rebroadcastTodaySpend, recordModelTurnUsage, recordTurnSpend } from '../usageBroadcaster.js';
import { bindTurnUsagePorts } from './turnUsagePorts.js';
import { recordSessionAcpTurnUsage as recordUsage } from './sessionAcpTurnUsageCore.js';

bindTurnUsagePorts({
  recordModelTurnUsage: (...args) => recordModelTurnUsage(...args),
  recordSessionTurnSpend: (...args) => recordSessionTurnSpend(...args),
  recordSessionTurnTokens: (...args) => recordSessionTurnTokens(...args),
  rebroadcastTodaySpend: (...args) => rebroadcastTodaySpend(...args),
  recordSchedulerTurnCost: (...args) => recordSchedulerTurnCost(...args),
  recordTurnSpend: (...args) => recordTurnSpend(...args),
  recordTurnUsageOnMessage: (...args) => recordTurnUsageOnMessage(...args),
  recordSubscriptionCapacityTurn: (...args) => recordSubscriptionCapacityTurn(...args),
  getGatewayModelPricingForModel: (...args) => getGatewayModelPricingForModel(...args),
});

export function recordSessionAcpTurnUsage(
  session: Parameters<typeof recordUsage>[0],
  event: Parameters<typeof recordUsage>[1],
  turnAssistantPersistId?: string,
) {
  if (session.agentKind !== 'acp' || event.type === 'text' || event.type === 'thinking') return;
  const providerId = getSessionProvider(session.id);
  const key = acpHarnessKeyFromProviderId(providerId);
  recordUsage(session, event, turnAssistantPersistId, model => pluginTokenAttribution(providerId, model),
    providerId && key ? {
      providerId,
      engineName: getPluginHarnessRegistry().list().find(engine => engine.key === key)?.name,
    } : undefined);
}
