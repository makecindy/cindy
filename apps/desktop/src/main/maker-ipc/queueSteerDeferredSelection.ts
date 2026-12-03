import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { dbToMakerEngineKind } from '../../shared/agentKindConversion.js';
import { findModelGroupRoute, type ModelGroupsConfig } from '../../shared/modelGroups.js';
import type { SessionModelChoice } from '../localDb/sessionModelChoice.js';

/** Read-only snapshot of the saved smart-routing picker choice. Do not run a
 * route selection (which can choose another account or record usage) for preview. */
export function queueSteerDeferredRouteSelection(
  choice: Extract<SessionModelChoice, { kind: 'route' }>,
  config: ModelGroupsConfig,
): NonNullable<AgentInputQueuedMessage['queueSteerDeferredSelection']> {
  const route = findModelGroupRoute(config, choice.selection);
  const targets = route?.candidates.filter((candidate) => !candidate.off) ?? [];
  const first = targets[0];
  // Source routes are expanded per *logical* model. Their providers can use
  // different qualified model names (e.g. a BYOK prefix) for that same model.
  const logicalModel = route?.parent?.model;
  if (!first || !targets.every((candidate) => candidate.agentKind === first.agentKind
    && (logicalModel || candidate.model === first.model))) {
    return { unavailable: true };
  }
  return {
    model: logicalModel ?? first.model, agentKind: dbToMakerEngineKind(first.agentKind),
    ...(logicalModel ? { modelAliases: [...new Set(targets.map(candidate => candidate.model))] } : {}),
    effort: choice.options.effort, fastMode: choice.options.fastMode,
  };
}
