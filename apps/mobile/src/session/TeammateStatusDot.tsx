import * as ReactNative from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  TEAMMATE_AVATAR,
  formatTeammateUnreadBadgeCount,
  type TeammateStatus,
} from '@cindy/maker-shared/teammate-status';
import { Text } from '@/components/AppText';
import {
  useTheme,
  radius,
  teammateAvatarBadgeText,
  teammateAvatarBadgeOverflowText,
  teammateAvatarBadgePlusText,
} from '@/theme';
import { useWallpaper } from '@/theme/wallpaper';
import { useReadingMultiplier } from '@/theme/ReadingScaleContext';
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
  const readingMultiplier = useReadingMultiplier();
  const compactScale = readingMultiplier < 1 ? readingMultiplier : 1;
  const wallpaper = useWallpaper();
  const { t } = useTranslation();
  const resolvedCutout = cutoutColor ?? (active ? resolveSidebarActiveFill(colors, mode, wallpaper) : colors.surface);
  const urgentStatus = status === 'awaiting' || status === 'error';
  const formattedCount = group && unreadCount !== undefined
    ? formatTeammateUnreadBadgeCount(unreadCount)
    : null;
  if (group && !urgentStatus && formattedCount) {
    const label = [
      `${t('devices.companions.unread')} ${formattedCount}`,
      ...(mentioned ? [t('groupChat.thread.mentioned')] : []),
    ].filter(Boolean).join(' · ');
    const singleDigit = formattedCount.length === 1;
    const overflow = formattedCount.length >= 3;
    const hasTrailingPlus = formattedCount.endsWith('+');
    const countDigits = hasTrailingPlus ? formattedCount.slice(0, -1) : formattedCount;
    const outerHeight = TEAMMATE_AVATAR.badgeOuterHeight;
    const innerPadding = singleDigit
      ? 0
      : overflow
        ? TEAMMATE_AVATAR.badgePaddingOverflow
        : TEAMMATE_AVATAR.badgePaddingDouble;
    return (
      <GroupBadge
        testID={mentioned ? 'teammate.unreadCount.mentioned' : 'teammate.unreadCount'}
        label={label}
        cutout={resolvedCutout}
        mentioned={mentioned}
        size={outerHeight}
        offset={TEAMMATE_AVATAR.badgeOuterOffset}
        wide={!singleDigit}
        innerPaddingHorizontal={innerPadding}
      >
        <Text
          numberOfLines={1}
          allowFontScaling={false}
          style={{
            ...(overflow ? teammateAvatarBadgeOverflowText : teammateAvatarBadgeText),
            fontVariant: ['tabular-nums'],
            color: colors.betaChannelBadgeForeground,
            textAlign: 'center',
            includeFontPadding: false,
          }}
        >
          {countDigits}
          {hasTrailingPlus ? (
            <Text allowFontScaling={false} style={teammateAvatarBadgePlusText}>+</Text>
          ) : null}
        </Text>
      </GroupBadge>
    );
  }

  if (group && !urgentStatus && mutedUnread) {
    return (
      <GroupBadge
        testID="teammate.status.mutedUnread"
        label={t('groupChat.settings.notifications.mentions')}
        cutout={resolvedCutout}
        size={TEAMMATE_AVATAR.mutedDotWithBorder}
        offset={0}
      />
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
  const dotSize = compactScale < 1
    ? Math.max(6, Math.round(TEAMMATE_AVATAR.dot * compactScale))
    : TEAMMATE_AVATAR.dot;
  const dotBorder = compactScale < 1
    ? Math.max(1.5, Math.round(TEAMMATE_AVATAR.border * compactScale * 2) / 2)
    : TEAMMATE_AVATAR.border;
  return <View testID={`teammate.status.${status}`} accessibilityRole="image"
    accessibilityLabel={label}
    style={{ position: 'absolute', right: -1, bottom: -1, padding: dotBorder,
      borderRadius: radius.pill, backgroundColor: resolvedCutout }}>
    <View style={{ width: dotSize, height: dotSize,
      borderRadius: radius.pill, backgroundColor: color }} />
  </View>;
}

function GroupBadge({ testID, label, cutout, mentioned, size, offset, wide, innerPaddingHorizontal = 0, children }: {
  testID: string;
  label: string;
  cutout: string;
  mentioned?: boolean;
  size: number;
  offset: number;
  wide?: boolean;
  innerPaddingHorizontal?: number;
  children?: React.ReactNode;
}) {
  const { colors, mode } = useTheme();
  const BlurView = mentioned ? null : iosBlurModule?.BlurView;
  return (
    <View
      testID={testID}
      accessibilityRole="image"
      accessibilityLabel={label}
      style={{
        position: 'absolute',
        right: offset,
        bottom: offset,
        width: wide ? undefined : size,
        minWidth: size,
        height: size,
        paddingHorizontal: wide ? innerPaddingHorizontal + TEAMMATE_AVATAR.badgeBorder : 0,
        borderRadius: radius.pill,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <View style={{
        position: 'absolute',
        inset: TEAMMATE_AVATAR.badgeBorder / 2,
        borderRadius: radius.pill,
        overflow: 'hidden',
        backgroundColor: mentioned ? colors.botUnread : BlurView ? 'transparent' : colors.botAvatarUnreadPillFallback,
      }}>
        {BlurView ? (
          <BlurView intensity={mode === 'dark' ? 16 : 32} tint={mode} style={ABSOLUTE_FILL}>
            <View style={[ABSOLUTE_FILL, { backgroundColor: colors.botAvatarUnreadPillBg }]} />
          </BlurView>
        ) : null}
      </View>
      <View pointerEvents="none" style={[ABSOLUTE_FILL, {
        borderWidth: TEAMMATE_AVATAR.badgeBorder,
        borderColor: cutout,
        borderRadius: radius.pill,
      }]} />
      {children}
    </View>
  );
}
