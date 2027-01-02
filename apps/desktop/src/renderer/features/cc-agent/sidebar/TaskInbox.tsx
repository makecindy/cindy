import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import {
  taskInboxSection,
  taskInboxSignalsFromRank,
  taskSnoozeUntil,
  type TaskInboxSection,
} from '@cindy/maker-shared/live-task-priority';
import { isSessionProjectNotificationsMuted } from '@cindy/maker-shared/project-alias-sync';
import { useAllProjectInfo } from '../hooks/useProjectInfo';
import { getSessionArchivedActivityAt } from '@cindy/maker-shared/session-activity';
import { compareSessionListStrings } from '@cindy/maker-shared/session-list';
import {
  getRemoteTurnInboxPolicy,
  useRemoteSessionActivityRevision,
} from '@/features/device-link/remoteSessionActivityStore';
import { useInboxAutoRuns } from '@/features/scheduler/lib/inboxAutoRuns';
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
import { SessionRenameEditingContext } from '../SessionRenameInput';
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
  type MainListPriorityContext,
} from '../lib/mainListModel';
import { sessionInboxActivityMs } from '../lib/dateSessionGrouping';
import { remoteInboxPhase, sidebarPriorityContext, useRemoteActiveWorkerLinks } from '../lib/sidebarPriorityContext';
import { useRemoteRunningScheduleRows } from '@/features/device-link/remoteProjectsStore';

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
  const autoRunsFor = useInboxAutoRuns();
  const localInboxPolicies = useLocalTurnInboxPolicies();
  const inflightSilencedSessions = useSyncExternalStore(
    subscribeInflightSilencedSessionIds,
    getInflightSilencedSessionIdsSnapshot,
  );
  const runningScheduleRows = useRemoteRunningScheduleRows();
  const remoteWorkerLinks = useRemoteActiveWorkerLinks();
  const remoteActivityRevision = useRemoteSessionActivityRevision();
  const pendingInteractions = useSyncExternalStore(makerChatStore.subscribeAll, pendingInteractionKey);
  const inboxContext = useMemo(() => {
    const waiting = new Set(priorityContext.waitingSessionIds);
    const pending = new Set(pendingInteractions ? pendingInteractions.split('\n') : []);
    for (const id of pending) waiting.add(id);
    return sidebarPriorityContext({ ...priorityContext, waitingSessionIds: waiting }, sessions,
      (session) => remoteInboxPhase(session, runningScheduleRows, pending.has(session.id)),
      { projectRemotePhasesById: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteActivityRevision 代表整表远程活动
  }, [priorityContext, sessions, pendingInteractions, remoteActivityRevision, runningScheduleRows, remoteWorkerLinks]);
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
  const sortedSessions = useMemo(
    () => sessions
      .map((session) => ({ session, activityAt: sessionInboxActivityMs(session) }))
      .sort((a, b) => b.activityAt - a.activityAt || compareSessionListStrings(a.session.id, b.session.id))
      .map(({ session }) => session),
    [sessions],
  );
  const { groups, workingByRow } = useMemo(() => {
    const result = new Map<TaskInboxSection, Session[]>(TASK_INBOX_SECTIONS.map((key) => [key, []]));
    const workingByRow = new Map<string, boolean>();
    for (const session of sortedSessions) {
      if (session.status === 'deleted' || session.orcaRole === 'worker') continue;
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
          autoRuns: autoRunsFor(session),
        },
        now,
      );
      workingByRow.set(rowKey, section === 'working');
      if (section) result.get(section)!.push(session);
    }
    result.get('snoozed')!.sort((a, b) => taskSnoozeUntil(a) - taskSnoozeUntil(b));
    result.get('archived')!.sort((a, b) => sessionArchivedActivityMs(b) - sessionArchivedActivityMs(a));
    return { groups: result, workingByRow };
  }, [sortedSessions, inboxContext, now, followingSessions, autoRunsFor, inflightSilencedSessions, isTeammateTask, settledWhileOpen, localProjectInfo, remoteProjectInfo, localInboxPolicies]);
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
  const liveRowsRef = useRef(new Map<string, { section: TaskInboxSection; index: number }>());
  liveRowsRef.current = new Map([...groups].flatMap(([section, items]) => items.map((session, index) => [sessionRowKey(session), { section, index }] as const)));
  const [renamingRows, setRenamingRows] = useState<ReadonlyMap<string, { section: TaskInboxSection; index: number }>>(() => new Map());
  const reportRenameEditing = useCallback((rowKey: string, editing: boolean) => {
    const placement = liveRowsRef.current.get(rowKey);
    setRenamingRows(previous => {
      if (!editing) return previous.has(rowKey) ? new Map([...previous].filter(([key]) => key !== rowKey)) : previous;
      return placement && !previous.has(rowKey) ? new Map(previous).set(rowKey, placement) : previous;
    });
  }, []);
  const placedGroups = useMemo(() => {
    if (!renamingRows.size) return groups;
    const result = new Map([...groups].map(([key, items]) => [key, [...items]]));
    for (const [rowKey, { section: targetSection, index }] of renamingRows) {
      for (const [section, items] of result) {
        const at = items.findIndex(item => sessionRowKey(item) === rowKey);
        if (at < 0 || section === targetSection || section === 'archived' || section === 'snoozed') continue;
        const target = result.get(targetSection)!;
        target.splice(Math.min(index, target.length), 0, ...items.splice(at, 1));
        break;
      }
    }
    return result;
  }, [groups, renamingRows]);
  const hoveredDone = useRef<Element | null>(null);
  const [frozen, setFrozen] = useState<FrozenInboxLayout | null>(null);
  const shown = useMemo(
    () => (frozen ? freezeInboxLayout(placedGroups, sessionRowKey, frozen, explicitMoves) : placedGroups),
    [placedGroups, frozen, explicitMoves],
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
      {healthAlerts && healthAlerts.length > 0 && onHealthAlertAction && onDismissHealthAlert && (
        <EnvironmentHealthStrip
          alerts={healthAlerts}
          onAction={onHealthAlertAction}
          onDismiss={onDismissHealthAlert}
          defaultExpanded={healthAlertsDefaultExpanded}
        />
      )}
      {TASK_INBOX_SECTIONS.map((section) => {
        const live = groups.get(section)!;
        const placed = shown.get(section)!;
        const isVisible = (session: Session) => !completing.has(sessionRowKey(session));
        const count = completing.size ? live.filter(isVisible).length : live.length;
        const items = completing.size ? placed.filter(isVisible) : placed;
        return (
          <TaskInboxSectionList
            key={section}
            id={section}
            label={t(`ccAgent.sidebar.inbox.${section}`)}
            items={items}
            itemKey={sessionRowKey}
            count={count}
            collapsedByDefault={section !== 'inbox'}
            sessionVariant={rows.sessionVariant}
            expansion={expansion}
            empty={section !== 'inbox' ? null : contentFiltered ? (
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
  return <SessionRenameEditingContext.Provider value={reportRenameEditing}><SessionAttentionUrgencyProvider urgentSessionIds={localUrgentSessionIds}>{content}</SessionAttentionUrgencyProvider></SessionRenameEditingContext.Provider>;
}
