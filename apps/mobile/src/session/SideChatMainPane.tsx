import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { classifySyncErrorCode, type SyncErrorCode } from '@/debug/syncErrorCode';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { PaneViewportProvider } from '@/platform/AdaptiveWindowContext';
import { GestureDetector } from '@/platform/gestureHandler';
import { useTheme } from '@/theme';
import { MessageRenderer } from './MessageRenderer';
import { buildMobileMessageRenderItems } from './messageRenderModel';
import { listMessagesWithPayloadRetry } from './messagePaging';
import { mobileSessionHistoryBoundary } from './mobileHistoryRender';
import { remoteSessionStore, useSessionMessages } from './remoteSessionStore';
import { PANE_DIVIDER_BAND, useSessionPaneDivider } from './SessionPaneDivider';
import { sideChatTurnRunning, visibleParentMessages, type sideChatSplit } from './sideChatSplit';
import type { RemoteMessage, RemoteSession } from './types';

export function SideChatMainPane({ split, parent, child, deviceId, maker, active, online, left, top, bottom, height, onResize, onReturnToMain }: {
  split: NonNullable<ReturnType<typeof sideChatSplit>>;
  parent: RemoteSession | null;
  child?: RemoteSession;
  onReturnToMain?(text: string, sourceId: string): void;
  deviceId: string;
  maker: MobileMakerTransport;
  active: boolean;
  online: boolean;
  left: number;
  top: number;
  bottom: number;
  height: number;
  onResize(width: number): void;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const { mainWidth, bounds } = split;
  const sessionId = child?.id ?? split.parentId;
  const preview = child ?? parent;
  const width = child ? split.chatWidth : mainWidth;
  const x = child ? left + mainWidth : left;
  const cached = useSessionMessages(sessionId, deviceId);
  const running = useSyncExternalStore(remoteSessionStore.subscribe, () => sideChatTurnRunning(
    preview, remoteSessionStore.getSessionLiveActivity(sessionId, deviceId)?.phase,
    remoteSessionStore.isSessionRunning(sessionId, deviceId),
  ));
  const [page, setPage] = useState<RemoteMessage[] | null>(null);
  const [failed, setFailed] = useState(false);
  const lastFailure = useRef<SyncErrorCode | null>(null);
  useEffect(() => {
    if (!active || !online || preview?.pendingLocalCreation) return;
    let disposed = false;
    let limits = [60, 20, 5, 1];
    const interval = running ? 2500 : 15000;
    let delay = interval;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      try {
        const result = await listMessagesWithPayloadRetry(
          limit => disposed ? Promise.resolve([]) : maker.listMessages(sessionId, { limit }), limits,
        );
        if (disposed) return;
        if (result.reducedByPayloadTooLarge) limits = limits.filter(limit => limit <= result.limit);
        delay = interval;
        setPage(result.messages);
        if (lastFailure.current) {
          mobileDebugLog('info', 'device-link', 'side chat preview recovered');
          lastFailure.current = null;
        }
        setFailed(false);
      } catch (error) {
        if (disposed) return;
        const code = classifySyncErrorCode(error);
        if (lastFailure.current !== code) {
          mobileDebugLog('warn', 'device-link', 'side chat preview failed', { code });
          lastFailure.current = code;
        }
        delay = Math.min(60000, delay * 2);
        setFailed(true);
      }
      timer = setTimeout(refresh, delay);
    }
    void refresh();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [active, online, maker, sessionId, running, preview?.pendingLocalCreation]);
  const rows = page ?? cached;
  const boundary = mobileSessionHistoryBoundary(preview);
  const items = useMemo(() => buildMobileMessageRenderItems(
    visibleParentMessages(rows, sessionId, preview?.clearedAt, boundary),
    { sessionId, sessionSource: preview?.source, isSessionStreaming: running },
  ), [rows, sessionId, preview?.clearedAt, boundary, preview?.source, running]);
  const viewport = useMemo(() => ({ x, y: top, width, height: Math.max(0, height - top - bottom) }),
    [x, top, width, height, bottom]);
  const divider = useSessionPaneDivider({
    enabled: true, width: mainWidth, left: PANE_DIVIDER_BAND / 2, top: 0, bottom: 0, bounds, onResize,
  });
  return <>
    <View testID={child ? 'session.sideChat.preview' : 'session.sideChat.main'}
      style={{ position: 'absolute', left: x, top, bottom, width, overflow: 'hidden',
        borderLeftWidth: child ? StyleSheet.hairlineWidth : 0, borderLeftColor: colors.borderStrong,
        borderRightWidth: child ? 0 : StyleSheet.hairlineWidth, borderRightColor: colors.borderStrong }}>
      {failed || !online ? <Text style={{ color: colors.textSecondary }}>{t('session.sideChat.loadFailed')}</Text> : null}
      <PaneViewportProvider value={viewport}>
        <MessageRenderer testID="session.sideChat.history" sessionId={sessionId} remoteDeviceId={deviceId}
          scrollResetKey={sessionId} items={items} screenWidth={width} isSessionStreaming={running}
          onReturnToMain={child ? onReturnToMain : undefined}
          syncingWhileEmpty={!page && !failed && online && !preview?.pendingLocalCreation} />
      </PaneViewportProvider>
    </View>
    <GestureDetector gesture={divider.gesture}>
      <View collapsable={false} style={[styles.handle, { left: left + mainWidth - PANE_DIVIDER_BAND / 2,
        top: top + Math.max(0, (viewport.height - PANE_DIVIDER_BAND) / 2) }]}>
        <View style={[styles.grip, { backgroundColor: colors.textSecondary }]} />
        {divider.edge}
      </View>
    </GestureDetector>
  </>;
}

const styles = StyleSheet.create({
  handle: { position: 'absolute', width: PANE_DIVIDER_BAND, height: PANE_DIVIDER_BAND,
    justifyContent: 'center', alignItems: 'center', zIndex: 20 },
  grip: { width: 4, height: 32, borderRadius: 2 },
});
