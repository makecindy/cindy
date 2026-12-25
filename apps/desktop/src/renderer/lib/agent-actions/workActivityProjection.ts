import {
  projectLiveWorkPreview as projectSharedLiveWorkPreview,
  projectRunningToolActivities as projectSharedRunningToolActivities,
  projectWorkActivities as projectSharedWorkActivities,
  type ExplorationActivity,
  type ExplorationActivityKind,
  type ProjectableWorkChild,
  type ProjectedThinkingActivity,
  type ProjectedToolActivity as SharedProjectedToolActivity,
  type ProjectedWorkActivity as SharedProjectedWorkActivity,
  type WorkActivityProjection as SharedWorkActivityProjection,
} from '@cindy/maker-shared/work-activity-projection';

import type { ChatMessage } from '@/lib/makerChatStore';
import { createMessageProjectionCache } from '@/components/chat/messageProjectionCache';

export type { ExplorationActivity, ExplorationActivityKind, ProjectedThinkingActivity };
export type ProjectedToolActivity = SharedProjectedToolActivity<ChatMessage>;
export type ProjectedWorkActivity = SharedProjectedWorkActivity<ChatMessage>;
export type WorkActivityProjection = SharedWorkActivityProjection<ChatMessage>;

const projectSnapshot = createMessageProjectionCache<ChatMessage, WorkActivityProjection>();

export function projectLiveWorkPreview(
  childItems: readonly ProjectableWorkChild<ChatMessage>[],
  isStreaming: boolean,
): { activities: ProjectedWorkActivity[]; hasHidden: boolean } {
  return projectSharedLiveWorkPreview(childItems, isStreaming);
}

export function projectRunningToolActivities(
  childItems: readonly ProjectableWorkChild<ChatMessage>[],
): ProjectedToolActivity[] {
  return projectSharedRunningToolActivities(childItems);
}

export function projectWorkActivities(
  childItems: readonly ProjectableWorkChild<ChatMessage>[],
  isStreaming: boolean,
  preserveRepeatedReads = false,
): WorkActivityProjection {
  const dependencies: unknown[] = [isStreaming, preserveRepeatedReads];
  let first: ChatMessage | undefined;
  for (const child of childItems) {
    dependencies.push(child.kind, child.key);
    if (child.kind === 'tools') {
      for (const message of child.toolCalls ?? []) {
        first ??= message;
        dependencies.push(
          message,
          child.resultMap?.has(message.clientId),
          child.resultMap?.get(message.clientId),
          child.resultIsErrorMap?.get(message.clientId),
          child.settledIds?.has(message.clientId),
        );
      }
    } else if (child.kind === 'thinking' && child.message) {
      first ??= child.message;
      dependencies.push(child.message);
    }
  }
  const compute = () => projectSharedWorkActivities(childItems, isStreaming, preserveRepeatedReads);
  return first ? projectSnapshot(first, dependencies, compute) : compute();
}
