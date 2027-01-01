import type { ProviderView } from '@cindy/model-providers';
import type { CustomProviderUpdateOptions, CustomProviderUpdateResult } from '../../../shared/customProviderUpdate';
import { PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../../shared/piGoogleAiUltra';
import { isBuiltinApiKeyProviderId } from '../../../shared/providerSecrets';
import type { ProvidersPageApi } from './providersPageApi';

export type ProviderOwnerScope = { dataOwnerId: string | null; ownerGeneration: number };

type DisconnectApi = Pick<ProvidersPageApi, 'builtinApiKeyRemove'> & {
  maker: Pick<ProvidersPageApi['maker'],
    'auth' | 'setProviderPresentation' | 'claudeOAuthLogout' | 'xaiOAuthLogout' | 'providerOAuthLogout' | 'disconnectCustomProvider'>;
};

export function supportsBuiltinConnectionManagement(provider: ProviderView): boolean {
  return (
    provider.source === 'builtin' &&
    provider.id !== 'xd' &&
    !provider.subscriptionPool &&
    (['openai', 'anthropic', 'xai', PI_GOOGLE_AI_ULTRA_PROVIDER].includes(provider.id) ||
      (provider.auth.method === 'oauth' && !!provider.auth.oauth) ||
      (provider.auth.method === 'apiKey' && isBuiltinApiKeyProviderId(provider.id)))
  );
}

export async function disconnectProvider(
  pageApi: DisconnectApi,
  provider: ProviderView,
  { dataOwnerId, ownerGeneration }: ProviderOwnerScope,
  options?: CustomProviderUpdateOptions,
): Promise<CustomProviderUpdateResult | void> {
  const scope = { dataOwnerId, ownerGeneration };
  if (provider.source === 'builtin') {
    if (!supportsBuiltinConnectionManagement(provider))
      throw new Error('Provider connection management is unavailable');
    await pageApi.maker.setProviderPresentation({
      providerId: provider.id,
      action: 'restore',
      ...scope,
    });
    if (provider.id === 'openai') await pageApi.maker.auth.logout('codex', scope);
    else if (provider.id === 'anthropic') await pageApi.maker.claudeOAuthLogout(scope);
    else if (provider.id === 'xai') await pageApi.maker.xaiOAuthLogout(scope);
    else if (provider.auth.method === 'oauth')
      return pageApi.maker.providerOAuthLogout(provider.id, scope, options);
    else await pageApi.builtinApiKeyRemove(provider.id, scope);
  } else if (provider.auth.method === 'oauth') {
    return pageApi.maker.providerOAuthLogout(provider.id, scope, options);
  } else {
    return pageApi.maker.disconnectCustomProvider(provider.id, scope, options);
  }
}
