import { useCallback } from 'react';
import { playHaptic } from '@/platform/haptics';
import { SquarePen } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { iconSize, iconStroke, useTheme } from '@/theme';
import { HomeHeaderGlassButton } from './HomeHeaderGlassButton';
import { ComposerMorphSource } from './ComposerMorphSource';
import { useLiquidGlassAvailable } from './useLiquidGlassAvailable';
import { composerGeometry, type ComposerMorphOrigin } from './composerGeometry';
import { useSessionPaneLayout } from './ResidentHomeList';

export const HOME_NEW_TASK_SIZE = composerGeometry.pillHeight;

export function HomeNewTaskButton({ onPress, bottomInset, disabled = false, morph = false }: {
  onPress(origin?: ComposerMorphOrigin): void; bottomInset: number; disabled?: boolean;
  morph?: boolean;
}) {
  const handlePress = useCallback((origin?: ComposerMorphOrigin) => {
    if (disabled) return;
    playHaptic('commit');
    onPress(origin);
  }, [disabled, onPress]);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const paneLayout = useSessionPaneLayout();
  const glass = useLiquidGlassAvailable();
  return <ComposerMorphSource disabled={disabled || !morph || paneLayout.persistent} reportGeometry={morph && !paneLayout.persistent} onAction={handlePress} style={{
    position: 'absolute', right: composerGeometry.horizontalInset, bottom: bottomInset + composerGeometry.restingGap,
    width: HOME_NEW_TASK_SIZE, height: HOME_NEW_TASK_SIZE,
  }}>
    <HomeHeaderGlassButton accessibilityLabel={t('devices.list.a11y.newRemoteConversation')}
      onPress={() => handlePress()} disabled={disabled} prominent={!glass} size={HOME_NEW_TASK_SIZE} artworkSize={iconSize.xxl}
      testID="home.newChatButton">
      <SquarePen color={glass ? colors.textPrimary : colors.ctaText} size={iconSize.xxl} strokeWidth={iconStroke.regular} />
    </HomeHeaderGlassButton>
  </ComposerMorphSource>;
}
