import { useLayoutEffect, useRef } from 'react';
import { Alert, Pressable, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { StatusDot } from '@/components/MobilePrimitives';
import { SettingsSwitchRow, useSettingsRowStyles } from '@/session/SettingsGroupRows';
import { useReadingScale } from '@/theme/ReadingScaleContext';
import { useTheme, useThemedStyles } from '@/theme';
import { lineHeight, radius, READING_SCALES, READING_SCALE_VALUES, spacing, typeScale, type ReadingScale, type ThemeColors } from '@/theme/tokens';

export function ReadingSizeSetting() {
  const { t, i18n } = useTranslation();
  const { setReadingScale } = useTheme();
  const selected = useReadingScale();
  const styles = useThemedStyles(makeStyles);
  const row = useSettingsRowStyles();
  const title = t('settings.appearance.readingScale.title');
  const percent = new Intl.NumberFormat(i18n.language, { style: 'percent' });
  const currentScale = useRef(selected);
  const saveAttempt = useRef<{ step: ReadingScale } | null>(null);
  useLayoutEffect(() => {
    currentScale.current = selected;
    if (saveAttempt.current?.step !== selected) saveAttempt.current = null;
  }, [selected]);
  useLayoutEffect(() => () => { saveAttempt.current = null; }, []);
  const saveScale = (step: ReadingScale) => {
    const attempt = { step };
    saveAttempt.current = attempt;
    void setReadingScale(step).then(() => {
      if (saveAttempt.current === attempt) saveAttempt.current = null;
    }, () => {
      if (saveAttempt.current !== attempt) return;
      Alert.alert(title, t('settings.appearance.readingScale.saveFailed'), [
        { text: t('shared.cancel'), style: 'cancel', onPress: () => {
          if (saveAttempt.current === attempt) saveAttempt.current = null;
        } },
        { text: t('session.screen.retry'), onPress: () => {
          if (saveAttempt.current === attempt && currentScale.current === step) saveScale(step);
        } },
      ]);
    });
  };
  return (
    <View style={row.row} testID="settings.appearance.readingScale">
      <View style={row.rowLine}>
        <Text style={row.rowLabel}>{title}</Text>
        <Text style={row.rowValue}>{t(`settings.appearance.readingScale.options.${selected}`)}</Text>
      </View>
      <View accessibilityRole="radiogroup" accessibilityLabel={title} style={styles.scaleTrack}>
        {READING_SCALES.map(step => {
          const value = percent.format(READING_SCALE_VALUES[step]);
          return (
            <Pressable key={step} accessibilityRole="radio" accessibilityState={{ checked: step === selected }}
              accessibilityLabel={`${t(`settings.appearance.readingScale.options.${step}`)} · ${value}`}
              testID={`settings.appearance.readingScale.${step}`}
              onPress={() => { if (step !== selected) saveScale(step); }}
              style={[styles.step, step === selected && styles.selectedStep]}>
              <Text style={styles.stepLabel}>{value}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function WorkerReportsSetting() {
  const { t } = useTranslation();
  const { oneLineWorkerReports, setOneLineWorkerReports } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const row = useSettingsRowStyles();
  const title = t('settings.appearance.workerReports.title');
  return (
    <View style={row.row}>
      <View style={row.rowLine}><Text style={row.rowLabel}>{title}</Text></View>
      <View accessibilityRole="radiogroup" accessibilityLabel={title} style={styles.scaleTrack}>
        {(['preview', 'oneLine'] as const).map(option => {
          const oneLine = option === 'oneLine';
          const selected = oneLine === oneLineWorkerReports;
          return (
            <Pressable key={option} accessibilityRole="radio" accessibilityState={{ checked: selected }}
              onPress={() => {
                if (!selected) void setOneLineWorkerReports(oneLine).catch(() =>
                  Alert.alert(title, t('settings.appearance.readingScale.saveFailed')));
              }}
              style={[styles.step, selected && styles.selectedStep]}>
              <Text style={styles.stepLabel}>{t(`settings.appearance.workerReports.${option}`)}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function StatusColorsSetting() {
  const { t } = useTranslation();
  const { colorBlindFriendly, setColorBlindFriendly } = useTheme();
  const title = t('settings.appearance.colorBlindFriendly.title');
  return (
    <SettingsSwitchRow accessibilityLabel={title} label={title} testID="settings.appearance.colorBlindFriendly"
      value={colorBlindFriendly} onValueChange={enabled => {
        void setColorBlindFriendly(enabled).catch(() =>
          Alert.alert(title, t('settings.appearance.colorBlindFriendly.saveFailed')));
      }} />
  );
}

const previewStates = [
  ['ready', 'devices.glance.online'],
  ['busy', 'devices.list.connection.connecting'],
  ['off', 'devices.glance.offline'],
] as const;

export function ReadingAppearancePreview() {
  const { t } = useTranslation();
  const multiplier = READING_SCALE_VALUES[useReadingScale()];
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.preview} testID="settings.appearance.readingPreview">
      <Text style={[styles.sample, {
        fontSize: typeScale.bodyLarge * multiplier, lineHeight: lineHeight.bodyLarge * multiplier,
      }]}>{t('settings.appearance.readingScale.preview')}</Text>
      <View style={styles.statuses}>
        {previewStates.map(([tone, label]) => (
          <View key={tone} style={styles.status}>
            <StatusDot tone={tone} />
            <Text style={styles.statusLabel}>{t(label)}</Text>
          </View>
        ))}
      </View>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  scaleTrack: { flexDirection: 'row', marginTop: spacing.xs, padding: spacing.xs, borderRadius: radius.control, backgroundColor: colors.surfaceChip },
  step: { flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center', borderRadius: radius.micro },
  selectedStep: { backgroundColor: colors.surfaceElevated },
  stepLabel: { color: colors.textPrimary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  preview: { gap: spacing.sm, paddingHorizontal: spacing.lg, paddingVertical: spacing.md },
  sample: { color: colors.textPrimary },
  statuses: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md },
  status: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  statusLabel: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
});
