import type { AutoReviewDelegate } from '@cindy/maker-core';
import { createPluginTaskReviewResolver } from '../../../desktop/src/main/maker-ipc/pluginTaskReviewContext.js';
import type { OrcaWorkerApprovalContext } from '../../../desktop/src/main/maker-ipc/orcaWorkerApprovalContext.js';
import type { createOrcaLeadReviewContext } from '../../../desktop/src/main/maker-ipc/orcaLeadReviewContext.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { HostPluginTargetReview } from '../plugins/pluginTargetDeliveryCore.js';

const PLUGIN_TARGET_CLIENT_ID_PREFIX = 'plugin-target:';
export const HOST_PLUGIN_DELEGATION_UNAVAILABLE = 'Plugin-delegated tasks are not delivered on the Host yet; their authorization context is unavailable';
export const HOST_PLUGIN_TARGET_REVIEW_NOTES = {
  provider: '插件运行时建好时登记自己的目标审阅，关闭时撤销，main.ts 不转交。审阅上下文解析器创建时取当时登记的那个并 attach，委派投递从这时起才可用；之后只在它仍是当前登记时才用它审阅，运行时换了或关了就按委派不可用拒绝。传了 pluginTargetReview（含 null）的调用方只用传入的那个，不读登记。',
} as const;

let providedTargetReview: HostPluginTargetReview | null = null;

export function provideHostPluginTargetReview(review: HostPluginTargetReview): () => void {
  providedTargetReview = review;
  return () => {
    if (providedTargetReview === review) providedTargetReview = null;
  };
}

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
  pluginTargetReview?: HostPluginTargetReview | null;
  orcaWorkerApproval?: OrcaWorkerApprovalContext;
  reviewOrcaLead?: ReturnType<typeof createOrcaLeadReviewContext>;
}): NonNullable<AutoReviewDelegate['prepareRequest']> {
  const targetDelegated = options.targetDelegated ?? readPluginTargetDelegated;
  const provided = options.pluginTargetReview === undefined;
  const source = provided ? providedTargetReview : options.pluginTargetReview;
  const targetReview = source?.attach();
  const resolvePlugin = createPluginTaskReviewResolver(async sessionId => {
    const input = options.acceptedInput(sessionId);
    if (!input?.clientId.startsWith(PLUGIN_TARGET_CLIENT_ID_PREFIX)) return null;
    const delegated = await targetDelegated(input.clientId).catch(() => null);
    if (delegated === false && options.acceptedInput(sessionId)?.clientId === input.clientId) return null;
    if (targetReview && (!provided || providedTargetReview === source)) return targetReview(sessionId);
    throw new Error(HOST_PLUGIN_DELEGATION_UNAVAILABLE);
  });
  const resolve = options.reviewOrcaLead?.(resolvePlugin) ?? resolvePlugin;
  return options.orcaWorkerApproval?.reviewContext(resolve) ?? resolve;
}
