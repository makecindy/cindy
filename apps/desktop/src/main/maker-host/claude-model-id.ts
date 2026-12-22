import type { Provider } from '@cindy/model-providers';

export function configuredCustomModelId(provider: Provider, wireModel: string): string | null {
  if (!wireModel.endsWith('[1m]')) return null;
  const ids = provider.models['claude-code']?.map(model => model.id) ?? [];
  if (ids.includes(wireModel)) return null;
  const bare = wireModel.slice(0, -'[1m]'.length);
  return ids.includes(bare) ? bare : null;
}

export function routeLookupModelId(provider: Provider | undefined, wireModel: string): string {
  return provider?.source === 'user' ? configuredCustomModelId(provider, wireModel) ?? wireModel : wireModel;
}
