import type { Effort, PiNativeModelSpec, PiNativeProviderSpec } from '@cindy/maker-core';
import type { Catalog, Provider } from '@cindy/model-providers';
import { PI_GOOGLE_AI_ULTRA_NAME, PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../shared/piGoogleAiUltra.js';
import { catalogThinkingLevelMap } from './pi-native-catalog.js';

const upstream = 'https://generativelanguage.googleapis.com/v1beta';
const standardEfforts: Effort[] = ['low', 'medium', 'high'];
const extendedEfforts: Effort[] = [...standardEfforts, 'xhigh'];
const models: NonNullable<Provider['models']['pi']> = [
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts: extendedEfforts },
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: extendedEfforts },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: standardEfforts },
  { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite', efforts: ['minimal', ...standardEfforts] as Effort[] },
].map(model => ({
  ...model,
  contextWindow: 1_048_576,
  maxOutput: 65_536,
  defaultEffort: 'medium',
  reasoning: true,
  defaultEnabled: true,
}));

export function withPiGoogleAiUltra(catalog: Catalog): Catalog {
  const provider: Provider = {
    id: PI_GOOGLE_AI_ULTRA_PROVIDER,
    name: PI_GOOGLE_AI_ULTRA_NAME,
    source: 'builtin',
    agents: ['pi'],
    auth: { method: 'oauth' },
    routing: { pi: { upstream, authStrategy: 'oauth-passthrough' } },
    models: { pi: models },
  };
  return {
    ...catalog,
    providers: [...catalog.providers.filter(item => item.id !== provider.id), provider],
  };
}

export function buildPiGoogleAiUltraProvider(nativeAuth: NonNullable<PiNativeProviderSpec['nativeAuth']>): PiNativeProviderSpec {
  return {
    id: PI_GOOGLE_AI_ULTRA_PROVIDER,
    name: PI_GOOGLE_AI_ULTRA_NAME,
    baseUrl: upstream,
    nativeAuth,
    inheritModels: true,
    models: models.map((model): PiNativeModelSpec => ({
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      maxTokens: model.maxOutput,
      reasoning: model.reasoning === true,
      thinkingLevelMap: { ...catalogThinkingLevelMap(model.efforts, undefined), off: null },
      requiredThinkingDefault: 'medium',
      input: ['text', 'image'],
    })),
  };
}
