/**
 * Pure projection of saved IM defaults onto the current model catalog, shared by the desktop
 * and cindy-host. The desktop supplies its model-visibility mirror and Maker capabilities; the
 * Host supplies its provider catalog and agent graph. No Electron, no runtime-port singletons.
 */
import { isModelVisible, type ProviderView } from '@cindy/model-providers';

import {
  resolveAutomaticImSettings,
  usesAutomaticImModel,
} from '../../shared/imAutomaticModel.js';
import {
  isUnconditionalTurnPolicyChannel,
  type ImDefaultBuiltinAgentKind,
  type ImDefaultSettings,
  type ImDefaultSettingsChannel,
} from '../../shared/imDefaultSettings.js';

export interface ImDefaultProjectionPorts {
  /** One catalog snapshot for the whole projection; null means the catalog is unavailable. */
  readonly providers: ProviderView[] | null;
  /** Model-visibility override for the agent/provider/model; undefined means catalog default. */
  readonly visibilityOverride?: (agent: ImDefaultBuiltinAgentKind, providerId: string, modelId: string) => boolean | undefined;
  /**
   * Lazily resolved override, awaited at most once and only when a projection actually has an
   * automatic slot to fill. A page whose three engines all carry a chosen model never waits on
   * the desktop visibility mirror (MODEL_VISIBILITY_NOT_READY before it is hydrated).
   */
  readonly resolveVisibilityOverride?: () => Promise<(agent: ImDefaultBuiltinAgentKind, providerId: string, modelId: string) => boolean | undefined>;
  /** Whether the engine declares turnPermissionPolicy (unconditional-policy channels only). */
  readonly capabilitySupported?: (agent: ImDefaultBuiltinAgentKind) => boolean;
}

/** Read-only projection; never save the resolved automatic route back as a user preference. */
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
    ...(channel && isUnconditionalTurnPolicyChannel(channel)
      ? { allowAgent: (agent: ImDefaultBuiltinAgentKind) => ports.capabilitySupported?.(agent) === true }
      : {}),
  });
}

/** Resolve every automatic slot for settings/official workspace rows, using one catalog snapshot. */
export async function projectImDefaultSettingsWithPorts<T extends ImDefaultSettings>(
  raw: T,
  channel: ImDefaultSettingsChannel | undefined,
  ports: ImDefaultProjectionPorts,
): Promise<T> {
  if (!usesAutomaticImModel(raw)
    && !(['claude-code', 'codex', 'pi'] as const).some((agent) => !raw.agents[agent].model)) return raw;
  const providers = ports.providers;
  if (!providers) return raw;
  // One visibility lookup per projection, and only when a slot must actually be resolved.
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
