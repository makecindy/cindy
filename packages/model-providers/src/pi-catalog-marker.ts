import type { PiModelApi, ProviderRuntimeModelConfig, ProviderWireProtocol } from './types.js';

export function effectivePiWireProtocol(
  value: ProviderWireProtocol | undefined,
): ProviderWireProtocol | undefined {
  return value;
}

type HttpBridgeWireProtocol = Exclude<ProviderWireProtocol, 'google-generative-ai'>;

interface PiProtocolModelLike {
  api?: PiModelApi;
  piApi?: PiModelApi;
  route?: { baseUrl?: string; wireProtocol: ProviderWireProtocol; requestPath?: string };
}

export interface ResolvedPiModelRoute {
  baseUrl: string;
  wireProtocol: HttpBridgeWireProtocol;
  requestPath?: string;
}

export function resolvePiModelWireProtocol(
  model: PiProtocolModelLike | undefined,
  providerDefault: ProviderWireProtocol | undefined,
): HttpBridgeWireProtocol | null {
  switch (model?.api ?? model?.piApi) {
    case 'anthropic-messages':
      return 'anthropic-messages';
    case 'openai-responses':
      return 'openai-responses';
    case 'openai-completions':
      return 'openai-chat';
    case 'google-generative-ai':
    case 'bedrock-converse-stream':
    case 'azure-openai-responses':
    case 'google-vertex':
    case 'mistral-conversations':
      return null;
    default: {
      const wire = model?.route?.wireProtocol ?? providerDefault;
      return wire === 'google-generative-ai' ? null : wire ?? null;
    }
  }
}

export function resolvePiModelRoute(
  model: PiProtocolModelLike | undefined,
  providerDefault: { baseUrl: string; wireProtocol: ProviderWireProtocol | undefined },
): ResolvedPiModelRoute | null {
  const wireProtocol = resolvePiModelWireProtocol(model, providerDefault.wireProtocol);
  if (!wireProtocol) return null;
  const modelRouteMatchesProtocol = model?.route?.wireProtocol === wireProtocol;
  return {
    baseUrl: modelRouteMatchesProtocol
      ? (model.route?.baseUrl ?? providerDefault.baseUrl)
      : providerDefault.baseUrl,
    wireProtocol,
    ...(modelRouteMatchesProtocol && model.route?.requestPath
      ? { requestPath: model.route.requestPath }
      : {}),
  };
}

function projectedPiCatalogFields(model: ProviderRuntimeModelConfig): object {
  return {
    name: model.name,
    contextWindow: model.contextWindow,
    supportsImageInput: model.supportsImageInput,
    reasoning: model.reasoning,
    reasoningEfforts: model.reasoningEfforts,
    reasoningDefaultEffort: model.reasoningDefaultEffort,
  };
}

export function preservesPiCatalogModels(
  previous: readonly ProviderRuntimeModelConfig[] | undefined,
  next: readonly ProviderRuntimeModelConfig[] | undefined,
): boolean {
  const nextById = new Map<string, ProviderRuntimeModelConfig>();
  for (const model of next ?? []) {
    if (!nextById.has(model.id)) nextById.set(model.id, model);
  }
  return (previous ?? []).every((model) => {
    const candidate = nextById.get(model.id);
    return candidate !== undefined
      && JSON.stringify(projectedPiCatalogFields(model))
        === JSON.stringify(projectedPiCatalogFields(candidate));
  });
}
