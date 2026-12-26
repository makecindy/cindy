import { mergeTeammateTaskStatus, type MergeTeammateTaskStatusOptions, type TeammateStatus } from '@cindy/maker-shared/teammate-status';

type CompanionNestedTaskSummary = Parameters<typeof mergeTeammateTaskStatus>[1];

export function companionCatTaskStatus(
  ownStatus: TeammateStatus,
  nestedSummary?: CompanionNestedTaskSummary,
  options?: MergeTeammateTaskStatusOptions,
): TeammateStatus {
  return mergeTeammateTaskStatus(ownStatus, nestedSummary && { ...nestedSummary, workingCount: 0 }, 'bot', options);
}
