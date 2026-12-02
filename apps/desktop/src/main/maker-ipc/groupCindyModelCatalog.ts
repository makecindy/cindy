import { connectedProvidersForAgent, isModelSelectableForNewRoute, isModelVisible,
  type AgentKind, type ProviderView } from '@cindy/model-providers';
import type { ModelRoute } from '@cindy/maker-shared/model-route';
import { getModelPriceQuote } from '../../shared/modelPriceQuote.js';
import { USD_TO_CNY_FIXED_RATE, type ModelPricingCatalog } from '../../shared/regionalMoney.js';
import { computePriceQuoteTurnMoney } from '../usage/turnCostCalculator.js';

export type GroupCindyBilling = 'included' | 'metered' | 'credits';
export function groupCindyProviderBilling(provider: ProviderView): GroupCindyBilling {
  return provider.access?.kind === 'subscription' || provider.access?.kind === 'managed' || provider.auth.method === 'none'
    ? 'included' : 'metered';
}
const billingOrder = { included: 0, metered: 1, credits: 2 };
// Compare the same short tool-using turn on all sources using their actual tariff and discount.
const comparisonTurn = { inputTokens: 4000, outputTokens: 1000, cacheReadTokens: 0, cacheCreateTokens: 0 };

/** A transient list on the executing host. Each entry names an exact source, including where a
 * model appears in several accounts. No write to the provider, task defaults or companion profile. */
export type GroupCindyProbe = Pick<ModelRoute, 'harness' | 'providerId' | 'model'>;

export async function groupCindyModelCatalog(input: {
  probe?: GroupCindyProbe;
  providers: ProviderView[];
  agents: readonly AgentKind[];
  enabled(agent: AgentKind, providerId: string, model: string): boolean | undefined;
  billing(provider: ProviderView, agent: AgentKind, model: string): Promise<GroupCindyBilling | null>;
  gateway: ModelPricingCatalog | null;
  reference: ModelPricingCatalog;
}) {
  const candidates: { route: ModelRoute; billing: GroupCindyBilling; price: number; name: string }[] = [];
  for (const agent of input.agents) {
    if (input.probe && input.probe.harness !== (agent === 'claude-code' ? 'claude' : agent)) continue;
    for (const provider of connectedProvidersForAgent(input.providers, agent)) {
      if (input.probe?.providerId && input.probe.providerId !== provider.id) continue;
      if (provider.removed || provider.subscriptionPoolAlias || provider.modelDiscoveryFailure
        || provider.subscriptionAccount?.reconnectRequired || provider.openAiAccount?.reconnectRequired) continue;
      for (const model of provider.models[agent] ?? []) {
        if (input.probe && input.probe.model !== model.id) continue;
        if (!isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' })
          || !isModelVisible(input.enabled(agent, provider.id, model.id), model.defaultEnabled)) continue;
        // Reserve room for the request, recent conversation, tool definitions and reply.
        const contextWindow = model.contextWindowOverride ?? model.contextWindow;
        if (!input.probe && (!(model.supportsToolCalls ?? model.capabilities?.toolCall)
          || !Number.isFinite(contextWindow) || contextWindow < 16_384)) continue;
        const billing = await input.billing(provider, agent, model.id);
        if (!billing) continue;
        const quote = getModelPriceQuote(provider.id === 'xd' ? input.gateway : input.reference, provider.id, model.id, agent);
        const money = computePriceQuoteTurnMoney(comparisonTurn, quote);
        const price = money ? money.amount / (money.currency === 'CNY' ? USD_TO_CNY_FIXED_RATE : 1) : Infinity;
        candidates.push({
          route: { harness: agent === 'claude-code' ? 'claude' : agent, model: model.id, providerId: provider.id,
            effort: model.defaultEffort && model.efforts.includes(model.defaultEffort) ? model.defaultEffort : '', fastMode: false },
          name: model.name, billing, price,
        });
      }
    }
  }
  return candidates.sort((a, b) => billingOrder[a.billing] - billingOrder[b.billing] || a.price - b.price);
}
