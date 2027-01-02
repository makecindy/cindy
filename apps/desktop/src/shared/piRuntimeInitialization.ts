import { PI_REASONING_EFFORTS } from '@cindy/model-providers';
import type {
  AgentKind,
  Effort,
  ProviderPreset,
  ProviderPresetRuntime,
  ProviderRuntimeModelConfig,
} from '@cindy/model-providers';

export function isConfiguredPresetRuntime(
  agent: AgentKind,
  runtime: ProviderPresetRuntime | undefined,
): runtime is ProviderPresetRuntime {
  return runtime !== undefined && (agent !== 'pi' || runtime.wireProtocol !== undefined);
}

export function configuredPresetAgents(preset: ProviderPreset): AgentKind[] {
  return (Object.keys(preset.runtimes) as AgentKind[]).filter((agent) =>
    isConfiguredPresetRuntime(agent, preset.runtimes[agent]),
  );
}

export function savedCustomProviderModelShape(
  model: ProviderRuntimeModelConfig,
  includePiApi: boolean,
): ProviderRuntimeModelConfig {
  const { piApi, ...portable } = structuredClone(model);
  return {
    ...portable,
    id: model.id.trim(),
    name: model.name.trim(),
    ...(!includePiApi && !model.api && piApi ? { api: piApi } : {}),
    ...(includePiApi && piApi ? { piApi } : {}),
  };
}

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export const CODEX_EFFORTS: ReadonlySet<string> = new Set([...CLAUDE_EFFORTS, 'ultra', 'persistent']);

export function isReasoningEffortForAgent(agent: string, value: unknown): value is Effort {
  if (typeof value !== 'string') return false;
  if (agent === 'codex') return CODEX_EFFORTS.has(value);
  const levels: readonly string[] = agent === 'pi' ? PI_REASONING_EFFORTS : CLAUDE_EFFORTS;
  return levels.includes(value);
}

export function adaptCustomProviderModelEfforts(
  source: ProviderRuntimeModelConfig,
  agent: AgentKind,
): ProviderRuntimeModelConfig {
  const model = structuredClone(source);
  const supported = (effort: Effort) => isReasoningEffortForAgent(agent, effort);
  if (model.reasoningEfforts) {
    model.reasoningEfforts = model.reasoningEfforts.filter(supported);
  }
  if (model.reasoningDefaultEffort != null &&
      (!supported(model.reasoningDefaultEffort) ||
        (model.reasoningEfforts && !model.reasoningEfforts.includes(model.reasoningDefaultEffort)))) {
    delete model.reasoningDefaultEffort;
  }
  if (agent !== 'pi') {
    for (const metadata of [model, model.discoveredMetadata]) {
      if (!metadata) continue;
      if (metadata.efforts) metadata.efforts = metadata.efforts.filter(supported);
      if (metadata.defaultEffort != null &&
          (!supported(metadata.defaultEffort) ||
            (metadata.efforts && !metadata.efforts.includes(metadata.defaultEffort)))) {
        delete metadata.defaultEffort;
      }
    }
  }
  return model;
}
