import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Crown, FileText, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  isScopedPeer,
  isSharedTaskPeer,
  startSharedTaskListPoller,
  type SharedTaskOwnedItem,
} from '@cindy/device-link';
import { SessionCard } from '@/features/cc-agent/sidebar/SessionCard';
import { SessionItem, type SessionClickHandler } from '@/features/cc-agent/sidebar/SessionItem';
import { isRemoteSessionWriteBlocked } from '@/features/cc-agent/lib/remoteSessionWriteGuard';
import {
  isSidebarNewWindowActivation,
  openTargetInNewWindow,
  preventMiddleClickAutoscroll,
} from '@/lib/sidebarNewWindowActivation';
import { sessionActivityMs } from '@/features/cc-agent/lib/dateSessionGrouping';
import type { SessionMoveTarget } from '@/features/cc-agent/sidebar/sessionMoveTarget';
import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import { useSidebarMainViewMode } from '@/hooks/useSidebarCardMode';
import type { Session } from '@/lib/ccAgent.types';
import { useAuth } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { useRemoteProjectSessions, remoteProjectsStore } from './remoteProjectsStore';
import { revokedDevicesStore } from './revokedDevicesStore';
import { useDeviceLinkDeviceList } from './useDeviceLinkDeviceList';
import { JoinSharedTaskDialog } from './JoinSharedTaskDialog';
import { sharedTaskErrorKey } from './sharedTaskCompatibility';
import {
  clearAllSharedTaskRemoteDisabled,
  clearSharedTaskHostRemoteDisabled,
  filterVisibleSharedTasks,
  noteSharedTaskPeerPresenceDisabled,
  subscribeSharedTaskPeerRecovery,
} from './sharedTaskVisibility';

/** Uses the existing session mirror; choosing a task must not reconnect or fetch it again. */
const EMPTY_IDS: ReadonlySet<string> = new Set();
const ignoreTaskAction = () => {};
type SharedTaskSessionAction = 'delete' | 'archive' | 'archive-now' | 'complete' | 'unarchive';
type SharedTaskRow = {
  key: string;
  role: 'owned' | 'joined';
  session?: Session;
  owned?: SharedTaskOwnedItem;
  order: number;
};

function sharedTaskActivity(session?: Session): number | null {
  if (!session) return null;
  const activity = sessionActivityMs(session);
  return activity > 0 ? activity : null;
}

interface SharedTasksSectionProps {
  activeSessionId?: string | null;
  localSessions?: readonly Session[];
  runningSessionIds?: ReadonlySet<string>;
  attachedSessionIds?: ReadonlySet<string>;
  notifications?: ReadonlySet<string>;
  onSelect(id: string): void;
  onAction?: (sessionId: string, action: SharedTaskSessionAction, sharedTaskId?: string) => void;
  onRename?: (sessionId: string, title: string) => void;
  onTogglePin?: (sessionId: string, currentlyPinned: boolean) => void;
  onMoveSession?: (sessionId: string, target: SessionMoveTarget) => void;
  projectOptions?: readonly FolderPickerOption[];
}

export function SharedTasksSection({ activeSessionId, localSessions = [], runningSessionIds = EMPTY_IDS, attachedSessionIds = EMPTY_IDS, notifications = EMPTY_IDS, onSelect, onAction = () => {}, onRename = () => {}, onTogglePin = () => {}, onMoveSession, projectOptions = [] }: SharedTasksSectionProps) {
  const { t } = useTranslation();
  const { mode } = useSidebarMainViewMode();
  const { isAuthenticated, dataOwnerId } = useAuth();
  const generation = getDataOwnerGeneration().generation;
  const sessions = useRemoteProjectSessions();
  const devices = useDeviceLinkDeviceList();
  const devicesRef = useRef(devices);
  devicesRef.current = devices;
  const pollerRefreshRef = useRef<(() => void) | null>(null);
  const prevControllableRef = useRef<Map<string, boolean>>(new Map());
  const joined = useMemo(() => sessions.filter(session =>
    !!session.deviceLinkDeviceId && isSharedTaskPeer(session.deviceLinkDeviceId)), [sessions]);
  const [collapsed, setCollapsed] = useState(false);
  const [joinOpen, setJoinOpen] = useState(false);
  const [owned, setOwned] = useState<SharedTaskOwnedItem[]>([]);
  const [opening, setOpening] = useState<string | null>(null);
  const pending = useRef(false);
  const epoch = useRef(0);
  useEffect(() => {
    const prev = prevControllableRef.current;
    const next = new Map<string, boolean>();
    let recovered = false;
    for (const device of devices ?? []) {
      const controllable = device.online && device.remoteControlEnabled && device.controlEnabled;
      next.set(device.deviceId, controllable);
      if (controllable && prev.get(device.deviceId) === false) {
        clearSharedTaskHostRemoteDisabled(device.deviceId);
        recovered = true;
      }
    }
    prevControllableRef.current = next;
    if (recovered) pollerRefreshRef.current?.();
  }, [devices]);
  useEffect(() => {
    const captured = ++epoch.current;
    const owner = getDataOwnerGeneration();
    setOwned([]); setOpening(null); setJoinOpen(false); pending.current = false;
    if (!isAuthenticated) return;
    let bypassNextPoll = false;
    const current = () => captured === epoch.current && isDataOwnerGenerationCurrent(owner);
    const poll = async ({ fresh }: { fresh: boolean }): Promise<number | null> => {
      if (!current()) return null;
      const bypassRemoteDisabledCooldown = bypassNextPoll;
      bypassNextPoll = false;
      try {
        // Event-driven reads skip Main's short list reuse; timed polls share it.
        const items = await window.electronAPI.sharedTask.account({
          action: 'owned',
          ...(fresh ? { fresh: true } : {}),
        }) as SharedTaskOwnedItem[];
        if (!current()) return null;
        const visible = await filterVisibleSharedTasks(items, current, {
          bypassRemoteDisabledCooldown,
          devices: devicesRef.current,
        });
        if (current()) setOwned(visible);
        return items.length;
      } catch {
        /* Retain the last confirmed list during transient network failures. */
        return null;
      }
    };
    const poller = startSharedTaskListPoller({ poll, isVisible: () => document.visibilityState !== 'hidden' });
    pollerRefreshRef.current = () => poller.refresh();
    const visibilityChanged = () => poller.visibilityChanged();
    const refreshOwnedChanged = () => {
      bypassNextPoll = true;
      clearAllSharedTaskRemoteDisabled();
      poller.refresh();
    };
    // Window focus is deliberately ignored (matches useSharedTaskTasks):
    // switching windows is too frequent and amplifies /api/device-link/shared-tasks HTTP polls.
    window.addEventListener('cindy:shared-task-owned-changed', refreshOwnedChanged);
    document.addEventListener('visibilitychange', visibilityChanged);
    const offRecovery = subscribeSharedTaskPeerRecovery(() => {
      if (current()) poller.refresh();
    });
    const offPresence = window.electronAPI.deviceLink.onPresenceChanged?.((snap) => {
      if (!current() || isScopedPeer(snap.deviceId) || snap.online !== true) return;
      if (snap.remoteControlEnabled === false) {
        noteSharedTaskPeerPresenceDisabled(snap.deviceId);
      } else {
        clearSharedTaskHostRemoteDisabled(snap.deviceId);
      }
    });
    const offStatus = window.electronAPI.deviceLink.onStatusChanged?.((state) => {
      if (current() && state.status === 'online') {
        clearAllSharedTaskRemoteDisabled();
        poller.refresh();
      }
    });
    const offPeerReopened = window.electronAPI.deviceLink.onPeerLinkReopened?.(({ deviceId }) => {
      if (current()) clearSharedTaskHostRemoteDisabled(deviceId);
    });
    const offControlTarget = window.electronAPI.deviceLink.onControlTargetChanged?.(() => {
      if (!current()) return;
      clearAllSharedTaskRemoteDisabled();
      poller.refresh();
    });
    let prevRevoked = revokedDevicesStore.getSnapshot();
    const offRevoked = revokedDevicesStore.subscribe(() => {
      const nextRevoked = revokedDevicesStore.getSnapshot();
      let unrevoked = false;
      for (const id of prevRevoked) {
        if (!nextRevoked.has(id)) {
          clearSharedTaskHostRemoteDisabled(id);
          unrevoked = true;
        }
      }
      prevRevoked = nextRevoked;
      if (unrevoked && current()) poller.refresh();
    });
    return () => {
      epoch.current++;
      pollerRefreshRef.current = null;
      poller.dispose();
      window.removeEventListener('cindy:shared-task-owned-changed', refreshOwnedChanged);
      document.removeEventListener('visibilitychange', visibilityChanged);
      offRecovery();
      offPresence?.();
      offStatus?.();
      offPeerReopened?.();
      offControlTarget?.();
      offRevoked();
    };
  }, [isAuthenticated, dataOwnerId, generation]);
  const rows = useMemo(() => {
    const result: SharedTaskRow[] = [];
    for (const item of owned) {
      const session = item.local
        ? localSessions.find(candidate => candidate.id === item.sessionId && !candidate.deviceLinkDeviceId)
        : sessions.find(candidate => candidate.id === item.sessionId && candidate.deviceLinkDeviceId === item.hostDeviceId);
      result.push({ key: item.sharedTaskId, role: 'owned', session, owned: item, order: result.length });
    }
    for (const session of joined) {
      result.push({ key: session.id, role: 'joined', session, order: result.length });
    }
    return result.sort((left, right) => {
      const leftActivity = sharedTaskActivity(left.session);
      const rightActivity = sharedTaskActivity(right.session);
      if (leftActivity === null) return rightActivity === null ? left.order - right.order : 1;
      if (rightActivity === null) return -1;
      return rightActivity - leftActivity || left.order - right.order;
    });
  }, [joined, localSessions, owned, sessions]);
  const openOwned = async (item: SharedTaskOwnedItem, separate = false) => {
    if ((!separate && item.sessionId === activeSessionId) || pending.current) return;
    const owner = getDataOwnerGeneration();
    const captured = epoch.current;
    const current = () => captured === epoch.current && isDataOwnerGenerationCurrent(owner);
    pending.current = true; setOpening(item.sharedTaskId);
    try {
      if (!item.local && !sessions.some(session => session.id === item.sessionId && session.deviceLinkDeviceId === item.hostDeviceId)) {
        await window.electronAPI.deviceLink.openLink(item.hostDeviceId);
        if (!current()) return;
        remoteProjectsStore.pinSessionOrigin(item.hostDeviceId, item.sessionId);
      }
      if (current()) {
        if (separate) {
          void openTargetInNewWindow(item.sessionId, item.local ? undefined : item.hostDeviceId);
        } else {
          onSelect(item.sessionId);
        }
      }
    } catch (error) { if (current()) toast.error(t(sharedTaskErrorKey(error))); }
    finally { if (current()) { pending.current = false; setOpening(null); } }
  };
  const renderTask = (session: Session, onClick: SessionClickHandler, key: string, navigationOnly: boolean, role: 'owned' | 'joined', sharedTaskId?: string) => {
    const props = {
      session,
      navigationOnly,
      isActive: session.id === activeSessionId,
      isRunning: runningSessionIds.has(session.id),
      isAttached: attachedSessionIds.has(session.id),
      hasAttentionNotification: notifications.has(session.id),
      onClick,
      onAction: navigationOnly
        ? ignoreTaskAction
        : (sessionId: string, action: SharedTaskSessionAction) => onAction(sessionId, action, sharedTaskId),
      onRename: navigationOnly ? ignoreTaskAction : onRename,
      onTogglePin: navigationOnly ? ignoreTaskAction : onTogglePin,
      onMoveSession: navigationOnly ? undefined : onMoveSession,
      projectOptions: navigationOnly ? [] : projectOptions,
      sharedTaskRole: role,
    };
    return mode === 'list'
      ? <SessionCard key={key} {...props} variant="list" />
      : <SessionItem key={key} {...props} />;
  };
  if (!isAuthenticated) return null;
  return <>{(owned.length > 0 || joined.length > 0) && <section className="ml-3 mr-0 mb-2 border-b border-[var(--border-default)] pb-3" aria-label={t('sharedTask.title')}
    onContextMenu={event => {
      // Task rows handle their own menus; group whitespace must not open the sidebar menu.
      event.preventDefault();
      event.stopPropagation();
    }}>
    <div className="flex min-h-8 items-center justify-between gap-2">
      <button type="button" aria-expanded={!collapsed} onClick={() => setCollapsed(value => !value)}
        className="flex min-h-8 min-w-0 items-center gap-1.5 rounded-full px-2 text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-hover-soft)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]">
        {collapsed ? <ChevronRight size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />}
        {t('sharedTask.title')}
      </button>
      <button type="button" className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--sidebar-list-muted)] transition-colors hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]" aria-label={t('sharedTask.join')} title={t('sharedTask.join')} onClick={() => setJoinOpen(true)}><Plus size={15} aria-hidden /></button>
    </div>
    {!collapsed && rows.map(row => {
      if (row.role === 'joined') {
        const session = row.session;
        if (!session) return null;
        return renderTask(session,
          (_id, modifiers) => {
            if (modifiers && isSidebarNewWindowActivation(modifiers)) {
              if (isRemoteSessionWriteBlocked(session)) {
                toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
                return;
              }
              void openTargetInNewWindow(session.id, session.deviceLinkDeviceId);
              return;
            }
            if (session.id !== activeSessionId) onSelect(session.id);
          }, row.key, true, 'joined');
      }
      const item = row.owned;
      if (!item) return null;
      if (row.session) {
        const mirroredSession = row.session;
        return <div key={row.key} aria-busy={opening === item.sharedTaskId || undefined}>
          {renderTask(mirroredSession, (_id, modifiers) => {
            if (modifiers && isSidebarNewWindowActivation(modifiers)) {
              if (isRemoteSessionWriteBlocked(mirroredSession)) {
                toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
                return;
              }
              void openOwned(item, true);
              return;
            }
            void openOwned(item);
          }, row.key, false, 'owned', item.sharedTaskId)}
        </div>;
      }
      // Account discovery can precede the host's session mirror. Keep navigation available
      // without inventing a preview, activity timestamp or Agent identity.
      return <button key={row.key} type="button"
        aria-current={item.sessionId === activeSessionId ? 'page' : undefined} disabled={!!opening} aria-busy={opening === item.sharedTaskId || undefined}
        onMouseDown={preventMiddleClickAutoscroll}
        onClick={(event) => void openOwned(item, isSidebarNewWindowActivation(event))}
        onAuxClick={(event) => {
          if (event.button !== 1) return;
          event.preventDefault();
          event.stopPropagation();
          void openOwned(item, true);
        }}
        aria-label={item.title + ', ' + t('sharedTask.roleHost')} title={item.title}
        className={cn('flex w-full items-center gap-2.5 text-left text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
          mode === 'list' ? 'min-h-14 rounded-lg px-2.5 py-2' : 'h-8 rounded-full pl-3 pr-2',
          item.sessionId === activeSessionId ? 'bg-sidebar-item-active text-sidebar-item-active-foreground' : 'text-foreground hover:bg-sidebar-item-hover')}>
        <span className="flex w-[15px] shrink-0 items-center justify-center">
          <FileText size={12} aria-hidden />
        </span>
        <span className="flex w-3 shrink-0 items-center justify-center" data-testid={`shared-task-role-slot-owned-${item.sessionId}`}>
          <Crown size={12} strokeWidth={1.8} className="text-[var(--warning-fg)]" aria-label={t('sharedTask.roleHost')} />
        </span>
        <span className="truncate">{item.title}</span>
      </button>;
    })}
  </section>}
    <JoinSharedTaskDialog open={joinOpen} onOpenChange={setJoinOpen} />
  </>;
}
