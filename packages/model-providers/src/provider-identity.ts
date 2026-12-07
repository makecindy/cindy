import type { AgentKind, Provider } from './types.js';

export function isLocalOnlyProviderForAgent(
  provider: Pick<Provider, 'id' | 'auth' | 'routing'>,
  agent: AgentKind,
): boolean {
  if (agent === 'codex' && provider.routing?.codex?.wireProtocol === 'openai-chat') return true;
  if (provider.auth?.method === 'oauth') {
    const brand = providerCatalogId(provider);
    if (brand === 'openai') return !(agent === 'codex' && provider.id === 'openai');
    if (brand === 'anthropic') return true;
    if (brand === 'xai') return agent !== 'pi';
  }
  return false;
}

type SubscriptionIdentity = Pick<Provider, 'id' | 'auth'> & Pick<Partial<Provider>, 'subscriptionPool'>;

export function isOpenAiSubscriptionProvider(provider: SubscriptionIdentity | null | undefined): boolean {
  return !!provider && provider.auth?.method === 'oauth'
    && (provider.id === 'openai' || provider.auth.native === 'codex' || provider.subscriptionPool === 'openai');
}

export function isClaudeSubscriptionProvider(provider: SubscriptionIdentity | null | undefined): boolean {
  return !!provider && provider.auth?.method === 'oauth'
    && (provider.id === 'anthropic' || provider.subscriptionPool === 'anthropic');
}

export function supportsSubscriptionFastPolicy(provider: SubscriptionIdentity | null | undefined): boolean {
  return isOpenAiSubscriptionProvider(provider) || isClaudeSubscriptionProvider(provider)
    || (!!provider && provider.auth?.method === 'oauth' && provider.auth.native === 'claude');
}

export function providerCatalogId(provider: SubscriptionIdentity): string {
  return provider.auth.native === 'claude' || provider.subscriptionPool === 'anthropic' ? 'anthropic'
    : provider.auth.native === 'xai' ? 'xai'
    : isOpenAiSubscriptionProvider(provider) ? 'openai' : provider.id;
}

export function isCustomRoutedProvider(provider: Pick<Provider, 'source'> | null | undefined): boolean {
  return provider?.source === 'user' || provider?.source === 'organization';
}

export function isOrganizationManagedProvider(
  provider: Pick<Provider, 'source'> | null | undefined,
): boolean {
  return provider?.source === 'organization';
}

export function isCindyDistributedProvider(
  provider: Pick<Provider, 'id' | 'source'> | null | undefined,
): boolean {
  return (provider?.source === 'builtin' && provider.id === 'xd') || isOrganizationManagedProvider(provider);
}

export function isCindyAutoModelId(modelId: string): boolean {
  return modelId === 'auto' || (modelId.startsWith('auto/') && modelId.length > 'auto/'.length);
}
