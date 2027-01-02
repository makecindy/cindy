import { useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { Users } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { SidebarIconButton } from '@/components/sidebar/SidebarIconButton';
import { useRemoteSessionActivityRevision } from '@/features/device-link/remoteSessionActivityStore';
import { useSharedTaskRows } from '@/features/device-link/useSharedTaskRows';
import type { Session } from '@/lib/ccAgent.types';
import type { AttentionKind } from '@/lib/sessionAttentionStore';
import { useRestoredAwaitingQuestions } from '@/lib/restoredAwaitingQuestions';

import { useSessionDisplayRunningState } from '../hooks/useSessionDisplayRunningState';
import { aggregateRailActivity } from './railActivity';
import { railPanelStore } from './railPanelStore';

const isSharedTasksPanelOpen = () => railPanelStore.getSnapshot().openSection === 'sharedTasks';

export interface RailSharedTasksButtonProps {
  localSessions: readonly Session[];
  runningSessionIds: ReadonlySet<string>;
  notifications: ReadonlySet<string>;
  attentionKinds: ReadonlyMap<string, AttentionKind>;
  urgentSessionIds: ReadonlySet<string>;
}

export function RailSharedTasksButton({ localSessions, ...lamps }: RailSharedTasksButtonProps): ReactNode {
  const rows = useSharedTaskRows(localSessions);
  const sessions = useMemo(() => rows.flatMap((row) => (row.session ? [row.session] : [])), [rows]);
  return rows.length > 0 ? <SharedTasksButton sessions={sessions} {...lamps} /> : null;
}

function SharedTasksButton({
  sessions,
  runningSessionIds,
  notifications,
  attentionKinds,
  urgentSessionIds,
}: Omit<RailSharedTasksButtonProps, 'localSessions'> & { sessions: readonly Session[] }): ReactNode {
  const { t } = useTranslation();
  const panelOpen = useSyncExternalStore(railPanelStore.subscribe, isSharedTasksPanelOpen);
  const hostedHere = useMemo(() => sessions.filter((session) => !session.deviceLinkDeviceId), [sessions]);
  const { displayRunningSessionIds } = useSessionDisplayRunningState(hostedHere, runningSessionIds);
  useRemoteSessionActivityRevision('phase');
  useRestoredAwaitingQuestions();
  const lamp = aggregateRailActivity(
    sessions, displayRunningSessionIds, notifications, attentionKinds, urgentSessionIds,
  );
  useEffect(
    () => () => {
      if (isSharedTasksPanelOpen()) railPanelStore.closeAll();
    },
    [],
  );

  const openPanel = (el: HTMLElement, viaKeyboard = false) => {
    const rect = el.getBoundingClientRect();
    railPanelStore.openSection('sharedTasks', { right: rect.right, top: rect.top }, el, viaKeyboard);
  };

  return (
    <SidebarIconButton
      icon={Users}
      label={t('sharedTask.title')}
      running={lamp.running}
      showDot={lamp.dotTone !== null}
      dotTone={lamp.dotTone ?? undefined}
      data-rail-panel-trigger="sharedTasks"
      aria-haspopup="menu"
      aria-expanded={panelOpen}
      panelOpen={panelOpen}
      onMouseEnter={(event) => {
        if (panelOpen) railPanelStore.cancelClose();
        else openPanel(event.currentTarget);
      }}
      onMouseLeave={() => railPanelStore.scheduleClose()}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowRight') return;
        event.preventDefault();
        openPanel(event.currentTarget, true);
      }}
      onClick={(event) => openPanel(event.currentTarget, event.detail === 0)}
    />
  );
}
