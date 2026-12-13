import {
  CINDY_RUNTIME_REASONING_EFFORTS,
  PI_REASONING_EFFORTS,
  providerBaseUrlForApi,
  providerWireProtocolForApi,
  type AgentKind,
  type CustomProviderConfig,
  type PiModelApi,
  type PiReasoningEffort,
} from '@cindy/model-providers';

export function customModelReasoningEffortsForAgent(agent: AgentKind): readonly PiReasoningEffort[] {
  return agent === 'pi' ? PI_REASONING_EFFORTS : CINDY_RUNTIME_REASONING_EFFORTS;
}

export type CustomModelEdit =
  | {
      kind: 'interface';
      api: string;
      profile: boolean;
    }
  | { kind: 'capability'; media: 'image' | 'video'; value: 'default' | 'generate' | 'edit' }
  | {
      kind: 'reasoning';
      reasoning: boolean | null;
      efforts: PiReasoningEffort[];
      defaultEffort: PiReasoningEffort | null;
    };

export function applyCustomModelEdit(
  config: CustomProviderConfig,
  agent: AgentKind,
  modelId: string,
  edit: CustomModelEdit,
): boolean {
  const runtime = config.runtimes[agent];
  const model = runtime?.models.find((item) => item.id === modelId);
  if (!runtime || !model) return false;
  if (edit.kind === 'reasoning') {
    if (edit.reasoning === null) {
      delete model.reasoning;
      delete model.reasoningEfforts;
      delete model.reasoningDefaultEffort;
      return true;
    }
    if (edit.reasoning === false) {
      model.reasoning = false;
      delete model.reasoningEfforts;
      delete model.reasoningDefaultEffort;
      return true;
    }
    const allowed = new Set(customModelReasoningEffortsForAgent(agent));
    const efforts = customModelReasoningEffortsForAgent(agent).filter((effort) =>
      edit.efforts.includes(effort),
    );
    if (
      efforts.length === 0 ||
      efforts.length !== edit.efforts.length ||
      edit.efforts.some((effort) => !allowed.has(effort)) ||
      (edit.defaultEffort !== null && !efforts.includes(edit.defaultEffort))
    ) {
      return false;
    }
    model.reasoning = true;
    model.reasoningEfforts = efforts;
    if (edit.defaultEffort === null) delete model.reasoningDefaultEffort;
    else model.reasoningDefaultEffort = edit.defaultEffort;
    return true;
  }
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
  if (edit.api === 'auto' || edit.profile) {
    model.interfaceId = edit.api;
    delete model.api;
    delete model.piApi;
    delete model.route;
    return true;
  }
  const wire = providerWireProtocolForApi(edit.api);
  if (!wire) return false;
  delete model.interfaceId;
  model.api = edit.api as PiModelApi;
  if (agent === 'pi') model.piApi = edit.api as PiModelApi;
  const inheritPiEndpoint = agent === 'pi' && !model.route && !runtime.requestPath &&
    (runtime.wireProtocol === 'openai-chat' || runtime.wireProtocol === 'openai-responses' ||
      runtime.wireProtocol === 'anthropic-messages' || runtime.wireProtocol === 'google-generative-ai') &&
    (edit.api === 'anthropic-messages' ||
      ((edit.api === 'openai-completions' || edit.api === 'openai-responses' || edit.api === 'google-generative-ai') &&
        providerBaseUrlForApi(runtime.baseUrl, edit.api) === runtime.baseUrl));
  if (!inheritPiEndpoint) {
    model.route = {
      baseUrl: providerBaseUrlForApi(model.route?.baseUrl ?? runtime.baseUrl, edit.api),
      wireProtocol: wire,
    };
  }
  return true;
}
