import { LoaderCircle } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { iconSize, iconStroke, useTheme } from '@/theme';
import { motionDuration } from '@/theme/tokens';
import { useDelayedConnectionNotice } from './ConnectionNoticeOverlay';
import { LoopMotion } from './LoopMotion';
import { SPIN_TRACKS } from './loopMotionTracks';

export function QuietSyncIndicator({ active, immediate = false }: { active: boolean; immediate?: boolean }) {
  const visible = useDelayedConnectionNotice(active, immediate);
  const animate = useLoopingAnimation(visible);
  const { colors } = useTheme();
  const { t } = useTranslation();
  if (!visible) return null;
  return <LoopMotion
    pointerEvents="none"
    style={{ flexShrink: 0 }}
    playing={animate}
    duration={motionDuration.spinnerCycle}
    tracks={SPIN_TRACKS}
    accessible
    accessibilityLabel={t('deviceLink.recovery.syncing')}
    accessibilityState={{ busy: true }}
    testID="connection.quietSync"
  >
    <LoaderCircle color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
  </LoopMotion>;
}
