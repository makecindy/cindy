import * as ReactNative from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  TEAMMATE_AVATAR,
  formatTeammateUnreadBadgeCount,
  type TeammateStatus,
} from '@cindy/maker-shared/teammate-status';
import { Text } from '@/components/AppText';
import { useTheme, radius, teammateAvatarBadgeText } from '@/theme';
import { useWallpaper } from '@/theme/wallpaper';
import { resolveSidebarActiveFill } from './HomeActiveSelectionContext';

const { View } = ReactNative;
const ABSOLUTE_FILL = {
  position: 'absolute' as const,
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
};

function resolveIosBlurModule(): typeof import('expo-blur') | null {
  try {
    return ReactNative.Platform?.OS === 'ios'
      ? (require('expo-blur') as typeof import('expo-blur'))
      : null;
  } catch {
    return null;
  }
}

const iosBlurModule = resolveIosBlurModule();

export function TeammateStatusDot({
  status,
  mentioned = false,
  group = false,
  active = false,
  cutoutColor,
  unreadCount,
  mutedUnread = false,
}: {
  status: TeammateStatus;
  mentioned?: boolean;
  group?: boolean;
  active?: boolean;
  cutoutColor?: string;
  unreadCount?: number;
  mutedUnread?: boolean;
}) {
  const { colors, mode } = useTheme();
  const wallpaper = useWallpaper();
  const { t } = useTranslation();
  const resolvedCutout = cutoutColor ?? (active ? resolveSidebarActiveFill(colors, mode, wallpaper) : colors.surface);
  const urgentStatus = status === 'awaiting' || status === 'error';
  const formattedCount = group && unreadCount !== undefined
    ? formatTeammateUnreadBadgeCount(unreadCount)
    : null;
  const BlurView = iosBlurModule?.BlurView ?? null;
  const blurIntensity = mode === 'dark' ? 16 : 32;
  const blurTint: 'dark' | 'light' = mode === 'dark' ? 'dark' : 'light';

  if (group && !urgentStatus && formattedCount) {
    const label = [
      `${t('devices.companions.unread')} ${formattedCount}`,
      ...(mentioned ? [t('groupChat.thread.mentioned')] : []),
    ].filter(Boolean).join(' · ');
    const singleDigit = formattedCount.length === 1;
    const outerHeight = 12 + 2 * TEAMMATE_AVATAR.badgeBorder;
    const useFrostedBlur = Boolean(BlurView && !mentioned);
    return (
      <View
        testID={mentioned ? 'teammate.unreadCount.mentioned' : 'teammate.unreadCount'}
        accessibilityRole="image"
        accessibilityLabel={label}
        style={{
          position: 'absolute',
          right: -1.5,
          bottom: -1.5,
          width: singleDigit ? outerHeight : undefined,
          minWidth: outerHeight,
          height: outerHeight,
          paddingHorizontal: singleDigit ? 0 : 3.5,
          borderRadius: radius.pill,
          overflow: 'hidden',
          alignItems: 'center',
          justifyContent: 'center',
          borderWidth: TEAMMATE_AVATAR.badgeBorder,
          borderColor: resolvedCutout,
          backgroundColor: mentioned
            ? colors.botUnread
            : useFrostedBlur
              ? 'transparent'
              : colors.botAvatarUnreadPillBg,
        }}
      >
        {useFrostedBlur && BlurView ? (
          <BlurView intensity={blurIntensity} tint={blurTint} style={ABSOLUTE_FILL} />
        ) : null}
        {useFrostedBlur ? (
          <View pointerEvents="none" style={[ABSOLUTE_FILL, { backgroundColor: colors.botAvatarUnreadPillBg }]} />
        ) : null}
        <Text
          numberOfLines={1}
          allowFontScaling={false}
          style={{
            ...teammateAvatarBadgeText,
            fontVariant: ['tabular-nums'],
            color: colors.betaChannelBadgeForeground,
            textAlign: 'center',
            includeFontPadding: false,
          }}
        >
          {formattedCount}
        </Text>
      </View>
    );
  }

  if (group && !urgentStatus && mutedUnread) {
    const mutedLabel = t('groupChat.settings.notifications.mentions');
    const outerSize = TEAMMATE_AVATAR.mutedDot + 2 * TEAMMATE_AVATAR.badgeBorder;
    return (
      <View
        testID="teammate.status.mutedUnread"
        accessibilityRole="image"
        accessibilityLabel={mutedLabel}
        style={{
          position: 'absolute',
          right: 0,
          bottom: 0,
          width: outerSize,
          height: outerSize,
          borderRadius: radius.pill,
          overflow: 'hidden',
          borderWidth: TEAMMATE_AVATAR.badgeBorder,
          borderColor: resolvedCutout,
          backgroundColor: BlurView ? 'transparent' : colors.botAvatarUnreadPillBg,
        }}
      >
        {BlurView ? (
          <BlurView intensity={blurIntensity} tint={blurTint} style={ABSOLUTE_FILL} />
        ) : null}
        {BlurView ? (
          <View pointerEvents="none" style={[ABSOLUTE_FILL, { backgroundColor: colors.botAvatarUnreadPillBg }]} />
        ) : null}
      </View>
    );
  }

  if (status === 'idle') return null;
  if (group && !mentioned && status === 'unread') return null;
  const mentionHighlight = group && mentioned && !urgentStatus;
  const color = mentionHighlight
    ? colors.botUnread
    : { running: colors.statusAccent, awaiting: colors.statusAwaiting,
        done: colors.statusDone, error: colors.statusError, unread: colors.botUnread }[status];
  const label = [
    t(`devices.companions.avatarStatus.${status}`),
    ...(group && mentioned ? [t('groupChat.thread.mentioned')] : []),
  ].filter(Boolean).join(' · ');
  return <View testID={`teammate.status.${status}`} accessibilityRole="image"
    accessibilityLabel={label}
    style={{ position: 'absolute', right: -1, bottom: -1, padding: TEAMMATE_AVATAR.border,
      borderRadius: radius.pill, backgroundColor: resolvedCutout }}>
    <View style={{ width: TEAMMATE_AVATAR.dot, height: TEAMMATE_AVATAR.dot,
      borderRadius: radius.pill, backgroundColor: color }} />
  </View>;
}
