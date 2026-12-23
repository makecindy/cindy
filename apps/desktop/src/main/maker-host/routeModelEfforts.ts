import type { AgentKind, Catalog, Effort } from '@cindy/model-providers';

export type ModelContextProviderResolver = (
  catalog: Pick<Catalog, 'providers'>,
  agent: AgentKind,
  providerId: string | null | undefined,
  modelId: string,
) => string | null;

export function resolveRouteModelEfforts(
  resolveContextProviderId: ModelContextProviderResolver,
  catalog: Pick<Catalog, 'providers'>,
  agent: AgentKind,
  providerId: string | null | undefined,
  modelId: string,
): readonly Effort[] | null {
  const source = resolveContextProviderId(catalog, agent, providerId, modelId);
  if (!source) return null;
  const model = catalog.providers.find((provider) => provider.id === source)
    ?.models[agent]?.find((model) => model.id === modelId);
  return model?.effortsUnknown === true ? null : model?.efforts ?? null;
}
