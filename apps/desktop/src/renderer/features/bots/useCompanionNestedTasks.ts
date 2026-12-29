import { useMemo } from 'react';
import type { BotGroupSummary } from '../../../shared/botGroupChat';
import { useBotNestedTasksMap, useGroupNestedTasksMap, type SidebarPartnerDescriptor } from './useBotWorkspaceData';

export function useCompanionNestedTasks(
  partners: readonly SidebarPartnerDescriptor[],
  groups: readonly BotGroupSummary[],
  nowMs?: number,
  sidebar = false,
) {
  const activeGroups = useMemo(() => groups.filter(group => !group.archived && !group.dissolvedAt), [groups]);
  const nestedTasksByGroup = useGroupNestedTasksMap(activeGroups, nowMs, sidebar);
  const groupOwnedSessionKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const summary of nestedTasksByGroup.values()) {
      for (const { session } of summary.allTasks) {
        keys.add(`${session.deviceLinkDeviceId ?? ''}:${session.id}`);
      }
    }
    return keys;
  }, [nestedTasksByGroup]);
  const nestedTasksByPartner = useBotNestedTasksMap(partners, groupOwnedSessionKeys, sidebar);
  return { nestedTasksByGroup, nestedTasksByPartner };
}
