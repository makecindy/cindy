import type { AutoReviewDelegate } from '@cindy/maker-core';
import { createPluginTaskReviewResolver } from '../../../desktop/src/main/maker-ipc/pluginTaskReviewContext.js';
import type { OrcaWorkerApprovalContext } from '../../../desktop/src/main/maker-ipc/orcaWorkerApprovalContext.js';

const PLUGIN_TARGET_CLIENT_ID_PREFIX = 'plugin-target:';
export const HOST_PLUGIN_DELEGATION_UNAVAILABLE = 'Plugin-delegated tasks are not delivered on the Host yet; their authorization context is unavailable';

export function createHostReviewContextResolver(options: {
  acceptedInput(sessionId: string): { clientId: string } | null | undefined;
  orcaWorkerApproval?: OrcaWorkerApprovalContext;
}): NonNullable<AutoReviewDelegate['prepareRequest']> {
  const resolve = createPluginTaskReviewResolver(async sessionId => {
    if (options.acceptedInput(sessionId)?.clientId.startsWith(PLUGIN_TARGET_CLIENT_ID_PREFIX)) {
      throw new Error(HOST_PLUGIN_DELEGATION_UNAVAILABLE);
    }
    return null;
  });
  return options.orcaWorkerApproval?.reviewContext(resolve) ?? resolve;
}
