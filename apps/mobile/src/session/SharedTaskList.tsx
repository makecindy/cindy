import { TaskDrawerPresentationProvider } from './TaskDrawerPresentation';
import { createContext, useCallback, useContext, useId, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { useSegments } from 'expo-router';
import { NavigationContext, NavigationRouteContext, useIsFocused } from 'expo-router/react-navigation';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { NavigationActionContext } from '@/utils/NavigationActionContext';
import { useTheme } from '@/theme';
import { useWallpaper } from '@/theme/wallpaper';
import { HomePresentationFocus } from './HomePresentationFocus';
import { NativeTaskDrawerHost, NativeHistorySlot } from './NativeResidentHistory';
import { LocalHomeList, useSessionPaneLayout, useSlidingSidebarColumn } from './ResidentHomeList';
import { PaneColumnClip, useSessionPaneMotion } from './sessionPaneMotion';
import { RemoteSessionStoreSubscriptionGate } from './remoteSessionStore';
import { SessionDrawerNavigationContext } from './SessionDrawerNavigationContext';
import { isPaneDetailRoute } from './taskListNavigationPolicy';

type Entry = {
  owner: string; width: number; height: number; active: boolean; children: ReactNode; onDock?: () => void;
  navigation: React.ContextType<typeof NavigationContext>;
  route: React.ContextType<typeof NavigationRouteContext>;
  actionNavigation: React.ContextType<typeof NavigationActionContext>;
  handleHref: React.ContextType<typeof SessionDrawerNavigationContext>;
};
const Context = createContext<{
  surfaceId: string;
  publish(entry: Entry): void;
  release(owner: string): void;
} | null>(null);

export function SharedTaskListProvider({ children }: { children: ReactNode }) {
  const surfaceId = `shared-task-list:${useId()}`;
  const [entry, setEntry] = useState<Entry | null>(null);
  const geometry = useAdaptiveWindow();
  const { persistent, sidebarCollapsed = false } = useSessionPaneLayout();
  const segments = useSegments() as string[];
  const column = persistent && !sidebarCollapsed && isPaneDetailRoute(segments);
  const motion = useSessionPaneMotion();
  const slidingColumn = useSlidingSidebarColumn();
  const { colors } = useTheme();
  const { selected } = useWallpaper();
  const publish = useCallback((next: Entry) => setEntry(previous => (
    previous
    && previous.owner === next.owner
    && previous.width === next.width
    && previous.height === next.height
    && previous.active === next.active
    && previous.children === next.children
    && previous.onDock === next.onDock
    && previous.navigation === next.navigation
    && previous.route === next.route
    && previous.actionNavigation === next.actionNavigation
    && previous.handleHref === next.handleHref
      ? previous
      : next
  )), []);
  const release = useCallback((owner: string) => setEntry(current =>
    current?.owner === owner && current.active ? { ...current, active: false } : current), []);
  const context = useMemo(() => ({ surfaceId, publish, release }), [surfaceId, publish, release]);
  const supported = !!NativeTaskDrawerHost && !!NativeHistorySlot;
  const columnWidth = (entry?.width ?? 0) + geometry.insets.left;
  const columnColor = selected === 'none' ? colors.surface : 'transparent';
  const columnSlot = ({ active, onDock }: Entry, shown: boolean) => <View pointerEvents={active && shown ? 'auto' : 'none'}
    accessibilityElementsHidden={!active || !shown}
    style={{ flex: 1, width: columnWidth, paddingLeft: geometry.insets.left, paddingTop: geometry.insets.top }}>
    {NativeHistorySlot ? <NativeHistorySlot surfaceId={surfaceId} selected onDock={onDock} style={styles.slot} /> : null}
  </View>;
  return <Context.Provider value={supported ? context : null}>
    <TaskDrawerPresentationProvider>{children}
    {supported && entry && NativeTaskDrawerHost && NativeHistorySlot ? <>
      <NativeTaskDrawerHost surfaceId={surfaceId} pointerEvents="none" accessibilityElementsHidden
        style={{ position: 'absolute', width: entry.width, height: entry.height }}>
        <NavigationContext.Provider value={entry.navigation}><NavigationRouteContext.Provider value={entry.route}>
          <NavigationActionContext.Provider value={entry.actionNavigation}>
            <SessionDrawerNavigationContext.Provider value={entry.handleHref}>
              <LocalHomeList>
                <RemoteSessionStoreSubscriptionGate enabled={entry.active}>
                  <HomePresentationFocus active={entry.active}>{entry.children}</HomePresentationFocus>
                </RemoteSessionStoreSubscriptionGate>
              </LocalHomeList>
            </SessionDrawerNavigationContext.Provider>
          </NavigationActionContext.Provider>
        </NavigationRouteContext.Provider></NavigationContext.Provider>
      </NativeTaskDrawerHost>
      {motion && slidingColumn ? <PaneColumnClip motion={motion} width={geometry.width} backgroundColor={columnColor}
        dividerColor={selected === 'none' ? undefined : colors.border}>
        {columnSlot(entry, !slidingColumn.dismissed)}
      </PaneColumnClip> : column ? <View style={[styles.column, { width: columnWidth, backgroundColor: columnColor,
        borderRightWidth: selected === 'none' ? 0 : StyleSheet.hairlineWidth, borderRightColor: colors.border }]}>
        {columnSlot(entry, true)}
      </View> : null}
    </> : null}
    </TaskDrawerPresentationProvider>
  </Context.Provider>;
}

export function useSharedTaskList() { return useContext(Context); }

export function SharedTaskListContent({ width, height, active, children, onDock, retainPresentation = false }: {
  width: number; height: number; active: boolean; children: ReactNode; onDock?: () => void; retainPresentation?: boolean;
}) {
  const context = useSharedTaskList();
  const owner = useId();
  const focused = useIsFocused();
  const navigation = useContext(NavigationContext);
  const route = useContext(NavigationRouteContext);
  const actionNavigation = useContext(NavigationActionContext);
  const handleHref = useContext(SessionDrawerNavigationContext);
  useLayoutEffect(() => {
    if (!focused && !retainPresentation) return;
    context?.publish({ owner, width, height, active, children, onDock, navigation, route, actionNavigation, handleHref });
  }, [context, owner, focused, retainPresentation, width, height, active, children, onDock, navigation, route, actionNavigation, handleHref]);
  useLayoutEffect(() => {
    if (!focused && !retainPresentation) context?.release(owner);
    return () => context?.release(owner);
  }, [context, owner, focused, retainPresentation]);
  return null;
}

const styles = StyleSheet.create({
  column: { position: 'absolute', left: 0, top: 0, bottom: 0 },
  slot: { flex: 1 },
});
