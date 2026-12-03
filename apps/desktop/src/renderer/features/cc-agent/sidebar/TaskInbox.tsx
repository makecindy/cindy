import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import {
  INDEFINITE_SNOOZE_UNTIL,
  taskInboxSection,
  taskInboxSignalsFromRank,
  taskSnoozeUntil,
  type TaskInboxSection,
} from '@cindy/maker-shared/live-task-priority';
import { getSessionArchivedActivityAt } from '@cindy/maker-shared/session-activity';
import {
  getRemoteSessionActivity,
  useRemoteSessionActivityRevision,
} from '@/features/device-link/remoteSessionActivityStore';
import {
  getOfflineInboxIntent,
  useOfflineInboxIntentsRevision,
} from '@/features/device-link/offlineInboxIntentsStore';
import { useActiveFollowUpSessions } from '@/features/scheduler/lib/scheduleSessionBinding';
import {
  getInflightSilencedSessionIdsSnapshot,
  subscribeInflightSilencedSessionIds,
} from '@/lib/silencedSessionDoneStore';
import { ConfettiBurst } from '@/components/ui/ConfettiBurst';
import type { Session } from '@/lib/ccAgent.types';
import {
  markInboxDisposition,
  observeInboxClear,
  recordInboxKeyboard,
  recordInboxPointer,
  settleInboxDisposition,
  subscribeInboxDispositions,
  type InboxClearOrigin,
  type InboxDisposition,
} from './inboxClearCelebration';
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
  sessions: readonly Session[];
  now?: number;
  contentFiltered?: boolean;
  /** True while the sidebar search overlay hides the inbox list. */
  searchActive?: boolean;
  /** Serialized scope (owner / selected machines / hide switches); changes reset clear tracking. */
  celebrationScope?: string;
  priorityContext: MainListPriorityContext;
  /** A teammate's task is listed only while it needs the user or runs. */
  isTeammateTask?: (session: Session) => boolean;
  /** Aggregated environment-level health alerts; omitted or empty renders zero vertical footprint. */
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

const EMPTY_KEYS: ReadonlySet<string> = new Set();

export function TaskInbox({
  sessions,
  now = Date.now(),
  contentFiltered,
  searchActive = false,
  celebrationScope,
  localUrgentSessionIds = EMPTY_KEYS,
  priorityContext,
  isTeammateTask,
  healthAlerts,
  onHealthAlertAction,
  onDismissHealthAlert,
  healthAlertsDefaultExpanded,
  ...rows
}: TaskInboxProps) {
  const { t, i18n } = useTranslation();
  const followingSessions = useActiveFollowUpSessions(sessions);
  const inflightSilencedSessions = useSyncExternalStore(
    subscribeInflightSilencedSessionIds,
    getInflightSilencedSessionIdsSnapshot,
  );
  // The inbox spans more tasks than the regular list (e.g. outside its status filter), so remote
  // running / unread / waiting phases are read for every inbox task, not only the list's scope.
  const remoteActivityRevision = useRemoteSessionActivityRevision();
  const offlineInboxRevision = useOfflineInboxIntentsRevision();
  void offlineInboxRevision;
  const inboxContext = useMemo(
    () => sidebarPriorityContext(priorityContext, sessions,
      (session) => getRemoteSessionActivity(session.id, session.deviceLinkDeviceId)?.phase,
      { projectRemotePhasesById: false }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteActivityRevision 代表整表远程活动
    [priorityContext, sessions, remoteActivityRevision],
  );
  const [settlement, setSettlement] = useState<{ viewedId?: string; keys: ReadonlySet<string> }>(
    () => ({ viewedId: rows.activeSessionId, keys: EMPTY_KEYS }),
  );
  const settledWhileOpen = settlement.viewedId === rows.activeSessionId ? settlement.keys : EMPTY_KEYS;
  useEffect(() => {
    if (settlement.viewedId !== rows.activeSessionId) {
      setSettlement({ viewedId: rows.activeSessionId, keys: EMPTY_KEYS });
    }
  }, [rows.activeSessionId, settlement.viewedId]);
  const [explicitMoves, setExplicitMoves] = useState<ReadonlySet<string>>(EMPTY_KEYS);
  const [completing, setCompleting] = useState<ReadonlySet<string>>(EMPTY_KEYS);
  const actionInputs = useRef({ onAction: rows.onAction, viewedId: rows.activeSessionId });
  actionInputs.current = { onAction: rows.onAction, viewedId: rows.activeSessionId };
  const handleAction = useCallback(async (session: Session, action: InboxRowAction) => {
    const input = actionInputs.current;
    const id = session.id;
    const key = sessionRowKey(session);
    // Only the user's own Done / archive counts toward the clear celebration.
    const isDisposition = action === 'complete' || action === 'archive' || action === 'archive-now';
    const attempt = isDisposition ? markInboxDisposition(key) : null;
    if (action === 'complete') setCompleting(previous => new Set(previous).add(key));
    let succeeded = false;
    try {
      const result = await input.onAction(id, action, session);
      succeeded = result === 'handled' || result === 'marked-read';
      if (result === 'marked-read') {
        if (actionInputs.current.viewedId === input.viewedId) {
          setSettlement(previous => ({
            viewedId: input.viewedId,
            keys: new Set([...(previous.viewedId === input.viewedId ? previous.keys : EMPTY_KEYS), key]),
          }));
        }
        setExplicitMoves(previous => new Set(previous).add(key));
      }
      return result;
    } finally {
      if (attempt) settleInboxDisposition(key, attempt, succeeded);
      if (action === 'complete') {
        setCompleting(previous => {
          const next = new Set(previous);
          next.delete(key);
          return next;
        });
      }
    }
  }, []);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(['working', 'snoozed', 'archived']),
  );
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const sortedSessions = useMemo(() => sortSessionsForMainList(sessions, 'recency'), [sessions]);
  const { groups, workingByRow } = useMemo(() => {
    const result = new Map<TaskInboxSection, Session[]>(SECTIONS.map((key) => [key, []]));
    const workingByRow = new Map<string, boolean>();
    // Within a section rows follow time alone, newest activity first: unread or waiting decides the
    // section, never the order inside it (2026-11-25 user decision).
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
          following: followingSessions.has(session)
            || (!session.deviceLinkDeviceId && inflightSilencedSessions.has(session.id)),
          teammate: isTeammateTask?.(session) === true,
        },
        now,
      );
      workingByRow.set(rowKey, section === 'working');
      // An idle teammate task stays with the teammate, outside the inbox.
      if (section) result.get(section)!.push(session);
    }
    result.get('snoozed')!.sort((a, b) => taskSnoozeUntil(a) - taskSnoozeUntil(b));
    // Handled tasks order by explicit handle time (`archivedAt`, falling back to latest activity),
    // matching the row-end time shown in the Handled section (2026-11-27 user decision).
    result.get('archived')!.sort((a, b) => sessionArchivedActivityMs(b) - sessionArchivedActivityMs(a));
    // The open task moves like any other (a reply sends it to Working at once); its row does not
    // scroll the sidebar after it (useScrollActiveRowIntoView).
    return { groups: result, workingByRow };
  }, [sortedSessions, inboxContext, now, followingSessions, inflightSilencedSessions, isTeammateTask, settledWhileOpen]);
  // Pending by the task data, not the optimistic hide while Done is in flight: a completion that is
  // cancelled at the archive confirmation or blocked remotely must not celebrate.
  const pendingKeys = useMemo(() => groups.get('inbox')!.map(sessionRowKey), [groups]);
  const workingRegistryOwnerRef = useRef<object>({});
  useEffect(() => {
    publishInboxWorkingRows(workingRegistryOwnerRef.current, workingByRow);
  }, [workingByRow]);
  useEffect(() => {
    const owner = workingRegistryOwnerRef.current;
    return () => clearInboxWorkingRows(owner);
  }, []);
  const celebrationEligible = !contentFiltered && !searchActive;
  const effectiveCelebrationScope = JSON.stringify([celebrationScope ?? '', celebrationEligible]);
  const lastCelebrationScope = useRef(effectiveCelebrationScope);
  const lastPendingKeys = useRef(pendingKeys);
  const departures = useRef(new Map<string, InboxDisposition | null>());
  const pendingHeaderRef = useRef<HTMLButtonElement>(null);
  const [celebration, setCelebration] = useState<{ nonce: number; origin: InboxClearOrigin } | null>(null);
  const [dispositionRevision, setDispositionRevision] = useState(0);
  const [clearedMood, setClearedMood] = useState(() => randomClearedMood());
  useEffect(() => {
    // Input modality comes from the actual press/keystroke, including an archive confirmation dialog.
    const onPointerDown = (event: PointerEvent) => recordInboxPointer(event.clientX, event.clientY);
    const onKeyDown = () => recordInboxKeyboard();
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, []);
  useEffect(() => {
    return subscribeInboxDispositions(() => setDispositionRevision(value => value + 1));
  }, []);
  useLayoutEffect(() => {
    const scopeChanged = lastCelebrationScope.current !== effectiveCelebrationScope;
    if (scopeChanged || !celebrationEligible) {
      lastCelebrationScope.current = effectiveCelebrationScope;
      lastPendingKeys.current = pendingKeys;
      departures.current.clear();
      if (scopeChanged) setCelebration(null);
      return;
    }
    const previousKeys = lastPendingKeys.current;
    if (pendingKeys.length > 0 && previousKeys.length === 0) {
      // Pre-roll the next cleared mood while the empty state is unmounted so clearing
      // optimistically never swaps moods mid-transition once the write settles.
      setClearedMood(previous => randomClearedMood(Math.random, previous));
    }
    lastPendingKeys.current = pendingKeys;
    const clear = observeInboxClear(departures.current, previousKeys, pendingKeys);
    if (clear?.status !== 'success') return;
    let origin = clear.origin;
    if (!origin) {
      const rect = pendingHeaderRef.current?.getBoundingClientRect();
      if (!rect) return;
      origin = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    setCelebration(previous => ({ nonce: (previous?.nonce ?? 0) + 1, origin }));
  }, [pendingKeys, celebrationEligible, effectiveCelebrationScope, dispositionRevision]);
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
    // Consume once it has moved (or disappeared), never turn a past completion
    // into permission for future background reordering during the same hover.
    if (explicitMoves.size) {
      const pending = new Set([...explicitMoves].filter(key => next.get('inbox')?.includes(key)));
      if (pending.size !== explicitMoves.size) setExplicitMoves(pending);
    }
  }, [shown, frozen, explicitMoves]);
  // Removing the hovered button (e.g. completing or archiving its task) can skip mouseout.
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
        // Counts stay live; only the rows hold still while hovering Done.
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
              ref={section === 'inbox' ? pendingHeaderRef : undefined}
              type="button"
              aria-expanded={!closed}
              className={cn(
                'flex h-6 w-full items-center gap-1 rounded-full pl-3 text-11 font-medium tracking-[0.01em] text-[var(--cmd-palette-item-meta)] transition-colors hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)]',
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
              <span>{t(`ccAgent.sidebar.inbox.${section}`)}</span>
              {closed ? (
                <ChevronRight size={11} strokeWidth={2} className="shrink-0 opacity-75" aria-hidden />
              ) : (
                <ChevronDown size={11} strokeWidth={2} className="shrink-0 opacity-75" aria-hidden />
              )}
              <span className="ml-auto font-medium tabular-nums">{count}</span>
            </button>
            <SectionCollapse collapsed={closed}>
              {section === 'inbox' && items.length === 0 && (
                contentFiltered ? (
                  <p className="px-3 py-3 text-xs text-[var(--sidebar-list-muted)]">{t('ccAgent.search.noResults')}</p>
                ) : (
                  <TaskInboxClearedState moodId={clearedMood} />
                )
              )}
              {visible.length > 0 && (
                <div className="flex flex-col gap-0.5 pt-0.5">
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
      {celebration && (
        <ConfettiBurst key={celebration.nonce} origin={celebration.origin} onDone={() => setCelebration(null)} />
      )}
    </div>
  );
  return <SessionAttentionUrgencyProvider urgentSessionIds={localUrgentSessionIds}>{content}</SessionAttentionUrgencyProvider>;
}
