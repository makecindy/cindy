import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Folder, MessageCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { useNavigate } from 'react-router-dom';

import { cn } from '@/lib/utils';
import type { Session } from '@/lib/ccAgent.types';
import type { AttentionKind } from '@/lib/sessionAttentionStore';
import {
  useRemoteSessionActivityRevision,
} from '@/features/device-link/remoteSessionActivityStore';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { SortableList } from '@/components/sidebar/SortableList';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useSidebarCardMode } from '@/hooks/useSidebarCardMode';
import { Tip } from '@/components/ui/tooltip';
import { isTaskListSession, resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { projectIdentityKeyForSession } from '../lib/projectGrouping';
import { getSessionDisplayTitle } from '../lib/sessionDisplayTitle';
import { SessionStatusIcon } from './SessionStatusIcon';
import { formatSidebarTime } from '../lib/formatSidebarTime';
import { railPanelStore, type RailLampSession, type RailPanelSection } from './railPanelStore';
import { resolveSessionCardBody } from './sessionCardPreview';
import { aggregateRailActivity, dotToneOf, remoteLampOf } from './railActivity';
import { sortPinnedSidebarEntries } from '../lib/pinnedSidebarOrder';
import type { PinnedSortBy } from '../hooks/helpers/sidebarFilterCore';
import { isRemoteSessionWriteBlocked } from '../lib/remoteSessionWriteGuard';
import {
  isSidebarNewWindowActivation,
  openTargetInNewWindow,
  preventMiddleClickAutoscroll,
  type SidebarClickModifiers,
} from '@/lib/sidebarNewWindowActivation';
import { toast } from '@/lib/toast';
import { useRestoredAwaitingQuestions } from '@/lib/restoredAwaitingQuestions';
export { remoteLampOf } from './railActivity';

const PREVIEW_WIDTH = 208;

export interface RailNavProps {
  navigate: ReturnType<typeof useNavigate>;
  sessions: Session[];
  activeSessionId: string | undefined;
  manualPinnedOrder: readonly string[];
  pinnedSortBy: PinnedSortBy;
  runningSessionIds: ReadonlySet<string>;
  notifications: ReadonlySet<string>;
  attentionKinds: ReadonlyMap<string, AttentionKind>;
  urgentSessionIds: ReadonlySet<string>;
  attachedSessionIds: ReadonlySet<string>;
  onReorderPinned: (newOrderIds: string[]) => void;
}

function pinnedTileLabel(title: string): string {
  const trimmed = title.trim();
  const latinWord = /^[A-Za-z0-9][A-Za-z0-9.-]*/.exec(trimmed)?.[0];
  if (latinWord && latinWord.length >= 2) return latinWord.slice(0, 7);
  return trimmed.slice(0, 4);
}

interface PreviewState {
  session: Session;
  anchorRight: number;
  anchorTop: number;
  isRunning: boolean;
  hasUnread: boolean;
}

function SessionPreviewCard({ preview }: { preview: PreviewState }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const desired = preview.anchorTop - 4;
    setTop(Math.max(8, Math.min(desired, window.innerHeight - el.offsetHeight - 8)));
  }, [preview]);

  const { session, isRunning, hasUnread } = preview;
  const { mode: pinnedViewMode } = useSidebarCardMode();
  const body = resolveSessionCardBody({
    variant: pinnedViewMode === 'card' ? 'card' : 'list',
    pinned: session.pinnedAt != null,
    summary: session.summary,
    preview: session.preview,
  });
  const meta = [
    formatSidebarTime(session.updatedAt, t),
    hasUnread ? t('ccAgent.sidebar.railUnreadHint') : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return createPortal(
    <div
      ref={ref}
      role="tooltip"
      className={cn(
        'pointer-events-none fixed z-fullscreen rounded-xl',
        'bg-[var(--surface-elevated)] border border-sidebar-border',
        'px-3 pb-2.5 pt-2.5',
      )}
      style={{
        left: preview.anchorRight + 10,
        top: top ?? preview.anchorTop - 4,
        width: PREVIEW_WIDTH,
        visibility: top === null ? 'hidden' : undefined,
      }}
    >
      <div
        className={cn(
          'text-13 font-semibold leading-[1.3]',
          isRunning ? 'text-[var(--cmd-palette-item-meta)]' : 'text-foreground',
        )}
      >
        {getSessionDisplayTitle(session, t('ccAgent.common.unnamedSession'), t)}
      </div>
      {body && (
        <div
          className={cn(
            'mt-1 text-11 leading-[1.45]',
            '[display:-webkit-box] [-webkit-line-clamp:4] [-webkit-box-orient:vertical] overflow-hidden',
            isRunning ? 'text-[var(--text-disabled)]' : 'text-[var(--text-secondary)]',
          )}
        >
          {body}
        </div>
      )}
      <div className="mt-1.5 text-10 leading-none text-[var(--text-tertiary)]">{meta}</div>
    </div>,
    document.body,
  );
}

export function RailNav({
  navigate,
  sessions,
  activeSessionId,
  manualPinnedOrder,
  pinnedSortBy,
  runningSessionIds,
  notifications,
  attentionKinds,
  urgentSessionIds,
  attachedSessionIds,
  onReorderPinned,
}: RailNavProps) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const panelState = useSyncExternalStore(railPanelStore.subscribe, railPanelStore.getSnapshot);

  const pinnedSessions = useMemo(() => {
    const base = sessions.filter(
      (s) => s.pinnedAt != null && s.status !== 'archived' && isTaskListSession(s),
    );
    const rank = new Map<string, number>();
    manualPinnedOrder.forEach((id, idx) => rank.set(id, idx));
    const manual = base
      .slice()
      .sort(
        (a, b) =>
          (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
      );
    return sortPinnedSidebarEntries(
      manual.map((session) => ({ kind: 'session', id: session.id, session })),
      pinnedSortBy,
    ).flatMap((entry) => entry.kind === 'session' ? [entry.session] : []);
  }, [sessions, manualPinnedOrder, pinnedSortBy]);

  const dialogueLampSessions = useMemo(
    () =>
      sessions.filter(
        (s) =>
          s.workspaceKind === 'dialogue' && s.status !== 'archived' && isTaskListSession(s),
      ),
    [sessions],
  );

  const remoteActivityRevision = useRemoteSessionActivityRevision('phase');
  const restoredAwaitingQuestions = useRestoredAwaitingQuestions();

  const aggregateSessions = useCallback(
    (rows: readonly RailLampSession[]) => aggregateRailActivity(
      rows, runningSessionIds, notifications, attentionKinds, urgentSessionIds,
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remoteActivityRevision 代表 remoteLampOf 读到的整表内容
    [runningSessionIds, notifications, attentionKinds, urgentSessionIds, remoteActivityRevision, restoredAwaitingQuestions],
  );

  const projectLampSessions = useMemo(
    () =>
      sessions.filter(
        (s) =>
          s.workspaceKind === 'project' &&
          s.status !== 'archived' &&
          isTaskListSession(s) &&
          projectIdentityKeyForSession(s) != null,
      ),
    [sessions],
  );
  const projectsAgg = useMemo(
    () =>
      aggregateSessions(
        panelState.lampScope?.projectSessions ?? projectLampSessions,
      ),
    [aggregateSessions, panelState.lampScope, projectLampSessions],
  );
  const dialoguesAgg = useMemo(
    () =>
      aggregateSessions(
        panelState.lampScope?.dialogueSessions ?? dialogueLampSessions,
      ),
    [aggregateSessions, panelState.lampScope, dialogueLampSessions],
  );

  const [preview, setPreview] = useState<PreviewState | null>(null);

  const handlePinnedClick = useCallback(
    async (id: string, modifiers?: SidebarClickModifiers) => {
      setPreview(null);
      railPanelStore.closeAll();
      const target = sessions.find((s) => s.id === id);
      if (modifiers && isSidebarNewWindowActivation(modifiers)) {
        if (target && isRemoteSessionWriteBlocked(target)) {
          toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
          return;
        }
        void openTargetInNewWindow(id, target?.deviceLinkDeviceId);
        return;
      }
      if (id === activeSessionId) return;
      navigate(await resolveSessionRoute(id, target));
    },
    [activeSessionId, navigate, sessions, t],
  );

  const openSectionAt = useCallback(
    (section: RailPanelSection, el: HTMLElement, viaKeyboard = false) => {
      setPreview(null);
      const rect = el.getBoundingClientRect();
      railPanelStore.openSection(section, { right: rect.right, top: rect.top }, el, viaKeyboard);
    },
    [],
  );

  return (
    <>
      <SortableList
        items={pinnedSessions}
        sortScope="pinned"
        disabled={pinnedSortBy !== 'manual'}
        getId={(s) => s.id}
        onReorder={onReorderPinned}
        reducedMotion={reducedMotion}
        className="flex w-full shrink-0 flex-col items-center gap-0.5"
        filter="input, textarea, select, a, [data-no-drag]"
        renderItem={(session) => {
        const isActive = session.id === activeSessionId;
        const remoteLamp = remoteLampOf(session.id, session.deviceLinkDeviceId);
        const isRunning =
          (session.deviceLinkDeviceId == null && runningSessionIds.has(session.id)) ||
          remoteLamp?.running === true;
        const hasUnread = session.deviceLinkDeviceId ? remoteLamp?.tone != null : notifications.has(session.id);
        const displayTitle = getSessionDisplayTitle(session, t('ccAgent.common.unnamedSession'), t);
        return (
          <button
            key={session.id}
            aria-label={displayTitle}
            aria-current={isActive ? 'page' : undefined}
            onMouseDown={preventMiddleClickAutoscroll}
            onClick={(e) => void handlePinnedClick(session.id, e)}
            onAuxClick={(e) => {
              if (e.button !== 1) return;
              e.preventDefault();
              e.stopPropagation();
              void handlePinnedClick(session.id, e);
            }}
            onMouseEnter={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              setPreview({
                session,
                anchorRight: rect.right,
                anchorTop: rect.top,
                isRunning,
                hasUnread,
              });
            }}
            onMouseLeave={() => setPreview(null)}
            className="group/pin flex w-full shrink-0 flex-col items-center gap-0.5 py-0.5"
          >
            <span
              className={cn(
                'relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full',
                'transition-colors duration-150',
                isActive
                  ? 'bg-sidebar-item-active border border-[var(--sidebar-item-active-border)]'
                  : 'text-[hsl(var(--titlebar-icon))] group-hover/pin:bg-sidebar-item-hover',
              )}
            >
              <SessionStatusIcon
                session={session}
                isRunning={isRunning}
                isAttached={attachedSessionIds.has(session.id)}
                hasAttentionNotification={hasUnread}
                attentionToneOverride={remoteLamp?.tone ?? undefined}
                isActive={isActive}
                size={15}
              />
            </span>
            <span
              className={cn(
                'max-w-[56px] truncate text-10 font-medium leading-[1.2]',
                isActive
                  ? 'font-semibold text-foreground'
                  : 'text-[var(--text-secondary)] group-hover/pin:text-foreground',
              )}
            >
              {pinnedTileLabel(displayTitle)}
            </span>
          </button>
        );
        }}
      />

      {pinnedSessions.length > 0 && (
        <div className="my-1.5 h-px w-[22px] shrink-0 bg-sidebar-border" aria-hidden />
      )}

      {(
        [
          ['projects', <Folder key="i" size={18} aria-hidden />, projectsAgg],
          ['dialogues', <MessageCircle key="i" size={18} aria-hidden />, dialoguesAgg],
        ] as const
      ).map(([key, icon, agg]) => (
        <Tip
          key={key}
          text={t(`ccAgent.sidebar.railNav.${key}`)}
          side="right"
          controlledOpen={panelState.openSection === key ? false : undefined}
          resetHoverOnControlChange
        >
          <button
            data-rail-panel-trigger={key}
            aria-label={t(`ccAgent.sidebar.railNav.${key}`)}
            aria-haspopup="menu"
            aria-expanded={panelState.openSection === key}
            onMouseEnter={(e) => {
              if (panelState.openSection !== key) {
                openSectionAt(key, e.currentTarget);
              } else {
                railPanelStore.cancelClose();
              }
            }}
            onMouseLeave={() => railPanelStore.scheduleClose()}
            onClick={(e) => openSectionAt(key, e.currentTarget, e.detail === 0)}
            className={cn(
              'relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors duration-150',
              panelState.openSection === key
                ? 'bg-[var(--chat-input-chip-bg)] text-[var(--msg-assistant-text)]'
                : 'text-[hsl(var(--titlebar-icon))] hover:bg-sidebar-item-hover',
            )}
          >
            <span
              className={cn(
                'inline-flex',
                agg.running && 'text-[var(--status-bar-accent)] session-status-breathing',
              )}
            >
              {icon}
            </span>
            {agg.dotTone && (
              <AttentionDot size={6} tone={agg.dotTone} className="absolute right-1.5 top-1.5" />
            )}
          </button>
        </Tip>
      ))}

      {preview && <SessionPreviewCard preview={preview} />}
    </>
  );
}
