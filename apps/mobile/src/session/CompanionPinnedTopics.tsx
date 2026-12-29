import { useEffect, useRef, useState } from 'react';
import { Keyboard, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useIsFocused, useRouter } from 'expo-router';
import { Pin } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';
import { Text } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { isWallpaperActive, useWallpaper } from '@/theme/wallpaper';
import type { CompanionPinnedTopic } from './companionTopicPins';
import { companionThreadRoute } from './companionThreadRoute';
import { remoteSessionStore } from './remoteSessionStore';

const PILL_HEIGHT = 32;
const PILL_MAX_WIDTH = 200;
const UNREAD_DOT = 6;
const FADE_WIDTH = 32;
const TOUCH_PADDING = { top: 6, bottom: 6 };

export function CompanionPinnedTopics({ deviceId, deviceName, botId, topics, online }: {
  deviceId: string;
  deviceName: string;
  botId: string;
  topics: readonly CompanionPinnedTopic[];
  online: boolean;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const wallpaper = useWallpaper();
  const router = useRouter();
  const focused = useIsFocused();
  const opening = useRef(false);
  const edge = useRef({ viewport: 0, content: 0, offset: 0 });
  const [moreAhead, setMoreAhead] = useState(false);
  useEffect(() => { if (focused) opening.current = false; }, [focused]);
  if (topics.length === 0) return null;
  const measure = (change: Partial<typeof edge.current>) => {
    Object.assign(edge.current, change);
    const { viewport, content, offset } = edge.current;
    setMoreAhead(viewport > 0 && content - viewport - offset > 1);
  };
  const open = ({ task, rootSessionId, rootClientId }: CompanionPinnedTopic) => {
    if (opening.current || !focused || !online) return;
    opening.current = true;
    Keyboard.dismiss();
    if (!remoteSessionStore.getDeviceSessions(deviceId).some(({ id }) => id === task.id)) {
      remoteSessionStore.upsertDeviceSession(deviceId, deviceName, task);
    }
    router.push(companionThreadRoute(deviceId, deviceName, botId, task.id, rootSessionId, rootClientId));
  };
  return (
    <View testID="companion.pinnedTopics">
      <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.content} scrollEventThrottle={32} testID="companion.pinnedTopics.scroll"
        onLayout={(event) => measure({ viewport: event.nativeEvent.layout.width })}
        onContentSizeChange={(content) => measure({ content })}
        onScroll={(event) => measure({ offset: event.nativeEvent.contentOffset.x })}>
        {topics.map((topic) => {
          const title = topic.task.title?.trim() || t('groupChat.thread.title');
          return (
            <Pressable key={topic.task.id} accessibilityRole="button" disabled={!online} hitSlop={TOUCH_PADDING}
              accessibilityLabel={[title, t('session.menu.chipPinned'),
                topic.unread > 0 ? t('devices.detail.badge.unread', { count: topic.unread }) : ''].filter(Boolean).join(', ')}
              accessibilityState={{ disabled: !online }}
              onPress={() => open(topic)} testID={`companion.pinnedTopic.${topic.task.id}`}
              style={({ pressed }) => [styles.pill, pressed && mobileInteractionStyles.pressed]}>
              <Pin size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textTertiary} fill={colors.textTertiary} />
              <Text numberOfLines={1} style={styles.title}>{title}</Text>
              {topic.unread > 0 ? <View style={styles.unread} testID="companion.pinnedTopicUnread" /> : null}
            </Pressable>
          );
        })}
      </ScrollView>
      {moreAhead && !isWallpaperActive(wallpaper.selected, wallpaper.appearance) ? (
        <View pointerEvents="none" style={styles.fade} testID="companion.pinnedTopics.fade">
          <Svg width="100%" height="100%">
            <Defs>
              <LinearGradient id="companion-pinned-topics-fade" x1="0" y1="0" x2="1" y2="0">
                <Stop offset="0" stopColor={colors.surface} stopOpacity={0} />
                <Stop offset="1" stopColor={colors.surface} stopOpacity={1} />
              </LinearGradient>
            </Defs>
            <Rect width="100%" height="100%" fill="url(#companion-pinned-topics-fade)" />
          </Svg>
        </View>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  content: { paddingHorizontal: spacing.lg, paddingVertical: spacing.xs + 2, gap: spacing.sm },
  pill: { flexDirection: 'row', alignItems: 'center', minHeight: PILL_HEIGHT, maxWidth: PILL_MAX_WIDTH, gap: spacing.xs + 2, paddingHorizontal: spacing.md, borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, backgroundColor: colors.surfaceElevated },
  title: { flexShrink: 1, color: colors.textPrimary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  unread: { width: UNREAD_DOT, height: UNREAD_DOT, borderRadius: radius.pill, backgroundColor: colors.botUnread },
  fade: { position: 'absolute', top: 0, right: 0, bottom: 0, width: FADE_WIDTH },
});
