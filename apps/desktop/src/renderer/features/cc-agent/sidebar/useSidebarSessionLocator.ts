import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { Session } from '@/lib/ccAgent.types';
import type { PinnedSidebarEntry } from '../lib/pinnedSidebarOrder';
import type { ProjectNode } from '../lib/projectGrouping';
import { scrollSidebarRowToCenter } from '../lib/scrollIntoNearestView';
import { noteSidebarProgrammaticScroll } from '../lib/sidebarScrollAnchor';
import { sessionRowKey } from './sessionRowKey';

interface SessionLocation {
  rowKey: string;
  pinned: boolean;
  projectKey?: string;
}

export const SidebarSessionLocationContext = createContext<SessionLocation | null>(null);

export function findSidebarSessionLocation(
  id: string | undefined,
  deviceId: string | undefined,
  lists: {
    pinned: readonly PinnedSidebarEntry[];
    projects: readonly ProjectNode[];
    dialogues: readonly Session[];
    unclassified: readonly Session[];
  },
): SessionLocation | null {
  if (!id) return null;
  const matches = (session: Session) =>
    session.id === id && (session.deviceLinkDeviceId ?? undefined) === deviceId;
  const rowKey = sessionRowKey({ id, deviceLinkDeviceId: deviceId });
  for (const entry of lists.pinned) {
    if (entry.kind === 'session') {
      if (matches(entry.session)) return { rowKey, pinned: true };
    } else if (entry.displaySessions.some(matches)) {
      return { rowKey, pinned: true, projectKey: entry.project.projectKey };
    }
  }
  const project = lists.projects.find((entry) => entry.sessions.some(matches));
  if (project) return { rowKey, pinned: false, projectKey: project.projectKey };
  if (lists.dialogues.some(matches) || lists.unclassified.some(matches)) {
    return { rowKey, pinned: false };
  }
  return null;
}

export function useExpandLocatedGroup(
  collapsed: boolean,
  sessions: readonly Session[],
  expand: () => void,
): void {
  const target = useContext(SidebarSessionLocationContext);
  const opened = useRef<SessionLocation | null>(null);
  useLayoutEffect(() => {
    if (!target || !collapsed || opened.current === target) return;
    if (!sessions.some((session) => sessionRowKey(session) === target.rowKey)) return;
    opened.current = target;
    expand();
  }, [target, collapsed, sessions, expand]);
}

function highlightLocatedRow(list: HTMLElement, row: HTMLElement, onClear: () => void): () => void {
  row.setAttribute('data-sidebar-located', '');
  let timer: number;
  const clear = () => {
    window.clearTimeout(timer);
    list.removeEventListener('scrollend', scheduleClear);
    row.removeAttribute('data-sidebar-located');
    onClear();
  };
  const scheduleClear = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(clear, 1200);
  };
  scheduleClear();
  list.addEventListener('scrollend', scheduleClear, { once: true });
  return clear;
}

export function useSidebarSessionLocator(
  current: SessionLocation | null,
  listRef: RefObject<HTMLElement | null>,
  expandProject: (key: string) => void,
) {
  const [request, setRequest] = useState<SessionLocation | null>(null);
  const locating = request?.rowKey === current?.rowKey ? request : null;
  const clearHighlight = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => clearHighlight.current?.(), [current?.rowKey]);
  useLayoutEffect(() => {
    if (!request) return;
    if (!locating) {
      setRequest(null);
      return;
    }
    const frame = requestAnimationFrame(() => {
      setRequest(null);
      const list = listRef.current;
      if (!list) return;
      const activeRows = list.querySelectorAll<HTMLElement>('[data-sidebar-session-row="true"][aria-current="page"]');
      const row = Array.from(activeRows).find((el) =>
        el.dataset.sidebarSessionKey === locating.rowKey &&
        !el.closest('[data-sidebar-section-collapsed], [hidden]'),
      );
      if (!row) return;
      clearHighlight.current = highlightLocatedRow(list, row, () => {
        clearHighlight.current = null;
      });
      scrollSidebarRowToCenter(list, row);
    });
    return () => cancelAnimationFrame(frame);
  }, [request, locating, listRef]);

  const onLocateSession = current ? () => {
    clearHighlight.current?.();
    noteSidebarProgrammaticScroll();
    if (current.projectKey) expandProject(current.projectKey);
    setRequest({ ...current });
  } : undefined;
  return { locating, onLocateSession };
}
