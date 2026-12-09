import { useMemo } from 'react';
import { aggregateTeammateStatus, type TeammateStatus } from '@cindy/maker-shared/teammate-status';
import type { BotGroupSummary } from '../../../shared/botGroupChat';
import { useBotNestedTasksMap, useGroupNestedTasksMap, type BotWorkspaceTasksSummary, type SidebarPartnerDescriptor } from './useBotWorkspaceData';

export function useCompanionNestedTasks(
  partners: readonly SidebarPartnerDescriptor[],
  groups: readonly BotGroupSummary[],
  nowMs?: number,
) {
  const activeGroups = useMemo(() => groups.filter(group => !group.archived && !group.dissolvedAt), [groups]);
  const nestedTasksByGroup = useGroupNestedTasksMap(activeGroups, nowMs);
  const groupOwnedSessionKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const summary of nestedTasksByGroup.values()) {
      for (const { session } of summary.allTasks) {
        keys.add(`${session.deviceLinkDeviceId ?? ''}:${session.id}`);
      }
    }
    return keys;
  }, [nestedTasksByGroup]);
  const nestedTasksByPartner = useBotNestedTasksMap(partners, groupOwnedSessionKeys);
  return { nestedTasksByGroup, nestedTasksByPartner };
}

export function mergeWithNestedStatus(
  base: TeammateStatus,
  summary?: BotWorkspaceTasksSummary,
): TeammateStatus {
  if (!summary || summary.sidebarTasks.length === 0) return base;
  const taskStatuses: TeammateStatus[] = [];
  if (summary.errorCount > 0) taskStatuses.push('error');
  if (summary.awaitingCount > 0) taskStatuses.push('awaiting');
  if (summary.workingCount > 0) taskStatuses.push('running');
  if (summary.unreadDoneCount > 0) taskStatuses.push('done');
  if (taskStatuses.length === 0) return base;
  return aggregateTeammateStatus([base, ...taskStatuses]);
}
