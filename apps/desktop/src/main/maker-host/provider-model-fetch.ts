import { deriveModelsDiscoveryUrl, getGenericOAuthLoginGeneration, readGenericOAuthAccessToken } from './generic-oauth.desktop.js';
import { outboundFetch } from './outbound-fetch.desktop.js';
import { createProviderModelFetch } from './providerModelFetchCore.js';

export type { ProviderModelsFetchSpec, ProviderModelsFetchResult } from './providerModelFetchCore.js';
export const {
  openAiModelsRequestKey, recentOpenAiModelList, invalidateOpenAiModelList,
  fetchSavedOAuthProviderModels, buildModelsFetchRequest, fetchProviderModels,
} = createProviderModelFetch({
  outboundFetch,
  getGenericOAuthLoginGeneration: providerId => getGenericOAuthLoginGeneration(providerId),
  deriveModelsDiscoveryUrl: (baseUrl, options) => deriveModelsDiscoveryUrl(baseUrl, options),
  readGenericOAuthAccessToken: (providerId, oauth) => readGenericOAuthAccessToken(providerId, oauth),
});
