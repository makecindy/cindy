import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { dbToMakerEngineKind } from '../../shared/agentKindConversion.js';
import { expandMergedSources, findModelGroupRoute, modelGroupUniformEffort, type ModelGroupsConfig } from '../../shared/modelGroups.js';
import type { SessionModelChoice } from '../localDb/sessionModelChoice.js';

export function queueSteerDeferredRouteSelection(
  choice: Extract<SessionModelChoice, { kind: 'route' }>,
  config: ModelGroupsConfig,
): NonNullable<AgentInputQueuedMessage['queueSteerDeferredSelection']> {
  const found = findModelGroupRoute(config, choice.selection);
  const route = found && expandMergedSources(found, config);
  const targets = route?.candidates.filter((candidate) => !candidate.off) ?? [];
  const first = targets[0];
  const logicalModel = route?.parent?.model;
  if (!route || !first || !targets.every((candidate) => candidate.agentKind === first.agentKind
    && (logicalModel || candidate.model === first.model))) {
    return { unavailable: true };
  }
  const effort = choice.options.taskEffort && choice.options.effort
    ? choice.options.effort
    : route.parent ? route.effort ?? choice.options.effort : modelGroupUniformEffort(route);
  if (!route.parent && !effort) return { unavailable: true };
  return {
    model: logicalModel ?? first.model, agentKind: dbToMakerEngineKind(first.agentKind),
    ...(logicalModel ? { modelAliases: [...new Set(targets.map(candidate => candidate.model))] } : {}),
    effort: effort ?? undefined, fastMode: choice.options.fastMode,
  };
}
