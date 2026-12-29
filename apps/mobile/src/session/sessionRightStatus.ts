import {
  getSessionListActivityAt,
  pendingSessionInterruptionKind,
  projectSessionActivity,
  resolveSessionRightStatus,
  resolveCollapsedGroupRightStatus,
  type SessionRightStatus,
  type SessionInterruptionState,
} from '@cindy/maker-shared/session-activity';

type SessionRow = import('@cindy/maker-shared/session-list').RemoteSessionListItem;
export type MobileSessionRightStatus = SessionRightStatus;

export function latestMobileSessionRow(item: SessionRow): SessionRow {
  return (
    item.automationGroup?.items.reduce((a, b) =>
      Date.parse(getSessionListActivityAt(b.session) ?? b.session.createdAt) >
      Date.parse(getSessionListActivityAt(a.session) ?? a.session.createdAt)
        ? b
        : a,
    ) ?? item
  );
}

export interface MobileSessionRightStatusInput {
  interruption?: SessionInterruptionState;
  livePhase: 'running' | 'needs-interaction' | 'completed' | 'error' | undefined;
  liveAttention: boolean;
  pendingInteractionCount: number;
  running: boolean;
  scheduleUnreadCount: number;
  scheduleHasUnreadFailedRun?: boolean;
}

export function resolveMobileSessionRightStatus({
  interruption,
  livePhase,
  liveAttention,
  pendingInteractionCount,
  running,
  scheduleUnreadCount,
  scheduleHasUnreadFailedRun = false,
}: MobileSessionRightStatusInput): MobileSessionRightStatus {
  return resolveSessionRightStatus(
    projectSessionActivity({
      interruption,
      sessionId: '',
      livePhase,
      running,
      waitingForUser: pendingInteractionCount > 0,
      terminal: scheduleHasUnreadFailedRun ? 'error' : scheduleUnreadCount > 0 ? 'completed' : null,
      attention:
        liveAttention ||
        pendingInteractionCount > 0 ||
        scheduleUnreadCount > 0 ||
        scheduleHasUnreadFailedRun,
    }),
  );
}

function resolveSingleRowStatus(row: SessionRow, running: boolean): MobileSessionRightStatus {
  return resolveMobileSessionRightStatus({
    interruption: row.session,
    livePhase: row.liveActivity?.phase,
    liveAttention: row.liveActivity?.attention === true,
    pendingInteractionCount: row.pendingInteractionCount,
    running: running || isRowRunning(row),
    scheduleUnreadCount: row.scheduleInfo?.unreadCount ?? 0,
    scheduleHasUnreadFailedRun: row.scheduleInfo?.hasUnreadFailedRun,
  });
}

function isRowRunning(row: SessionRow): boolean {
  return row.liveActivity?.phase === 'running' || row.scheduleInfo?.running === true;
}

export function resolveMobileSessionRowStatus(
  item: import('@cindy/maker-shared/session-list').RemoteSessionListItem,
  running: boolean,
  expanded = false,
): { status: MobileSessionRightStatus; target: import('@cindy/maker-shared/session-list').RemoteSessionListItem } {
  const children = item.automationGroup?.items;
  const latest = latestMobileSessionRow(item);
  const error = children?.find((row) => resolveSingleRowStatus(row, false) === 'error');
  const asking = !expanded && !error && children?.find((row) => pendingSessionInterruptionKind(row.session) === 'awaiting-answer');
  if (asking) return { status: 'awaiting', target: asking };
  const hasDone = children?.some((row) => resolveSingleRowStatus(row, false) === 'done');
  return {
    status: resolveCollapsedGroupRightStatus({
      collapsed: !expanded,
      latestKind: resolveSingleRowStatus(latest, running),
      tone: error ? 'error' : hasDone ? 'done' : null,
    }),
    target: !expanded && error ? error : latest,
  };
}

export interface MobileSessionRowRightSlots {
  showTitleMeta: boolean;
  statusRow: 'title' | 'preview';
}

export function resolveMobileSessionRowRightSlots(
  rightStatus: MobileSessionRightStatus,
  showPreviewLine: boolean,
): MobileSessionRowRightSlots {
  return showPreviewLine
    ? { showTitleMeta: true, statusRow: 'preview' }
    : { showTitleMeta: rightStatus === 'time', statusRow: 'title' };
}

export type MobileCollapsedGroupDot = 'error' | 'awaiting' | 'done';

export interface MobileCollapsedGroupStatus {
  running: boolean;
  dot: MobileCollapsedGroupDot | null;
}

const COLLAPSED_DOT_RANK: Record<MobileCollapsedGroupDot, number> = { error: 3, awaiting: 2, done: 1 };

export function resolveMobileCollapsedGroupStatus(
  items: readonly SessionRow[],
  isSessionRunning: (sessionId: string) => boolean,
): MobileCollapsedGroupStatus {
  let running = false;
  let dot: MobileCollapsedGroupDot | null = null;
  for (const item of items) {
    for (const row of item.automationGroup?.items ?? [item]) {
      const rowRunning = isSessionRunning(row.session.id) || isRowRunning(row);
      if (rowRunning) running = true;
      const status = resolveSingleRowStatus(row, rowRunning);
      if (status === 'running' || status === 'time') continue;
      if (!dot || COLLAPSED_DOT_RANK[status] > COLLAPSED_DOT_RANK[dot]) dot = status;
    }
  }
  return { running, dot };
}
