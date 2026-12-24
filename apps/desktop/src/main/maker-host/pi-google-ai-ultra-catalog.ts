import type { PiNativeModelSpec, PiNativeProviderSpec } from '@cindy/maker-core';
import type { Catalog, PiReasoningEffort, Provider } from '@cindy/model-providers';
import { piSupportedEfforts } from '@cindy/model-providers/pi-thinking-levels';
import { PI_GOOGLE_AI_ULTRA_NAME, PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../shared/piGoogleAiUltra.js';
import { catalogThinkingLevelMap } from './pi-native-catalog.js';

export interface PiBundledGoogleAiUltraModel {
  id: string;
  name: string;
  reasoning: boolean;
  thinkingLevelMap?: PiNativeModelSpec['thinkingLevelMap'];
  input: Array<'text' | 'image'>;
  contextWindow: number;
  maxTokens: number;
}

type PiGoogleAiUltraCatalogModel = NonNullable<Provider['models']['pi']>[number];

interface ResolvedUltraModel {
  catalog: PiGoogleAiUltraCatalogModel;
  native: PiNativeModelSpec;
}

const upstream = 'https://generativelanguage.googleapis.com/v1beta';
const standardEfforts: PiReasoningEffort[] = ['low', 'medium', 'high'];
const extendedEfforts: PiReasoningEffort[] = [...standardEfforts, 'xhigh'];
const fullEfforts: PiReasoningEffort[] = ['minimal', ...extendedEfforts];
const fallbackSeed: ReadonlyArray<{ id: string; name: string; efforts: PiReasoningEffort[] }> = [
  { id: 'gemini-helium', name: 'Gemini Helium', efforts: fullEfforts },
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts: extendedEfforts },
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: extendedEfforts },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: standardEfforts },
  { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite', efforts: ['minimal', ...standardEfforts] },
];
const fallbackOrder = new Map(fallbackSeed.map((model, index) => [model.id, index]));
const fallbackNames = new Map(fallbackSeed.map(model => [model.id, model.name]));

const fallbackModels: readonly ResolvedUltraModel[] = fallbackSeed.map((model) => {
  const catalog: PiGoogleAiUltraCatalogModel = {
    ...model,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    defaultEffort: 'medium',
    reasoning: true,
    defaultEnabled: true,
  };
  const native: PiNativeModelSpec = {
    id: catalog.id,
    name: catalog.name,
    contextWindow: catalog.contextWindow,
    maxTokens: catalog.maxOutput,
    reasoning: true,
    thinkingLevelMap: { ...catalogThinkingLevelMap(catalog.efforts ?? [], undefined), off: null },
    requiredThinkingDefault: 'medium',
    input: ['text', 'image'],
  };
  return { catalog, native };
});

function resolveUltraModels(
  bundledModels?: readonly PiBundledGoogleAiUltraModel[],
): readonly ResolvedUltraModel[] {
  if (!bundledModels || bundledModels.length === 0) return fallbackModels;
  const seen = new Set<string>();
  const unique: PiBundledGoogleAiUltraModel[] = [];
  for (const model of bundledModels) {
    if (!model.id || seen.has(model.id)) continue;
    seen.add(model.id);
    unique.push(model);
  }
  if (unique.length === 0) return fallbackModels;
  const unknown: PiBundledGoogleAiUltraModel[] = [];
  const known: PiBundledGoogleAiUltraModel[] = [];
  for (const model of unique) {
    if (fallbackOrder.has(model.id)) known.push(model);
    else unknown.push(model);
  }
  known.sort((a, b) => fallbackOrder.get(a.id)! - fallbackOrder.get(b.id)!);
  return [...unknown, ...known].map((model): ResolvedUltraModel => {
    const name = fallbackNames.get(model.id) ?? model.name ?? model.id;
    const efforts = piSupportedEfforts(model) as PiReasoningEffort[];
    const defaultEffort: PiReasoningEffort | undefined = efforts.includes('medium') ? 'medium' : efforts[0];
    const thinkingLevelMap = model.thinkingLevelMap
      ? { ...model.thinkingLevelMap }
      : model.reasoning && efforts.length > 0
        ? { ...catalogThinkingLevelMap(efforts, undefined), off: null }
        : undefined;
    const requiredThinkingDefault = model.reasoning && thinkingLevelMap?.off === null ? defaultEffort : undefined;
    const contextWindow = model.contextWindow > 0 ? model.contextWindow : 1_048_576;
    const maxOutput = model.maxTokens > 0 ? model.maxTokens : 65_536;
    const input: Array<'text' | 'image'> = model.input.length > 0 ? [...model.input] : ['text', 'image'];
    return {
      catalog: {
        id: model.id,
        name,
        efforts,
        contextWindow,
        maxOutput,
        defaultEffort: defaultEffort ?? null,
        reasoning: model.reasoning === true,
        defaultEnabled: true,
      },
      native: {
        id: model.id,
        name,
        contextWindow,
        maxTokens: maxOutput,
        reasoning: model.reasoning === true,
        ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
        ...(requiredThinkingDefault ? { requiredThinkingDefault } : {}),
        input,
      },
    };
  });
}

export function withPiGoogleAiUltra(
  catalog: Catalog,
  bundledModels?: readonly PiBundledGoogleAiUltraModel[],
): Catalog {
  const resolved = resolveUltraModels(bundledModels);
  const provider: Provider = {
    id: PI_GOOGLE_AI_ULTRA_PROVIDER,
    name: PI_GOOGLE_AI_ULTRA_NAME,
    source: 'builtin',
    agents: ['pi'],
    auth: { method: 'oauth' },
    routing: { pi: { upstream, authStrategy: 'oauth-passthrough' } },
    models: { pi: resolved.map(item => item.catalog) },
  };
  return {
    ...catalog,
    providers: [...catalog.providers.filter(item => item.id !== provider.id), provider],
  };
}

export function buildPiGoogleAiUltraProvider(
  nativeAuth: NonNullable<PiNativeProviderSpec['nativeAuth']>,
  bundledModels?: readonly PiBundledGoogleAiUltraModel[],
): PiNativeProviderSpec {
  const resolved = resolveUltraModels(bundledModels);
  return {
    id: PI_GOOGLE_AI_ULTRA_PROVIDER,
    name: PI_GOOGLE_AI_ULTRA_NAME,
    baseUrl: upstream,
    nativeAuth,
    inheritModels: true,
    models: resolved.map(item => item.native),
  };
}
