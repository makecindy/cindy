import type { AgentKind, Provider } from '@cindy/model-providers';

export function hasCustomProviderCredential(
  provider: Provider,
  readKey: (providerId: string, agent: AgentKind | 'image' | 'media' | 'byok-plugin') => string | null,
): boolean {
  if (provider.source === 'organization' && provider.byokPluginModels?.length && readKey(provider.id, 'byok-plugin')?.trim()) return true;
  if (provider.source === 'organization' && provider.byokMediaModels?.length && readKey(provider.id, 'media')?.trim()) return true;
  if (provider.source === 'organization' && provider.imageModels?.length) {
    if (readKey(provider.id, 'image')?.trim()) return true;
  }
  return provider.agents.some((agent) => {
    const route = provider.routing[agent];
    if (!route || route.disabled) return false;
    if (route.authStrategy === 'none') return true;
    if (route.authStrategy !== 'api-key-header') return false;
    if (readKey(provider.id, agent)?.trim()) return true;
    return Object.entries(route.headerOverride ?? {}).some(
      ([name, value]) =>
        ['authorization', 'x-api-key'].includes(name.toLowerCase()) && value.trim().length > 0,
    );
  });
}
