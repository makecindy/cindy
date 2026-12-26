import { readWorkingPhase } from '@cindy/maker-shared';
import type { RemoteResourceDisplay } from '@cindy/device-link';
import { StyleSheet } from 'react-native';
import { fontWeight, lineHeight, typeScale, type ThemeColors } from '@/theme';
import { useReadingThemedStyles } from '@/theme/useReadingStyles';
import { useCompanionGenerationCopy } from './useCompanionGenerationCopy';
import { WorkingStatusText } from './WorkingStatusText';

export function TeammateGenerationLabel({ deviceId, botId, generation }: {
  deviceId: string; botId: string; generation: NonNullable<RemoteResourceDisplay['generation']>;
}) {
  const styles = useReadingThemedStyles(makeStyles);
  const label = useCompanionGenerationCopy({ deviceId, botId, phase: readWorkingPhase(generation.phase) ?? 'processing',
    active: true, turnId: String(generation.startedAt) });
  return <WorkingStatusText key={generation.startedAt} text={label ?? ''} style={styles.label} />;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  label: { color: colors.textTertiary, fontSize: typeScale.bodySmall, fontWeight: fontWeight.regular, lineHeight: lineHeight.subtitle },
});
