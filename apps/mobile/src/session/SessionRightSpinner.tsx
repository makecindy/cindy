import { LoaderCircle } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { LoopMotion } from '@/components/LoopMotion';
import { SPIN_TRACKS } from '@/components/loopMotionTracks';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { iconSize, iconStroke, motionDuration, useTheme } from '@/theme';

export function SessionRightSpinner({ testID }: { testID?: string }) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const animate = useLoopingAnimation();
  return (
    <LoopMotion accessibilityLabel={t('devices.list.a11y.running')} duration={motionDuration.spinnerCycle}
      playing={animate} testID={testID} tracks={SPIN_TRACKS}>
      <LoaderCircle color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
    </LoopMotion>
  );
}
