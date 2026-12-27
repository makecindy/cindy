import { useSessionHeaderHeight } from './useSessionHeaderHeight';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { Stack, useLocalSearchParams, useNavigation } from 'expo-router';
import { stackGestureOptions } from '@/platform/stackScreenOptions';
import { useIsFocused } from 'expo-router/react-navigation';
import { ConversationTaskDrawerGesture } from '@/session/ConversationTaskDrawerGesture';
import { PaneViewportProvider, useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { sharedStatusRowTrailingReserve, sharedStatusRowDrawerTop } from '@/platform/windowGeometry';
import { useTaskListBack, useTaskListNativeBackMatchesHome } from '@/utils/useTaskListBack';
import { MessageHistoryOverlay } from './RecentMessageHistories';
import { sessionReturnsToTaskList } from './sessionDrawerNavigation';
import { useSessionPaneLayout, useSessionSidebarWidthPreference } from './ResidentHomeList';
import { SessionListDrawer } from './SessionListDrawer';
import { useConversationTaskDrawer } from './useConversationTaskDrawer';
import { usePendingOpenArrival } from './pendingOpen';
import { buildWideSessionNavLayout } from './wideSessionNav';
import { WallpaperBackdrop } from '@/theme/WallpaperBackdrop';

function firstParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

export function BotGroupPaneLayout({ children, sessionEntry }: {
  children: (drawerCoveringChat: boolean) => ReactNode;
  sessionEntry?: 'drillDown';
}) {
  const paneLayout = useSessionPaneLayout();
  const geometry = useAdaptiveWindow();
  const { width, height } = geometry;
  const focused = useIsFocused();
  const navigation = useNavigation();
  const backToTaskList = useTaskListBack();
  const headerHeight = useSessionHeaderHeight(JSON.stringify([width, height, geometry.insets, geometry.barEdge]));
  const drawerTop = paneLayout.persistent ? undefined : sharedStatusRowDrawerTop(headerHeight, geometry.insets.top);
  const params = useLocalSearchParams<{ groupId?: string | string[]; deviceId?: string | string[]; threadRootId?: string | string[] }>();
  usePendingOpenArrival(params, focused, paneLayout.persistent && !paneLayout.sidebarCollapsed && !(Platform.OS === 'ios' && Platform.isPad));
  const groupId = firstParam(params.groupId);
  const deviceId = firstParam(params.deviceId);
  const threadRootId = firstParam(params.threadRootId) || undefined;
  const preference = useSessionSidebarWidthPreference();
  const layout = buildWideSessionNavLayout({ windowWidth: width, preferredWidth: preference.width,
    trailingReserve: sharedStatusRowTrailingReserve(geometry, headerHeight) });
  const { persistent, detail } = paneLayout;
  const drawer = useConversationTaskDrawer({ enabled: layout.enabled && !threadRootId, persistent, width: layout.drawerWidth });
  const returnsToTaskList = sessionReturnsToTaskList({ sessionEntry }, true, !!threadRootId);
  const nativeBackMatchesHome = useTaskListNativeBackMatchesHome(returnsToTaskList);
  const [sessionListDrawerDismissingToHome, setSessionListDrawerDismissingToHome] = useState(false);
  const dismissSessionListDrawerToHome = useCallback(() => {
    if (drawer.sessionListDrawerClosingRef.current || drawer.pendingDrawerNavigationRef.current) return;
    navigation.setOptions({ animation: 'none' });
    if (Platform.OS !== 'ios') { drawer.queueDrawerNavigation(backToTaskList); return; }
    drawer.sessionListDrawerClosingRef.current = true;
    setSessionListDrawerDismissingToHome(true);
  }, [backToTaskList, drawer.pendingDrawerNavigationRef, drawer.queueDrawerNavigation, drawer.sessionListDrawerClosingRef, navigation]);
  useEffect(() => {
    if (!sessionListDrawerDismissingToHome) return;
    const frame = requestAnimationFrame(backToTaskList);
    return () => cancelAnimationFrame(frame);
  }, [backToTaskList, sessionListDrawerDismissingToHome]);
  useEffect(() => {
    if (!focused) setSessionListDrawerDismissingToHome(false);
  }, [focused]);
  const drawerResize = useMemo(() => layout.resizeBounds ? {
    bounds: layout.resizeBounds,
    onResize: preference.setWidth,
    ...(returnsToTaskList ? { home: { width, open: dismissSessionListDrawerToHome } } : {}),
  } : undefined, [dismissSessionListDrawerToHome, layout.resizeBounds, preference.setWidth, returnsToTaskList, width]);
  const viewport = useMemo(() => ({ x: detail.x, y: detail.y, width: detail.width, height }),
    [detail.x, detail.y, detail.width, height]);
  const retain = Platform.OS === 'ios' && (persistent || (layout.enabled && !threadRootId));
  const retainedHeight = useRef(Math.max(1, height - (drawerTop ?? geometry.insets.top)));
  if (focused) retainedHeight.current = Math.max(1, height - (drawerTop ?? geometry.insets.top));
  return <View style={styles.root}>
    <WallpaperBackdrop />
    <ConversationTaskDrawerGesture options={drawer.drawerGestureOptions}>
      <View style={[styles.root, persistent && {
        marginLeft: detail.x, marginRight: Math.max(0, width - detail.x - detail.width),
      }]} accessibilityElementsHidden={drawer.sessionListDrawerOverlayMounted}
        importantForAccessibility={drawer.sessionListDrawerOverlayMounted ? 'no-hide-descendants' : 'auto'}>
        <PaneViewportProvider value={viewport}>{children(drawer.sessionListDrawerOverlayMounted)}</PaneViewportProvider>
      </View>
    </ConversationTaskDrawerGesture>
    {!threadRootId ? <Stack.Screen options={stackGestureOptions(drawer.stackGestureEnabled && nativeBackMatchesHome)} /> : null}
    <MessageHistoryOverlay enabled={false}>
      <SessionListDrawer currentSessionId="" currentDeviceId={deviceId || undefined} currentGroupId={groupId || undefined} persistent={persistent}
        open={(persistent && !paneLayout.sidebarCollapsed) || drawer.sessionListDrawerOpen}
        width={persistent ? paneLayout.sidebarWidth : drawer.sessionListDrawerWidthRef.current}
        topInset={drawerTop}
        aboveSystemBar={Platform.OS === 'ios' && !persistent}
        retainedHeight={retain ? retainedHeight.current : undefined}
        onClose={drawer.closeSessionListDrawer} onClosed={drawer.handleSessionListDrawerClosed}
        onColumnReady={drawer.handleSessionListDrawerClosed}
        runNavigation={drawer.queueDrawerNavigation}
        motion={drawer.sessionListDrawerMotion}
        resize={drawerResize} />
    </MessageHistoryOverlay>
  </View>;
}

const styles = StyleSheet.create({ root: { flex: 1 } });
