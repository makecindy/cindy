import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { useSidebarHierarchy } from '@/hooks/useSidebarHierarchy';
import {
  INDEFINITE_SNOOZE_UNTIL,
  taskInboxSection,
  taskInboxSignalsFromRank,
  taskSnoozeUntil,
  type TaskInboxSection,
} from '@cindy/maker-shared/live-task-priority';
import { isSessionProjectNotificationsMuted } from '@cindy/maker-shared/project-alias-sync';
import { useAllProjectInfo } from '../hooks/useProjectInfo';
import { getSessionArchivedActivityAt } from '@cindy/maker-shared/session-activity';
import {
  getRemoteSessionActivity,
  getRemoteTurnInboxPolicy,
  useRemoteSessionActivityRevision,
} from '@/features/device-link/remoteSessionActivityStore';
import {
  getOfflineInboxIntent,
  useOfflineInboxIntentsRevision,
} from '@/features/device-link/offlineInboxIntentsStore';
import { useActiveFollowUpSessions } from '@/features/scheduler/lib/scheduleSessionBinding';
import { useLocalTurnInboxPolicies } from '@/state/agentIslandActivity';
import {
  getInflightSilencedSessionIdsSnapshot,
  subscribeInflightSilencedSessionIds,
} from '@/lib/silencedSessionDoneStore';
import type { Session } from '@/lib/ccAgent.types';
import { makerChatStore, type SessionStatusInfo } from '@/lib/makerChatStore';
import { randomClearedMood, TaskInboxClearedState } from './TaskInboxClearedState';
import { SessionEntryRows, type SessionEntryRowsProps } from './SessionEntryList';
import { SessionAttentionUrgencyProvider } from '../contexts/SessionAttentionUrgencyContext';
import { SectionCollapse } from './SectionCollapse';
import { sessionRowKey } from './sessionRowKey';
import { clearInboxWorkingRows, publishInboxWorkingRows } from './inboxWorkingRegistry';
import { freezeInboxLayout, snapshotInboxLayout, type FrozenInboxLayout } from './taskInboxPlacement';
import { EnvironmentHealthStrip } from './EnvironmentHealthStrip';
import type { EnvironmentHealthAction, EnvironmentHealthAlert } from './environmentHealth';
import {
  sessionNaturalPriorityRank,
  sessionPriorityRank,
  sortSessionsForMainList,
  type MainListPriorityContext,
} from '../lib/mainListModel';
import { sidebarPriorityContext } from '../lib/sidebarPriorityContext';

export type TaskInboxProps = Omit<SessionEntryRowsProps, 'entries' | 'onAction'> & {
  localUrgentSessionIds?: ReadonlySet<string>;
  onAction: (id: string, action: InboxRowAction, session: Session) => ReturnType<SessionEntryRowsProps['onAction']>;
  completionSettlement?: ReturnType<typeof useTaskInboxSettlement>;
  sessions: readonly Session[];
  now?: number;
  contentFiltered?: boolean;
  priorityContext: MainListPriorityContext;
  isTeammateTask?: (session: Session) => boolean;
  healthAlerts?: readonly EnvironmentHealthAlert[];
  onHealthAlertAction?: (action: EnvironmentHealthAction, alert: EnvironmentHealthAlert) => void;
  onDismissHealthAlert?: (fingerprint: string) => void;
  healthAlertsDefaultExpanded?: boolean;
};
const SECTIONS: TaskInboxSection[] = ['inbox', 'working', 'snoozed', 'archived'];

const sessionArchivedActivityMs = (session: Session) => {
  const iso = getSessionArchivedActivityAt(session);
  const ms = iso ? Date.parse(iso) : 0;
  return Number.isFinite(ms) ? ms : 0;
};
const sessionOfflineIntent = (session: Session) =>
  getOfflineInboxIntent(session.deviceLinkDeviceId, session.id);

type InboxRowAction = Parameters<SessionEntryRowsProps['onAction']>[1];

const InboxSessionRow = memo(function InboxSessionRow({ session, remoteRank, onSessionAction, ...rows }: Omit<SessionEntryRowsProps, 'entries' | 'onAction'> & {
  session: Session;
  remoteRank?: number;
  onSessionAction: (session: Session, action: InboxRowAction) => ReturnType<TaskInboxProps['onAction']>;
}) {
  const dispatch = useCallback((_id: string, action: InboxRowAction) => onSessionAction(session, action), [session, onSessionAction]);
  return <SessionEntryRows {...rows} inboxRemoteRank={remoteRank} onAction={dispatch} inboxMode entries={[{ kind: 'session', session }]} showFirstDivider={false} />;
});

let pendingInteractionCache: { snapshot: ReadonlyMap<string, SessionStatusInfo>; key: string } | null = null;
function pendingInteractionKey(): string {
  const snapshot = makerChatStore.getRunningSnapshot();
  if (pendingInteractionCache?.snapshot === snapshot) return pendingInteractionCache.key;
  const ids: string[] = [];
  for (const [id, info] of snapshot) {
    if (info.hasPendingAskUser || info.hasPendingPermission || info.hasPendingPlanReview
      || info.hasPendingPluginSetup || info.hasPendingInputHandoff) ids.push(id);
  }
  pendingInteractionCache = { snapshot, key: ids.sort().join('\n') };
  return pendingInteractionCache.key;
}

const EMPTY_KEYS: ReadonlySet<string> = new Set();

export function useTaskInboxSettlement(viewedId?: string) {
  const [settlement, setSettlement] = useState<{ viewedId?: string; keys: ReadonlySet<string> }>(
    () => ({ viewedId, keys: EMPTY_KEYS }),
  );
  const settledWhileOpen = settlement.viewedId === viewedId ? settlement.keys : EMPTY_KEYS;
  useEffect(() => {
    if (settlement.viewedId !== viewedId) setSettlement({ viewedId, keys: EMPTY_KEYS });
  }, [viewedId, settlement.viewedId]);
  const [explicitMoves, setExplicitMoves] = useState<ReadonlySet<string>>(EMPTY_KEYS);
  const viewedIdRef = useRef(viewedId);
  viewedIdRef.current = viewedId;
  const settleMarkedRead = useCallback((session: Session, initialViewedId?: string) => {
    const key = sessionRowKey(session);
    if (viewedIdRef.current === initialViewedId) {
      setSettlement(previous => ({
        viewedId: initialViewedId,
        keys: new Set([...(previous.viewedId === initialViewedId ? previous.keys : EMPTY_KEYS), key]),
      }));
    }
    setExplicitMoves(previous => new Set(previous).add(key));
  }, []);
  return { settledWhileOpen, explicitMoves, setExplicitMoves, settleMarkedRead };
}

export function TaskInbox({
  sessions,
  now = Date.now(),
  contentFiltered,
  localUrgentSessionIds = EMPTY_KEYS,
  priorityContext,
  isTeammateTask,
  healthAlerts,
  onHealthAlertAction,
  onDismissHealthAlert,
  healthAlertsDefaultExpanded,
  completionSettlement,
  ...rows
}: TaskInboxProps) {
  const { t, i18n } = useTranslation();
  const { enabled: strongerHierarchy } = useSidebarHierarchy();
  const { local: localProjectInfo, remote: remoteProjectInfo } = useAllProjectInfo();
  const followingSessions = useActiveFollowUpSessions(sessions);
  const localInboxPolicies = useLocalTurnInboxPolicies();
  const inflightSilencedSessions = useSyncExternalStore(
    subscribeInflightSilencedSessionIds,
    getInflightSilencedSessionIdsSnapshot,
  );
  const remoteActivityRevision = useRemoteSessionActivityRevision();
  const offlineInboxRevision = useOfflineInboxIntentsRevision();
  void offlineInboxRevision;
  const pendingInteractions = useSyncExternalStore(makerChatStore.subscribeAll, pendingInteractionKey);
  const inboxContext = useMemo(() => {
    const waiting = new Set(priorityContext.waitingSessionIds);
    for (const id of pendingInteractions ? pendingInteractions.split('\n') : []) waiting.add(id);
    return sidebarPriorityContext({ ...priorityContext, waitingSessionIds: waiting }, sessions,
      (session) => getRemoteSessionActivity(session.id, session.deviceLinkDeviceId)?.phase,
      { projectRemotePhasesById: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteActivityRevision 代表整表远程活动
  }, [priorityContext, sessions, pendingInteractions, remoteActivityRevision]);
  const localSettlement = useTaskInboxSettlement(rows.activeSessionId);
  const { settledWhileOpen, explicitMoves, setExplicitMoves, settleMarkedRead } = completionSettlement ?? localSettlement;
  const [completing, setCompleting] = useState<ReadonlySet<string>>(EMPTY_KEYS);
  const actionInputs = useRef({ onAction: rows.onAction, viewedId: rows.activeSessionId });
  actionInputs.current = { onAction: rows.onAction, viewedId: rows.activeSessionId };
  const handleAction = useCallback(async (session: Session, action: InboxRowAction) => {
    const input = actionInputs.current;
    const id = session.id;
    const key = sessionRowKey(session);
    if (action === 'complete') setCompleting(previous => new Set(previous).add(key));
    try {
      const result = await input.onAction(id, action, session);
      if (result === 'marked-read') {
        settleMarkedRead(session, input.viewedId);
      }
      return result;
    } finally {
      if (action === 'complete') {
        setCompleting(previous => {
          const next = new Set(previous);
          next.delete(key);
          return next;
        });
      }
    }
  }, [settleMarkedRead]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(['working', 'snoozed', 'archived']),
  );
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const sortedSessions = useMemo(() => sortSessionsForMainList(sessions, 'recency'), [sessions]);
  const { groups, workingByRow } = useMemo(() => {
    const result = new Map<TaskInboxSection, Session[]>(SECTIONS.map((key) => [key, []]));
    const workingByRow = new Map<string, boolean>();
    for (const session of sortedSessions) {
      if (session.status === 'deleted') continue;
      const rowKey = sessionRowKey(session);
      const section = taskInboxSection(
        session,
        {
          ...taskInboxSignalsFromRank(
            settledWhileOpen.has(rowKey)
              ? sessionNaturalPriorityRank(session, inboxContext)
              : sessionPriorityRank(session, inboxContext),
            sessionNaturalPriorityRank(session, inboxContext),
          ),
          following: followingSessions.has(session),
          quietRun: !session.deviceLinkDeviceId && inflightSilencedSessions.has(session.id),
          teammate: isTeammateTask?.(session) === true,
          turnInboxPolicy: session.deviceLinkDeviceId
            ? getRemoteTurnInboxPolicy(session.id, session.deviceLinkDeviceId)
            : localInboxPolicies.get(session.id),
          projectMuted: isSessionProjectNotificationsMuted(session, remoteProjectInfo, {
            localSnapshot: localProjectInfo,
          }),
        },
        now,
      );
      workingByRow.set(rowKey, section === 'working');
      if (section) result.get(section)!.push(session);
    }
    result.get('snoozed')!.sort((a, b) => taskSnoozeUntil(a) - taskSnoozeUntil(b));
    result.get('archived')!.sort((a, b) => sessionArchivedActivityMs(b) - sessionArchivedActivityMs(a));
    return { groups: result, workingByRow };
  }, [sortedSessions, inboxContext, now, followingSessions, inflightSilencedSessions, isTeammateTask, settledWhileOpen, localProjectInfo, remoteProjectInfo, localInboxPolicies]);
  const pendingCount = groups.get('inbox')!.length;
  const lastPendingCount = useRef(pendingCount);
  const workingRegistryOwnerRef = useRef<object>({});
  useEffect(() => {
    publishInboxWorkingRows(workingRegistryOwnerRef.current, workingByRow);
  }, [workingByRow]);
  useEffect(() => {
    const owner = workingRegistryOwnerRef.current;
    return () => clearInboxWorkingRows(owner);
  }, []);
  const entryPlayed = useRef(false);
  const [clearedMood, setClearedMood] = useState(() => randomClearedMood());
  useLayoutEffect(() => {
    if (pendingCount > 0 && lastPendingCount.current === 0) {
      entryPlayed.current = false;
      setClearedMood(previous => randomClearedMood(Math.random, previous));
    }
    lastPendingCount.current = pendingCount;
  }, [pendingCount]);
  const rootRef = useRef<HTMLDivElement>(null);
  const hoveredDone = useRef<Element | null>(null);
  const [frozen, setFrozen] = useState<FrozenInboxLayout | null>(null);
  const shown = useMemo(
    () => (frozen ? freezeInboxLayout(groups, sessionRowKey, frozen, explicitMoves) : groups),
    [groups, frozen, explicitMoves],
  );
  useEffect(() => {
    if (!frozen) {
      if (explicitMoves.size) setExplicitMoves(EMPTY_KEYS);
      return;
    }
    const next = snapshotInboxLayout(shown, sessionRowKey);
    if (JSON.stringify([...next]) !== JSON.stringify([...frozen])) setFrozen(next);
    if (explicitMoves.size) {
      const pending = new Set([...explicitMoves].filter(key => next.get('inbox')?.includes(key)));
      if (pending.size !== explicitMoves.size) setExplicitMoves(pending);
    }
  }, [shown, frozen, explicitMoves, setExplicitMoves]);
  useEffect(() => {
    const button = hoveredDone.current;
    const root = rootRef.current;
    if (!frozen || !button || !root) return;
    const releaseIfRemoved = () => {
      if (hoveredDone.current === button && !button.isConnected) {
        hoveredDone.current = null;
        setFrozen(null);
      }
    };
    releaseIfRemoved();
    const observer = new MutationObserver(releaseIfRemoved);
    observer.observe(root, { subtree: true, childList: true });
    return () => observer.disconnect();
  }, [frozen]);
  const content = (
    <div
      ref={rootRef}
      className="flex flex-col gap-1.5 pt-1 pl-3"
      onMouseOver={(event) => {
        const button = event.target instanceof Element && event.target.closest('button[data-inbox-complete]');
        if (button && button !== hoveredDone.current) {
          hoveredDone.current = button;
          setFrozen(snapshotInboxLayout(shown, sessionRowKey));
        }
      }}
      onMouseOut={(event) => {
        if (hoveredDone.current && !(event.relatedTarget instanceof Node && hoveredDone.current.contains(event.relatedTarget))) {
          hoveredDone.current = null;
          setFrozen(null);
        }
      }}
    >
      {healthAlerts && healthAlerts.length > 0 && onHealthAlertAction && onDismissHealthAlert && (
        <EnvironmentHealthStrip
          alerts={healthAlerts}
          onAction={onHealthAlertAction}
          onDismiss={onDismissHealthAlert}
          defaultExpanded={healthAlertsDefaultExpanded}
        />
      )}
      {SECTIONS.map((section) => {
        const live = groups.get(section)!;
        const placed = shown.get(section)!;
        const isVisible = (session: Session) => !completing.has(sessionRowKey(session));
        const count = completing.size ? live.filter(isVisible).length : live.length;
        const items = completing.size ? placed.filter(isVisible) : placed;
        const closed = collapsed.has(section);
        const visible = expanded.has(section) ? items : items.slice(0, 20);
        return (
          <section key={section} data-task-inbox-section={section}>
            <button
              type="button"
              data-sidebar-group-header="true"
              aria-expanded={!closed}
              className={cn(
                'flex w-full items-center rounded-full text-11 font-medium tracking-[0.01em] text-[var(--cmd-palette-item-meta)] transition-colors hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)]',
                strongerHierarchy ? 'h-8 gap-1.5 pl-2' : 'h-6 gap-1 pl-3',
                rows.sessionVariant === 'list' ? 'pr-2.5' : 'pr-2',
              )}
              onClick={() =>
                setCollapsed((previous) => {
                  const next = new Set(previous);
                  if (next.has(section)) next.delete(section);
                  else next.add(section);
                  return next;
                })
              }
            >
              {strongerHierarchy && (
                closed ? (
                  <ChevronRight
                    size={12}
                    strokeWidth={2}
                    data-sidebar-tree-chevron="true"
                    className="shrink-0 text-[var(--text-secondary-mid)]"
                    aria-hidden
                  />
                ) : (
                  <ChevronDown
                    size={12}
                    strokeWidth={2}
                    data-sidebar-tree-chevron="true"
                    className="shrink-0 text-[var(--text-secondary-mid)]"
                    aria-hidden
                  />
                )
              )}
              <span data-sidebar-project-title>{t(`ccAgent.sidebar.inbox.${section}`)}</span>
              {!strongerHierarchy && (
                closed ? (
                  <ChevronRight size={11} strokeWidth={2} className="shrink-0 opacity-75" aria-hidden />
                ) : (
                  <ChevronDown size={11} strokeWidth={2} className="shrink-0 opacity-75" aria-hidden />
                )
              )}
              <span className="ml-auto font-medium tabular-nums">{count}</span>
            </button>
            <SectionCollapse collapsed={closed}>
              {section === 'inbox' && items.length === 0 && (
                contentFiltered ? (
                  <p className="px-3 py-3 text-xs text-[var(--sidebar-list-muted)]">{t('ccAgent.search.noResults')}</p>
                ) : (
                  <TaskInboxClearedState key={clearedMood} moodId={clearedMood} entryPlayed={entryPlayed} />
                )
              )}
              {visible.length > 0 && (
                <div data-sidebar-project-children className="flex flex-col gap-0.5 pt-0.5">
                  {visible.map((session) => (
                    <div key={sessionRowKey(session)} className="w-full">
                      <div className="min-w-0 flex-1">
                        <InboxSessionRow {...rows} session={session}
                          hideInboxActions={rows.hideInboxActions || section === 'working'}
                          remoteRank={inboxContext.remotePriorityByRow?.get(sessionRowKey(session))}
                          onSessionAction={handleAction} />
                        {section === 'snoozed' && (
                          <div className="px-3 pb-1 text-11 text-[var(--sidebar-list-muted)]">
                            {session.snoozedUntil === INDEFINITE_SNOOZE_UNTIL
                              ? t('ccAgent.sidebar.inbox.indefinite')
                              : new Date(taskSnoozeUntil(session)).toLocaleString(i18n.language)}
                            {sessionOfflineIntent(session)?.kind === 'snooze' && (
                              <span>{` · ${t('ccAgent.sidebar.inbox.pendingSync')}`}</span>
                            )}
                          </div>
                        )}
                        {section === 'archived' && sessionOfflineIntent(session)?.kind === 'complete' && (
                          <div className="px-3 pb-1 text-11 text-[var(--sidebar-list-muted)]">
                            {t('ccAgent.sidebar.inbox.pendingArchiveSync')}
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                  {visible.length < items.length && (
                    <button
                      type="button"
                      className="h-7 w-full rounded-full text-xs text-[var(--sidebar-list-muted)] hover:bg-sidebar-item-hover"
                      onClick={() => setExpanded((previous) => new Set(previous).add(section))}
                    >
                      {t('ccAgent.sidebar.showAllSessions', { count: items.length })}
                    </button>
                  )}
                </div>
              )}
            </SectionCollapse>
          </section>
        );
      })}
    </div>
  );
  return <SessionAttentionUrgencyProvider urgentSessionIds={localUrgentSessionIds}>{content}</SessionAttentionUrgencyProvider>;
}
