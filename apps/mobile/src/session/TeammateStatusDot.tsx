import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { TEAMMATE_AVATAR, type TeammateStatus } from '@cindy/maker-shared/teammate-status';
import { useTheme, radius } from '@/theme';

export function TeammateStatusDot({ status, mentioned = false, group = false }: {
  status: TeammateStatus; mentioned?: boolean; group?: boolean;
}) {
  const { colors } = useTheme();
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
  return <View testID={`teammate.status.${status}`} accessibilityRole="image"
    accessibilityLabel={label}
    style={{ position: 'absolute', right: -1, bottom: -1, padding: TEAMMATE_AVATAR.border,
      borderRadius: radius.pill, backgroundColor: colors.surface }}>
    <View style={{ width: TEAMMATE_AVATAR.dot, height: TEAMMATE_AVATAR.dot,
      borderRadius: radius.pill, backgroundColor: color }} />
  </View>;
}
