import { effectiveSourceIdForModel, getModel, modelSupportsFastMode, type AgentKind, type ProviderView } from '@cindy/model-providers';
import { resolveNewTaskDefaultRoute, type NewTaskDraftSelection } from '../../shared/draftModelCalibration.js';

/** Same default route for unattended runs regardless of which launcher owns the catalog. */
export function resolveDefaultScheduleRouteFromProviders(
  views: ProviderView[],
  readDraft: () => NewTaskDraftSelection | null,
  agent: AgentKind,
  preferredProviderId?: string | null,
  modelId?: string,
): { model: string; providerId: string | null; catalogKnown?: boolean } | null {
  const preferredModelId = modelId?.trim();
  if (preferredModelId) {
    const providerId = effectiveSourceIdForModel(
      views,
      preferredProviderId,
      preferredModelId,
      agent,
    );
    if (providerId) return { model: preferredModelId, providerId };

    // A schedule may intentionally name a model newer than the current catalog. Keep
    // the legacy null-provider/native-default path for that case; a catalog-known
    // model with no connected source must still fail closed in the scheduler.
    const catalogKnown = views.some((provider) =>
      (provider.models[agent] ?? []).some((model) => model.id === preferredModelId),
    );
    if (!catalogKnown && agent === 'claude-code') {
      return { model: preferredModelId, providerId: null, catalogKnown: false };
    }
    return null;
  }
  return resolveNewTaskDefaultRoute({
    providers: views,
    agent,
    draft: readDraft(),
    requiredProviderId: preferredProviderId,
  });
}

export function readScheduleRouteCopyCapabilities(
  views: ProviderView[],
  agent: AgentKind,
  providerId: string,
  modelId: string,
) {
  const provider = views.find((p) => p.id === providerId);
  const copy = provider ? getModel(provider, modelId, agent) : undefined;
  if (!provider || !copy) return null;
  return {
    efforts: copy.efforts,
    defaultEffort: copy.defaultEffort ?? null,
    supportsFastMode: modelSupportsFastMode(provider, modelId, agent),
    supportsUltrafastMode: agent === 'codex' && copy.supportsUltrafastMode === true,
  };
}
