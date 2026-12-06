/**
 * Model-visibility override reader for Host-side settings projections.
 *
 * The true preferences live in the renderer's localStorage and reach this process through
 * `maker:model-visibility:sync` (the in-memory mirror). A Host can project settings before any
 * window has pushed them — headless, or right after a restart — so a missing mirror means
 * "no explicit preference", not a failed read: fall back to the catalog default instead of
 * blocking or failing the settings load.
 */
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
