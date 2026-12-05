import type { ProviderView } from '@cindy/model-providers';
import { resolvePluginPageListActivity } from '@cindy/maker-shared/session-list';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { sessionProviderSource } from '../../../shared/sessionProviderSource';
import type { Session } from '@/lib/ccAgent.types';
import { projectSidebarSessionActivity, resolveSessionRowRightStatus } from '@/features/cc-agent/sidebar/sidebarRightStatus';
import type { AgentIslandSessionActivity } from '../../../shared/agentIsland';
import type { AttentionKind } from '@/lib/sessionAttentionStore';

export type ProviderTaskStatus = 'running' | 'awaiting' | 'error' | 'idle';
export interface ProviderTaskRow { session: Session; status: ProviderTaskStatus; activityAt: string }

const priority: Record<ProviderTaskStatus, number> = { running: 0, awaiting: 1, error: 1, idle: 2 };

/** Resolve routes once for the cached list; aliases belong to their destination pool. */
export function selectProviderTasks(sessions: readonly Session[], providers: readonly ProviderView[], providerId: string, selfDeviceId: string | null): Session[] {
  const byId = new Map(providers.map(provider => [provider.id, provider]));
  return sessions.filter(session => {
    if (session.status !== 'active' || session.hiddenAt || session.deviceLinkDeviceId ||
        (session.agentDeviceId && session.agentDeviceId !== selfDeviceId)) return false;
    // SSH Codex uses a separate remote catalog/credentials; Claude and Pi materialize
    // the controlling Desktop's route and credentials for the SSH process.
    if (session.remoteHostId && session.agentKind === 'codex') return false;
    const route = session.runtimeEffective ?? session;
    const source = session.remoteHostId && (route.agentKind === 'cc' || route.agentKind === 'claude-code') && !route.providerId
      ? 'xd' // SSH Claude's implicit route is always the gateway.
      : sessionProviderSource(route, providers);
    if (!source) return false;
    const match = byId.get(source);
    return (match?.subscriptionPoolAlias ? match.subscriptionPoolTarget ?? 'openai' : source) === providerId;
  });
}

export function rankProviderTasks(
  sessions: readonly Session[],
  runningIds: ReadonlySet<string>,
  activity: ReadonlyMap<string, AgentIslandSessionActivity>,
  attention: ReadonlyMap<string, AttentionKind>,
  schedules: ReadonlyMap<string, { hasUnreadRun: boolean; hasUnreadFailedRun: boolean }>,
  localStatus?: ReadonlyMap<string, { pendingIssueConfirm: boolean; worktreeStatus?: 'creating' | 'failed' | 'done' }>,
): ProviderTaskRow[] {
  return sessions.map(session => {
    const schedule = schedules.get(session.id);
    const local = localStatus?.get(session.id);
    const projected = projectSidebarSessionActivity({
      sessionId: session.id, title: session.title, recordStatus: session.status,
      interruption: session, liveActivity: resolvePluginPageListActivity(session, activity.get(session.id)),
      pendingIssueConfirm: local?.pendingIssueConfirm,
      attentionKind: attention.get(session.id),
      isUrgentFromContext: schedule?.hasUnreadFailedRun === true || local?.worktreeStatus === 'failed',
      isRunning: runningIds.has(session.id) || local?.worktreeStatus === 'creating',
      hasAttentionNotification: attention.has(session.id) || schedule?.hasUnreadRun === true,
    });
    const kind = resolveSessionRowRightStatus(projected, false);
    const status: ProviderTaskStatus = kind === 'running' || kind === 'awaiting' || kind === 'error' ? kind : 'idle';
    return { session, status, activityAt: getSessionListActivityAt(session) };
  }).sort((a, b) => priority[a.status] - priority[b.status] || Date.parse(b.activityAt) - Date.parse(a.activityAt));
}

export function providerTaskSummary(rows: readonly ProviderTaskRow[], truncated = false) {
  const counts = { running: 0, awaiting: 0, error: 0, idle: 0 };
  for (const row of rows) counts[row.status]++;
  const status: ProviderTaskStatus = counts.running ? 'running' : counts.awaiting ? 'awaiting' : counts.error ? 'error' : 'idle';
  return { counts, total: rows.length, truncated, status, count: status === 'idle' ? rows.length : counts[status] };
}
