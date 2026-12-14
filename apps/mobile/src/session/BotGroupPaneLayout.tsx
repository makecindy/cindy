import { useSessionHeaderHeight } from './useSessionHeaderHeight';
import { useMemo, useRef, type ReactNode } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useIsFocused } from 'expo-router/react-navigation';
import { GestureDetector } from '@/platform/gestureHandler';
import { PaneViewportProvider, useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { sharedStatusRowTrailingReserve, sharedStatusRowDrawerTop, windowDivision } from '@/platform/windowGeometry';
import { MessageHistoryOverlay } from './RecentMessageHistories';
import { useSessionPaneLayout, useSessionSidebarWidthPreference } from './ResidentHomeList';
import { SessionListDrawer } from './SessionListDrawer';
import { useConversationTaskDrawer } from './useConversationTaskDrawer';
import { buildWideSessionNavLayout } from './wideSessionNav';
import { WallpaperBackdrop } from '@/theme/WallpaperBackdrop';

function firstParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

export function BotGroupPaneLayout({ children }: { children: (drawerCoveringChat: boolean) => ReactNode }) {
  const paneLayout = useSessionPaneLayout();
  const geometry = useAdaptiveWindow();
  const { width, height } = geometry;
  const focused = useIsFocused();
  const headerHeight = useSessionHeaderHeight(JSON.stringify([width, height, geometry.insets, geometry.barEdge]));
  const drawerTop = paneLayout.persistent ? undefined : sharedStatusRowDrawerTop(headerHeight, geometry.insets.top);
  const params = useLocalSearchParams<{ groupId?: string | string[]; deviceId?: string | string[]; threadRootId?: string | string[] }>();
  const groupId = firstParam(params.groupId);
  const deviceId = firstParam(params.deviceId);
  const threadRootId = firstParam(params.threadRootId) || undefined;
  const preference = useSessionSidebarWidthPreference();
  const layout = buildWideSessionNavLayout({ windowWidth: width, preferredWidth: preference.width,
    trailingReserve: sharedStatusRowTrailingReserve(geometry, headerHeight) });
  const { persistent } = paneLayout;
  const division = Platform.OS === 'android' && !persistent ? windowDivision(geometry) : null;
  const detail = division?.axis === 'vertical'
    ? (division.first.width > division.second.width ? division.first : division.second)
    : paneLayout.detail;
  const frame = persistent ? { x: 0, width } : paneLayout.detail;
  const marginLeft = detail.x - frame.x;
  const marginRight = Math.max(0, frame.width - marginLeft - detail.width);
  const drawer = useConversationTaskDrawer({ enabled: layout.enabled && !threadRootId, persistent, width: layout.drawerWidth });
  const viewport = useMemo(() => ({ x: detail.x, y: detail.y, width: detail.width, height }),
    [detail.x, detail.y, detail.width, height]);
  const retain = Platform.OS === 'ios' && (persistent || (layout.enabled && !threadRootId));
  const retainedHeight = useRef(Math.max(1, height - (drawerTop ?? geometry.insets.top)));
  if (focused) retainedHeight.current = Math.max(1, height - (drawerTop ?? geometry.insets.top));
  return <View style={styles.root}>
    <WallpaperBackdrop />
    <GestureDetector gesture={drawer.sessionListDrawerPullGesture}>
      <View style={[styles.root, { marginLeft, marginRight }]} accessibilityElementsHidden={drawer.sessionListDrawerOverlayMounted}
        importantForAccessibility={drawer.sessionListDrawerOverlayMounted ? 'no-hide-descendants' : 'auto'}>
        <PaneViewportProvider value={viewport}>{children(drawer.sessionListDrawerOverlayMounted)}</PaneViewportProvider>
      </View>
    </GestureDetector>
    {!threadRootId ? <Stack.Screen options={{ gestureEnabled: !drawer.sessionListDrawerFloating && !drawer.sessionListDrawerOverlayMounted }} /> : null}
    <MessageHistoryOverlay enabled={false}>
      <SessionListDrawer currentSessionId="" currentDeviceId={deviceId || undefined} currentGroupId={groupId || undefined} persistent={persistent}
        open={persistent || drawer.sessionListDrawerOpen}
        width={persistent ? paneLayout.sidebarWidth : drawer.sessionListDrawerWidthRef.current}
        topInset={drawerTop}
        aboveSystemBar={Platform.OS === 'ios' && !persistent}
        retainedHeight={retain ? retainedHeight.current : undefined}
        onClose={drawer.closeSessionListDrawer} onClosed={drawer.handleSessionListDrawerClosed}
        onColumnReady={drawer.handleSessionListDrawerClosed}
        runNavigation={drawer.queueDrawerNavigation}
        motion={drawer.sessionListDrawerMotion}
        resize={layout.resizeBounds ? { bounds: layout.resizeBounds, onResize: preference.setWidth } : undefined} />
    </MessageHistoryOverlay>
  </View>;
}

const styles = StyleSheet.create({ root: { flex: 1 } });
