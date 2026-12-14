import { cloneElement, createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { NavigationContext, NavigationRouteContext, useIsFocused } from 'expo-router/react-navigation';
import { useSharedValue } from 'react-native-reanimated';
import { NavigationActionContext } from '@/utils/NavigationActionContext';
import { HomePresentationFocus } from './HomePresentationFocus';
import { SessionDrawerNavigationContext } from './SessionDrawerNavigationContext';
import { NativeTaskDrawerHost, NativeHistorySlot } from './NativeResidentHistory';
import { useSessionPaneLayout } from './ResidentHomeList';
import { MessageHistoryOverlay } from './RecentMessageHistories';
import type { SessionListDrawerMotion } from './SessionListDrawer';

const TASK_DRAWER_EXIT_WATCHDOG_MS = 1200;

type SurfaceProps = {
  open: boolean; persistent?: boolean; width: number; topInset?: number;
  onClosed?(): void; onColumnReady?(): void; retainPresentation?: boolean; immediateExit?: boolean;
};
type Entry = {
  owner: string; element: ReactElement<SurfaceProps>;
  navigation: React.ContextType<typeof NavigationContext>;
  route: React.ContextType<typeof NavigationRouteContext>;
  action: React.ContextType<typeof NavigationActionContext>;
  handleHref: React.ContextType<typeof SessionDrawerNavigationContext>;
};
const Context = createContext<{
  motion: SessionListDrawerMotion;
  publish(entry: Entry): void;
  release(owner: string): void;
  navigate(action: () => void): boolean;
  isExiting(): boolean;
} | null>(null);

function shallowEqualRecords(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key) || !Object.is(left[key], right[key])) return false;
  }
  return true;
}

function samePresentationEntry(previous: Entry | null, next: Entry): boolean {
  if (!previous) return false;
  if (previous === next) return true;
  return previous.owner === next.owner
    && previous.navigation === next.navigation
    && previous.route === next.route
    && previous.action === next.action
    && previous.handleHref === next.handleHref
    && previous.element.type === next.element.type
    && previous.element.key === next.element.key
    && shallowEqualRecords(
      previous.element.props as Record<string, unknown>,
      next.element.props as Record<string, unknown>,
    );
}

export function TaskDrawerPresentationProvider({ children }: { children: ReactNode }) {
  const progress = useSharedValue(0), dragX = useSharedValue(0);
  const tracking = useSharedValue(false), settling = useSharedValue(false);
  const motion = useMemo(() => ({ progress, dragX, tracking, settling }), [progress, dragX, tracking, settling]);
  const [entry, setEntry] = useState<Entry | null>(null);
  const current = useRef<Entry | null>(null);
  const pending = useRef<Entry | null>(null);
  const exit = useRef<Entry | null>(null);
  const exitAllowDock = useRef(false);
  const committedFloatingMounted = useRef(false);
  const [exiting, setExiting] = useState(false);
  useLayoutEffect(() => () => {
    exit.current = null;
    exitAllowDock.current = false;
    committedFloatingMounted.current = false;
    pending.current = null;
    current.current = null;
  }, []);
  useLayoutEffect(() => {
    if (!entry || entry.element.props.persistent) {
      committedFloatingMounted.current = false;
      return;
    }
    if (entry.element.props.open) committedFloatingMounted.current = true;
  }, [entry]);
  const isExiting = useCallback(() => exit.current !== null, []);
  const pane = useSessionPaneLayout();
  const publish = useCallback((next: Entry) => {
    if (exit.current) {
      if (!samePresentationEntry(pending.current, next)) pending.current = next;
      return;
    }
    if (samePresentationEntry(current.current, next)) return;
    current.current = next;
    setEntry(next);
  }, []);
  const release = useCallback((owner: string) => {
    if (exit.current) {
      if (pending.current?.owner === owner) pending.current = null;
      return;
    }
    const source = current.current;
    if (source?.owner !== owner) return;
    if (!source.element.props.persistent && committedFloatingMounted.current) {
      exit.current = source;
      exitAllowDock.current = false;
      pending.current = null;
      setExiting(true);
      return;
    }
    committedFloatingMounted.current = false;
    current.current = null;
    setEntry(null);
  }, []);
  const navigate = useCallback((action: () => void) => {
    if (exit.current) return true;
    const source = current.current;
    if (!source || source.element.props.persistent || !source.element.props.open) return false;
    exit.current = source;
    exitAllowDock.current = true;
    pending.current = { ...source, element: cloneElement(source.element, { open: false }) };
    setExiting(true);
    action();
    return true;
  }, []);
  const finish = useCallback(() => {
    const source = exit.current;
    if (!source) return;
    exit.current = null;
    exitAllowDock.current = false;
    committedFloatingMounted.current = false;
    const next = pending.current;
    pending.current = null;
    current.current = next;
    setEntry(next);
    setExiting(false);
    source.element.props.onClosed?.();
  }, []);
  const handleSurfaceClosed = useCallback(() => {
    committedFloatingMounted.current = false;
    current.current?.element.props.onClosed?.();
  }, []);
  useEffect(() => {
    if (!exiting) return;
    const timer = setTimeout(() => {
      finish();
    }, TASK_DRAWER_EXIT_WATCHDOG_MS);
    return () => clearTimeout(timer);
  }, [exiting, finish]);
  const context = useMemo(() => ({ motion, publish, release, navigate, isExiting }), [motion, publish, release, navigate, isExiting]);
  const supported = !!NativeTaskDrawerHost && !!NativeHistorySlot;
  const dockOnExit = exiting && exitAllowDock.current && pane.persistent;
  const immediateExit = exiting && !dockOnExit && !exitAllowDock.current;
  const surface = useMemo(() => entry && (exiting ? cloneElement(entry.element, {
    open: dockOnExit, persistent: dockOnExit,
    ...(immediateExit ? { immediateExit: true } : {}),
    ...(dockOnExit ? { width: pane.sidebarWidth, topInset: undefined } : {}),
    retainPresentation: true, onClosed: finish, onColumnReady: dockOnExit ? finish : undefined,
  }) : (!entry.element.props.persistent
    ? cloneElement(entry.element, { onClosed: handleSurfaceClosed })
    : entry.element)), [dockOnExit, entry, exiting, immediateExit, pane.sidebarWidth, finish, handleSurfaceClosed]);
  return <Context.Provider value={supported ? context : null}>
    {children}
    {supported && entry ? <NavigationContext.Provider value={entry.navigation}>
      <NavigationRouteContext.Provider value={entry.route}>
        <NavigationActionContext.Provider value={entry.action}>
          <SessionDrawerNavigationContext.Provider value={entry.handleHref}>
            <HomePresentationFocus active>
              <MessageHistoryOverlay enabled={false}>{surface}</MessageHistoryOverlay>
            </HomePresentationFocus>
          </SessionDrawerNavigationContext.Provider>
        </NavigationActionContext.Provider>
      </NavigationRouteContext.Provider>
    </NavigationContext.Provider> : null}
  </Context.Provider>;
}

export function useTaskDrawerPresentation() { return useContext(Context); }

export function TaskDrawerPresentation({ element }: { element: ReactElement<SurfaceProps> }) {
  const context = useTaskDrawerPresentation();
  const owner = useId();
  const focused = useIsFocused();
  const navigation = useContext(NavigationContext), route = useContext(NavigationRouteContext);
  const action = useContext(NavigationActionContext), handleHref = useContext(SessionDrawerNavigationContext);
  useLayoutEffect(() => {
    if (focused) context?.publish({ owner, element, navigation, route, action, handleHref });
  }, [context, owner, focused, element, navigation, route, action, handleHref]);
  useLayoutEffect(() => {
    if (!focused) context?.release(owner);
    return () => context?.release(owner);
  }, [context, owner, focused]);
  return null;
}
