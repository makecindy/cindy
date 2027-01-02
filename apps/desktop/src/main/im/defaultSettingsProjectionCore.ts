import { isModelVisible, type ProviderView } from '@cindy/model-providers';

import {
  resolveAutomaticImSettings,
  usesAutomaticImModel,
} from '../../shared/imAutomaticModel.js';
import {
  channelEnforcesTurnPolicyForMode,
  type ImDefaultBuiltinAgentKind,
  type ImDefaultSettings,
  type ImDefaultSettingsChannel,
} from '../../shared/imDefaultSettings.js';

export interface ImDefaultProjectionPorts {
  readonly providers: ProviderView[] | null;
  readonly visibilityOverride?: (agent: ImDefaultBuiltinAgentKind, providerId: string, modelId: string) => boolean | undefined;
  readonly resolveVisibilityOverride?: () => Promise<(agent: ImDefaultBuiltinAgentKind, providerId: string, modelId: string) => boolean | undefined>;
  readonly capabilitySupported?: (agent: ImDefaultBuiltinAgentKind) => boolean;
}

export async function resolveImAutomaticDefaultsWithPorts<T extends ImDefaultSettings>(
  raw: T,
  channel: ImDefaultSettingsChannel | undefined,
  ports: ImDefaultProjectionPorts,
  agentKind?: ImDefaultBuiltinAgentKind,
): Promise<T | null> {
  const providers = ports.providers;
  if (!providers) return null;
  const visibilityOverride = ports.visibilityOverride;
  return resolveAutomaticImSettings(raw, providers, {
    ...(agentKind ? { agentKind } : {}),
    isModelEnabled: (agent, providerId, model) => isModelVisible(
      visibilityOverride?.(agent, providerId, model.id), model.defaultEnabled),
    ...(channel && channelEnforcesTurnPolicyForMode(channel, raw.permissionMode)
      ? { allowAgent: (agent: ImDefaultBuiltinAgentKind) => ports.capabilitySupported?.(agent) === true }
      : {}),
  });
}

export async function projectImDefaultSettingsWithPorts<T extends ImDefaultSettings>(
  raw: T,
  channel: ImDefaultSettingsChannel | undefined,
  ports: ImDefaultProjectionPorts,
): Promise<T> {
  if (!usesAutomaticImModel(raw)
    && !(['claude-code', 'codex', 'pi'] as const).some((agent) => !raw.agents[agent].model)) return raw;
  const providers = ports.providers;
  if (!providers) return raw;
  const visibilityOverride = ports.visibilityOverride
    ?? (ports.resolveVisibilityOverride ? await ports.resolveVisibilityOverride() : undefined);
  const resolved: ImDefaultProjectionPorts = {
    ...ports,
    ...(visibilityOverride ? { visibilityOverride } : {}),
  };
  let view = usesAutomaticImModel(raw)
    ? await resolveImAutomaticDefaultsWithPorts(raw, channel, resolved) ?? raw : raw;
  for (const agent of ['claude-code', 'codex', 'pi'] as const) {
    if (agent === view.agentKind || raw.agents[agent].model) continue;
    const agentView = await resolveImAutomaticDefaultsWithPorts(raw, channel, resolved, agent);
    if (agentView) view = { ...view, agents: { ...view.agents, [agent]: agentView.agents[agent] } };
  }
  return view;
}
