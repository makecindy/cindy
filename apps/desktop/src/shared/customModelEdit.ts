import {
  isLegacyMiniMaxPlanSeed,
  providerBaseUrlForApi,
  providerWireProtocolForApi,
  type AgentKind,
  type CustomProviderConfig,
  type PiModelApi,
} from '@cindy/model-providers';

export type CustomModelEdit =
  | {
      kind: 'interface';
      api: string;
      profile: boolean;
    }
  | { kind: 'capability'; media: 'image' | 'video'; value: 'default' | 'generate' | 'edit' };

export function applyCustomModelEdit(
  config: CustomProviderConfig,
  agent: AgentKind,
  modelId: string,
  edit: CustomModelEdit,
): boolean {
  const runtime = config.runtimes[agent];
  const model = runtime?.models.find((item) => item.id === modelId);
  if (!runtime || !model) return false;
  if (edit.kind === 'capability') {
    if (edit.value === 'default') {
      delete model.mode;
      delete model.modalities;
    } else {
      model.mode = edit.media === 'image' ? 'image_generation' : 'video_generation';
      model.modalities = {
        input: edit.value === 'edit' ? ['text', 'image'] : ['text'],
        output: [edit.media],
      };
    }
    return true;
  }
  const clearLegacyMiniMaxPlanSeed = () => {
    if (config.auth?.method === 'oauth' && isLegacyMiniMaxPlanSeed(agent, config.auth.oauth, runtime, model)) {
      delete model.contextWindow;
      delete model.supportsImageInput;
    }
  };
  if (edit.api === 'auto' || edit.profile) {
    clearLegacyMiniMaxPlanSeed();
    model.interfaceId = edit.api;
    delete model.api;
    delete model.piApi;
    delete model.route;
    return true;
  }
  const wire = providerWireProtocolForApi(edit.api);
  if (!wire) return false;
  clearLegacyMiniMaxPlanSeed();
  delete model.interfaceId;
  model.api = edit.api as PiModelApi;
  if (agent === 'pi') model.piApi = edit.api as PiModelApi;
  const inheritPiEndpoint = agent === 'pi' && !model.route && !runtime.requestPath &&
    (runtime.wireProtocol === 'openai-chat' || runtime.wireProtocol === 'openai-responses' ||
      runtime.wireProtocol === 'anthropic-messages' || runtime.wireProtocol === 'google-generative-ai') &&
    (edit.api === 'anthropic-messages' ||
      ((edit.api === 'openai-completions' || edit.api === 'openai-responses' || edit.api === 'google-generative-ai') &&
        providerBaseUrlForApi(runtime.baseUrl, edit.api) === runtime.baseUrl));
  const matchesLegacyMiniMaxPlanSeed =
    config.auth?.method === 'oauth' && isLegacyMiniMaxPlanSeed(agent, config.auth.oauth, runtime, model);
  if (!inheritPiEndpoint || matchesLegacyMiniMaxPlanSeed) {
    model.route = {
      baseUrl: providerBaseUrlForApi(model.route?.baseUrl ?? runtime.baseUrl, edit.api),
      wireProtocol: wire,
    };
  }
  return true;
}
