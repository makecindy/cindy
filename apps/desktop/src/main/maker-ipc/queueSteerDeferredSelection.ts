import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { dbToMakerEngineKind } from '../../shared/agentKindConversion.js';
import { expandMergedSources, findModelGroupRoute, modelGroupUniformEffort, type ModelGroupsConfig } from '../../shared/modelGroups.js';
import type { SessionModelChoice } from '../localDb/sessionModelChoice.js';

/** Read-only snapshot of the saved smart-routing picker choice. Do not run a
 * route selection (which can choose another account or record usage) for preview. */
export function queueSteerDeferredRouteSelection(
  choice: Extract<SessionModelChoice, { kind: 'route' }>,
  config: ModelGroupsConfig,
): NonNullable<AgentInputQueuedMessage['queueSteerDeferredSelection']> {
  const found = findModelGroupRoute(config, choice.selection);
  const route = found && expandMergedSources(found, config);
  const targets = route?.candidates.filter((candidate) => !candidate.off) ?? [];
  const first = targets[0];
  // Source routes are expanded per *logical* model. Their providers can use
  // different qualified model names (e.g. a BYOK prefix) for that same model.
  const logicalModel = route?.parent?.model;
  if (!route || !first || !targets.every((candidate) => candidate.agentKind === first.agentKind
    && (logicalModel || candidate.model === first.model))) {
    return { unavailable: true };
  }
  // Custom routes now allow source-specific effort overrides. Without a
  // task override, a mixed target cannot be compared without choosing a source.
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
