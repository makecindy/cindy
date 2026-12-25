import type { AutoReviewDelegate } from '@cindy/maker-core';
import { createPluginTaskReviewResolver } from '../../../desktop/src/main/maker-ipc/pluginTaskReviewContext.js';
import type { OrcaWorkerApprovalContext } from '../../../desktop/src/main/maker-ipc/orcaWorkerApprovalContext.js';
import type { createOrcaLeadReviewContext } from '../../../desktop/src/main/maker-ipc/orcaLeadReviewContext.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';

const PLUGIN_TARGET_CLIENT_ID_PREFIX = 'plugin-target:';
export const HOST_PLUGIN_DELEGATION_UNAVAILABLE = 'Plugin-delegated tasks are not delivered on the Host yet; their authorization context is unavailable';

async function readPluginTargetDelegated(clientId: string): Promise<boolean | null> {
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot) return null;
  const row = await snapshot.client.queryOne<{ scope: string | null }>(
    "SELECT json_extract(payload,'$.delegation.task') AS scope FROM plugin_task_requests WHERE id = ? AND operation = 'target'",
    [clientId]);
  return row && getCurrentDbClientSnapshot() === snapshot ? row.scope != null : null;
}

export function createHostReviewContextResolver(options: {
  acceptedInput(sessionId: string): { clientId: string } | null | undefined;
  targetDelegated?(clientId: string): Promise<boolean | null>;
  orcaWorkerApproval?: OrcaWorkerApprovalContext;
  reviewOrcaLead?: ReturnType<typeof createOrcaLeadReviewContext>;
}): NonNullable<AutoReviewDelegate['prepareRequest']> {
  const targetDelegated = options.targetDelegated ?? readPluginTargetDelegated;
  const resolvePlugin = createPluginTaskReviewResolver(async sessionId => {
    const input = options.acceptedInput(sessionId);
    if (!input?.clientId.startsWith(PLUGIN_TARGET_CLIENT_ID_PREFIX)) return null;
    const delegated = await targetDelegated(input.clientId).catch(() => null);
    if (delegated === false && options.acceptedInput(sessionId)?.clientId === input.clientId) return null;
    throw new Error(HOST_PLUGIN_DELEGATION_UNAVAILABLE);
  });
  const resolve = options.reviewOrcaLead?.(resolvePlugin) ?? resolvePlugin;
  return options.orcaWorkerApproval?.reviewContext(resolve) ?? resolve;
}
