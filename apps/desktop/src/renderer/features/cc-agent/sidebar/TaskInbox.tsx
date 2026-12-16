import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import './sidebar-tabs.css';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useTranslation } from 'react-i18next';
import {
  LIVE_TASK_PRIORITY,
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
import { TASK_INBOX_SECTIONS, TaskInboxRowDetails, TaskInboxSectionList, taskInboxSectionsClassName, useTaskInboxSectionExpansion } from './TaskInboxSectionList';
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
const sessionArchivedActivityMs = (session: Session) => {
  const iso = getSessionArchivedActivityAt(session);
  const ms = iso ? Date.parse(iso) : 0;
  return Number.isFinite(ms) ? ms : 0;
};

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
  const { t } = useTranslation();
  const { local: localProjectInfo, remote: remoteProjectInfo } = useAllProjectInfo();
  const followingSessions = useActiveFollowUpSessions(sessions);
  const localInboxPolicies = useLocalTurnInboxPolicies();
  const inflightSilencedSessions = useSyncExternalStore(
    subscribeInflightSilencedSessionIds,
    getInflightSilencedSessionIdsSnapshot,
  );
  const remoteActivityRevision = useRemoteSessionActivityRevision();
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
  const expansion = useTaskInboxSectionExpansion();
  const tabId = useId();
  const [activeSection, setActiveSection] = useState<TaskInboxSection>('inbox');
  const rootRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const saved = rootRef.current?.closest('.overflow-y-auto')?.getAttribute('data-inbox-tab');
    setActiveSection(TASK_INBOX_SECTIONS.find(section => section === saved) ?? 'inbox');
  }, []);
  const runningRecencyContext = useMemo<MainListPriorityContext | undefined>(() => {
    if (!inboxContext.runningActivityAtByRow?.size) return undefined;
    return {
      runningSessionIds: inboxContext.runningSessionIds,
      remoteRunningRows: inboxContext.remoteRunningRows,
      remotePriorityByRow: inboxContext.remotePriorityByRow,
      runningActivityAtByRow: inboxContext.runningActivityAtByRow,
      attentionSessionIds: new Set<string>(),
    };
  }, [
    inboxContext.runningSessionIds,
    inboxContext.remoteRunningRows,
    inboxContext.remotePriorityByRow,
    inboxContext.runningActivityAtByRow,
  ]);
  const sortedSessions = useMemo(
    () => sortSessionsForMainList(sessions, 'recency', runningRecencyContext),
    [sessions, runningRecencyContext],
  );
  const { groups, workingByRow, unreadSections } = useMemo(() => {
    const result = new Map<TaskInboxSection, Session[]>(TASK_INBOX_SECTIONS.map((key) => [key, []]));
    const unreadSections = new Set<TaskInboxSection>();
    const workingByRow = new Map<string, boolean>();
    for (const session of sortedSessions) {
      if (session.status === 'deleted') continue;
      const rowKey = sessionRowKey(session);
      const naturalRank = sessionNaturalPriorityRank(session, inboxContext);
      const section = taskInboxSection(
        session,
        {
          ...taskInboxSignalsFromRank(
            settledWhileOpen.has(rowKey) ? naturalRank : sessionPriorityRank(session, inboxContext),
            naturalRank,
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
      if (!section) continue;
      result.get(section)!.push(session);
      if (naturalRank === LIVE_TASK_PRIORITY.unread && !completing.has(rowKey)) unreadSections.add(section);
    }
    result.get('snoozed')!.sort((a, b) => taskSnoozeUntil(a) - taskSnoozeUntil(b));
    result.get('archived')!.sort((a, b) => sessionArchivedActivityMs(b) - sessionArchivedActivityMs(a));
    return { groups: result, workingByRow, unreadSections };
  }, [sortedSessions, inboxContext, now, followingSessions, inflightSilencedSessions, isTeammateTask, settledWhileOpen, localProjectInfo, remoteProjectInfo, localInboxPolicies, completing]);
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
      className={`${taskInboxSectionsClassName} pt-1 pl-3`}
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
      <div className="sidebar-tabs sticky top-0 z-raised py-1">
        <SegmentedControl
          role="tablist"
          aria-label={t('ccAgent.sidebar.taskListMode.inbox')}
          value={activeSection}
          density="sm"
          fullWidth
          optionClassName="!min-w-0 !flex-auto !gap-0.5 !pl-1 !pr-2 !text-11"
          options={TASK_INBOX_SECTIONS.map((section) => {
            const live = groups.get(section)!;
            const count = completing.size ? live.filter(task => !completing.has(sessionRowKey(task))).length : live.length;
            const label = t(`ccAgent.sidebar.inbox.${section}`);
            const unread = unreadSections.has(section);
            const title = label + ' ' + count + (unread ? ' · ' + t('bots.glance.unread') : '');
            return {
              value: section,
              'aria-label': title,
              id: `${tabId}-${section}-tab`,
              'aria-controls': `${tabId}-${section}-panel`,
              title,
              'data-testid': 'inbox-tab-' + section,
              label: (
                <>
                  <span className="min-w-0 truncate">{label}</span>
                  <span className="relative shrink-0 tabular-nums">
                    {unread && <AttentionDot size={5} className="inbox-tab-unread pointer-events-none absolute left-full -top-0.5 ml-px" />}
                    {count}
                  </span>
                </>
              ),
            };
          })}
          onValueChange={(section) => {
            if (section === activeSection) return;
            const root = rootRef.current;
            const scroller = root?.closest<HTMLElement>('.overflow-y-auto');
            if (root && scroller) {
              scroller.dataset.inboxTab = section;
              const tabsTop = root.getBoundingClientRect().top + parseFloat(getComputedStyle(root).paddingTop);
              const hidden = scroller.getBoundingClientRect().top + scroller.clientTop - tabsTop;
              if (hidden > 0) scroller.scrollTop = Math.max(0, scroller.scrollTop - hidden);
            }
            setActiveSection(section);
          }}
        />
      </div>
      {healthAlerts && healthAlerts.length > 0 && onHealthAlertAction && onDismissHealthAlert && (
        <EnvironmentHealthStrip
          alerts={healthAlerts}
          onAction={onHealthAlertAction}
          onDismiss={onDismissHealthAlert}
          defaultExpanded={healthAlertsDefaultExpanded}
        />
      )}
      {TASK_INBOX_SECTIONS.map((section) => {
        const placed = shown.get(section)!;
        const isVisible = (session: Session) => !completing.has(sessionRowKey(session));
        const items = completing.size ? placed.filter(isVisible) : placed;
        return (
          <TaskInboxSectionList
            key={section}
            id={section}
            label={t(`ccAgent.sidebar.inbox.${section}`)}
            items={items}
            itemKey={sessionRowKey}
            panel={{ prefix: tabId, active: activeSection === section }}
            sessionVariant={rows.sessionVariant}
            expansion={expansion}
            empty={section !== 'inbox' ? (
              <p className="px-3 py-3 text-xs text-[var(--sidebar-list-muted)]">{t('ccAgent.sidebar.noDialogues')}</p>
            ) : contentFiltered ? (
              <p className="px-3 py-3 text-xs text-[var(--sidebar-list-muted)]">{t('ccAgent.search.noResults')}</p>
            ) : (
              <TaskInboxClearedState key={clearedMood} moodId={clearedMood} entryPlayed={entryPlayed} />
            )}
            renderItem={session => (
              <div className="w-full">
                <div className="min-w-0 flex-1">
                  <InboxSessionRow {...rows} session={session}
                    hideInboxActions={rows.hideInboxActions || section === 'working'}
                    remoteRank={inboxContext.remotePriorityByRow?.get(sessionRowKey(session))}
                    onSessionAction={handleAction} />
                  {(section === 'snoozed' || section === 'archived') &&
                    <TaskInboxRowDetails session={session} section={section} />}
                </div>
              </div>
            )}
          />
        );
      })}
    </div>
  );
  return <SessionAttentionUrgencyProvider urgentSessionIds={localUrgentSessionIds}>{content}</SessionAttentionUrgencyProvider>;
}
