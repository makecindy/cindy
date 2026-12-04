import type { AgentKind, CustomProviderConfig } from '@cindy/model-providers';
import { applyCustomModelEdit, type CustomModelEdit } from '../../shared/customModelEdit.js';
import type { ManagementExecution } from '../host-settings/management.js';

export interface ModelEditCommitDeps {
  readConfig(providerId: string): Promise<CustomProviderConfig | null>;
  updateConfig(
    config: CustomProviderConfig,
    execution: ManagementExecution,
  ): Promise<{ ok?: unknown; confirmationRequired?: unknown } | null>;
}

/**
 * One read, every edit applied to that snapshot, one write. A failed edit throws before
 * the write, so engines never end up on different declarations. Shared by the single and
 * batch channels.
 */
export function createModelEditCommitter(deps: ModelEditCommitDeps) {
  return async (
    {
      providerId,
      edits,
    }: {
      providerId: string;
      edits: ReadonlyArray<{ agent: AgentKind; modelId: string; edit: CustomModelEdit }>;
    },
    execution: ManagementExecution,
  ): Promise<void> => {
    const config = await deps.readConfig(providerId);
    execution.assertCurrent();
    if (!config) throw new Error('[NOT_FOUND] custom provider is gone');
    for (const { agent, modelId, edit } of edits) {
      if (!applyCustomModelEdit(config, agent, modelId, edit))
        throw new Error(`[INVALID_PARAMS] model edit does not apply (${agent}/${modelId})`);
    }
    const result = await deps.updateConfig(config, execution);
    if (result?.ok !== true)
      throw new Error(
        result?.confirmationRequired
          ? '[PRECONDITION_FAILED] the change waits for running tasks; retry later'
          : '[INTERNAL] the provider was not updated',
      );
  };
}
