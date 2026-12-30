import type { AutomationScheduleSessionInfo } from './automationSidebarGrouping';
import {
  mergeOrcaLeadNotifications,
  type OrcaLeadWorkerAttentionKind,
} from './orcaLeadWorkerAttention';

export function collectSidebarNotificationIds({
  notifications,
  orcaLeadWorkerAttention,
  scheduleIndexes,
  unreadPluginPageIds,
}: {
  notifications: ReadonlySet<string>;
  orcaLeadWorkerAttention: ReadonlyMap<string, OrcaLeadWorkerAttentionKind>;
  scheduleIndexes: readonly ReadonlyMap<string, Pick<AutomationScheduleSessionInfo, 'hasUnreadRun'>>[];
  unreadPluginPageIds: readonly string[];
}): ReadonlySet<string> {
  const withOrcaLeads = mergeOrcaLeadNotifications(notifications, orcaLeadWorkerAttention);
  const unread = [...unreadPluginPageIds];
  for (const index of scheduleIndexes) {
    for (const [sessionId, info] of index) if (info.hasUnreadRun) unread.push(sessionId);
  }
  return unread.length === 0 ? withOrcaLeads : new Set([...withOrcaLeads, ...unread]);
}
