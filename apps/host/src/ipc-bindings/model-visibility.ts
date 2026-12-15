import type { AgentKind } from '@cindy/model-providers';

import { getModelVisibilityOverride } from '../../../desktop/src/main/maker-host/model-visibility-mirror.js';

export function readHostModelVisibility(
  agent: AgentKind,
  providerId: string,
  modelId: string,
): boolean | undefined {
  try {
    return getModelVisibilityOverride(agent, providerId, modelId);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'MODEL_VISIBILITY_NOT_READY') return undefined;
    throw error;
  }
}
