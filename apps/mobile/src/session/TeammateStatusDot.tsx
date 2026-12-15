import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { TEAMMATE_AVATAR, type TeammateStatus } from '@cindy/maker-shared/teammate-status';
import { useTheme, radius } from '@/theme';
import { useWallpaper } from '@/theme/wallpaper';
import { resolveSidebarActiveFill } from './HomeActiveSelectionContext';

export function TeammateStatusDot({ status, mentioned = false, group = false, active = false, cutoutColor }: {
  status: TeammateStatus; mentioned?: boolean; group?: boolean; active?: boolean; cutoutColor?: string;
}) {
  const { colors, mode } = useTheme();
  const wallpaper = useWallpaper();
  const { t } = useTranslation();
  if (status === 'idle') return null;
  const mentionHighlight = group && mentioned && status !== 'awaiting' && status !== 'error';
  const neutralGroupUnread = group && !mentioned && status === 'unread';
  const color = mentionHighlight
    ? colors.botUnread
    : neutralGroupUnread
      ? colors.textTertiary
      : { running: colors.statusAccent, awaiting: colors.statusAwaiting,
          done: colors.statusDone, error: colors.statusError, unread: colors.botUnread }[status];
  const label = [
    t(`devices.companions.avatarStatus.${status}`),
    ...(group && mentioned ? [t('groupChat.thread.mentioned')] : []),
  ].filter(Boolean).join(' · ');
  const resolvedCutout = cutoutColor ?? (active ? resolveSidebarActiveFill(colors, mode, wallpaper) : colors.surface);
  return <View testID={`teammate.status.${status}`} accessibilityRole="image"
    accessibilityLabel={label}
    style={{ position: 'absolute', right: -1, bottom: -1, padding: TEAMMATE_AVATAR.border,
      borderRadius: radius.pill, backgroundColor: resolvedCutout }}>
    <View style={{ width: TEAMMATE_AVATAR.dot, height: TEAMMATE_AVATAR.dot,
      borderRadius: radius.pill, backgroundColor: color }} />
  </View>;
}
