import { WallpaperBackdrop } from '@/theme/WallpaperBackdrop';
import { useFocusedCompanionWallpaper } from '@/theme/useFocusedCompanionWallpaper';
import { companionWallpaperKey, useWallpaper } from '@/theme/wallpaper';
import { useCloudCompanionHome } from '@/chat/useCloudCompanion';
import { forwardedRequestDisplayText } from '@cindy/maker-shared/message-source';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { resolveRemoteText } from '@cindy/device-link';
import type { BotDirectMessageThreadResult } from '@cindy/maker-shared/botDirectMessage';
import { formatBotMessageGroupTime } from '@cindy/maker-shared/botTimeline';
import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { RemoteCompanionAvatar } from '@/components/RemoteCompanionAvatar';
import { SimpleStackHeader, simpleScrollInsetProps, simpleScrollScreenSafeAreaEdges } from '@/platform/chrome';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { startFocusedTopicSubscription } from '@/device-link/focusedTopicSubscription';
import {
  cachedBotItem,
  readRemoteResourceSnapshot,
  remoteResourceCacheRevision,
  subscribeRemoteResourceCache,
} from '@/device-link/remoteResourceCache';
import { useRemoteCompanionQuery } from '@/session/useRemoteCompanionQuery';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { goBackGuarded } from '@/utils/backGuard';

const AVATAR_SIZE = 28;
/** The shared query has no settled flag; stop the pull spinner if a read never reports back. */
const PULL_REFRESH_FALLBACK_MS = 8000;

function isCachedDirectMessageThread(value: unknown): value is BotDirectMessageThreadResult {
  if (!value || typeof value !== 'object') return false;
  const result = value as { ok?: unknown; thread?: Record<string, unknown> };
  if (result.ok !== true || !result.thread || typeof result.thread !== 'object') return false;
  return typeof result.thread.id === 'string'
    && typeof result.thread.botAId === 'string'
    && typeof result.thread.botBId === 'string'
    && Array.isArray(result.thread.messages);
}

/** Desktop BotDirectMessageView: a read-only two-sided thread, the viewing teammate on the right. */
export default function CompanionDirectMessages() {
  const params = useLocalSearchParams<{ deviceId: string; botId: string; threadId: string }>();
  const deviceId = typeof params.deviceId === 'string' ? params.deviceId : '';
  const botId = typeof params.botId === 'string' ? params.botId : '';
  const threadId = typeof params.threadId === 'string' ? params.threadId : '';
  const cloudHome = useCloudCompanionHome(Boolean(botId));
  const isCloudBuddy = Boolean(
    cloudHome.supported && cloudHome.actors.some((actor) => actor.kind === 'bot' && actor.externalId === botId),
  );
  useFocusedCompanionWallpaper(companionWallpaperKey(botId, deviceId, isCloudBuddy));
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const { colors } = useTheme();
  const wallpaper = useWallpaper();
  const styles = useThemedStyles(makeStyles);
  const { user } = useAuth();
  const userId = user?.id ?? '';
  const { subscribe, unsubscribe } = useDeviceLink();
  const { value, error, online, hostOffline, refresh } = useRemoteCompanionQuery<BotDirectMessageThreadResult>(
    deviceId,
    'maker:bot-direct-message-thread:get',
    [threadId, botId],
    {
      persist: threadId && botId ? {
        key: `direct-thread:${threadId}:${botId}`,
        validate: isCachedDirectMessageThread,
      } : undefined,
    },
  );
  // Pull to refresh re-reads the thread. The spinner ends when the read reports a new value or
  // failure (or after a fallback), and offline pulls do not spin because no read can start.
  const [pulling, setPulling] = useState(false);
  const pullFallback = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => { setPulling(false); }, [value, error]);
  useEffect(() => () => clearTimeout(pullFallback.current), []);
  const pullRefresh = useCallback(() => {
    refresh();
    if (!online) return;
    setPulling(true);
    clearTimeout(pullFallback.current);
    pullFallback.current = setTimeout(() => setPulling(false), PULL_REFRESH_FALLBACK_MS);
  }, [online, refresh]);
  useFocusEffect(useCallback(() => startFocusedTopicSubscription({ deviceId, owner: `companion-direct:${threadId}`, topic: 'sessions', subscribe, unsubscribe }), [deviceId, threadId, subscribe, unsubscribe]));
  useSyncExternalStore(subscribeRemoteResourceCache, remoteResourceCacheRevision);
  useEffect(() => { if (userId) void readRemoteResourceSnapshot(userId); }, [userId]);
  const thread = value?.ok ? value.thread : null;
  const failed = Boolean(error || value?.ok === false);
  const participant = (id: string, fallbackName: string) => {
    const item = cachedBotItem(userId, 'teammates', deviceId, id);
    return { name: (item ? resolveRemoteText(item.display.title, i18n.language) : '') || fallbackName || id, avatar: item?.display.avatar };
  };
  const peerId = thread ? thread.botAId === botId ? thread.botBId : thread.botAId : '';
  const viewer = thread ? participant(botId, thread.botAId === botId ? thread.botAName : thread.botBName) : null;
  const peer = thread ? participant(peerId, thread.botAId === peerId ? thread.botAName : thread.botBName) : null;
  const messages = Array.isArray(thread?.messages) ? thread.messages : [];
  return <SafeAreaView edges={simpleScrollScreenSafeAreaEdges()} style={styles.screen}>
      <WallpaperBackdrop />
    <SimpleStackHeader wallpaper={wallpaper} scrollEdge title={viewer && peer ? `${viewer.name} ⇄ ${peer.name}` : t('devices.companions.messages')}
      onBack={() => goBackGuarded(router)} />
    <ScrollView {...simpleScrollInsetProps} contentContainerStyle={styles.content} testID="companion.directThread"
      refreshControl={<RefreshControl refreshing={pulling} onRefresh={pullRefresh} tintColor={colors.textSecondary} />}>
      {hostOffline ? <Text style={styles.note}>{t('devices.resources.hostOffline')}</Text> : null}
      {messages.map((message) => {
        const ownSide = message.senderBotId === botId;
        const sender = participant(message.senderBotId, message.senderBotName);
        const avatar = <RemoteCompanionAvatar avatar={sender.avatar} deviceId={deviceId} name={sender.name} online={online} size={AVATAR_SIZE} framed />;
        return <View key={message.id} style={[styles.row, ownSide ? styles.rowOwn : styles.rowPeer]} testID={`companion.directMessage.${ownSide ? 'own' : 'peer'}`}>
          {!ownSide ? avatar : null}
          <View style={[styles.column, ownSide ? styles.columnOwn : styles.columnPeer]}>
            <Text style={styles.meta}>{`${sender.name} · ${formatBotMessageGroupTime(message.createdAt, i18n.language)}`}</Text>
            <Text selectable style={[styles.bubble, ownSide ? styles.bubbleOwn : styles.bubblePeer]}>{forwardedRequestDisplayText(message.content)}</Text>
          </View>
          {ownSide ? avatar : null}
        </View>;
      })}
      {thread && messages.length === 0 ? <Text style={[styles.note, styles.empty]}>{t('devices.companions.directEmpty')}</Text> : null}
      {thread?.closeReason === 'message-limit' ? <View style={styles.limit} testID="companion.directLimit">
        <View style={styles.limitLine} />
        <Text style={styles.limitText}>{t('devices.companions.directLimitReached')}</Text>
        <View style={styles.limitLine} />
      </View> : null}
      {!thread && !hostOffline && !failed ? <ActivityIndicator color={colors.textTertiary} /> : null}
      {!thread && failed ? <Text style={[styles.note, styles.empty]}>{t(value?.ok === false ? 'devices.companions.directUnavailable' : 'devices.companions.actionFailed')}</Text> : null}
      {failed ? <MainWindowActionButton action={{ label: t('devices.resources.retry'), onPress: refresh }} /> : null}
    </ScrollView>
  </SafeAreaView>;
}
const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.surface },
  content: { padding: spacing.lg, gap: spacing.lg },
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
  rowOwn: { justifyContent: 'flex-end' },
  rowPeer: { justifyContent: 'flex-start' },
  column: { maxWidth: '74%', minWidth: 0, gap: spacing.xs },
  columnOwn: { alignItems: 'flex-end' },
  columnPeer: { alignItems: 'flex-start' },
  meta: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, paddingHorizontal: spacing.xs },
  // §3 conversation-message role: 17/26 regular.
  bubble: { color: colors.textPrimary, fontSize: typeScale.bodyLarge, lineHeight: lineHeight.bodyLarge, fontWeight: fontWeight.regular, borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: spacing.md, paddingVertical: spacing.sm, overflow: 'hidden' },
  // Own side reads like the user's bubble; the peer sits on the chip surface (Desktop msg-user / surface-chip).
  bubbleOwn: { backgroundColor: colors.surfaceElevated, borderColor: colors.borderStrong },
  bubblePeer: { backgroundColor: colors.surfaceChip, borderColor: colors.border },
  note: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  empty: { color: colors.textTertiary, textAlign: 'center', paddingVertical: spacing.xl },
  limit: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  limitLine: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
  limitText: { flexShrink: 1, color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, textAlign: 'center' },
});
