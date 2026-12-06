import { isModelSelectableForNewRoute, providerModelRecord, type AgentKind, type CatalogModel, type Provider } from '@cindy/model-providers';
import { isOpenAiApiEndpoint, openAiAccountGroupKind, type OpenAiGroupApiAgent } from '../../shared/openAiAccountGroup.js';
import { providerRoutingForModel, routingServesWireModel } from '../maker-host/provider-route.js';

export const openAiGroupApiAgents: readonly OpenAiGroupApiAgent[] = ['codex', 'pi'];

function openAiGroupApiRoute(provider: Provider, agent: AgentKind, model: CatalogModel) {
  if (!openAiGroupApiAgents.some(item => item === agent) || openAiAccountGroupKind(provider) !== 'apiKey'
    || model.capabilities?.toolCall === false || !isModelSelectableForNewRoute(model, { userProvider: true })) return;
  const route = providerRoutingForModel(provider, agent, model.id);
  if (route && routingServesWireModel(route, model.id) && route.authStrategy === 'api-key-header' && isOpenAiApiEndpoint(route.upstream)
    && (route.wireProtocol === undefined || route.wireProtocol === 'openai-responses')
    && (route.requestPath === undefined || route.requestPath === '/responses')) return route;
}

export function isOpenAiGroupApiModel(provider: Provider, agent: AgentKind, model: CatalogModel): boolean {
  return openAiGroupApiRoute(provider, agent, model) !== undefined;
}

export function selectOpenAiGroupProbe(provider: Provider, preferredAgent?: OpenAiGroupApiAgent,
  accept: (model: CatalogModel) => boolean = () => true): { agent: OpenAiGroupApiAgent; model: CatalogModel; disableReasoning: boolean } | undefined {
  // Settings tests the primary configured runtime. Use a model with known
  // no-reasoning behavior first, then verified prices within that set.
  for (const agent of preferredAgent ? [preferredAgent] : openAiGroupApiAgents) {
    const choices = (provider.models[agent] ?? []).flatMap(model => {
      if (!accept(model)) return [];
      const route = openAiGroupApiRoute(provider, agent, model);
      if (!route) return [];
      const record = providerModelRecord(model.id, route.upstream, 'openai-responses');
      const noReasoning = record?.reasoning === false || (record?.reasoning === undefined
        && (model.reasoning === false || model.capabilities?.reasoning === false));
      const off = record?.execution.pi.thinkingLevelMap?.off;
      const disableReasoning = !noReasoning && !model.reasoningRequired && (off === 'none'
        || (off === undefined && model.reasoningEfforts?.some(effort => String(effort) === 'none') === true));
      const input = model.cost?.input ?? record?.cost?.input;
      const output = model.cost?.output ?? record?.cost?.output;
      const cost = input !== undefined && output !== undefined ? input * 8 + output * 16 : Infinity;
      return [{ model, disableReasoning, avoidsReasoning: noReasoning || disableReasoning, cost }];
    });
    const choice = choices.sort((a, b) => Number(b.avoidsReasoning) - Number(a.avoidsReasoning) || a.cost - b.cost)[0];
    if (choice) return { agent, model: choice.model, disableReasoning: choice.disableReasoning };
  }
}

export function projectOpenAiGroupApiRoutes(row: Provider): { agent: OpenAiGroupApiAgent }[] {
  return openAiGroupApiAgents.filter(agent => selectOpenAiGroupProbe(row, agent)).map(agent => ({ agent }));
}
