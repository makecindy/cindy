import { isOpenAiSubscriptionProvider, isOrganizationManagedProvider, type Provider } from '@cindy/model-providers';

export function subscriptionImageModelId(providerId: string): string {
  return `${providerId}/gpt-image-2`;
}

export function canShareSubscriptionImage(provider: Provider, modelId: string): boolean {
  return isOpenAiSubscriptionProvider(provider) && !isOrganizationManagedProvider(provider)
    && provider.subscriptionPool !== 'openai'
    && (provider.id !== 'openai' || modelId === subscriptionImageModelId(provider.id));
}
